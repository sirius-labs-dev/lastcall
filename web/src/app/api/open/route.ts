// POST /api/open
//
// The six demo traders each open one position at the same moment: six real Open transactions,
// built against one snapshot and sent together. The response says which leaf account each one
// wrote and which slot it landed in, which is what the tree view on the page lights up.
// Trader keys are server-side only; sizes and leverage are random within demo bounds.
import { NextResponse } from "next/server";
import { connection, market } from "@/lib/chain";
import { traderKeys } from "@/lib/demo-keys";
import { LONG, SHORT, SIZE_SCALE, type Side, cuLimit, explain, liqPrice, nodeSize, openIx, sendTx, snapshot } from "@/lib/lastcall";

export const dynamic = "force-dynamic";

const COOLDOWN_MS = 6_000;
let last = 0;
let busy = false;
let rentNode: bigint | null = null;

export async function POST() {
  const wait = last + COOLDOWN_MS - Date.now();
  if (busy || wait > 0) {
    return NextResponse.json({ error: "A batch was just opened. Give it a few seconds.", retryInMs: Math.max(wait, 500) }, { status: 429 });
  }
  busy = true;
  try {
    const conn = connection(), mk = market();
    rentNode ??= BigInt(await conn.getMinimumBalanceForRentExemption(nodeSize()));
    const snap = await snapshot(conn, mk);
    const base = BigInt(Date.now()) * 1000n;
    const results = await Promise.all(traderKeys().map(async (owner, i) => {
      const side: Side = Math.random() < 0.55 ? LONG : SHORT;
      try {
        const dist = 0.012 + 0.2 * Math.random() ** 1.6;          // distance to liquidation, 1.2% .. 21%
        const lev = 1 / (dist + mk.mmrBps / 10_000);
        const collateral = BigInt(200_000 + Math.floor(Math.random() * 700_000));
        const size = (BigInt(Math.floor(Number(collateral) * lev)) * SIZE_SCALE) / snap.price;
        if (liqPrice(side, snap.price, size, collateral, mk.mmrBps) === null) throw new Error("skipped");
        const built = await openIx({
          reader: snap.reader, mk, side, owner: owner.publicKey, size, collateral,
          nonce: base + BigInt(i), entry: snap.price, rentNode: rentNode!,
        });
        const { sig, slot } = await sendTx(conn, [cuLimit(), built.ix], [owner]);
        return { ok: true as const, side, sig, slot, leaf: built.leaf.toString(), cold: built.cold, liq: built.liq.toString() };
      } catch (e) {
        return { ok: false as const, side, error: explain(e instanceof Error ? e.message : String(e)) };
      }
    }));
    last = Date.now();
    return NextResponse.json({ results });
  } catch (e) {
    return NextResponse.json({ error: explain(e instanceof Error ? e.message : String(e)) }, { status: 502 });
  } finally {
    busy = false;
  }
}
