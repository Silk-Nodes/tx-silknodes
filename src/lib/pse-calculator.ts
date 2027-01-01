import type { PSEConfig } from "./types";
import { HASURA_URL } from "./hasura";

/**
 * PSE (Proof of Support Emission) Calculator
 *
 * CORRECT formula from the TX Whitepaper (v1.10, MiCA):
 *
 * PSEᵢ = (Sᵢ × Tᵢ) / Σ(S × T) × D
 *
 * Where:
 *   Sᵢ = amount staked by staker i in uTX (1 TX = 10⁶ uTX)
 *   Tᵢ = staking duration in seconds for staker i
 *   Σ(S × T) = sum of ALL stakers' scores in the distribution period
 *   D = total PSE tokens allocated for that distribution period
 *
 * Key facts:
 * - Total PSE: 100 billion TX over 84 months
 * - Monthly distribution: ~1,190,476,190 TX total
 * - Community allocation (stakers): 40% = ~476,190,476 TX per month
 * - Foundation: 30%, Founding Partners: 20%, VCs: 5%, Partnerships: 3%
 * - PSE scores RESET after each distribution
 * - Must have at least one active delegation at distribution time
 * - PSE rewards are delivered as new delegations (auto-compounding)
 * - Unbonding before distribution = no PSE reward
 *
 * On-chain parameters (post Proposal #30, 2026-03):
 * - Inflation: ~0.097% (Cosmos SDK adjusting — staking ratio > goal pushes it down)
 * - Inflation max: 2%, min: 0%
 * - Goal bonded: 67%
 * - Inflation rate change: 0.5%
 * - Bonded tokens: ~779.3M TX
 * - Total on-chain supply: ~101.93B TX (includes 100B PSE pre-mint in module)
 * - Circulating supply at TGE: ~1.93B TX (total minus 100B PSE in module)
 * - Unbonding: 7 days
 * - Community tax: 5%
 *
 * Proposal #30 changes (passed 2026-03-01):
 * - Targets ~3.5% annual inflation of circulating supply
 * - Projected total supply after 7 years: ~110B TX (was ~173B)
 * - ~5.3% staking APR at target (current on-chain still adjusting)
 * - Foundation Delegation Program implemented
 * - PSE unchanged — still 100B over 84 months
 */

/**
 * PSE-excluded addresses — these wallets are NOT eligible for community PSE rewards.
 * Source: tx-pse.today (community tool) & on-chain PSE module config.
 * Includes: PSE module account, foundation wallets, smart contracts, etc.
 */
/**
 * Default excluded addresses — kept in sync with on-chain tx/pse/v1/params.
 * At runtime, the app fetches the live list from the chain and uses that instead.
 * This is only a fallback if the on-chain fetch fails.
 * Last synced: 2026-05-04 against /tx/pse/v1/params after the
 * TX Chain v7.0.0 mainnet upgrade. 29 addresses, matches chain.
 */
