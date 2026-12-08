// POST /api/price  { move: -5 | -3 | -1 | 1 | 3 | 5 | "reset" }
//
// Moves the demo mark price with a real SetPrice transaction signed by the oracle key, which
// lives only on the server. The caller picks a step, never a price: one call moves the mark by
// at most 5%, the result is clamped to a floor and a ceiling, and calls are spaced by a cooldown,
// so one visitor cannot wreck the demo for the next one.
import { NextResponse } from "next/server";
import { CONFIG, connection, market } from "@/lib/chain";
import { oracleKey } from "@/lib/demo-keys";
import { explain, sendTx, setPriceIx, snapshot } from "@/lib/lastcall";
import { refill } from "@/lib/refill";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // a reset may reopen a few dozen positions

const STEPS = new Set([-5, -3, -1, 1, 3, 5]);
// milli-USD: reset returns to the market's resting price, and the mark stays within 25% of it
const ANCHOR = BigInt(CONFIG.anchor ?? "140000");
const FLOOR = (ANCHOR * 75n) / 100n, CEILING = (ANCHOR * 125n) / 100n;
const COOLDOWN_MS = 2_500;
let last = 0;
let busy = false;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { move?: unknown } | null;
  const move = body?.move;
  if (move !== "reset" && !(typeof move === "number" && STEPS.has(move))) {
    return NextResponse.json({ error: "move must be one of -5, -3, -1, 1, 3, 5 or \"reset\"" }, { status: 400 });
  }
  const wait = last + COOLDOWN_MS - Date.now();
  if (busy || wait > 0) {
    return NextResponse.json({ error: "The price was just moved. Give it a couple of seconds.", retryInMs: Math.max(wait, 500) }, { status: 429 });
  }
  busy = true;
  try {
    const conn = connection(), mk = market();
    const from = (await snapshot(conn, mk)).price;
    let to = move === "reset" ? ANCHOR : BigInt(Math.round(Number(from) * (1 + (move as number) / 100)));
    if (to < FLOOR) to = FLOOR;
    if (to > CEILING) to = CEILING;
    let sent: { sig: string; slot: number } | null = null;
    if (to !== from) {
      const oracle = oracleKey();
      sent = await sendTx(conn, [setPriceIx(mk, oracle.publicKey, to)], [oracle]);
      last = Date.now();
    }
    // A reset also puts back the snapshot positions that liquidations took, so the next visitor
    // finds a full book. It reopens only what is missing (see lib/refill.ts).
    const refilled = move === "reset" ? await refill() : undefined;
    last = Date.now();
    return NextResponse.json({ ...sent, from: from.toString(), to: to.toString(), unchanged: to === from || undefined, refill: refilled });
  } catch (e) {
    return NextResponse.json({ error: explain(e instanceof Error ? e.message : String(e)) }, { status: 502 });
  } finally {
    busy = false;
  }
}
