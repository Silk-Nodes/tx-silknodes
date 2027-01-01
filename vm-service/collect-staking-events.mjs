#!/usr/bin/env node

/**
 * Silk Nodes Staking Events Collector
 *
 * Runs 24/7 on a home VM. Polls Coreum RPC for delegate/undelegate/redelegate
 * transactions, stores a rolling 3 month window in staking-events.json, and
 * pushes to GitHub every 5 minutes.
 *
 * Environment variables:
 *   REPO_PATH    Path to the tx-silknodes repo (default: parent of this file's dir)
 *   GIT_PUSH     Set to "false" to disable git push (for local testing)
 *   LOG_LEVEL    "debug" | "info" | "warn" | "error" (default: "info")
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import { bech32 } from "bech32";
import {
  writeStakingEvents,
  writeValidators,
  writePendingUndelegations,
  writeTopDelegators,
  writeTopDelegatorsHistory,
  writeWhaleChanges,
  writeKnownEntities,
} from "./db-writes.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_PATH = process.env.REPO_PATH || resolve(__dirname, "..");

// Phase 1 dual-write toggle. If PGUSER isn't set in env we run JSON-only
// (preserves the old behavior on hosts that haven't set up the DB yet).
// When enabled, every JSON write is followed by a parallel DB write
// wrapped in safeDbWrite() so any DB hiccup logs an error but never
// breaks the JSON pipeline. Once parity is verified the JSON writes
// will be removed (Step 7) and this toggle becomes mandatory.
const DB_WRITES_ENABLED = !!process.env.PGUSER;
const DATA_FILE = join(REPO_PATH, "public", "analytics", "staking-events.json");
const DATA_FILE_REL = "public/analytics/staking-events.json";
// Pending undelegations is a "current-state snapshot" (list of unbonding
// entries whose completion_time is in the future). It's owned by this
// continuous collector instead of the daily analytics collector because:
//   - It needs to refresh faster than once/day — entries mature at arbitrary
//     times and a daily cadence leaves completed entries on the chart for
//     up to 24h.
//   - Single writer = no push races.
// The daily collector no longer writes this file (PR that introduced this
// change removed its section).
const PENDING_FILE = join(REPO_PATH, "public", "analytics", "pending-undelegations.json");
const PENDING_FILE_REL = "public/analytics/pending-undelegations.json";
// Top delegators: ranked list of largest bonded accounts. Refreshed every
// few hours (stake rankings move slowly). known-entities.json piggy-backs
// on the same refresh cycle since it's also a "who is who" artifact.
const TOP_DELEGATORS_FILE = join(REPO_PATH, "public", "analytics", "top-delegators.json");
const TOP_DELEGATORS_FILE_REL = "public/analytics/top-delegators.json";
const KNOWN_ENTITIES_FILE = join(REPO_PATH, "public", "analytics", "known-entities.json");
const KNOWN_ENTITIES_FILE_REL = "public/analytics/known-entities.json";
// Diff of current vs previous refresh — arrivals, exits, rank movers, stake
// movers. Recomputed every 6 h alongside top-delegators.json. Powers the
// "Whales on the Move" section.
const WHALE_CHANGES_FILE = join(REPO_PATH, "public", "analytics", "whale-changes.json");
const WHALE_CHANGES_FILE_REL = "public/analytics/whale-changes.json";
// Rolling 90-day history of daily top-500 snapshots. Only appended when a
// fresh UTC day has started since the previous append. File size lands
// around ~5 MB uncompressed / ~700 KB gzipped at full retention — acceptable
// given GitHub Pages serves it gzipped and the analytics tab caches the
// response. Basis for the windowed "Whales on the Move" diff (7d/30d/90d)
// and future trend charts.
const WHALE_HISTORY_FILE = join(REPO_PATH, "public", "analytics", "whale-history.json");
const WHALE_HISTORY_FILE_REL = "public/analytics/whale-history.json";
const LOG_LEVEL = process.env.LOG_LEVEL || "info";
const GIT_PUSH_ENABLED = process.env.GIT_PUSH !== "false";

// Step 7 kill-switch: whether the collector still writes the legacy JSON
// files under public/analytics/ (and therefore still has something to
// git-push). Phase 2 migrated the frontend fully to API routes that read
// from Postgres, so JSON files are no longer consumed by anyone; keeping
// them written would just keep the collector generating ~150 git commits
// per day forever. Defaults to OFF. Set JSON_WRITES=true in the env file
// to re-enable (e.g. for a one-off backfill or emergency rollback to the
// Pages site). When OFF, writeFileSync + the git commit/push pipeline
// are both skipped; only the Postgres dual-write keeps running.
const JSON_WRITES_ENABLED = process.env.JSON_WRITES === "true";

// ═══ CONFIG ═══
/**
 * Ordered RPC pool for tx_search.
 *
 * This was a single host (rpc-coreum.ecostake.com) until 2026-09-03, when
 * that node started hanging on exactly the two query shapes this collector
 * depends on while looking perfectly healthy from every other angle:
 *
 *   /status                                     200 in 0.11s
 *   /tx?hash=0x4280...                          200 in 0.11s  (tx IS indexed)
 *   tx_search "tx.height=85360355"              200 in 0.10s
 *   tx_search "message.action='...MsgDelegate'" hangs past every timeout
 *   tx_search "delegate.validator='corevaloper1mpf...'"  hangs at per_page=1
 *
 * So both the direct searches and the per-validator fallback were dead while
 * the node answered liveness probes instantly. In 24 hours that lost 27 of
 * the 69 staking events over the 5000 TX display threshold, 68.66M TX in
 * total, including a single 66.5M TX delegation to Coreum Community DAO at
 * height 85360355. Undelegations and redelegations kept arriving, because
 * those indexes are small enough to still answer, which is why the feed
 * looked alive the whole time.
 *
 * The lesson is the probe, not the pool: a /status check passes on a node
 * whose tx_search is gone. pickRpc below probes with the real query.
 */
const RPC_POOL = [
  "https://rpc-coreum.ecostake.com",
  "https://coreum-rpc.publicnode.com",
  "https://rpc.cosmos.directory/coreum",
];
let activeRpc = RPC_POOL[0];
let lastRpcProbe = 0;
const RPC_PROBE_MS = 10 * 60_000;
// The query the collector actually runs, bounded the same way. If a host
// cannot serve this, it cannot serve the collector, whatever /status says.
const RPC_PROBE_ACTION = "message.action='/cosmos.staking.v1beta1.MsgDelegate'";

