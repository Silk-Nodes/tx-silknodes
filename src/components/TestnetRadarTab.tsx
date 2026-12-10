"use client";

// /radar. What is being deployed on TX testnet, by product line.
//
// Four pictures, one question each:
//   is anything happening      headline + deployments per week
//   what, and when             product line x week heatmap
//   how far along              testnet, in use, mainnet track per line
//   what is actually used      most-called components, latest deployments
//
// Every figure comes from /api/testnet-radar (lib/testnet-radar). Product
// lines only: contract labels often name their builder, so the page never
// shows a label, only what the contract does.

import { useEffect, useState } from "react";
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from "recharts";
import Shareable from "@/components/share/Shareable";
import { FilmButton, RADAR_FILM } from "@/components/StablecoinsFilm";
import LoadingHints from "@/components/LoadingHints";

type LineId = "securities" | "repo" | "pools" | "oracle" | "staking" | "stablecoins" | "governance" | "launch" | "other";
interface RadarBatch {
  line: LineId; component: string; codeId: number; createdHeight: number;
  createdAt: string | null; firstAt: string | null; count: number; blocks: number; calls7d: number; onMainnet: boolean; symbols: string[];
  parts: { component: string; count: number }[];
}
interface RwaAsset { symbol: string; description: string; assetClass: string; mintable: boolean; supply: number; issuedAt: string | null; height: number }
interface RwaSuite {
  assets: RwaAsset[]; classes: { name: string; count: number }[]; issuers: number; batches: number;
  mintable: number; withSupply: number; codes: { component: string; codeId: number; onMainnet: boolean }[];
}
interface RadarLine {
  id: LineId; name: string; blurb: string; new7d: number; newWindow: number; calls7d: number;
  lastDeployed: string | null; onMainnet: number; codes: number; codesOnMainnet: number; weekly: number[];
  components: { name: string; deployments: number; lastDeployed: string | null; calls7d: number; onMainnet: boolean }[];
}
interface Radar {
  asOf: string; windowDays: number; head: { height: number; time: string };
  totals: { new7d: number; newWindow: number; lines7d: number; calls7d: number; onMainnet: number };
  lines: RadarLine[]; weeks: string[]; weekly: number[];
  topUsed: { line: LineId; component: string; calls7d: number; contracts: number }[];
  latest: RadarBatch[];
  rwa: RwaSuite | null;
  scan: { codes: number; contracts: number; complete: boolean };
}

const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 5_000;
const FAILS_BEFORE_ERROR = 3;
const MUTED = { color: "var(--text-light)" } as const;

const LINE_NAME: Record<LineId, string> = {
  securities: "Tokenized securities", repo: "Repo and credit", pools: "Pools and trading", oracle: "Price oracles",
  staking: "Liquid staking and rewards", stablecoins: "Stablecoins", governance: "DAOs and governance",
  launch: "Launchpads and NFTs", other: "Other",
};

