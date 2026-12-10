// GET /api/testnet-radar: contracts deployed on TX testnet in the last 60
// days, grouped by product line. Scanned from the chain, cached for an hour
// in lib/testnet-radar. A scan still running after 20 s answers 202, a failed
// scan 503; the page says so rather than showing an empty radar.

import { NextResponse } from "next/server";
import { cacheHeaders } from "@/lib/response-cache";
import { testnetRadar } from "@/lib/testnet-radar";

export const dynamic = "force-dynamic";

// The proxy in front of the site cuts a request at 30 s, and a cold scan (the
// first after a restart) can take longer. So wait at most this long, then
// answer 202 "scanning" while the scan carries on; the page asks again.
const WAIT_MS = 20_000;
const SCANNING = Symbol("scanning");

export async function GET() {
  try {
    const scan = testnetRadar();
    const r = await Promise.race([scan, new Promise<typeof SCANNING>((ok) => setTimeout(() => ok(SCANNING), WAIT_MS))]);
    if (r === SCANNING) {
      scan.catch(() => { /* logged by the next request that awaits it */ });
      return NextResponse.json({ scanning: true }, { status: 202, headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json(r, { headers: cacheHeaders(300) });
  } catch (e) {
    console.warn(`[api/testnet-radar] ${(e as Error).message}`);
    return NextResponse.json({ error: "testnet unreachable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