export const PSE_EXCLUDED_ADDRESSES: string[] = [
  // Smart contracts & module accounts
  "core142498n8sya3k3s5jftp7dujuqfw3ag4tpzc2ve45ykpwx6zmng8skcw5nw",
  "core1ys0dhh6x5s55h2g37zrnc7kh630jfq5p77as8pwyn60ax9zzqh9qvpwc0e",
  "core1wgjpjh42cr7t5sp5hgty4yrzww496a6yaznc9u4wsv9ac3xccu8smqaann",
  "core1rkml5878l2daw3a7xvg48wqecnh9u9dn2dtl8g57rsctq5pnc00sl0nwak",
  "core17l6djqrztw0ux668vkw7ff7d2602jvml52w9fyrvryusp7djnhfq7sg29r",
  "core10ezj2lmcj3flaacqwrzv278aled0pen8cnx257sggeng2fdel53q5gtudn",
  "core1wfse3z8akyw3pmn8x0htzq6l5wwfgqmc2jgnhxtzm96h4ywhhr0q63uvwl",
  "core10w37pqels7ya404xdlfkc9vdfemejmc0e6hjlerknys3xjj9xnasuk9uy2",
  "core13cwsdsetcrhcyd3jeed0mgteg35qaju0q5s0u0drfylagahygwwsj2eanz",
  "core1jc4mtk0g8ulmvhwmpfy5rrj7rwn85ual4p3w0tlwnp2rsauvf5eq58zdmw",
  "core1cfey705ssf6ysclm9u47mvcgr5l6q6q86lk5dtq4jwdu6yjce6ds2tgy6j",
  "core15629hwdy7rd7satqzffn4f80ftg2sln982xvwcalppg36td7jvuq3pqevw",
  "core15lch5glk7deu9tk8wrcfcup4tdpz2l8zhhqn4r2zzsr46dfv849qetkah4",
  "core19rrgcsw8gu8c3rthucqnf6nyyg6q9pq79tt60pvahfsnfu4p5hrsuqajru",
  "core12s5tahy3850k3r3080en0pwhuk4l3my5l2cl8vxrsg6kx48de24q7ygamd",
  "core1mqevjln5hxv3qgd3c4m5zjeeand5hkc7r33ty82fjukw9shxjh6sr0zafz",
  "core12xyww2vucfufyzknvyameh5v25cn6gxzzagwgpzhwdq8v35zdmgqd6t6c7",
  // Foundation, team & partner wallets (do not receive community PSE)
  "core1dsna449t2vzcdkla86p9n9jsxkfdvffufhsl5rnal2rfmwfpay0szdueja",
  "core1vwgu52h7nseth5utu8m0ufzllrgan5zyxfzzcmxaae93yh3cxy0s5xrmet",
  "core10qtgwuea5kfmcyuvtpygqzgfz5fuv5qny6xsksfglhgyta2jc38srx4hav",
  "core1yp38kfyr2wmccyqryqggpmpmq09ur9wy48ksqw6x824n4la83jrssjkscn",
  "core1hye3asjulz88s0fxr6g2set73qjr5lczn5pm50x7z7k6j4lny6cq7asvk7",
  // Individual excluded accounts
  "core13xmyzhvl02xpz0pu8v9mqalsvpyy7wvs9q5f90",
  "core14g6wpzdx8g9txvxxu3fl7fplal9y5ztx34ac5p",
  "core1zn2ns3ls68jlsv5dgkuz0rxsxt5fhk7n9cfl23",
  "core1p4gsfkmqm0uxua65phteqwnmu39fwjvtspfkcj",
  "core1rddqzjzy4f5frxkhds3sux0m03encqtla3ayu9",
  "core1qe7xz56v5sh4mr0vfq8qycnvjudgrslmjt0n3m",
  "core17epxygqaytz5l63f0au04058kt4w72w6pkh0as",
];

export const PSE_CONFIG: PSEConfig = {
  totalEmission: 100_000_000_000, // 100 billion TX total
  durationMonths: 84,
  monthlyEmission: 476_190_476, // community staker portion (~476.19M TX/month)
  communityRatio: 0.4, // 40% goes to community stakers
  inflationRate: 0.000972, // ~0.097% current on-chain inflation (adjusting toward 3.5% target per Prop #30)
};

// Total monthly PSE emission (before allocation split)
const TOTAL_MONTHLY_PSE = 1_190_476_190; // 100B / 84

// PSE allocation breakdown.
//
// Aligned with the on-chain `clearing_account_mappings` from
// /tx/pse/v1/params after the v7.0.0 mainnet upgrade. Each row maps
// to a named clearing account on chain. The previous "2% unaccounted
// may be rounding or reserve" note is gone now that the chain
// confirmed the missing slice belongs to pse_team.
//
//   community           stakers securing the chain (no clearing_account,
//                       distributed by per-address PSE score)
//   foundation          pse_foundation (10 addresses)
//   foundingPartners    pse_alliance (4 addresses)
//   vcsInvestors        pse_investors (1 address)
//   partnershipsGrowth  pse_partnership (1 address)
//   team                pse_team (1 address) — added in v7.0.0
//
// All shares add to 1.00.
export const PSE_ALLOCATION = {
  community: 0.40,           // 40% — stakers securing the chain
  foundation: 0.30,          // 30% — treasury & operations
  foundingPartners: 0.20,    // 20% — pse_alliance
  vcsInvestors: 0.05,        // 5%  — pse_investors
  partnershipsGrowth: 0.03,  // 3%  — pse_partnership
  team: 0.02,                // 2%  — pse_team (new in v7.0.0)
};