// Every tx_search carries a height floor.
//
// Until 2026-10-01 the searches asked for "the newest 100 matches" with no
// lower bound. Each node then has to walk its whole index for the term, and
// by late September that outgrew every timeout on every public node: measured
// from the VM on 2026-10-01, the open MsgDelegate search did not answer
// within 25s on ecostake, publicnode, cosmos.directory, full-node.coreum.dev,
// rpc.mainnet-1.tx.org or the tx archive node, while the same search with
// "AND tx.height>N" answered in 0.4 to 1.0s on all six. pickRpc then found
// no usable host and staking events were lost from 2026-09-30 02:00 UTC.
//
// The first search per query looks back STARTUP_LOOKBACK_BLOCKS, which also
// backfills any outage since the last run (events dedupe on tx hash). After
// that each query starts SEARCH_OVERLAP_BLOCKS below the head it saw on its
// last successful pass, so nothing falls between two polls.
const BLOCKS_PER_HOUR = 4_900; // ~0.737s blocks, measured 2026-10-01
const STARTUP_LOOKBACK_BLOCKS =
  Number(process.env.STAKING_LOOKBACK_HOURS || 48) * BLOCKS_PER_HOUR;
const SEARCH_OVERLAP_BLOCKS = 200;
const SEARCH_PAGE = 100;
const SEARCH_MAX_PAGES = 50;
const searchFloor = new Map(); // label -> height the next search starts above

async function chainHead(rpc) {
  const d = await fetchWithRetry(`${rpc}/status`, 2, 10_000);
  const h = Number(d?.result?.sync_info?.latest_block_height);
  if (!(h > 0)) throw new Error("no height from /status");
  return h;
}
// tx_search over a large index is slow even on a healthy node: publicnode
// answers the per-validator query in ~12s. The old 15s ceiling was shared
// with cheap /block reads and left almost no headroom.
const SEARCH_TIMEOUT_MS = 45_000;

const LCD = "https://rest-coreum.ecostake.com";
const DECIMALS = 6;
const MIN_AMOUNT_TX = 5000;
const RETENTION_DAYS = 90;
const POLL_INTERVAL_MS = 60_000;
const PUSH_INTERVAL_MS = 5 * 60_000;
const HEARTBEAT_INTERVAL_MS = 30 * 60_000; // force a push every 30 min so updatedAt never goes silently stale
const PENDING_REFRESH_MS = 15 * 60_000; // refresh pending undelegations every 15 min
const TOP_DELEGATORS_REFRESH_MS = 6 * 60 * 60_000; // refresh ranked delegator list every 6 h
const TOP_DELEGATORS_COUNT = 500; // flat cap — every address ranked 1..500
const HISTORY_SNAPSHOT_TOP_N = 500; // each daily history entry snapshots the full top 500 so the windowed diff UI matches current top-delegators semantics
const HISTORY_RETENTION_DAYS = 90; // rolling 90-day history window
const RANK_MOVER_THRESHOLD = 5; // rank delta >= 5 qualifies as a mover
const STAKE_MOVER_THRESHOLD_UCORE = 500_000 * 1_000_000; // 500K TX in ucore — stake delta threshold
const VALIDATOR_REFRESH_MS = 60 * 60_000;
const MAX_EVENTS = 5000;
const MAX_CONSECUTIVE_FAILURES = 5; // exit (systemd restarts) after this many failures in a row

// Direct-message searches. Each polls Tendermint tx_search with a
// `message.action` filter. These catch the common case of a user
// signing a MsgDelegate / MsgUndelegate / MsgBeginRedelegate directly.
const MSG_TYPES = [
  { url: "/cosmos.staking.v1beta1.MsgDelegate", eventName: "delegate", type: "delegate" },
  { url: "/cosmos.staking.v1beta1.MsgUndelegate", eventName: "unbond", type: "undelegate" },
  { url: "/cosmos.staking.v1beta1.MsgBeginRedelegate", eventName: "redelegate", type: "redelegate" },
];

// Per-validator fallback search. Catches delegations triggered by
// anything that doesn't surface a top-level Msg{Delegate,Undelegate,
// BeginRedelegate} — smart contracts via MsgExecuteContract, authz
// grants via MsgExec, Cosmos Group multisig via MsgVote/auto-exec.
// The staking module always emits delegate/unbond/redelegate events
// with a `validator` attribute regardless of trigger, so we query
// that attribute per known validator.
//
// (We learned the hard way: `message.module='staking'` is NOT indexed
// on Coreum's Tendermint RPC — that query returns 504 timeouts.
// Per-validator event-attribute queries DO work.)
//
// Runs less frequently than the direct searches because it issues
// (validators × 3 event types) queries per pass. txHashSet dedupes
// against the direct-search ingestions.
// Tuned down after the first deploy hit Coreum RPC 429s: concurrency 10
// blew through the public node's rate limit and starved pending-
// undelegations / top-delegators refreshes that share the same RPC.
// Concurrency 3 + 10 min interval keeps the wide net but with civilised
// pressure on the RPC.
const PER_VALIDATOR_FALLBACK_MS = 10 * 60_000;
const PER_VALIDATOR_CONCURRENCY = 3;
// Tiny inter-query delay inside each worker to further smooth the request
// rate. 100 ms × 3 workers ≈ 30 req/s peak — well under the public node's
// typical 60 req/s threshold.
const PER_VALIDATOR_INTER_QUERY_MS = 100;
let lastPerValidatorFallback = 0;

const STAKING_EVENT_PARSERS = [
  { eventName: "delegate", type: "delegate" },
  { eventName: "unbond", type: "undelegate" },
  { eventName: "redelegate", type: "redelegate" },
];

// Per-event-type validator-attribute key. For delegate/unbond it's
// just `validator`; for redelegate the destination is what matters
// because that's where new stake landed (a redelegate has a source
// AND destination, but the unbonding is identical-amount paired).
const PER_VALIDATOR_QUERIES = [
  { eventName: "delegate", attr: "validator" },
  { eventName: "unbond", attr: "validator" },
  { eventName: "redelegate", attr: "destination_validator" },
];

// ═══ STATE ═══
let events = [];
let validatorMonikers = {};
let txHashSet = new Set();
let blockTimestampCache = new Map();
let lastValidatorRefresh = 0;
let hasNewEvents = false;
let lastPushTime = 0;
let lastSuccessfulPush = 0;
let lastPendingRefresh = 0;
let lastTopDelegatorsRefresh = 0;
let consecutivePushFailures = 0;
let consecutivePollFailures = 0;