const STYLES = `
  .rdr-head { margin-bottom: 16px; }
  .rdr-note { margin: 6px 0 0; font-size: 0.8rem; line-height: 1.5; }
  .rdr-panel { padding: 22px 24px; min-width: 0; display: flex; flex-direction: column; height: 100%; }
  .rdr-panel .section-head { padding-right: 40px; }
  .rdr-sub { margin: 4px 0 14px; font-size: 0.84rem; line-height: 1.5; }
  .rdr-row { display: grid; gap: 14px; margin-top: 14px; align-items: stretch; }
  .rdr-row-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }

  /* 1. hero */
  .rdr-hero { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr); gap: 28px; align-items: center; }
  .rdr-hero-num { font-size: 4.2rem; line-height: 1; font-weight: 800; letter-spacing: -2px; color: var(--text-dark); }
  .rdr-hero-line { font-size: 1.15rem; line-height: 1.4; color: var(--text-dark); margin-top: 8px; max-width: 30ch; }
  .rdr-facts { display: flex; flex-wrap: wrap; gap: 6px 18px; margin-top: 16px; font-size: 0.8rem; }
  .rdr-facts b { color: var(--text-dark); font-family: var(--font-mono); font-weight: 700; }
  .rdr-chart-cap { font-size: 0.76rem; margin-bottom: 6px; }

  /* 2. heatmap */
  .rdr-heat-wrap { min-width: 0; }
  .rdr-heat { display: grid; grid-template-columns: minmax(150px, 1.4fr) repeat(8, minmax(30px, 0.5fr)) minmax(212px, 1.1fr); gap: 4px 4px; align-items: center; }
  .rdr-heat-h { font-size: 0.72rem; color: var(--text-light); text-align: center; padding-bottom: 4px; white-space: nowrap; }
  .rdr-heat-h.left { text-align: left; }
  .rdr-heat-h.now { color: var(--text-dark); font-weight: 700; }
  .rdr-heat-name { font-size: 0.86rem; font-weight: 700; color: var(--text-dark); line-height: 1.25; padding-right: 8px; }
  .rdr-heat-name span { display: block; font-weight: 400; font-size: 0.74rem; color: var(--text-light); margin-top: 2px; }
  .rdr-cell { height: 34px; border-radius: 6px; display: flex; align-items: center; justify-content: center;
    font-family: var(--font-mono); font-size: 0.76rem; font-weight: 700; color: var(--text-dark); }
  .rdr-cell.s0 { background: rgba(128,128,128,0.08); color: transparent; }
  .rdr-cell.s1 { background: color-mix(in srgb, var(--brand-accent) 22%, transparent); }
  .rdr-cell.s2 { background: color-mix(in srgb, var(--brand-accent) 42%, transparent); }
  .rdr-cell.s3 { background: color-mix(in srgb, var(--brand-accent) 66%, transparent); color: #101208; }
  /* Dark only: at 42% the light numerals fall to 3.3:1, so the second step sits lower. */
  [data-theme="dark"] .rdr-cell.s2 { background: color-mix(in srgb, var(--brand-accent) 27%, transparent); }
  [data-theme="dark"] .rdr-badge { background: color-mix(in srgb, var(--brand-accent) 20%, transparent); }
  .rdr-cell.s4 { background: var(--brand-accent); color: #101208; }
  .rdr-cell.now { outline: 1.5px solid var(--text-dark); outline-offset: 1px; }
  .rdr-sep { grid-column: 1 / -1; height: 1px; background: rgba(128,128,128,0.14); margin: 4px 0; }
  .rdr-scale { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 14px; font-size: 0.74rem; }
  .rdr-scale .rdr-cell { width: 26px; height: 16px; font-size: 0.66rem; }

  /* 3. progress track */
  .rdr-track { display: flex; align-items: center; padding-left: 14px; }
  .rdr-step { display: flex; flex-direction: column; align-items: center; gap: 4px; flex: 0 0 auto; width: 56px; }
  .rdr-dot { width: 14px; height: 14px; border-radius: 50%; border: 2px solid rgba(128,128,128,0.55); background: transparent; }
  .rdr-dot.on { border-color: var(--brand-accent); background: var(--brand-accent); }
  .rdr-step-k { font-size: 0.64rem; color: var(--text-light); white-space: nowrap; }
  .rdr-step-k.on { color: var(--text-dark); font-weight: 700; }
  .rdr-link { flex: 1 1 auto; height: 2px; min-width: 6px; background: rgba(128,128,128,0.35); margin-bottom: 16px; }
  .rdr-link.on { background: var(--brand-accent); }

  /* 4a. most used */
  .rdr-used { display: grid; gap: 12px; }
  .rdr-used-top { display: flex; justify-content: space-between; gap: 12px; font-size: 0.84rem; }
  .rdr-used-name { color: var(--text-dark); font-weight: 700; }
  .rdr-used-name span { font-weight: 400; color: var(--text-light); }
  .rdr-used-v { font-family: var(--font-mono); color: var(--text-dark); white-space: nowrap; }
  .rdr-used-bar { height: 8px; border-radius: 4px; background: rgba(128,128,128,0.12); margin-top: 6px; overflow: hidden; }
  .rdr-used-bar i { display: block; height: 100%; border-radius: 4px; background: var(--brand-accent); }

  /* 4b. timeline */
  .rdr-tl { flex: 1 1 0; min-height: 240px; overflow-y: auto; padding-right: 4px; }
  .rdr-tl-day { font-size: 0.74rem; font-weight: 700; color: var(--text-light); text-transform: uppercase; letter-spacing: 0.06em; margin: 12px 0 6px; }
  .rdr-tl-day:first-child { margin-top: 0; }
  .rdr-tl-item { position: relative; padding: 0 0 12px 22px; font-size: 0.84rem; }
  .rdr-tl-item::before { content: ""; position: absolute; left: 4px; top: 6px; width: 8px; height: 8px; border-radius: 50%; background: var(--brand-accent); }
  .rdr-tl-item::after { content: ""; position: absolute; left: 7.5px; top: 16px; bottom: 0; width: 1px; background: rgba(128,128,128,0.3); }
  .rdr-tl-item:last-child::after { display: none; }
  .rdr-tl-what { color: var(--text-dark); font-weight: 700; }
  .rdr-tl-meta { font-size: 0.76rem; color: var(--text-light); margin-top: 1px; }
  .rdr-badge { font-family: var(--font-mono); font-size: 0.68rem; font-weight: 700; padding: 1px 7px; border-radius: 10px; margin-left: 6px;
    background: color-mix(in srgb, var(--brand-accent) 30%, transparent); color: var(--text-dark); white-space: nowrap; }

  /* 2b. mainnet state under each track */

  /* 3. RWA shelf */
  .rdr-kpis { display: grid; grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr) minmax(0, 1fr); gap: 10px; align-items: stretch; }
  .rdr-kpi { border-radius: 10px; padding: 16px 18px; background: rgba(128,128,128,0.07); display: flex; flex-direction: column; min-width: 0; }
  .rdr-kpi-num { font-size: 2.6rem; font-weight: 800; letter-spacing: -1px; line-height: 1; color: var(--text-dark); }
  .rdr-kpi-num small { font-size: 1rem; font-weight: 700; letter-spacing: 0; color: var(--text-light); margin-left: 6px; }
  .rdr-kpi-foot { margin-top: auto; padding-top: 12px; font-size: 0.76rem; color: var(--text-light); }
  .rdr-fun { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 9px 10px; align-items: center; margin-top: auto; }
  .rdr-fun-k { font-size: 0.8rem; color: var(--text-dark); white-space: nowrap; }
  .rdr-fun-bar { height: 10px; border-radius: 5px; background: rgba(128,128,128,0.12); overflow: hidden; }
  .rdr-fun-bar i { display: block; height: 100%; border-radius: 5px; background: var(--brand-accent); min-width: 4px; }
  .rdr-fun-v { font-family: var(--font-mono); font-weight: 700; font-size: 0.84rem; color: var(--text-dark); text-align: right; }
  .rdr-parts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; padding-top: 12px; }
  .rdr-part { width: 14px; height: 14px; border-radius: 50%; border: 2px solid rgba(128,128,128,0.55); }
  .rdr-part.on { border-color: var(--brand-accent); background: var(--brand-accent); }
  .rdr-pill { font-family: var(--font-mono); font-size: 0.66rem; font-weight: 700; padding: 2px 8px; border-radius: 10px; white-space: nowrap;
    border: 1px solid rgba(128,128,128,0.45); color: var(--text-light); }
  .rdr-pill.on { border-color: transparent; background: var(--brand-accent); color: #101208; }
  .rdr-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 20px 0 14px; }
  .rdr-chip { font-size: 0.78rem; padding: 6px 12px; border-radius: 16px; border: 1px solid rgba(128,128,128,0.3); background: transparent;
    color: var(--text-dark); cursor: pointer; white-space: nowrap; font-family: inherit; }
  .rdr-chip b { font-family: var(--font-mono); margin-left: 6px; color: var(--text-light); font-weight: 700; }
  .rdr-chip[aria-pressed="true"] { background: var(--text-dark); border-color: var(--text-dark); color: var(--nav-solid-bg); }
  .rdr-chip[aria-pressed="true"] b { color: inherit; opacity: 0.75; }
  .rdr-assets { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  .rdr-asset { border-radius: 10px; padding: 12px 14px; background: rgba(128,128,128,0.07); display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  .rdr-asset-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .rdr-asset-sym { font-family: var(--font-mono); font-weight: 800; font-size: 0.9rem; color: var(--text-dark); }
  .rdr-legend { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; font-size: 0.74rem; color: var(--text-light); white-space: nowrap; }
  .rdr-legend i { width: 3px; height: 14px; border-radius: 2px; background: var(--brand-accent); }
  .rdr-asset.mint { box-shadow: inset 3px 0 0 var(--brand-accent); }
  .rdr-asset-sup { font-size: 0.72rem; font-weight: 700; color: var(--text-dark); background: color-mix(in srgb, var(--brand-accent) 35%, transparent); padding: 1px 7px; border-radius: 8px; }
  [data-theme="dark"] .rdr-asset-sup { background: color-mix(in srgb, var(--brand-accent) 20%, transparent); }
  .rdr-track-h { align-self: end; padding-bottom: 4px; }
  .rdr-asset-desc { font-size: 0.8rem; line-height: 1.4; color: var(--text-dark); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.8em; }
  @media (max-width: 1180px) { .rdr-assets { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  @media (max-width: 980px) { .rdr-kpis { grid-template-columns: minmax(0, 1fr); } .rdr-assets { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 520px) { .rdr-assets { grid-template-columns: minmax(0, 1fr); } }

  .rdr-more { align-self: center; margin-top: 14px; font-size: 0.8rem; font-weight: 700; padding: 8px 18px; border-radius: 18px; cursor: pointer;
    border: 1px solid rgba(128,128,128,0.35); background: transparent; color: var(--text-dark); font-family: inherit; white-space: nowrap; }
  .rdr-more:hover { border-color: var(--text-dark); }

  /* 4b. batch in the timeline */
  .rdr-tl-batch { margin-top: 6px; }
  .rdr-tl-batch summary { cursor: pointer; font-size: 0.74rem; color: var(--text-light); list-style: none; }
  .rdr-tl-batch summary::-webkit-details-marker { display: none; }
  .rdr-tl-batch summary::before { content: "\\25B8  "; }
  .rdr-tl-batch[open] summary::before { content: "\\25BE  "; }
  .rdr-syms { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .rdr-sym { font-family: var(--font-mono); font-size: 0.68rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: rgba(128,128,128,0.12); color: var(--text-dark); }

  .rdr-foot { margin-top: 14px; font-size: 0.76rem; line-height: 1.6; }
  .rdr-wait { padding: 40px 0; text-align: center; font-size: 0.86rem; }

  @media (max-width: 980px) {
    .rdr-row-2, .rdr-hero { grid-template-columns: minmax(0, 1fr); }
    .rdr-tl { flex: none; height: 360px; }
  }
  @media (max-width: 760px) {
    .rdr-heat-wrap { overflow-x: auto; }
    .rdr-heat { min-width: 780px; grid-template-columns: 132px repeat(8, minmax(44px, 1fr)) 212px; }
    /* The line name stays put while the weeks scroll under it. Opaque, so
       cells pass under a clean edge: light is the panel's 45% white over
       the page, dark is the panel colour itself. */
    .rdr-heat-name, .rdr-heat-h.left:first-child {
      position: sticky; left: 0; z-index: 1; align-self: stretch; display: flex; flex-direction: column; justify-content: center;
      background: color-mix(in srgb, #fff 45%, var(--nav-solid-bg));
    }
    [data-theme="dark"] .rdr-heat-name, [data-theme="dark"] .rdr-heat-h.left:first-child { background: var(--nav-solid-bg); }
    .rdr-heat-name span { display: none; }
  }
`;