/**
 * Estimate THEORETICAL MAXIMUM PSE reward for a full distribution period.
 *
 * IMPORTANT: This returns the best case scenario where the user stakes for
 * the ENTIRE distribution cycle (all 30 days). Since PSE uses score = stake × duration,
 * someone who stakes mid-cycle will receive proportionally less.
 *
 * This estimate also assumes all existing stakers maintain constant stake amounts
 * and that no new stakers join. In practice, real rewards vary based on:
 *   1. When in the cycle the user started staking
 *   2. Changes in total bonded tokens during the cycle
 *   3. Other stakers' duration-weighted scores
 *
 * Subtracts excluded addresses' stake from denominator since PSE-excluded
 * addresses (foundation, modules, etc.) do NOT receive community PSE.
 *
 * Result = (stakedAmount / pseEligibleBonded) × 476,190,476 TX
 *
 * For real PSE data, use the on-chain score lookup or tx-pse.today.
 *
 * @param stakedAmount - User's staked TX
 * @param totalBondedTokens - Total bonded tokens on chain
 * @param excludedStake - Total stake held by PSE-excluded addresses (default: 0)
 */
export function estimatePSERewardFullPeriod(
  stakedAmount: number,
  totalBondedTokens: number,
  excludedStake: number = 0
): number {
  if (totalBondedTokens <= 0 || stakedAmount <= 0) return 0;
  const eligibleBonded = Math.max(totalBondedTokens - excludedStake, stakedAmount);
  return (stakedAmount / eligibleBonded) * PSE_CONFIG.monthlyEmission;
}


// The on-chain schedule as read on 6 Nov 2026: eight monthly payouts from
// 6 Apr 2026, a pause, then 76 monthly payouts from 6 Dec 2027 to 6 Mar 2034.
// Only used when the live schedule cannot be fetched.
const FALLBACK_SCHEDULE: number[] = (() => {
  const out: number[] = [];
  for (let i = 0; i < 8; i++) out.push(Date.UTC(2026, 3 + i, 6, 12) / 1000);
  for (let i = 0; i < 76; i++) out.push(Date.UTC(2027, 11 + i, 6, 12) / 1000);
  return out;
})();

const AVG_MONTH_DAYS = 365.25 / 12;

/** A next-payout estimate spread over the real cycle, as TX per average month.
 * Equal to the payout itself in a normal one-month cycle; during the 395 day
 * pause a payout covers about 13 months, so quoting it as monthly would
 * overstate the monthly rate 13 times. */
export function psePerMonth(nextPayoutTX: number, cycleDays: number): number {
  return (nextPayoutTX * AVG_MONTH_DAYS) / Math.max(cycleDays, AVG_MONTH_DAYS);
}

/** "6 Dec 2027" */
export function pseDateLabel(d: Date): string {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

// Cached on-chain distribution schedule (fetched once, reused)
let cachedSchedule: number[] | null = null;
let scheduleFetchPromise: Promise<number[]> | null = null;

/**
 * Fetch the real PSE distribution schedule from on-chain data via Hasura.
 * Returns array of unix timestamps (seconds) for all 84 distributions.
 */
export async function fetchPSESchedule(): Promise<number[]> {
  if (cachedSchedule) return cachedSchedule;
  if (scheduleFetchPromise) return scheduleFetchPromise;

  scheduleFetchPromise = (async () => {
    try {
      let timestamps: number[];
      if (typeof window !== "undefined") {
        // In the browser, ask our own server. A visitor's network may not
        // reach the indexer (seen 2026-11-25), and the request had no
        // timeout, so the countdown never appeared for them.
        const res = await fetch("/api/pse-schedule", { signal: AbortSignal.timeout(8_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        timestamps = ((await res.json())?.schedule ?? []) as number[];
      } else {
        const res = await fetch(HASURA_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `{ action_pse_scheduled_distributions { scheduled_distributions { timestamp } } }`,
          }),
          signal: AbortSignal.timeout(8_000),
        });
        const data = await res.json();
        const distributions = data?.data?.action_pse_scheduled_distributions?.scheduled_distributions ?? [];
        timestamps = distributions.map((d: { timestamp: number }) => d.timestamp).sort((a: number, b: number) => a - b);
      }
      if (timestamps.length > 0) cachedSchedule = timestamps;
      // A failed read is not remembered, so the next caller tries again.
      else scheduleFetchPromise = null;
      return timestamps;
    } catch {
      scheduleFetchPromise = null;
      return [];
    }
  })();

  return scheduleFetchPromise;
}

// ═══════════════════════════════════════════════════════════
// ON-CHAIN DATA SOURCES — No hardcoding, no mock data
// ═══════════════════════════════════════════════════════════

/**
 * Fetch PSE excluded addresses directly from on-chain params.
 * Source: tx/pse/v1/params (public LCD nodes, in order)
 * These addresses do NOT receive community PSE rewards.
 */
let cachedExcludedAddresses: string[] | null = null;
let excludedFetchPromise: Promise<string[]> | null = null;

export async function fetchOnChainExcludedAddresses(): Promise<string[]> {
  if (cachedExcludedAddresses) return cachedExcludedAddresses;
  if (excludedFetchPromise) return excludedFetchPromise;

  excludedFetchPromise = (async () => {
    // Three public hosts: an outage once took two of them offline together.
    // All three serve the tx/pse module. coreum.dev goes last because it has
    // served state far behind tip while answering 200.
    const endpoints = [
      "https://rest-coreum.ecostake.com/tx/pse/v1/params",
      "https://coreum-rest.publicnode.com/tx/pse/v1/params",
      "https://full-node.mainnet-1.coreum.dev:1317/tx/pse/v1/params",
    ];
    for (const url of endpoints) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        const data = await res.json();
        const addresses = data?.params?.excluded_addresses;
        if (Array.isArray(addresses) && addresses.length > 0) {
          cachedExcludedAddresses = addresses;
          return addresses;
        }
      } catch { /* try next endpoint */ }
    }
    // Final fallback: hardcoded list (last synced 2026-04-06)
    return PSE_EXCLUDED_ADDRESSES;
  })();

  return excludedFetchPromise;
}

