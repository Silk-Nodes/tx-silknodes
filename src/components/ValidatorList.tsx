"use client";

// Phase 2: app served from its own origin; no /tx-silknodes/ prefix.
const BASE_PATH = "";

import { realAnnualIssuance } from "@/lib/chain-economics";
import { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { getPSEDistributionInfo } from "@/lib/pse-calculator";
import Tooltip from "@/components/Tooltip";
import { PRIMARY_LCD, fetchWithTimeout } from "@/lib/chain-config";
import { fetchValidatorSet } from "@/lib/api";
import LoadingHints from "@/components/LoadingHints";
import type { ValidatorSetEntry } from "@/lib/types";
import { useValidatorFlows } from "@/hooks/useValidatorFlows";

// Read from the schedule (live-fetched elsewhere; the built-in copy matches
// the chain), so the label flips back on its own when payouts resume.
const PSE_INFO = getPSEDistributionInfo();

type ValidatorEntry = ValidatorSetEntry;

interface ChainEconomics {
  annualProvisions: number;
  communityTax: number;
  totalBonded: number;
  inflation: number;
  txPrice: number;
}

type SortField = "moniker" | "tokens" | "commission" | "monthlyIncome" | "delegatorApr" | "netFlow";

// Rolling window for the stake-flow column. One constant so the header
// label, tooltip copy, and API request can't drift apart.
const FLOW_WINDOW_DAYS = 30;

// Signed, abbreviated TX amount for the flow column ("+8.6M", "-105.0M").
function fmtFlow(num: number): string {
  const sign = num > 0 ? "+" : num < 0 ? "-" : "";
  const abs = Math.abs(num);
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toFixed(0)}`;
}
type SortDir = "asc" | "desc";

// The Silk Nodes spotlight strip is dark in both themes, so its labels take a
// fixed white rather than a theme token. opacity 0.4 put them at 3.79:1 on the
// strip background (#0F1B07); 0.72 alpha measures 9.5:1. Opacity also compounds
// with any ancestor, which is how they got that low without anyone picking it.
const STRIP_LABEL = "rgba(255,255,255,0.72)";

const LCD = PRIMARY_LCD;
const SILK_OPERATOR = "corevaloper1kepnaw38rymdvq5sstnnytdqqkpd0xxwc5eqjk";

// Optional canonical-source props. When provided, the component
// reuses the same stakingData / tokenData that the rest of the app
// renders, instead of running its own parallel fetches. This keeps
// APR / total bonded numbers in lockstep with Overview, Analytics,
// PSE, and Silk Nodes pages.
//
// stakingData fields used:
//   bondedTokens, communityTax, annualProvisions, inflationRaw
// tokenData fields used:
//   price
//
// If either prop is omitted (e.g. the component is rendered on a
// route where the parent didn't load them), the existing fallback
// fetches still run so the table never breaks. Omitted means undefined:
// null is "the parent is still loading it", and waits.
//
// validatorSet works the same way. The app shell passes the rows from
// /api/chain-snapshot; only a caller that omits it makes the table read
// the chain itself.
export default function ValidatorList({
  wallet,
  setActiveTab,
  setShowWalletModal,
  stakingData,
  tokenData,
  validatorSet,
}: {
  wallet?: any;
  setActiveTab?: (tab: string) => void;
  setShowWalletModal?: (show: boolean) => void;
  stakingData?: { bondedTokens: number; communityTax: number; annualProvisions: number; inflationRaw: number } | null;
  tokenData?: { price: number } | null;
  validatorSet?: ValidatorEntry[] | null;
}) {
  const [ownValidators, setOwnValidators] = useState<ValidatorEntry[] | null>(null);
  const [ownEconomics, setOwnEconomics] = useState<ChainEconomics | null>(null);
  const validators = validatorSet !== undefined ? validatorSet ?? [] : ownValidators ?? [];
  const loading = validatorSet !== undefined ? validatorSet === null : ownValidators === null;
  // Canonical source path: the parent's stakingData + tokenData, so this
  // table shows the SAME APR and bonded total as the rest of the app.
  const economics = useMemo<ChainEconomics | null>(() => {
    if (stakingData && tokenData) {
      return {
        annualProvisions: stakingData.annualProvisions,
        communityTax: stakingData.communityTax,
        totalBonded: stakingData.bondedTokens,
        inflation: stakingData.inflationRaw,
        txPrice: tokenData.price ?? 0,
      };
    }
    return ownEconomics;
  }, [stakingData, tokenData, ownEconomics]);
  const [sortField, setSortField] = useState<SortField>("tokens");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  // 30-day stake flow per validator, loaded independently of the validator
  // set so the table paints immediately and the Flow column fills in after.
  const { flows, loaded: flowsLoaded } = useValidatorFlows(FLOW_WINDOW_DAYS);
  const [search, setSearch] = useState("");
  const [commissionFilter, setCommissionFilter] = useState<string>("all");

  // Only for callers that pass nothing. The old version re-ran on every
  // stakingData/tokenData change, which re-read the whole validator set
  // twice on load and again on every 60s refresh.
  useEffect(() => {
    if (validatorSet !== undefined) return;
    fetchValidatorSet()
      .then(setOwnValidators)
      .catch((err) => { console.error("Failed to fetch validators:", err); setOwnValidators([]); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (stakingData !== undefined || tokenData !== undefined) return;
    (async () => {
      const [provRes, distRes, poolRes, priceRes, inflRes] = await Promise.allSettled([
        fetchWithTimeout(`${LCD}/cosmos/mint/v1beta1/annual_provisions`),
        fetchWithTimeout(`${LCD}/cosmos/distribution/v1beta1/params`),
        fetchWithTimeout(`${LCD}/cosmos/staking/v1beta1/pool`),
        // The site's own price (exchange tickers), not CoinGecko from
        // each visitor's browser, which is rate limited per IP.
        fetchWithTimeout("/api/coin"),
        fetchWithTimeout(`${LCD}/cosmos/mint/v1beta1/inflation`),
      ]);
      const json = async (r: PromiseSettledResult<Response>) => (r.status === "fulfilled" ? r.value.json() : {});
      const [prov, dist, pool, price, infl] = await Promise.all([provRes, distRes, poolRes, priceRes, inflRes].map(json));
      // Correct for the misconfigured blocks_per_year, same as the
      // canonical path in lib/api.ts. Without this the fallback shows an
      // APR ~2.7 points lower than the rest of the site.
      const annualProvisions = await realAnnualIssuance(parseFloat(prov.annual_provisions || "0") / 1e6);
      setOwnEconomics({
        annualProvisions,
        communityTax: parseFloat(dist.params?.community_tax || "0.05"),
        totalBonded: parseInt(pool.pool?.bonded_tokens || "0") / 1e6,
        inflation: parseFloat(infl.inflation || "0"),
        txPrice: price?.data?.market_data?.current_price?.usd || 0,
      });
    })().catch((err) => console.error("Failed to fetch chain economics:", err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const validatorsWithIncome = useMemo(() => {
    // netFlow rides along on each row so the generic `a[sortField]` sort
    // below handles the Stake Flow column with no special-casing.
    const withFlow = (v: ValidatorEntry) => flows[v.operatorAddress]?.net ?? 0;

    if (!economics) return validators.map((v) => ({ ...v, monthlyIncome: 0, delegatorApr: 0, votingPowerPct: 0, monthlyIncomeUsd: 0, netFlow: withFlow(v) }));

    const { annualProvisions, communityTax, totalBonded, txPrice } = economics;
    const totalRewardsAnnual = annualProvisions * (1 - communityTax);

    return validators.map((v) => {
      const votingPowerShare = totalBonded > 0 ? v.tokens / totalBonded : 0;
      const validatorAnnualRewards = totalRewardsAnnual * votingPowerShare;
      const commissionIncome = validatorAnnualRewards * v.commission;
      const monthlyIncome = commissionIncome / 12;
      const delegatorRewards = validatorAnnualRewards * (1 - v.commission);
      const delegatorApr = v.tokens > 0 ? (delegatorRewards / v.tokens) * 100 : 0;

      return {
        ...v,
        monthlyIncome,
        monthlyIncomeUsd: monthlyIncome * txPrice,
        delegatorApr,
        votingPowerPct: votingPowerShare * 100,
        netFlow: withFlow(v),
      };
    });
  }, [validators, economics, flows]);

  /**
   * Cumulative share of bonded stake, by voting-power rank.
   *
   * Deliberately computed from the power-descending order, not from whatever
   * the table is currently sorted or filtered by. A running total down a
   * commission-sorted list would add up to a number that means nothing. This
   * way the column always answers the same question: how much of the network
   * do this validator and everyone larger than it control.
   */
  const cumulativeByAddress = useMemo(() => {
    const byPower = [...validatorsWithIncome].sort((a, b) => b.tokens - a.tokens);
    const out = new Map<string, { pct: number; rank: number }>();
    let running = 0;
    byPower.forEach((v, i) => {
      running += v.votingPowerPct;
      out.set(v.operatorAddress, { pct: running, rank: i + 1 });
    });
    return out;
  }, [validatorsWithIncome]);

  /**
   * Nakamoto coefficient: how many validators it takes to reach 33.4% of
   * bonded stake, the point where a colluding group can halt the chain.
   */
  const nakamoto = useMemo(() => {
    for (const [, c] of cumulativeByAddress) {
      if (c.pct > 33.33) return c.rank;
    }
    return 0;
  }, [cumulativeByAddress]);

  // Find Silk node data
  const silkNode = validatorsWithIncome.find((v) => v.operatorAddress === SILK_OPERATOR);
  const maxTokens = validatorsWithIncome.length > 0 ? Math.max(...validatorsWithIncome.map((v) => v.tokens)) : 1;

  // Network stats
  const avgCommission = validatorsWithIncome.length > 0
    ? validatorsWithIncome.reduce((s, v) => s + v.commission, 0) / validatorsWithIncome.length
    : 0;

  const sortedValidators = useMemo(() => {
    let filtered = validatorsWithIncome;
    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter((v) => v.moniker.toLowerCase().includes(q));
    }
    if (commissionFilter === "low") filtered = filtered.filter((v) => v.commission <= 0.05);
    else if (commissionFilter === "mid") filtered = filtered.filter((v) => v.commission > 0.05 && v.commission <= 0.10);
    else if (commissionFilter === "high") filtered = filtered.filter((v) => v.commission > 0.10);

    return [...filtered].sort((a, b) => {
      const aVal = a[sortField] ?? 0;
      const bVal = b[sortField] ?? 0;
      if (typeof aVal === "string" && typeof bVal === "string") return sortDir === "asc" ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
      return sortDir === "asc" ? (aVal as number) - (bVal as number) : (bVal as number) - (aVal as number);
    });
  }, [validatorsWithIncome, sortField, sortDir, search, commissionFilter]);

  const handleSort = (field: SortField) => {
    if (sortField === field) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else { setSortField(field); setSortDir("desc"); }
  };

  const fmt = (n: number): string => {
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return n.toFixed(0);
  };

  const fmtUsd = (n: number): string => n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : `$${n.toFixed(0)}`;
  const sortIcon = (field: SortField) => sortField !== field ? "" : sortDir === "asc" ? " ▲" : " ▼";

  return (
    <div style={{ position: "relative", minHeight: loading ? 500 : undefined }}>
      <LoadingHints page="validators" ready={!loading} />
      {/* Blurred overlay while loading */}
      {loading && (
        <>
          <div style={{
            position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 10, backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)",
            background: "rgba(237,233,224,0.4)",
            borderRadius: 12,
          }} />
          <div style={{
            position: "absolute", top: "50%", left: "50%",
            transform: "translate(-50%, -50%)", zIndex: 11,
            textAlign: "center",
          }}>
            <div style={{
              width: 40, height: 40, border: "3px solid rgba(177,252,3,0.2)",
              borderTop: "3px solid var(--tx-neon)", borderRadius: "50%",
              animation: "spin 1s linear infinite",
              margin: "0 auto 14px",
            }} />
            <div style={{
              fontSize: "1.1rem", fontWeight: 700, color: "var(--text-dark)",
              letterSpacing: "0.08em",
            }}>
              Loading validator set...
            </div>
            <div style={{ fontSize: "0.68rem", color: "var(--text-light)", marginTop: 6 }}>
              Fetching {">"}100 active validators from TX mainnet
            </div>
          </div>
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </>
      )}
      {/* Hero Stats Row */}
      <div className="responsive-grid-4" style={{ gap: 12, marginBottom: 16 }}>
        <div style={{
          padding: "14px 16px", borderRadius: 12,
          background: "var(--glass-bg)", border: "1px solid rgba(0,0,0,0.04)",
        }}>
          <div style={{ fontSize: "0.6rem", color: "var(--text-light)", textTransform: "uppercase", letterSpacing: "0.04em" }}>Active Validators</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--text-dark)", marginTop: 4 }}>
            {validators.length}
          </div>
        </div>
        <div style={{
          padding: "14px 16px", borderRadius: 12,
          background: "var(--glass-bg)", border: "1px solid rgba(0,0,0,0.04)",
        }}>
          <div style={{ fontSize: "0.6rem", color: "var(--text-light)", textTransform: "uppercase", letterSpacing: "0.04em" }}>Total Bonded</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--text-dark)", marginTop: 4 }}>
            {fmt(economics?.totalBonded || 0)}
          </div>
          <div style={{ fontSize: "0.55rem", color: "var(--text-light)", marginTop: 2 }}>
            {economics?.txPrice ? `~${fmtUsd((economics.totalBonded || 0) * economics.txPrice)}` : ""}
          </div>
        </div>
        <div style={{
          padding: "14px 16px", borderRadius: 12,
          background: "var(--glass-bg)", border: "1px solid rgba(0,0,0,0.04)",
        }}>
          <div style={{ fontSize: "0.6rem", color: "var(--text-light)", textTransform: "uppercase", letterSpacing: "0.04em" }}>Avg Commission</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--text-dark)", marginTop: 4 }}>
            {(avgCommission * 100).toFixed(1)}%
          </div>
        </div>
        <div style={{
          padding: "14px 16px", borderRadius: 12,
          background: "var(--glass-bg)", border: "1px solid rgba(0,0,0,0.04)",
        }}>
          <div style={{ fontSize: "0.6rem", color: "var(--text-light)", textTransform: "uppercase", letterSpacing: "0.04em" }}>Base APR</div>
          <div style={{ fontSize: "1.8rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--text-accent)", marginTop: 4 }}>
            {economics && economics.totalBonded > 0 ? ((economics.annualProvisions * (1 - economics.communityTax) / economics.totalBonded) * 100).toFixed(2) : "..."}%
          </div>
          <Tooltip text="Network base APR before validator commission. PSE rewards are added on top." position="bottom" />
        </div>
      </div>

      {/* Silk Nodes Spotlight */}
      {silkNode && (
        <div style={{
          marginBottom: 16, padding: "16px 20px", borderRadius: 12,
          background: "var(--tx-dark-green)", color: "#fff",
          display: "flex", alignItems: "center", justifyContent: "space-between",
          flexWrap: "wrap", gap: 12,
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <img
              src={`${BASE_PATH}/silk-nodes-logo.png`}
              alt="Silk Nodes validator logo"
              style={{
                width: 42, height: 42, borderRadius: 10,
                objectFit: "contain", filter: "invert(1)",
              }}
            />
            <div>
              <div style={{ fontWeight: 700, fontSize: "1rem" }}>
                Silk Nodes
                <span style={{
                  marginLeft: 8, padding: "2px 8px", borderRadius: 10,
                  background: "rgba(177,252,3,0.15)", color: "var(--tx-neon)",
                  fontSize: "0.55rem", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.03em",
                }}>Recommended</span>
              </div>
              <div style={{ fontSize: "0.65rem", opacity: 0.5, marginTop: 2 }}>
                Professional validator · Infrastructure provider
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 16, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: "0.55rem", color: STRIP_LABEL }}>Commission</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--tx-neon)" }}>
                {(silkNode.commission * 100).toFixed(1)}%
              </div>
            </div>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: "0.55rem", color: STRIP_LABEL }}>Delegator APR</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--tx-neon-light)" }}>
                {silkNode.delegatorApr.toFixed(2)}%
              </div>
            </div>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: "0.55rem", color: STRIP_LABEL }}>Total Delegated</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700, fontFamily: "var(--font-mono)", color: "var(--tx-neon-light)" }}>
                {fmt(silkNode.tokens)} TX
              </div>
            </div>
            <button
              onClick={() => {
                if (wallet?.connected && setActiveTab) {
                  setActiveTab("portfolio");
                } else if (setShowWalletModal) {
                  setShowWalletModal(true);
                }
              }}
              style={{
                padding: "8px 20px", borderRadius: 8, border: "none",
                background: "var(--tx-neon)", color: "var(--text-dark)",
                fontWeight: 700, fontSize: "0.75rem", cursor: "pointer",
              }}
            >
              {wallet?.connected ? "Stake with us" : "Connect Wallet to Stake"}
            </button>
          </div>
        </div>
      )}

      {/* Search + Filters */}
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <div className="field-input" style={{ flex: 1 }}>
          <span className="field-addon">Search</span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Validator name..."
          />
          <span className="field-addon">{sortedValidators.length}/{validators.length}</span>
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          {[
            { key: "all", label: "All" },
            { key: "low", label: "≤5%" },
            { key: "mid", label: "5-10%" },
            { key: "high", label: ">10%" },
          ].map((f) => (
            <button
              key={f.key}
              className={`filter-chip ${commissionFilter === f.key ? "active" : ""}`}
              onClick={() => setCommissionFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Table */}
      <div className="validator-table-wrap">
        <table className="validator-table">
          <thead>
            <tr>
              <th style={{ width: 36 }}>#</th>
              <th onClick={() => handleSort("moniker")} style={{ minWidth: 160 }}>Validator{sortIcon("moniker")}</th>
              <th onClick={() => handleSort("tokens")} style={{ minWidth: 200 }}>Voting Power{sortIcon("tokens")}</th>
              <th
                onClick={() => handleSort("tokens")}
                title="Share of bonded stake held by this validator and every larger one. Always ranked by voting power, whatever the table is sorted by."
                style={{ minWidth: 108 }}
              >
                Cumulative
              </th>
              <th onClick={() => handleSort("commission")}>Commission{sortIcon("commission")}</th>
              <th onClick={() => handleSort("delegatorApr")}>Your APR{sortIcon("delegatorApr")}</th>
              <th onClick={() => handleSort("monthlyIncome")}>Validator Income{sortIcon("monthlyIncome")}</th>
              <th onClick={() => handleSort("netFlow")}>{FLOW_WINDOW_DAYS}d Stake Flow{sortIcon("netFlow")}</th>
            </tr>
          </thead>
          <tbody>
            {sortedValidators.map((v, i) => {
              const globalIndex = i;
              const isSilk = v.operatorAddress === SILK_OPERATOR;
              const powerBarWidth = maxTokens > 0 ? (v.tokens / maxTokens) * 100 : 0;
              return (
                <tr key={v.operatorAddress} className={isSilk ? "silk-row" : ""}>
                  <td style={{ color: "var(--ink-muted)", textAlign: "center", fontSize: "0.75rem" }}>{globalIndex + 1}</td>
                  <td>
                    <div style={{ fontWeight: isSilk ? 700 : 500, fontSize: "0.85rem" }}>
                      <Link href={`/validators/${v.operatorAddress}`} className="link-plain">
                        {v.moniker}
                      </Link>
                      {isSilk && <span className="silk-badge">Our Node</span>}
                    </div>
                    {v.website && (
                      <div style={{ fontSize: "0.6rem", color: "var(--text-light)", marginTop: 1 }}>
                        {v.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                      </div>
                    )}
                  </td>
                  <td>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div style={{ fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 600, minWidth: 52 }}>
                        {fmt(v.tokens)}
                      </div>
                      <div style={{
                        flex: 1, height: 6, borderRadius: 3,
                        background: "rgba(0,0,0,0.04)",
                        overflow: "hidden",
                      }}>
                        <div style={{
                          height: "100%", borderRadius: 3,
                          width: `${powerBarWidth}%`,
                          background: isSilk
                            ? "var(--tx-neon)"
                            : powerBarWidth > 5
                            ? "var(--accent-olive)"
                            : "var(--tx-subtle)",
                          transition: "width 0.3s",
                        }} />
                      </div>
                    </div>
                    <div style={{ fontSize: "0.6rem", color: "var(--text-light)", fontFamily: "var(--font-mono)", marginTop: 2 }}>
                      {v.votingPowerPct.toFixed(2)}%
                    </div>
                  </td>
                  <td>
                    {(() => {
                      const c = cumulativeByAddress.get(v.operatorAddress);
                      if (!c) return null;
                      const atNakamoto = nakamoto > 0 && c.rank === nakamoto;
                      return (
                        <>
                          <div style={{
                            fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 600,
                            color: atNakamoto ? "var(--danger-text)" : "var(--text-dark)",
                          }}>
                            {c.pct.toFixed(2)}%
                          </div>
                          <div style={{
                            marginTop: 3, height: 4, borderRadius: 2,
                            background: "rgba(0,0,0,0.04)", overflow: "hidden",
                          }}>
                            <div style={{
                              height: "100%", borderRadius: 2, width: `${Math.min(c.pct, 100)}%`,
                              background: atNakamoto ? "var(--danger)" : "var(--tx-subtle)",
                            }} />
                          </div>
                          {atNakamoto && (
                            <div style={{ fontSize: "0.55rem", color: "var(--danger-text)", marginTop: 2 }}>
                              33% here
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </td>
                  <td>
                    <span style={{
                      fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 600,
                      padding: "2px 8px", borderRadius: 6,
                      background: v.commission <= 0.05
                        ? "rgba(177,252,3,0.1)"
                        : v.commission >= 0.1
                        ? "rgba(180,74,62,0.08)"
                        : "transparent",
                      color: v.commission <= 0.05
                        ? "var(--text-accent)"
                        : v.commission >= 0.1
                        ? "var(--danger-text)"
                        : "var(--text-dark)",
                    }}>
                      {(v.commission * 100).toFixed(1)}%
                    </span>
                  </td>
                  <td>
                    <div style={{
                      fontFamily: "var(--font-mono)", fontSize: "0.9rem", fontWeight: 700,
                      color: "var(--text-accent)",
                    }}>
                      {v.delegatorApr.toFixed(2)}%
                    </div>
                    <div style={{ fontSize: "0.55rem", color: "var(--text-light)", marginTop: 1 }}>{PSE_INFO.paused ? "PSE paused" : "+ PSE"}</div>
                  </td>
                  <td>
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: "0.82rem", fontWeight: 500 }}>
                      {fmt(v.monthlyIncome)} TX
                    </div>
                    <div style={{ fontSize: "0.6rem", color: "var(--text-accent)", marginTop: 1 }}>
                      ~{fmtUsd(v.monthlyIncomeUsd)}/mo
                    </div>
                  </td>
                  <td>
                    {(() => {
                      const f = flows[v.operatorAddress];
                      // After a successful load, no row means no staking events
                      // in the window: genuinely 0. Before one, it is unknown,
                      // so the cell stays empty instead of claiming 0.
                      if (!f) {
                        return flowsLoaded ? (
                          <div style={{ fontFamily: "var(--font-mono)", fontSize: "0.82rem", color: "var(--text-light)" }}>
                            0
                          </div>
                        ) : null;
                      }
                      const breakdown =
                        `Delegated in +${fmt(f.delegatedIn)} TX · ` +
                        `Redelegated in +${fmt(f.redelegatedIn)} TX · ` +
                        `Undelegated out -${fmt(f.undelegatedOut)} TX · ` +
                        `Redelegated out -${fmt(f.redelegatedOut)} TX`;
                      return (
                        <Tooltip text={breakdown}>
                          <div style={{ cursor: "help" }}>
                            <div style={{
                              fontFamily: "var(--font-mono)", fontSize: "0.82rem", fontWeight: 700,
                              color: f.net > 0
                                ? "var(--text-accent)"
                                : f.net < 0
                                ? "var(--danger-text)"
                                : "var(--text-dark)",
                            }}>
                              {fmtFlow(f.net)} TX
                            </div>
                            <div style={{ fontSize: "0.55rem", color: "var(--text-light)", marginTop: 1 }}>
                              {f.net > 0 ? "gaining" : f.net < 0 ? "losing" : "flat"}
                            </div>
                          </div>
                        </Tooltip>
                      );
                    })()}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Bottom note */}
      <div style={{ marginTop: 12, fontSize: "0.6rem", color: "var(--text-light)", textAlign: "center" }}>
        APR shown is base staking APR only. PSE rewards are additional and depend on your stake duration and network participation.
        Validator Income = commission earned from delegator rewards.
      </div>
    </div>
  );
}