// ═══ LOGGING ═══
const levels = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = levels[LOG_LEVEL] ?? 1;
function log(level, ...args) {
  if (levels[level] < currentLevel) return;
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${level.toUpperCase()}]`, ...args);
}

// Wrap a Postgres write so any error is logged but never escapes — the
// JSON pipeline is the source of truth during Phase 1 dual-write, and
// transient DB issues (broken socket, lock timeout, schema drift) must
// not be allowed to break it. Returns true on success, false on failure.
async function safeDbWrite(label, fn) {
  if (!DB_WRITES_ENABLED) return false;
  try {
    const n = await fn();
    log("debug", `db: ${label} ok (${n ?? "?"})`);
    return true;
  } catch (e) {
    log("error", `db: ${label} FAILED: ${e.message}`);
    return false;
  }
}

// ═══ HELPERS ═══
function toDisplay(amount) {
  return Number(amount) / Math.pow(10, DECIMALS);
}

// execSync returns an Error with .stderr/.stdout buffers. The default
// Error.message only includes the command line, so "git push failed: Command
// failed: ..." is useless for debugging. Pull the actual stderr too.
function formatExecError(e) {
  const parts = [e.message];
  const stderr = e.stderr?.toString().trim();
  const stdout = e.stdout?.toString().trim();
  if (stderr) parts.push(`stderr: ${stderr}`);
  if (stdout) parts.push(`stdout: ${stdout}`);
  return parts.join("\n");
}

function bailIfTooManyFailures(kind, count) {
  if (count < MAX_CONSECUTIVE_FAILURES) return;
  log(
    "error",
    `[CIRCUIT BREAKER] ${count} consecutive ${kind} failures. Exiting so systemd restarts ` +
      `with a fresh process state (and any pulled code changes).`,
  );
  process.exit(2);
}

async function fetchWithRetry(url, attempts = 3, timeoutMs = 15000) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, i)));
      }
    }
  }
  throw lastErr;
}

// ═══ DATA PERSISTENCE ═══
function loadExistingData() {
  if (!existsSync(DATA_FILE)) {
    log("info", `No existing data file at ${DATA_FILE}, starting fresh`);
    return;
  }
  try {
    const raw = readFileSync(DATA_FILE, "utf-8");
    const data = JSON.parse(raw);
    events = data.events || [];
    validatorMonikers = data.validators || {};
    txHashSet = new Set(events.map((e) => e.txHash));
    log("info", `Loaded ${events.length} events, ${Object.keys(validatorMonikers).length} validators`);
  } catch (e) {
    log("error", "Failed to load existing data:", e.message);
  }
}

function saveData() {
  const payload = {
    updatedAt: new Date().toISOString(),
    validators: validatorMonikers,
    events: events.slice(0, MAX_EVENTS),
  };

  // Legacy JSON write (Step 7: gated OFF by default, DB is authoritative).
  if (JSON_WRITES_ENABLED) {
    const dir = dirname(DATA_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(DATA_FILE, JSON.stringify(payload, null, null));
    log("debug", `Saved ${events.length} events to ${DATA_FILE}`);
  }

  // Postgres dual-write always runs. Fire-and-forget — saveData is sync
  // (called from the poll loop) and we don't want to block on a DB
  // round-trip. Errors are logged inside safeDbWrite.
  // Idempotent INSERT: ON CONFLICT DO NOTHING dedupes against rows
  // already in the table, so passing the full events buffer is safe.
  safeDbWrite("staking_events", () => writeStakingEvents(payload.events));
  safeDbWrite("validators", () => writeValidators(payload.validators));
}

// ═══ VALIDATOR CACHE ═══
async function refreshValidators() {
  try {
    let allValidators = [];
    let nextKey = "";
    while (true) {
      const url = nextKey
        ? `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200&pagination.key=${encodeURIComponent(nextKey)}`
        : `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200`;
      const data = await fetchWithRetry(url);
      allValidators.push(...data.validators);
      nextKey = data.pagination?.next_key || "";
      if (!nextKey) break;
    }

    const map = {};
    for (const v of allValidators) {
      map[v.operator_address] = v.description?.moniker || v.operator_address;
    }
    validatorMonikers = map;
    lastValidatorRefresh = Date.now();
    log("info", `Refreshed ${allValidators.length} validators`);
  } catch (e) {
    log("warn", "Failed to refresh validators:", e.message);
  }
}

// ═══ BLOCK TIMESTAMPS ═══
async function getBlockTime(height) {
  if (blockTimestampCache.has(height)) {
    return blockTimestampCache.get(height);
  }
  try {
    const data = await fetchWithRetry(`${activeRpc}/block?height=${height}`);
    const time = data?.result?.block?.header?.time;
    if (time) {
      blockTimestampCache.set(height, time);
      // Limit cache size
      if (blockTimestampCache.size > 500) {
        const firstKey = blockTimestampCache.keys().next().value;
        blockTimestampCache.delete(firstKey);
      }
      return time;
    }
  } catch (e) {
    log("warn", `Failed to fetch block ${height}:`, e.message);
  }
  return null;
}

// ═══ EVENT PARSING ═══
function parseAmount(amountStr) {
  // "670000000ucore" → 670
  const match = /^(\d+)ucore$/.exec(amountStr);
  if (!match) return 0;
  return toDisplay(match[1]);
}

function extractAttribute(event, key) {
  const attr = event.attributes?.find((a) => a.key === key);
  return attr?.value || null;
}

// Cosmos SDK's `redelegate` event does NOT emit a `delegator` attribute —
// only source_validator, destination_validator, amount, and completion_time.
// The signer (true delegator) lives on the `message` event's `sender`
// attribute for the same tx. Extract it once so we can fall back to it for
// redelegates (and defensively for any delegate/undelegate event that may
// also omit the delegator field on certain SDK versions).
function extractTxSigner(events) {
  for (const ev of events) {
    if (ev.type !== "message") continue;
    for (const a of ev.attributes || []) {
      if (a.key === "sender" && typeof a.value === "string" && a.value.startsWith("core1")) {
        return a.value;
      }
    }
  }
  return null;
}

function parseStakingEvent(event, eventType, hash, height, txSigner) {
  const amountStr = extractAttribute(event, "amount");
  const amount = parseAmount(amountStr || "");
  if (amount < MIN_AMOUNT_TX) return null;

  // Prefer the delegator attribute if present, fall back to the tx signer.
  // Redelegate events never emit a delegator attribute, so txSigner is the
  // only way to identify who initiated the redelegation. For contract-
  // initiated delegations, the "delegator" attribute is the CONTRACT
  // address (not the contract caller), which is exactly what we want —
  // that's the wallet whose stake actually moved.
  const delegator = extractAttribute(event, "delegator") || txSigner;

  let validator = extractAttribute(event, "validator");
  let sourceValidator = null;
  let destinationValidator = null;

  if (eventType.type === "redelegate") {
    sourceValidator = extractAttribute(event, "source_validator");
    destinationValidator = extractAttribute(event, "destination_validator");
    validator = destinationValidator;
  }

  if (!delegator || !validator) return null;

  return {
    type: eventType.type,
    height,
    delegator,
    validator,
    ...(sourceValidator && { sourceValidator }),
    ...(destinationValidator && { destinationValidator }),
    amount,
    txHash: hash,
  };
}

// Direct-message parser. Only looks at events of the specific type the
// caller is searching for (e.g. for MsgDelegate search, only `delegate`
// events). This is the existing behavior, kept for the three direct
// message-action searches.
function parseTx(tx, msgType) {
  const hash = tx.hash;
  const height = parseInt(tx.height);
  const events = tx.tx_result?.events || [];
  const txSigner = extractTxSigner(events);

  const results = [];
  for (const event of events) {
    if (event.type !== msgType.eventName) continue;
    const parsed = parseStakingEvent(event, msgType, hash, height, txSigner);
    if (parsed) results.push(parsed);
  }
  return results;
}

// Fallback parser used by the `message.module='staking'` search. Scans
// the tx's events array for ANY of the three staking event types — that
// way a single MsgExecuteContract or MsgExec tx that triggers multiple
// staking operations (rare but possible) is fully captured. The event
// type defines whether the parsed record is a delegate / undelegate /
// redelegate; the top-level message can be anything.
function parseTxAllStakingEvents(tx) {
  const hash = tx.hash;
  const height = parseInt(tx.height);
  const events = tx.tx_result?.events || [];
  const txSigner = extractTxSigner(events);

  const results = [];
  for (const event of events) {
    const eventType = STAKING_EVENT_PARSERS.find((p) => p.eventName === event.type);
    if (!eventType) continue;
    const parsed = parseStakingEvent(event, eventType, hash, height, txSigner);
    if (parsed) results.push(parsed);
  }
  return results;
}

// ═══ PENDING UNDELEGATIONS ═══
// Fetches every validator's unbonding_delegations, filters to entries whose
// completion_time is still in the future, and aggregates the balance by
// completion day. Writes public/analytics/pending-undelegations.json with
// the schema { updatedAt: ISO, entries: [{date, value}] }.
//
// updatedAt lets the external freshness monitor treat this file the same
// way it treats staking-events.json. The entries array is what the dashboard
// renders — same {date, value} shape as before.

async function fetchAllValidatorAddresses() {
  const addresses = [];
  let nextKey = "";
  while (true) {
    const url = nextKey
      ? `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200&pagination.key=${encodeURIComponent(nextKey)}`
      : `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200`;
    const data = await fetchWithRetry(url, 3);
    addresses.push(...data.validators.map((v) => v.operator_address));
    nextKey = data.pagination?.next_key || "";
    if (!nextKey) break;
  }
  return addresses;
}

async function fetchPendingUndelegations() {
  const validators = await fetchAllValidatorAddresses();
  const nowMs = Date.now();
  const dailyAmounts = {};
  // Distinct delegator addresses per completion day. A wallet that is
  // unbonding from multiple validators on the same day counts once;
  // that's what users intuit when they ask "how many wallets are
  // exiting on May 13?".
  const dailyWallets = {};

  // Per-validator errors are caught and swallowed so one unreachable
  // validator doesn't break the whole aggregate. A failed validator is
  // rare and would just under-count its own unbonding entries for this
  // cycle — the next cycle retries.
  for (const valAddr of validators) {
    try {
      const data = await fetchWithRetry(
        `${LCD}/cosmos/staking/v1beta1/validators/${valAddr}/unbonding_delegations?pagination.limit=1000`,
        2,
      );
      for (const resp of data.unbonding_responses || []) {
        const delegator = resp.delegator_address;
        for (const entry of resp.entries || []) {
          const completionMs = new Date(entry.completion_time).getTime();
          if (completionMs <= nowMs) continue; // already released on-chain
          const dateKey = entry.completion_time.slice(0, 10);
          const amount = parseInt(entry.balance) / Math.pow(10, DECIMALS);
          dailyAmounts[dateKey] = (dailyAmounts[dateKey] || 0) + amount;
          if (delegator) {
            if (!dailyWallets[dateKey]) dailyWallets[dateKey] = new Set();
            dailyWallets[dateKey].add(delegator);
          }
        }
      }
    } catch {
      // swallow per-validator errors
    }
  }

  const entries = Object.entries(dailyAmounts)
    .map(([d, amount]) => ({
      date: d,
      value: Math.round(amount),
      walletCount: dailyWallets[d] ? dailyWallets[d].size : 0,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { entries, validatorCount: validators.length };
}

function savePending(entries) {
  if (JSON_WRITES_ENABLED) {
    const dir = dirname(PENDING_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const payload = {
      updatedAt: new Date().toISOString(),
      entries,
    };
    writeFileSync(PENDING_FILE, JSON.stringify(payload, null, null));
    log("debug", `Saved ${entries.length} pending-undelegations entries`);
  }

  // Dual-write: TRUNCATE + INSERT in a transaction so a partial failure
  // can't leave the table empty.
  safeDbWrite("pending_undelegations", () => writePendingUndelegations(entries));
}

async function refreshPendingUndelegations() {
  try {
    const { entries, validatorCount } = await fetchPendingUndelegations();
    savePending(entries);
    lastPendingRefresh = Date.now();
    log("info", `Pending undelegations refreshed: ${entries.length} days from ${validatorCount} validators`);
  } catch (e) {
    // This runs on its own interval — a failure just leaves the file at
    // its last good state. The next tick retries. We log but don't bail.
    log("error", `refreshPendingUndelegations failed: ${e.message}`);
  }
}

// ═══ TOP DELEGATORS + KNOWN ENTITIES ═══
// Ranks every bonded account by total stake across all validators and writes
// public/analytics/top-delegators.json. Also writes known-entities.json — a
// label registry that maps addresses to human-friendly names (validator
// self-stakes, PSE-excluded addresses, and a _manual slot for community
// contributions).
//
// Cadence: 6 h (TOP_DELEGATORS_REFRESH_MS). Stake rankings move slowly so
// this is generous — the LCD cost is ~100 validators × a few pages of
// delegations each, a couple of minutes per refresh, 4×/day.

// Convert a validator operator address (corevaloper1...) to its account
// address (core1...). Both share the same underlying bytes, only the HRP
// differs. This is how we identify which delegation is a validator's own
// self-bond versus an arbitrary delegator.
function valoperToAccount(valoperAddr) {
  try {
    const { prefix, words } = bech32.decode(valoperAddr);
    if (!prefix.endsWith("valoper")) return null;
    const accountPrefix = prefix.slice(0, -"valoper".length);
    return bech32.encode(accountPrefix, words);
  } catch {
    return null;
  }
}

// Fetch the PSE module's params to learn which addresses are excluded from
// community PSE rewards. Labelling these on the top-delegators list is
// useful context (they're often protocol-owned addresses or team holdings).
async function fetchPSEExcludedAddresses() {
  const endpoints = [
    "https://rest-coreum.ecostake.com/tx/pse/v1/params",
    "https://coreum-rest.publicnode.com/tx/pse/v1/params",
    "https://full-node.mainnet-1.coreum.dev:1317/tx/pse/v1/params",
  ];
  for (const base of endpoints) {
    try {
      const data = await fetchWithRetry(base, 2);
      const list = data?.params?.excluded_addresses;
      if (Array.isArray(list) && list.length > 0) return list;
    } catch {
      // try next
    }
  }
  return [];
}

// Iterate every validator's delegations and aggregate bonded stake by
// delegator address. Returns a Map(address -> { totalUcore, validators: Set }).
async function aggregateAllDelegations(validatorAddresses) {
  const byDelegator = new Map();
  for (const valAddr of validatorAddresses) {
    let nextKey = "";
    // Paginate defensively — top validators can have 500+ delegators.
    // We cap iterations to avoid a runaway loop if the LCD misbehaves.
    for (let page = 0; page < 50; page++) {
      const base = `${LCD}/cosmos/staking/v1beta1/validators/${valAddr}/delegations?pagination.limit=500`;
      const url = nextKey ? `${base}&pagination.key=${encodeURIComponent(nextKey)}` : base;
      let data;
      try {
        data = await fetchWithRetry(url, 2);
      } catch {
        break; // give up on this validator, move on
      }
      for (const resp of data.delegation_responses || []) {
        const addr = resp.delegation?.delegator_address;
        const amount = parseInt(resp.balance?.amount || "0");
        if (!addr || !amount) continue;
        const entry = byDelegator.get(addr) || { totalUcore: 0, validators: new Set() };
        entry.totalUcore += amount;
        entry.validators.add(valAddr);
        byDelegator.set(addr, entry);
      }
      nextKey = data.pagination?.next_key || "";
      if (!nextKey) break;
    }
  }
  return byDelegator;
}

// Build known-entities.json from on-chain facts we know. Each validator's
// self-stake account (derived via bech32) gets labelled "<Moniker> (self)".
// PSE-excluded addresses get labelled "PSE Excluded". The _manual section is
// preserved from any existing file so manual labels (CEX addresses, team
// wallets, etc.) aren't overwritten.
function buildKnownEntities(existing, validators, pseExcluded) {
  const entries = {};

  // 1. Validator self-stakes
  for (const v of validators) {
    const accountAddr = valoperToAccount(v.operator_address);
    if (!accountAddr) continue;
    const moniker = v.description?.moniker || "Validator";
    entries[accountAddr] = {
      label: `${moniker} (self)`,
      type: "validator",
      verified: true,
      source: "derived from validator operator_address",
    };
  }

  // 2. PSE-excluded addresses
  for (const addr of pseExcluded) {
    if (typeof addr !== "string" || !addr.startsWith("core1")) continue;
    // Don't overwrite a validator-self label with PSE-excluded — a validator
    // could be both. Concatenate the types in the label if so.
    if (entries[addr]) {
      entries[addr].label += " · PSE Excluded";
      entries[addr].type = "validator+pse";
    } else {
      entries[addr] = {
        label: "PSE Excluded",
        type: "pse-excluded",
        verified: true,
        source: "on-chain /tx/pse/v1/params",
      };
    }
  }

  // 3. Preserve manual contributions from existing file
  const manual = existing?._manual && typeof existing._manual === "object" ? existing._manual : {};

  return {
    updatedAt: new Date().toISOString(),
    // Manual labels take precedence — they're explicit human decisions.
    entries: { ...entries, ...manual },
    _manual: manual, // keep a separate slot so the user knows which entries are hand-curated
  };
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function saveTopDelegators(entries) {
  if (JSON_WRITES_ENABLED) {
    const dir = dirname(TOP_DELEGATORS_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(
      TOP_DELEGATORS_FILE,
      JSON.stringify({ updatedAt: new Date().toISOString(), entries }, null, null),
    );
  }

  // Dual-write: TRUNCATE + bulk INSERT 500 rows in a transaction.
  safeDbWrite("top_delegators", () => writeTopDelegators(entries));
}

function saveKnownEntities(payload) {
  if (JSON_WRITES_ENABLED) {
    const dir = dirname(KNOWN_ENTITIES_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(KNOWN_ENTITIES_FILE, JSON.stringify(payload, null, null));
  }

  // Dual-write: per-row UPSERT on address. Few hundred entries.
  safeDbWrite("known_entities", () => writeKnownEntities(payload));
}

// ─── Whale changes (diff between current and previous refresh) ───────────
// Takes the previous entries and the new entries and returns:
//   arrivals   addresses present in new but not in old
//   exits      addresses present in old but not in new
//   rankMovers addresses in BOTH whose rank changed by >= RANK_MOVER_THRESHOLD
//   stakeMovers addresses in BOTH whose stake changed by >= STAKE_MOVER_THRESHOLD
// Each item carries enough info to render a row with no extra lookups.
function computeWhaleChanges(prevEntries, newEntries) {
  const prevByAddr = new Map(prevEntries.map((e) => [e.address, e]));
  const newByAddr = new Map(newEntries.map((e) => [e.address, e]));

  const arrivals = [];
  const exits = [];
  const rankMovers = [];
  const stakeMovers = [];

  for (const curr of newEntries) {
    const prev = prevByAddr.get(curr.address);
    if (!prev) {
      arrivals.push({
        address: curr.address,
        rank: curr.rank,
        totalStake: curr.totalStake,
        label: curr.label,
      });
      continue;
    }
    const rankDelta = prev.rank - curr.rank; // positive = climbed (lower rank number)
    const stakeDelta = curr.totalStake - prev.totalStake;
    if (Math.abs(rankDelta) >= RANK_MOVER_THRESHOLD) {
      rankMovers.push({
        address: curr.address,
        label: curr.label,
        previousRank: prev.rank,
        currentRank: curr.rank,
        rankDelta,
        totalStake: curr.totalStake,
      });
    }
    // STAKE_MOVER_THRESHOLD is in ucore; totalStake is TX, so compare TX*1e6
    if (Math.abs(stakeDelta * 1_000_000) >= STAKE_MOVER_THRESHOLD_UCORE) {
      stakeMovers.push({
        address: curr.address,
        label: curr.label,
        previousStake: prev.totalStake,
        currentStake: curr.totalStake,
        stakeDelta,
        currentRank: curr.rank,
      });
    }
  }

  for (const prev of prevEntries) {
    if (!newByAddr.has(prev.address)) {
      exits.push({
        address: prev.address,
        lastRank: prev.rank,
        lastStake: prev.totalStake,
        label: prev.label,
      });
    }
  }

  // Sort each list for deterministic UI rendering.
  arrivals.sort((a, b) => a.rank - b.rank);
  exits.sort((a, b) => a.lastRank - b.lastRank);
  rankMovers.sort((a, b) => Math.abs(b.rankDelta) - Math.abs(a.rankDelta));
  stakeMovers.sort((a, b) => Math.abs(b.stakeDelta) - Math.abs(a.stakeDelta));

  return { arrivals, exits, rankMovers, stakeMovers };
}

function saveWhaleChanges(changes) {
  if (JSON_WRITES_ENABLED) {
    const dir = dirname(WHALE_CHANGES_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const payload = {
      updatedAt: new Date().toISOString(),
      rankThreshold: RANK_MOVER_THRESHOLD,
      stakeThresholdTX: STAKE_MOVER_THRESHOLD_UCORE / 1_000_000,
      ...changes,
    };
    writeFileSync(WHALE_CHANGES_FILE, JSON.stringify(payload, null, null));
  }

  // Dual-write: singleton UPSERT (id = 1).
  safeDbWrite("whale_changes", () =>
    writeWhaleChanges(
      changes,
      RANK_MOVER_THRESHOLD,
      STAKE_MOVER_THRESHOLD_UCORE / 1_000_000,
    ),
  );
}

// ─── Whale history (daily top-100 snapshot, 90-day rolling window) ───────
function todayUTC() {
  return new Date().toISOString().split("T")[0];
}

function maybeAppendDailyHistory(entries) {
  const today = todayUTC();

  // Strip label text to save bytes — for history we only need the type so
  // UI can style a label pill. Skip verification/source metadata.
  const compactTop = entries.slice(0, HISTORY_SNAPSHOT_TOP_N).map((e) => ({
    rank: e.rank,
    address: e.address,
    totalStake: e.totalStake,
    labelType: e.label?.type ?? null,
  }));

  // Always attempt the DB insert — PRIMARY KEY (date, address) makes
  // it idempotent via ON CONFLICT DO NOTHING, so calling it multiple
  // times per day is cheap and harmless. This is also how we dedupe
  // now that the JSON file dedupe path is gated off.
  safeDbWrite("top_delegators_history", () =>
    writeTopDelegatorsHistory(today, compactTop),
  );

  if (!JSON_WRITES_ENABLED) return;

  // Legacy JSON path: read the existing file, skip if today already
  // snapshotted, append + prune to HISTORY_RETENTION_DAYS, write back.
  const existing = readJsonFile(WHALE_HISTORY_FILE);
  const snapshots = Array.isArray(existing?.snapshots) ? existing.snapshots : [];
  if (snapshots.length > 0 && snapshots[snapshots.length - 1].date === today) {
    return;
  }
  snapshots.push({ date: today, entries: compactTop });
  const cutoffMs = Date.now() - HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const kept = snapshots.filter((s) => new Date(s.date + "T00:00:00Z").getTime() >= cutoffMs);

  const dir = dirname(WHALE_HISTORY_FILE);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(
    WHALE_HISTORY_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), snapshots: kept }, null, null),
  );
  log("info", `Whale history: appended ${today} snapshot (${compactTop.length} entries, ${kept.length} days retained)`);
}

async function refreshTopDelegators() {
  try {
    log("info", "Refreshing top delegators (may take 1-2 min)...");

    // IMPORTANT: read the previous state BEFORE we overwrite it. The diff
    // between previous and current feeds the "Whales on the Move" section.
    const prevFile = readJsonFile(TOP_DELEGATORS_FILE);
    const prevEntries = Array.isArray(prevFile?.entries) ? prevFile.entries : [];

    // Fetch validator list with full info so we get monikers for known-entities.
    const validators = [];
    let nextKey = "";
    while (true) {
      const url = nextKey
        ? `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200&pagination.key=${encodeURIComponent(nextKey)}`
        : `${LCD}/cosmos/staking/v1beta1/validators?pagination.limit=200`;
      const d = await fetchWithRetry(url, 3);
      validators.push(...d.validators);
      nextKey = d.pagination?.next_key || "";
      if (!nextKey) break;
    }

    const pseExcluded = await fetchPSEExcludedAddresses();
    const existingEntities = readJsonFile(KNOWN_ENTITIES_FILE);
    const knownEntities = buildKnownEntities(existingEntities, validators, pseExcluded);
    saveKnownEntities(knownEntities);

    const validatorAddrs = validators.map((v) => v.operator_address);
    const byDelegator = await aggregateAllDelegations(validatorAddrs);

    const ranked = [...byDelegator.entries()]
      .map(([address, v]) => ({
        address,
        totalUcore: v.totalUcore,
        validatorCount: v.validators.size,
      }))
      .sort((a, b) => b.totalUcore - a.totalUcore)
      .slice(0, TOP_DELEGATORS_COUNT);

    const entries = ranked.map((r, i) => {
      const label = knownEntities.entries[r.address] || null;
      return {
        rank: i + 1,
        address: r.address,
        totalStake: Math.floor(r.totalUcore / 1_000_000), // TX units
        validatorCount: r.validatorCount,
        label: label
          ? { text: label.label, type: label.type, verified: !!label.verified }
          : null,
      };
    });

    // Write the new current state FIRST so subsequent reads see the fresh file.
    saveTopDelegators(entries);

    // Compute and write the diff against the previous state. On the very
    // first run there's no prev → arrivals == all entries, which is fine;
    // the UI can optionally hide arrivals on day one if it wants.
    const changes = computeWhaleChanges(prevEntries, entries);
    saveWhaleChanges(changes);

    // Append to daily history if a new UTC day has started since the last snapshot.
    maybeAppendDailyHistory(entries);

    lastTopDelegatorsRefresh = Date.now();
    log(
      "info",
      `Top delegators refreshed: ${entries.length} ranked, ${Object.keys(knownEntities.entries).length} labels ` +
        `(${validators.length} validators, ${pseExcluded.length} PSE excluded) · ` +
        `changes: ${changes.arrivals.length} new, ${changes.exits.length} exits, ` +
        `${changes.rankMovers.length} rank, ${changes.stakeMovers.length} stake`,
    );
  } catch (e) {
    // Non-fatal. The file stays at its last good state until the next tick.
    log("error", `refreshTopDelegators failed: ${e.message}`);
  }
}

// ═══ RPC SELECTION ═══
/**
 * Choose an RPC that can actually answer a tx_search. Re-probes at most
 * every RPC_PROBE_MS, or immediately when `force` is set after a failure.
 * Falls back to the first host so the collector still tries rather than
 * stopping outright.
 */
async function pickRpc(force = false) {
  if (!force && Date.now() - lastRpcProbe < RPC_PROBE_MS) return activeRpc;
  lastRpcProbe = Date.now();
  for (const host of RPC_POOL) {
    try {
      const head = await chainHead(host);
      const probe = encodeURIComponent(`"${RPC_PROBE_ACTION} AND tx.height>${head - 20_000}"`);
      const url = `${host}/tx_search?query=${probe}&per_page=1&order_by="desc"`;
      const res = await fetch(url, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.result?.txs) throw new Error("no result.txs");
      if (host !== activeRpc) {
        log("warn", `RPC switched to ${host} (previous host failed the tx_search probe)`);
      }
      activeRpc = host;
      return activeRpc;
    } catch (e) {
      log("warn", `RPC probe failed for ${host}: ${e.message}`);
    }
  }
  log("error", "no RPC in the pool can serve tx_search; staking events will be missed");
  activeRpc = RPC_POOL[0];
  return activeRpc;
}

// Consecutive tx_search failures, keyed by query label. A dead search is
// silent by nature: it returns zero events, which is indistinguishable from
// a quiet chain. Counting them is what makes the outage visible.
const searchFailures = new Map();
const SEARCH_FAILURE_ALARM = 3;

// ═══ POLLING ═══
// Shared core: hit tx_search with `query`, parse each returned tx via
// `parser`, ingest novel staking events. Returns count of new events.
async function pollSearch(query, parser, label) {
  const rpc = await pickRpc();

  let txs = [];
  let head;
  try {
    head = await chainHead(rpc);
    const floor = searchFloor.has(label)
      ? searchFloor.get(label)
      : Math.max(0, head - STARTUP_LOOKBACK_BLOCKS);
    const q = encodeURIComponent(`"${query} AND tx.height>${floor}"`);
    for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
      const url = `${rpc}/tx_search?query=${q}&per_page=${SEARCH_PAGE}&page=${page}&order_by="desc"`;
      const d = await fetchWithRetry(url, 3, SEARCH_TIMEOUT_MS);
      const batch = d?.result?.txs || [];
      txs.push(...batch);
      const total = Number(d?.result?.total_count || 0);
      if (batch.length < SEARCH_PAGE || txs.length >= total) break;
      if (page === SEARCH_MAX_PAGES) {
        log("warn", `${label}: more than ${SEARCH_PAGE * SEARCH_MAX_PAGES} matches above ${floor}, oldest skipped`);
      }
    }
    searchFailures.delete(label);
  } catch (e) {
    const n = (searchFailures.get(label) || 0) + 1;
    searchFailures.set(label, n);
    if (n >= SEARCH_FAILURE_ALARM) {
      // Loud, because the symptom of this failing quietly is a feed that
      // renders fine and is missing 66.5M TX.
      log(
        "error",
        `tx_search for ${label} has failed ${n} times in a row on ${rpc}: ${e.message}. ` +
          `Events of this type are being LOST, not delayed. Re-probing the RPC pool.`,
      );
      await pickRpc(true);
    } else {
      log("warn", `tx_search failed for ${label} on ${rpc}:`, e.message);
    }
    return 0;
  }

  // Only after the whole window was read. A failed pass keeps the old floor,
  // so the next pass covers the same blocks again.
  searchFloor.set(label, Math.max(0, head - SEARCH_OVERLAP_BLOCKS));
  let newCount = 0;

  for (const tx of txs) {
    if (txHashSet.has(tx.hash)) continue;

    const parsed = parser(tx);
    if (parsed.length === 0) {
      // Still add hash to dedupe set even if no events matched, to avoid reprocessing
      txHashSet.add(tx.hash);
      continue;
    }

    const timestamp = await getBlockTime(parseInt(tx.height));
    if (!timestamp) continue;

    for (const event of parsed) {
      events.unshift({ ...event, timestamp });
      txHashSet.add(event.txHash);
      newCount++;
    }
  }

  if (newCount > 0) {
    log("info", `  ${label}: +${newCount} events`);
  }
  return newCount;
}

async function pollMessageType(msgType) {
  return pollSearch(
    `message.action='${msgType.url}'`,
    (tx) => parseTx(tx, msgType),
    msgType.type,
  );
}

// Catch delegations the direct-message searches miss — contract calls,
// authz wrappers, Group multisig auto-exec. We poll per validator,
// per event type, using attribute-keyed event search (which Coreum
// DOES index, unlike message.module).
async function pollPerValidatorFallback() {
  const valopers = Object.keys(validatorMonikers);
  if (valopers.length === 0) {
    log("debug", "per-validator fallback: no validators known yet, skip");
    return 0;
  }

  // Build query list: validators × event types. Each item is one
  // tx_search call.
  const items = [];
  for (const v of valopers) {
    for (const eq of PER_VALIDATOR_QUERIES) {
      items.push({
        query: `${eq.eventName}.${eq.attr}='${v}'`,
        label: `${eq.eventName}@${v.slice(0, 24)}…`,
      });
    }
  }

  let totalNew = 0;
  let i = 0;
  const workers = Array.from({ length: PER_VALIDATOR_CONCURRENCY }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      const item = items[idx];
      try {
        totalNew += await pollSearch(item.query, parseTxAllStakingEvents, item.label);
      } catch (e) {
        log("warn", `per-validator pass ${item.label} failed: ${e.message}`);
      }
      // Smooth the request rate so we don't starve sibling RPC consumers
      // (pending-undelegations refresh, top-delegators refresh, etc.)
      // sharing this Coreum node.
      if (PER_VALIDATOR_INTER_QUERY_MS > 0) {
        await new Promise((r) => setTimeout(r, PER_VALIDATOR_INTER_QUERY_MS));
      }
    }
  });
  await Promise.all(workers);
  return totalNew;
}

function pruneOldEvents() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const before = events.length;
  events = events.filter((e) => new Date(e.timestamp).getTime() >= cutoff);
  if (before !== events.length) {
    // Rebuild hash set
    txHashSet = new Set(events.map((e) => e.txHash));
    log("info", `Pruned ${before - events.length} events older than ${RETENTION_DAYS} days`);
  }
}

async function poll() {
  log("debug", "Polling for new events...");

  // Refresh validators if stale
  if (Date.now() - lastValidatorRefresh > VALIDATOR_REFRESH_MS) {
    await refreshValidators();
  }

  let totalNew = 0;
  for (const msgType of MSG_TYPES) {
    totalNew += await pollMessageType(msgType);
  }
  // Fallback for contract/authz/group-wrapped delegations. Runs at most
  // every PER_VALIDATOR_FALLBACK_MS to keep the query volume bounded
  // (validators × 3 event types). Direct searches above keep the hot
  // path snappy; this is the wide net for unusual paths.
  if (Date.now() - lastPerValidatorFallback >= PER_VALIDATOR_FALLBACK_MS) {
    lastPerValidatorFallback = Date.now();
    const start = Date.now();
    const fallbackNew = await pollPerValidatorFallback();
    log(
      "info",
      `per-validator fallback: +${fallbackNew} events in ${((Date.now() - start) / 1000).toFixed(1)}s`,
    );
    totalNew += fallbackNew;
  }

  if (totalNew > 0) {
    // Sort by timestamp descending (newest first)
    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    pruneOldEvents();
    saveData();
    hasNewEvents = true;
    log("info", `Total: +${totalNew} new events (${events.length} in window)`);
  } else {
    log("debug", "No new events");
  }
}

// ═══ GIT PUSH ═══
// Always rewrite the file before pushing so updatedAt reflects "now". This is
// important for the heartbeat path: even with no new events, we want the
// committed JSON to advertise a fresh updatedAt so the client and external
// monitors can tell the collector is alive.
function gitCommitAndPush({ heartbeat = false } = {}) {
  if (!GIT_PUSH_ENABLED) {
    log("debug", "Git push disabled via env");
    return;
  }
  // Step 7: when JSON writes are off, there's nothing to commit (no
  // files change). Skip the whole pull/commit/push pipeline — saves
  // ~3 seconds per cycle and avoids useless git traffic.
  if (!JSON_WRITES_ENABLED) {
    log("debug", "JSON writes disabled — skipping git push cycle");
    // Treat as a successful no-op so the failure tracker doesn't
    // accumulate as if pushes were broken.
    consecutivePushFailures = 0;
    lastSuccessfulPush = Date.now();
    return;
  }
  try {
    execSync(`cd ${REPO_PATH} && git pull --rebase --autostash origin main`, { stdio: "pipe" });

    // Refresh updatedAt right before commit so the JSON timestamp always
    // matches the actual push time (within a second).
    saveData();

    // The push cycle is responsible for four files now. Check all of them
    // for changes so a refresh of any one (pending undels every 15 min,
    // top-delegators every 6 h) naturally triggers a push even if no
    // staking events happened in the window.
    const TRACKED = [
      DATA_FILE_REL,
      PENDING_FILE_REL,
      TOP_DELEGATORS_FILE_REL,
      KNOWN_ENTITIES_FILE_REL,
      WHALE_CHANGES_FILE_REL,
      WHALE_HISTORY_FILE_REL,
    ].join(" ");
    const hasChanges = execSync(
      `cd ${REPO_PATH} && git diff --name-only ${TRACKED}`,
      { stdio: "pipe", encoding: "utf-8" },
    ).trim();
    if (!hasChanges) {
      log("debug", `No file changes to commit (${heartbeat ? "heartbeat" : "regular"} cycle)`);
      // Still counts as a successful "push attempt" for failure tracking,
      // since the git pipeline itself worked.
      consecutivePushFailures = 0;
      lastSuccessfulPush = Date.now();
      return;
    }
    const ts = new Date().toISOString().slice(0, 16);
    const subject = heartbeat
      ? `chore: heartbeat update staking events ${ts}`
      : `chore: update staking events ${ts}`;
    execSync(`cd ${REPO_PATH} && git add ${TRACKED}`, { stdio: "pipe" });
    execSync(`cd ${REPO_PATH} && git commit -m "${subject}"`, { stdio: "pipe" });
    execSync(`cd ${REPO_PATH} && git push origin main`, { stdio: "pipe" });
    log("info", `Pushed to GitHub${heartbeat ? " (heartbeat)" : ""}: ${ts}`);
    lastPushTime = Date.now();
    lastSuccessfulPush = Date.now();
    hasNewEvents = false;
    consecutivePushFailures = 0;
  } catch (e) {
    consecutivePushFailures++;
    log(
      "error",
      `Git push failed (${consecutivePushFailures}/${MAX_CONSECUTIVE_FAILURES} consecutive):\n${formatExecError(e)}`,
    );
    bailIfTooManyFailures("git push", consecutivePushFailures);
  }
}

// ═══ MAIN ═══
async function main() {
  log("info", "Silk Nodes Staking Events Collector starting");
  log("info", `REPO_PATH: ${REPO_PATH}`);
  log("info", `DATA_FILE: ${DATA_FILE}`);
  log("info", `GIT_PUSH: ${GIT_PUSH_ENABLED}`);
  log(
    "info",
    DB_WRITES_ENABLED
      ? `DB_WRITES: enabled (dual-writing to ${process.env.PGDATABASE}@${process.env.PGHOST || "localhost"})`
      : `DB_WRITES: disabled (set PGUSER/PGPASSWORD/PGDATABASE to enable)`,
  );
  log(
    "info",
    JSON_WRITES_ENABLED
      ? "JSON_WRITES: enabled (legacy — writing public/analytics/*.json and pushing to git)"
      : "JSON_WRITES: disabled (DB is authoritative; no file writes, no git push)",
  );

  loadExistingData();
  await refreshValidators();
  await poll();
  // Refresh pending undelegations before the initial push so the first
  // commit carries a fresh file (and the file exists on disk for git add
  // in subsequent pushes even when pending hasn't changed since).
  await refreshPendingUndelegations();
  // Refresh top delegators + known entities on startup too. Takes 1-2 min
  // on first run, then 6 h cadence after. If this fails on startup the
  // files stay at their last good state and the next interval retries.
  await refreshTopDelegators();
  // Always run an initial push so lastSuccessfulPush is set to "now" and the
  // heartbeat clock has a sensible baseline. This also surfaces any git auth
  // problem at startup instead of hours later.
  gitCommitAndPush();

  setInterval(async () => {
    try {
      await poll();
      consecutivePollFailures = 0;
    } catch (e) {
      consecutivePollFailures++;
      log(
        "error",
        `Poll failed (${consecutivePollFailures}/${MAX_CONSECUTIVE_FAILURES} consecutive): ${e.message}`,
      );
      bailIfTooManyFailures("poll", consecutivePollFailures);
    }
  }, POLL_INTERVAL_MS);

  // Pending undelegations refresh. Independent of the push cycle — the
  // push cycle naturally picks up any diff the refresh produces. Failures
  // here are non-fatal: the file keeps its last good state until the next
  // tick succeeds.
  setInterval(() => {
    refreshPendingUndelegations().catch((e) => {
      log("error", `pending refresh interval error: ${e.message}`);
    });
  }, PENDING_REFRESH_MS);

  // Top delegators refresh (6 h). Same non-fatal semantics: failures leave
  // the file at its last good state. Runs off the push cycle so we don't
  // block a push on the slow delegation aggregation.
  setInterval(() => {
    refreshTopDelegators().catch((e) => {
      log("error", `top-delegators refresh interval error: ${e.message}`);
    });
  }, TOP_DELEGATORS_REFRESH_MS);

  setInterval(() => {
    const sinceLastPush = Date.now() - lastPushTime;
    const heartbeatDue = Date.now() - lastSuccessfulPush >= HEARTBEAT_INTERVAL_MS;

    if (hasNewEvents && sinceLastPush >= PUSH_INTERVAL_MS) {
      gitCommitAndPush({ heartbeat: false });
    } else if (heartbeatDue) {
      // Force a refresh of the JSON's updatedAt so the client and external
      // monitors can distinguish "alive but quiet" from "dead". The git diff
      // check inside gitCommitAndPush will short-circuit harmlessly if the
      // file content hasn't changed.
      gitCommitAndPush({ heartbeat: true });
    }
  }, PUSH_INTERVAL_MS);

  log(
    "info",
    `Collector running. Poll: ${POLL_INTERVAL_MS / 1000}s, push: ${PUSH_INTERVAL_MS / 60_000}min, ` +
      `heartbeat: ${HEARTBEAT_INTERVAL_MS / 60_000}min, pending refresh: ${PENDING_REFRESH_MS / 60_000}min, ` +
      `top-delegators refresh: ${TOP_DELEGATORS_REFRESH_MS / 3_600_000}h, ` +
      `circuit breaker: ${MAX_CONSECUTIVE_FAILURES} failures.`,
  );
}

main().catch((e) => {
  log("error", "Fatal error:", e);
  process.exit(1);
});