/**
 * Fetch the on-chain PSE score for a specific address.
 * Source: tx/pse/v1/score/{address} (real-time, direct from chain state)
 * Returns the raw score string (stake_ucore × duration_seconds).
 */
export async function fetchOnChainPSEScore(address: string): Promise<string | null> {
  const endpoints = [
    `https://rest-coreum.ecostake.com/tx/pse/v1/score/${address}`,
    `https://coreum-rest.publicnode.com/tx/pse/v1/score/${address}`,
    `https://full-node.mainnet-1.coreum.dev:1317/tx/pse/v1/score/${address}`,
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = await res.json();
      if (data?.score && !data.code && !data.error) {
        return data.score;
      }
    } catch { /* try next */ }
  }
  return null;
}

/**
 * Fetch the last completed PSE distribution's ground truth from Hasura.
 * Source: pse_distribution_allocation table (populated after indexer processes distribution)
 * Returns the real total_score from the settled distribution, plus allocation details.
 */
export interface PSEDistributionAllocation {
  cycleNumber: number;
  totalScore: string;
  totalDistributed: number; // TX
  clearingAccount: string;
  timestamp: number;
}

let cachedLastDistribution: PSEDistributionAllocation | null = null;

export async function fetchLastPSEDistribution(): Promise<PSEDistributionAllocation | null> {
  if (cachedLastDistribution) return cachedLastDistribution;

  // This query used to name three fields that do not exist on the table
  // (clearing_account, height, total_distributed), so Hasura rejected it and
  // the function returned null every single time. Nothing surfaced the error.
  //
  // Two layers depended on it and both were dead as a result: layer 2 never
  // had a settled total to reference, and detectCycleMismatch never had a real
  // last-distribution time, so it fell back to TGE and rejected the on-chain
  // score path for every wallet. Verified against the schema:
  //   allocation_type, clearing_account_address, total_amount, total_score,
  //   scheduled_at, start_at_height, end_at_height, distribution_id
  //
  // scheduled_at is a unix timestamp, so the distribution time comes straight
  // from this row and needs no block lookup.
  const nowUnix = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(HASURA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query Last($now: bigint!) {
          pse_distribution_allocation(
            where: {
              allocation_type: { _eq: "pse_community" }
              scheduled_at: { _lte: $now }
            }
            order_by: { scheduled_at: desc }
            limit: 1
          ) {
            total_score
            total_amount
            scheduled_at
            clearing_account_address
          }
        }`,
        variables: { now: nowUnix },
      }),
    });
    const data = await res.json();
    const alloc = data?.data?.pse_distribution_allocation?.[0];
    if (alloc?.total_score) {
      cachedLastDistribution = {
        cycleNumber: 1, // Hasura does not carry a cycle number; derived elsewhere
        totalScore: alloc.total_score,
        totalDistributed: Number(alloc.total_amount || 0) / 1_000_000,
        clearingAccount: alloc.clearing_account_address ?? "pse_community",
        timestamp: Number(alloc.scheduled_at || 0),
      };
      return cachedLastDistribution;
    }
  } catch { /* hasura unavailable */ }
  return null;
}

/**
 * Fetch the actual PSE reward received by a specific address in the last distribution.
 * Source: pse_transfer table via Hasura (ground truth, not an estimate)
 * This shows what the address ACTUALLY received, not what we estimate.
 */
export async function fetchActualPSEReward(address: string): Promise<{
  amount: number;
  cycleNumber: number;
} | null> {
  try {
    const res = await fetch(HASURA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `{
          pse_transfer(
            where: { address: { _eq: "${address}" } }
            order_by: { height: desc }
            limit: 1
          ) {
            amount
            height
          }
        }`,
      }),
    });
    const data = await res.json();
    const transfer = data?.data?.pse_transfer?.[0];
    if (transfer?.amount) {
      return {
        amount: parseInt(transfer.amount) / 1_000_000,
        cycleNumber: 1,
      };
    }
  } catch { /* hasura unavailable */ }
  return null;
}

/**
 * Fetch PSE clearing account balances from on-chain.
 * Returns the community balance remaining for distribution.
 */
export async function fetchPSEClearingBalances(): Promise<{ communityBalance: number } | null> {
  const endpoints = [
    "https://rest-coreum.ecostake.com/tx/pse/v1/clearing_account_balances",
    "https://coreum-rest.publicnode.com/tx/pse/v1/clearing_account_balances",
    "https://full-node.mainnet-1.coreum.dev:1317/tx/pse/v1/clearing_account_balances",
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = await res.json();
      const balances = data?.balances || [];
      const community = balances.find((b: any) => b.clearing_account === "pse_community");
      if (community?.balance) {
        return {
          communityBalance: Number(BigInt(community.balance) / BigInt(1_000_000)),
        };
      }
    } catch { /* try next */ }
  }
  return null;
}

/**
 * Categorize an excluded address by inspecting its bech32 length and known role.
 * Bech32 addresses on Cosmos: 39-45 chars = regular account, 59-65 chars = contract/module.
 */
export type ExcludedCategory = "module" | "foundation" | "other";

/**
 * Foundation staking pool addresses, excluded from PSE by governance proposal #40.
 * https://www.mintscan.io/coreum/proposals/40
 */
export const FOUNDATION_STAKING_ADDRESSES: ReadonlySet<string> = new Set([
  "core1dsna449t2vzcdkla86p9n9jsxkfdvffufhsl5rnal2rfmwfpay0szdueja",
  "core1vwgu52h7nseth5utu8m0ufzllrgan5zyxfzzcmxaae93yh3cxy0s5xrmet",
  "core10qtgwuea5kfmcyuvtpygqzgfz5fuv5qny6xsksfglhgyta2jc38srx4hav",
  "core1yp38kfyr2wmccyqryqggpmpmq09ur9wy48ksqw6x824n4la83jrssjkscn",
  "core1hye3asjulz88s0fxr6g2set73qjr5lczn5pm50x7z7k6j4lny6cq7asvk7",
]);

export function categorizeExcludedAddress(address: string): ExcludedCategory {
  // PSE module account has a known address
  if (address === "core17hp75352ankzff4wfctexqsld8ukzh03p6nm8t") return "module";
  // Foundation staking pool (governance prop #40)
  if (FOUNDATION_STAKING_ADDRESSES.has(address)) return "foundation";
  return "other";
}

/** Fetch delegated stake (in TX) for a single address. Returns 0 on failure. */
export async function fetchAddressStake(address: string): Promise<number> {
  const endpoints = [
    `https://rest-coreum.ecostake.com/cosmos/staking/v1beta1/delegations/${address}?pagination.limit=200`,
    `https://coreum-rest.publicnode.com/cosmos/staking/v1beta1/delegations/${address}?pagination.limit=200`,
    `https://full-node.mainnet-1.coreum.dev:1317/cosmos/staking/v1beta1/delegations/${address}?pagination.limit=200`,
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = await res.json();
      const dels = data?.delegation_responses || [];
      let total = 0;
      for (const d of dels) {
        total += parseInt(d.balance?.amount || "0") / 1_000_000;
      }
      return total;
    } catch { /* try next */ }
  }
  return 0;
}

