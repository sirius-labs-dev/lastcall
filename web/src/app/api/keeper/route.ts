// POST /api/keeper
//
// One keeper step, run on demand: read the book (two RPC calls, no indexer), and if the front of
// either tree has crossed the mark price, send a single Liquidate transaction signed by the
// keeper key. The key is server-side only. The program re-checks every position against the
// price account, so this route cannot liquidate anything healthy even if it wanted to.
import { NextResponse } from "next/server";
import { connection, market } from "@/lib/chain";
import { keeperKey } from "@/lib/demo-keys";
import { LONG, SHORT, type Side, cuLimit, explain, liquidatable, liquidateIx, notional, sendTx, snapshot } from "@/lib/lastcall";

export const dynamic = "force-dynamic";

const MAX_PER_TX = 4;
let busy = false;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function POST() {
  if (busy) return NextResponse.json({ busy: true });
  busy = true;
  try {
    const conn = connection(), mk = market();
    const snap = await snapshot(conn, mk);
    const side: Side | null = liquidatable(snap, LONG).length ? LONG : liquidatable(snap, SHORT).length ? SHORT : null;
    if (side === null) return NextResponse.json({ none: true });
    const keeper = keeperKey();
    const built = await liquidateIx({ snap, mk, side, keeper: keeper.publicKey, max: MAX_PER_TX });
    if (!built) return NextResponse.json({ none: true });
    const { sig, slot } = await sendTx(conn, [cuLimit(), built.ix], [keeper]);
    return NextResponse.json({
      sig, slot, side, price: snap.price.toString(),
      victims: built.victims.map((p) => ({
        key: hex(p.key), liq: p.liq.toString(), leaf: p.leaf.toString(),
        notional: notional(p, snap.price).toString(),
        reward: ((p.collateral * BigInt(mk.rewardBps)) / 10_000n).toString(),
      })),
    });
  } catch (e) {
    // another keeper taking the same positions first is normal: the program refuses the second one
    return NextResponse.json({ error: explain(e instanceof Error ? e.message : String(e)) }, { status: 502 });
  } finally {
    busy = false;
  }
}
