// The replayed book: which positions of a mainnet snapshot the demo market holds. Pure functions,
// shared by the seed script (which opens them the first time) and the server (which reopens the
// ones a liquidation took), so both always mean the same set.
import { LONG, SHORT, SIZE_SCALE, type Side } from "./lastcall";

export interface Row { side: string; liq: number; notional: number }
export interface Want { side: Side; size: bigint; collateral: bigint }

/** From a large snapshot, keep ~36 positions: both sides, weighted to 3-10% from the mark (what
 *  the next real move would take), spread evenly over each band. No randomness: same file, same book. */
export function sample(rows: Row[], mark: number): Row[] {
  const dist = (r: Row) => Math.abs(r.liq - mark) / mark;
  const spread = (xs: Row[], n: number) => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor(((i + 0.5) * xs.length) / n)]));
  const plan: [string, [number, number, number][]][] = [
    ["long", [[0.012, 0.03, 4], [0.03, 0.1, 14], [0.1, 0.25, 4]]],
    ["short", [[0.012, 0.03, 3], [0.03, 0.1, 8], [0.1, 0.25, 3]]],
  ];
  return plan.flatMap(([side, bands]) => bands.flatMap(([lo, hi, n]) =>
    spread(rows.filter((r) => r.side === side && dist(r) >= lo && dist(r) < hi).sort((a, b) => a.liq - b.liq), n)));
}

/** Positions from a snapshot ({ mark, positions: [{ side, liq, notional }] }, USD). Each is re-created
 *  at the demo price with the leverage that puts it at the same RELATIVE distance from the mark (the
 *  same liquidation price when the demo price equals the snapshot's mark), at reduced size: notional
 *  is scaled so the largest position kept is about $20K of demo collateral units. */
export function replayWants(src: { mark: number; positions: Row[] }, price: bigint, mmrBps: number): Want[] {
  const rows = src.positions.length > 60 ? sample(src.positions, src.mark) : src.positions;
  const maxNotional = Math.max(...rows.map((r) => r.notional));
  return rows.flatMap((r) => {
    const side: Side = r.side === "long" ? LONG : SHORT;
    const dist = Math.abs(r.liq - src.mark) / src.mark;
    if (dist < 0.004 || dist > 0.6) return [];
    const lev = 1 / (dist + mmrBps / 10_000);
    const notionalMilli = Math.floor(Math.max(0.06, r.notional / maxNotional) * 20_000_000);
    const collateral = BigInt(Math.max(40_000, Math.floor(notionalMilli / lev)));
    return [{ side, collateral, size: (BigInt(Math.floor(Number(collateral) * lev)) * SIZE_SCALE) / price }];
  });
}