/** TGE timestamp (2026-03-06T00:00:00Z) — genesis event, immutable fact */
export const TGE_TIMESTAMP = 1772755200;

/**
 * Detect if PSE scores have reset after a distribution (cycle mismatch).
 * After each distribution, all scores reset to zero and start accumulating again.
 * Detection: derive implied staking duration from score.
 *   score = stake(ucore) × duration(seconds)
 *   implied_duration = score / stake_ucore
 *   If implied_duration << time_since_last_distribution, scores are from a new cycle.
 *
 * @param userScore - Raw on-chain score string
 * @param userStake - User's stake in TX (not ucore)
 * @param lastDistributionTimestamp - Unix timestamp of last distribution (0 = use TGE)
 */
export function detectCycleMismatch(
  userScore: string,
  userStake: number,
  lastDistributionTimestamp: number = 0,
): boolean {
  if (userStake <= 0) return false;
  const stakeUcore = BigInt(Math.round(userStake)) * BigInt(1_000_000);
  if (stakeUcore === BigInt(0)) return false;
  const impliedDuration = Number(BigInt(userScore) / stakeUcore); // seconds
  const referenceTimestamp = lastDistributionTimestamp > 0 ? lastDistributionTimestamp : TGE_TIMESTAMP;
  const timeSinceReference = Math.floor(Date.now() / 1000) - referenceTimestamp;
  // If implied duration is less than 50% of time since reference, scores have reset
  return impliedDuration < timeSinceReference * 0.5;
}