const ago = (iso: string | null) => {
  if (!iso) return "n/a";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return m < 1 ? "just now" : `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const n = (v: number) => v.toLocaleString("en-US");
const step = (v: number) => (v === 0 ? 0 : v === 1 ? 1 : v <= 3 ? 2 : v <= 9 ? 3 : 4);

function useRadar() {
  const [data, setData] = useState<Radar | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Until the first scan lands, ask again soon: 202 means the server is still
    // scanning, and a gateway timeout right after a deploy is the same thing.
    // Only after FAILS_BEFORE_ERROR misses in a row does the page say testnet
    // is unreachable. Once there is data, refresh on the slow timer.
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fails = 0;
    let have = false;
    const load = async () => {
      let next = REFRESH_MS;
      try {
        const res = await fetch("/api/testnet-radar", { cache: "no-store" });
        if (res.status === 202) { if (!have) next = RETRY_MS; }
        else if (!res.ok) throw new Error(`HTTP ${res.status}`);
        else {
          const j = (await res.json()) as Radar;
          have = true; fails = 0;
          if (alive) { setData(j); setError(null); }
        }
      } catch (e) {
        fails++;
        if (!have) next = RETRY_MS * Math.min(fails, 6);
        if (alive && fails >= FAILS_BEFORE_ERROR) setError(e instanceof Error ? e.message : String(e));
      }
      if (alive) timer = setTimeout(load, next);
    };
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  return { data, error };
}

function Panel({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <Shareable title={title} subtitle={sub ?? "Testnet radar, TX"} framed={false}>
      <section className="panel rdr-panel">
        <div className="section-head" style={{ color: "var(--text-dark)" }}>{title}</div>
        {sub && <p className="rdr-sub" style={MUTED}>{sub}</p>}
        {children}
      </section>
    </Shareable>
  );
}

function Head({ d }: { d: Radar | null }) {
  return (
    <div className="rdr-head">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px 16px" }}>
        <h1 className="page-title" style={{ color: "var(--text-dark)" }}>Testnet radar</h1>
        <FilmButton film={RADAR_FILM} />
      </div>
      <p className="section-sub" style={{ ...MUTED, marginTop: 4 }}>
        New contracts on TX testnet. Rehearsals, not launch dates.{d ? ` Updated ${ago(d.asOf)}.` : ""}
      </p>
    </div>
  );
}

// 1. Is anything happening?
function Hero({ d }: { d: Radar }) {
  const data = d.weekly.map((v, i) => ({ v, label: i === d.weekly.length - 1 ? "this week" : day(d.weeks[i]) }));
  return (
    <Panel title="This week">
      <div className="rdr-hero">
        <div>
          <div className="rdr-hero-num">{n(d.totals.new7d)}</div>
          <div className="rdr-hero-line">new contracts</div>
          <div className="rdr-facts" style={MUTED}>
            <span><b>{n(d.totals.calls7d)}</b> calls</span>
            <span><b>{n(d.totals.newWindow)}</b> in 8 weeks</span>
          </div>
        </div>
        <div>
          <div className="rdr-chart-cap" style={MUTED}>Per week</div>
          <div style={{ height: 170 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 18, right: 0, left: 0, bottom: 0 }}>
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--text-light)" }} tickLine={false} axisLine={{ stroke: "rgba(128,128,128,0.3)" }} interval="preserveEnd" minTickGap={10} />
                <YAxis hide />
                <RTooltip
                  cursor={{ fill: "rgba(128,128,128,0.08)" }}
                  content={({ active, payload }) =>
                    active && payload?.length ? (
                      <div className="panel" style={{ padding: "8px 10px", fontSize: "0.8rem", color: "var(--text-dark)" }}>
                        <b>{(payload[0].payload as { label: string }).label}</b>: {n(payload[0].value as number)} contracts
                      </div>
                    ) : null
                  }
                />
                <Bar dataKey="v" radius={[4, 4, 0, 0]} isAnimationActive={false} label={{ position: "top", fontSize: 11, fill: "var(--text-dark)" }}>
                  {data.map((_, i) => (
                    <Cell key={i} fill={i === data.length - 1 ? "var(--brand-accent)" : "color-mix(in srgb, var(--brand-accent) 38%, transparent)"} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </Panel>
  );
}

// 2 and 3. What is being built, when, and how far along.
const STEPS: [string, string][] = [
  ["testnet", "Deployed on testnet"],
  ["in use", "Called at least once in the past 7 days"],
  ["mainnet", "Same compiled code is on mainnet"],
];

function TrackHead() {
  return (
    <div className="rdr-track rdr-track-h">
      {STEPS.map(([k, tip], i) => (
        <div key={k} style={{ display: "contents" }}>
          {i > 0 && <span className="rdr-link" style={{ visibility: "hidden" }} />}
          <div className="rdr-step"><span className="rdr-step-k" title={tip}>{k}</span></div>
        </div>
      ))}
    </div>
  );
}

function Track({ l }: { l: RadarLine }) {
  const on = [true, l.calls7d > 0, l.codesOnMainnet > 0];
  const label = `${l.codesOnMainnet}/${l.codes}`;
  return (
    <div
      className="rdr-track"
      aria-label={`${STEPS.map(([k], i) => `${k} ${on[i] ? "yes" : "no"}`).join(", ")}, ${l.codesOnMainnet} of ${l.codes} codes on mainnet`}
    >
      {STEPS.map(([k, tip], i) => (
        <div key={k} style={{ display: "contents" }}>
          {i > 0 && <span className={`rdr-link ${on[i] ? "on" : ""}`} />}
          <div className="rdr-step" title={i === 2 ? `${l.codesOnMainnet} of ${l.codes} codes on mainnet` : tip}>
            <span className={`rdr-dot ${on[i] ? "on" : ""}`} />
            <span className="rdr-step-k mono">{i === 2 ? label : "\u00a0"}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function Heatmap({ d }: { d: Radar }) {
  const last = d.weeks.length - 1;
  return (
    <Panel title="By product line">
      <div className="rdr-heat-wrap">
        <div className="rdr-heat" role="table" aria-label="New contracts per product line per week">
          <div className="rdr-heat-h left">Product line</div>
          {d.weeks.map((w, i) => (
            <div key={w} className={`rdr-heat-h ${i === last ? "now" : ""}`}>{i === last ? "now" : day(w)}</div>
          ))}
          <TrackHead />
          {d.lines.map((l) => (
            <div key={l.id} style={{ display: "contents" }}>
              <div className="rdr-sep" />
              <div className="rdr-heat-name" title={l.components.map((c) => c.name).join(", ")}>{l.name}</div>
              {l.weekly.map((v, i) => (
                <div
                  key={i}
                  className={`rdr-cell s${step(v)} ${i === last ? "now" : ""}`}
                  aria-label={`${l.name}, week of ${day(d.weeks[i])}: ${v} new contract${v === 1 ? "" : "s"}`}
                >
                  {v}
                </div>
              ))}
              <Track l={l} />
            </div>
          ))}
        </div>
      </div>
      <div className="rdr-scale" style={MUTED}>
        <span>Fewer</span>
        {[0, 1, 2, 5, 12].map((v) => <span key={v} className={`rdr-cell s${step(v)}`} style={{ color: "transparent" }} />)}
        <span>More</span>
      </div>
    </Panel>
  );
}

// 3. The tokenized asset suite, asset by asset.
const SHELF_FIRST = 12; // three rows at full width, newest first

function RwaShelf({ s }: { s: RwaSuite }) {
  const [cls, setCls] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const pick = (c: string | null) => { setCls(c); setAll(false); };
  const matching = cls ? s.assets.filter((a) => a.assetClass === cls) : s.assets;
  const shown = all ? matching : matching.slice(0, SHELF_FIRST);
  const onMain = s.codes.filter((c) => c.onMainnet).length;
  return (
    <Panel title="Tokenized assets">
      <div className="rdr-kpis">
        <div className="rdr-kpi">
          <div className="rdr-kpi-num">{n(s.assets.length)}<small>demo assets</small></div>
          <div className="rdr-kpi-foot">{n(s.issuers)} wallets, {n(s.batches)} batches</div>
        </div>
        <div className="rdr-kpi">
          <div className="rdr-fun">
            {([["issued", s.assets.length], ["can mint", s.mintable], ["minted", s.withSupply]] as const).map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <span className="rdr-fun-k">{k}</span>
                <span className="rdr-fun-bar"><i style={{ width: `${(v / Math.max(1, s.assets.length)) * 100}%` }} /></span>
                <span className="rdr-fun-v">{n(v)}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="rdr-kpi">
          <div className="rdr-kpi-num">{onMain}/{s.codes.length}<small>contracts on mainnet</small></div>
          <div className="rdr-parts">
            {s.codes.map((c) => (
              <span key={c.codeId} className={`rdr-part ${c.onMainnet ? "on" : ""}`} title={`${c.component}: ${c.onMainnet ? "on mainnet" : "testnet only"}`} aria-label={`${c.component}, ${c.onMainnet ? "on mainnet" : "testnet only"}`} />
            ))}
          </div>
        </div>
      </div>
      <div className="rdr-chips" role="group" aria-label="Filter by asset class">
        <button type="button" className="rdr-chip" aria-pressed={cls === null} onClick={() => pick(null)}>All<b>{s.assets.length}</b></button>
        {s.classes.map((c) => (
          <button key={c.name} type="button" className="rdr-chip" aria-pressed={cls === c.name} onClick={() => pick(cls === c.name ? null : c.name)}>
            {c.name}<b>{c.count}</b>
          </button>
        ))}
        <span className="rdr-legend"><i />mintable</span>
      </div>
      <div className="rdr-assets">
        {shown.map((a) => (
          <div key={`${a.height}-${a.symbol}`} className={`rdr-asset ${a.mintable ? "mint" : ""}`} title={`${a.assetClass}. ${a.mintable ? "Mintable" : "Fixed supply"}${a.supply > 0 ? `, ${a.supply} minted` : ""}.`}>
            <div className="rdr-asset-top">
              <span className="rdr-asset-sym">{a.symbol}</span>
              {a.supply > 0 && <span className="rdr-asset-sup mono">{a.supply.toLocaleString("en-US", { maximumFractionDigits: 6 })}</span>}
            </div>
            <div className="rdr-asset-desc" title={a.description}>{a.description}</div>
          </div>
        ))}
      </div>
      {matching.length > SHELF_FIRST && (
        <button type="button" className="rdr-more" onClick={() => setAll(!all)}>
          {all ? "Fewer" : `All ${matching.length}`}
        </button>
      )}
    </Panel>
  );
}

// 4. What is actually used, and what landed last.
function MostUsed({ d }: { d: Radar }) {
  const max = Math.max(1, ...d.topUsed.map((u) => u.calls7d));
  return (
    <Panel title="Most called, 7 days">
      {d.topUsed.length === 0 ? (
        <p className="mono" style={{ ...MUTED, margin: 0, fontSize: "0.84rem" }}>No calls this week.</p>
      ) : (
        <div className="rdr-used">
          {d.topUsed.map((u) => (
            <div key={`${u.line}-${u.component}`}>
              <div className="rdr-used-top">
                <span className="rdr-used-name">{u.component} <span>· {LINE_NAME[u.line]}</span></span>
                <span className="rdr-used-v">{n(u.calls7d)}</span>
              </div>
              <div className="rdr-used-bar"><i style={{ width: `${Math.max(1.5, (u.calls7d / max) * 100)}%` }} /></div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

function Latest({ d }: { d: Radar }) {
  const groups: { day: string; items: RadarBatch[] }[] = [];
  for (const c of d.latest) {
    const k = c.createdAt ? day(c.createdAt) : "date unknown";
    const g = groups[groups.length - 1];
    if (g && g.day === k) g.items.push(c);
    else groups.push({ day: k, items: [c] });
  }
  return (
    <Panel title="Latest, UTC">
      <div className="rdr-tl">
        {groups.map((g) => (
          <div key={g.day}>
            <div className="rdr-tl-day">{g.day}</div>
            {g.items.map((c) => (
              <div key={`${c.createdHeight}-${c.line}`} className="rdr-tl-item">
                <div className="rdr-tl-what">
                  {c.count === 1 ? c.component
                    : c.parts.length === 1 ? `${n(c.count)} × ${c.component}`
                    : c.parts.map((p) => `${n(p.count)} ${p.component}`).join(", ")}
                  {c.onMainnet && <span className="rdr-badge" title="Same compiled code is on mainnet">mainnet</span>}
                </div>
                <div className="rdr-tl-meta">
                  {c.count > 1 && c.blocks > 1 && c.firstAt && c.createdAt && hm(c.firstAt) !== hm(c.createdAt) ? `${hm(c.firstAt)} to ${hm(c.createdAt)}` : c.createdAt ? hm(c.createdAt) : ""} · {LINE_NAME[c.line]}
                  {c.calls7d ? ` · ${n(c.calls7d)} calls` : ""}
                </div>
                {c.symbols.length > 0 && (
                  <details className="rdr-tl-batch">
                    <summary>{c.symbols.length === 1 ? c.symbols[0] : "symbols"}</summary>
                    <div className="rdr-syms">{c.symbols.map((s) => <span key={s} className="rdr-sym">{s}</span>)}</div>
                  </details>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </Panel>
  );
}

export default function TestnetRadarTab() {
  const { data: d, error } = useRadar();

  if (!d) {
    return (
      <div>
        <style>{STYLES}</style>
        <Head d={null} />
        {/* Same slot in both returns, so React keeps one card and it turns to "ready" */}
        <LoadingHints page="radar" ready={false} />
        <section className="panel rdr-panel">
          <div className="rdr-wait mono" style={MUTED}>
            {error ? "Testnet unreachable. Still trying." : "Scanning testnet, about 20 seconds."}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div>
      <style>{STYLES}</style>
      <Head d={d} />
      <LoadingHints page="radar" ready />
      <Hero d={d} />
      <div className="rdr-row"><Heatmap d={d} /></div>
      {d.rwa && d.rwa.assets.length > 0 && <div className="rdr-row"><RwaShelf s={d.rwa} /></div>}
      <div className="rdr-row rdr-row-2">
        <MostUsed d={d} />
        <Latest d={d} />
      </div>
      <p className="rdr-foot mono" style={MUTED}>
        Testnet block {n(d.head.height)}, {n(d.scan.contracts)} contracts read.{d.scan.complete ? "" : " Scan cut short, some may be missing."}
      </p>
    </div>
  );
}