/**
 * LAYERED PSE ESTIMATION — Priority-based, all from on-chain sources.
 *
 * Layer 1: Real on-chain score + real network total (most accurate during cycle)
 * Layer 2: Last cycle's settled total_score from Hasura (ground truth after distribution)
 * Layer 3: Cached enumeration network score (updated every 6h by GitHub Action)
 * Layer 4: Stake ratio fallback (least accurate, used when no scores available)
 *
 * All layers use the SAME formula: PSEᵢ = (Sᵢ × Tᵢ) / Σ(S × T) × D
 * The difference is where Σ(S × T) comes from.
 */
export function layeredPSEEstimate(params: {
  userStake: number;
  userScore: string | null;             // Layer 1: real-time on-chain score
  networkTotalScore: string | null;     // Layer 1/3: real network total (enumerated)
  lastDistTotalScore: string | null;    // Layer 2: settled total from Hasura
  bondedTokens: number;                 // Layer 4: fallback
  excludedStake: number;                // Layer 4: excluded from denominator
  lastDistributionTimestamp?: number;   // For cycle mismatch detection
}): { estimate: number; source: string; sharePct: number } {
  const {
    userStake,
    userScore,
    networkTotalScore,
    lastDistTotalScore,
    bondedTokens,
    excludedStake,
    lastDistributionTimestamp = 0,
  } = params;

  if (userStake <= 0) return { estimate: 0, source: "none", sharePct: 0 };

  const monthlyPool = PSE_CONFIG.monthlyEmission; // 476,190,476 TX

  // Layer 1: Real on-chain score + network total (same cycle, no mismatch)
  if (userScore && networkTotalScore) {
    const mismatch = detectCycleMismatch(userScore, userStake, lastDistributionTimestamp);
    if (!mismatch) {
      const uScore = BigInt(userScore);
      const tScore = BigInt(networkTotalScore);
      if (tScore > BigInt(0)) {
        const PRECISION = BigInt(1_000_000_000_000);
        const share = Number((uScore * PRECISION) / tScore) / Number(PRECISION);
        return { estimate: share * monthlyPool, source: "onchain_score", sharePct: share * 100 };
      }
    }
  }

  // Layer 2: User has a real score but network total is stale (use last distribution's total as reference)
  // This helps right after a distribution when enumeration cache hasn't updated yet
  if (userScore && lastDistTotalScore) {
    const uScore = BigInt(userScore);
    const tScore = BigInt(lastDistTotalScore);
    if (tScore > BigInt(0)) {
      // Note: this is a rough estimate since last cycle's total != current cycle's eventual total
      // But it's better than stake ratio since it uses real score magnitude
      const PRECISION = BigInt(1_000_000_000_000);
      const share = Number((uScore * PRECISION) / tScore) / Number(PRECISION);
      return { estimate: share * monthlyPool, source: "last_dist_reference", sharePct: share * 100 };
    }
  }

  // Layer 3: No user score available but we have network data — use stake proportion
  // This is the hypothetical "if you stake for the full period" estimate
  const eligibleBonded = Math.max(bondedTokens - excludedStake, userStake);
  if (eligibleBonded > 0) {
    const share = userStake / eligibleBonded;
    return { estimate: share * monthlyPool, source: "stake_ratio", sharePct: share * 100 };
  }

  return { estimate: 0, source: "none", sharePct: 0 };
}

/**
 * Get PSE distribution info using on-chain schedule when available,
 * falling back to calculated dates.
 *
 * Key concepts:
 *   currentCycle: which cycle we are currently accumulating scores in (1-indexed)
 *   completedCycles: how many distributions have already happened
 *   distributionNumber: alias for currentCycle (the next distribution will close this cycle)
 *
 * Timeline example:
 *   TGE (Mar 6) → accumulating Cycle 1 → Distribution #1 (Apr 6) → accumulating Cycle 2 → ...
 */
export function getPSEDistributionInfo(onChainSchedule?: number[]) {
  const TGE_DATE = new Date("2026-03-06T00:00:00Z");
  const now = new Date();
  const nowUnix = Math.floor(now.getTime() / 1000);

  let nextDistribution: Date;
  let currentCycle: number;
  let completedCycles: number;

  if (onChainSchedule && onChainSchedule.length > 0) {
    // Use real on-chain schedule timestamps
    const nextTs = onChainSchedule.find(ts => ts > nowUnix);

    if (nextTs) {
      const nextIdx = onChainSchedule.indexOf(nextTs);
      nextDistribution = new Date(nextTs * 1000);
      // The schedule may not include past distributions (they get removed after execution).
      // Total distributions = 84. If schedule has N entries and next is at index nextIdx,
      // then completed = 84 - N + nextIdx (past distributions not in schedule + past ones still in schedule).
      // Example: schedule has 83 entries (Apr 6 done, removed), nextIdx=0 → completed = 84-83+0 = 1
      const pastDistributionsRemoved = 84 - onChainSchedule.length;
      completedCycles = pastDistributionsRemoved + nextIdx;
      currentCycle = completedCycles + 1;
    } else {
      // All distributions are in the past — PSE program complete
      nextDistribution = new Date(onChainSchedule[onChainSchedule.length - 1] * 1000);
      completedCycles = 84;
      currentCycle = 84;
    }
  } else {
    // Fallback when the schedule cannot be read: the on-chain schedule as of
    // 6 Nov 2026 (v8, proposals 46/47), never "the 6th of next month", which
    // would announce payouts during the pause.
    const fallback = FALLBACK_SCHEDULE;
    const nextTs = fallback.find((ts) => ts > nowUnix);
    nextDistribution = new Date((nextTs ?? fallback[fallback.length - 1]) * 1000);
    completedCycles = nextTs ? fallback.indexOf(nextTs) : 84;
    currentCycle = Math.min(completedCycles + 1, 84);
  }

  // The payout before the next one, so cycle length, progress and per-second
  // rates follow the real gap. Months are not a fixed length any more: the gap
  // from 6 Nov 2026 to 6 Dec 2027 is 395 days.
  const sched = onChainSchedule && onChainSchedule.length > 0 ? onChainSchedule : FALLBACK_SCHEDULE;
  const nextSec = Math.floor(nextDistribution.getTime() / 1000);
  const prevTs = [...sched].reverse().find((ts) => ts < nextSec) ?? null;
  const prevDistribution = prevTs ? new Date(prevTs * 1000) : TGE_DATE;
  const cycleMs = Math.max(1, nextDistribution.getTime() - prevDistribution.getTime());
  const cycleDays = Math.round(cycleMs / 86_400_000);
  // A gap longer than a normal month means payouts are paused.
  const paused = cycleDays > 40;

  const progressPercent = Math.round((completedCycles / 84) * 100);
  const endDate = new Date(TGE_DATE);
  endDate.setMonth(endDate.getMonth() + 84);

  return {
    tgeDate: TGE_DATE,
    nextDistribution,
    prevDistribution,
    cycleMs,
    cycleDays,
    paused,
    currentCycle,
    completedCycles,
    distributionNumber: currentCycle, // backward compat alias
    totalDistributions: 84,
    progressPercent,
    endDate,
    communityPerDistribution: PSE_CONFIG.monthlyEmission,
    totalPerDistribution: TOTAL_MONTHLY_PSE,
  };
}
