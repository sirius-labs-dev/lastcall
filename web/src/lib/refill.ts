// Server only. Puts back the replayed snapshot positions that liquidations took, so the demo book
// is full again after a reset.
//
// It reopens only what is missing: the wanted set is the same deterministic sample the seed script
// opened (lib/replay.ts), and a position already in the book is never opened twice. That is the
// real cost limit: one refill can never open more than the book has lost. On top of it: one refill
// at a time, a minimum gap between two of them, and a trader that is running low sits out.
import type { Connection } from "@solana/web3.js";
import snapshotJson from "./mainnet-snapshot.json";
import { CONFIG, connection, market } from "./chain";
import { traderKeys } from "./demo-keys";
import {
  type Market, type Side, type Snapshot,
  cuLimit, explain, liqPrice, nodeSize, openIx, sendTx, snapshot,
} from "./lastcall";
import { type Row, type Want, replayWants } from "./replay";

const ANCHOR = BigInt(CONFIG.anchor ?? "140000");
const MIN_GAP_MS = 60_000;        // at most one refill a minute (counted per server instance)
const RESERVE = 20_000_000n;      // lamports a trader always keeps for fees and split rent
const PER_TRADER = 2;             // opens per trader in one wave
const MAX_WAVES = 6;
const MAX_TRIES = 3;

export interface RefillResult {
  /** positions the book was missing when the refill started, and how many of them were reopened */
  missing: number; opened: number;
  sigs: string[]; slots: number[];
  /** why nothing was done, when nothing was done */
  skipped?: "not-a-replay" | "busy" | "cooldown" | "price-moved" | "low-balance";
  retryInMs?: number;
  /** traders left out because their balance is under the reserve */
  lowTraders?: number;
  error?: string;
}

interface Target extends Want { liq: bigint }
let targets: Target[] | null = null;
function wanted(mk: Market): Target[] {
  targets ??= replayWants(snapshotJson as { mark: number; positions: Row[] }, ANCHOR, mk.mmrBps).flatMap((w) => {
    const liq = liqPrice(w.side, ANCHOR, w.size, w.collateral, mk.mmrBps);
    return liq === null ? [] : [{ ...w, liq }];
  });
  return targets;
}

const id = (side: Side, liq: bigint, size: bigint, collateral: bigint) => `${side}:${liq}:${size}:${collateral}`;

/** The replayed positions that are not in the book right now. */
export function missingFrom(snap: Snapshot, mk: Market): Target[] {
  const have = new Map<string, number>();
  for (const p of [...snap.long.positions, ...snap.short.positions]) {
    if (p.entry !== ANCHOR) continue;
    const k = id(p.side, p.liq, p.size, p.collateral);
    have.set(k, (have.get(k) ?? 0) + 1);
  }
  return wanted(mk).filter((w) => {
    const k = id(w.side, w.liq, w.size, w.collateral), n = have.get(k) ?? 0;
    if (n > 0) { have.set(k, n - 1); return false; }
    return true;
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let running = false;
let last = 0;
let rentNode: bigint | null = null;

/** The mark was just set back to the anchor; give the RPC a moment to show it. */
async function atAnchor(conn: Connection, mk: Market): Promise<Snapshot | null> {
  for (let i = 0; i < 4; i++) {
    const snap = await snapshot(conn, mk);
    if (snap.price === ANCHOR) return snap;
    await sleep(500);
  }
  return null;
}

export async function refill(): Promise<RefillResult> {
  const none = { missing: 0, opened: 0, sigs: [], slots: [] };
  if (!CONFIG.replay) return { ...none, skipped: "not-a-replay" };
  if (running) return { ...none, skipped: "busy" };
  running = true;
  try {
    const conn = connection(), mk = market();
    let snap = await atAnchor(conn, mk);
    if (!snap) return { ...none, skipped: "price-moved" };
    const queue = missingFrom(snap, mk).map((w) => ({ ...w, tries: 0 }));
    const missing = queue.length;
    if (missing === 0) return none;
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) return { ...none, missing, skipped: "cooldown", retryInMs: wait };

    const traders = traderKeys();
    rentNode ??= BigInt(await conn.getMinimumBalanceForRentExemption(nodeSize()));
    // what each trader may spend on collateral in this refill
    const budget = (await Promise.all(traders.map((t) => conn.getBalance(t.publicKey, "confirmed")))).map((b) => BigInt(b) - RESERVE);
    const lowTraders = budget.filter((b) => b <= 0n).length;
    if (lowTraders === traders.length) return { ...none, missing, skipped: "low-balance", lowTraders };

    last = Date.now();
    const sigs: string[] = [], slots = new Set<number>();
    let nonce = BigInt(Date.now()) * 1000n;
    let opened = 0, lastError: string | undefined;
    for (let wave = 0; wave < MAX_WAVES && queue.length > 0; wave++) {
      if (wave > 0) {
        snap = await snapshot(conn, mk);
        if (snap.price !== ANCHOR) { lastError = "the price moved during the refill"; break; }
      }
      // hand the next positions to traders that can afford them
      const batch: { w: (typeof queue)[number]; t: number }[] = [];
      for (let round = 0; round < PER_TRADER; round++) {
        for (let t = 0; t < traders.length && queue.length > 0; t++) {
          const i = queue.findIndex((w) => w.collateral <= budget[t]);
          if (i < 0) continue;
          const [w] = queue.splice(i, 1);
          budget[t] -= w.collateral;
          batch.push({ w, t });
        }
      }
      if (batch.length === 0) break;
      const reader = snap.reader;
      const results = await Promise.allSettled(batch.map(async ({ w, t }) => {
        const owner = traders[t];
        const built = await openIx({
          reader, mk, side: w.side, owner: owner.publicKey, size: w.size, collateral: w.collateral,
          nonce: nonce++, entry: ANCHOR, rentNode: rentNode!,
        });
        return sendTx(conn, [cuLimit(), built.ix], [owner]);
      }));
      results.forEach((r, i) => {
        if (r.status === "fulfilled") {
          opened++; sigs.push(r.value.sig); slots.add(r.value.slot);
        } else {
          budget[batch[i].t] += batch[i].w.collateral;
          lastError = explain(String(r.reason?.message ?? r.reason));
          if (++batch[i].w.tries < MAX_TRIES) queue.push(batch[i].w);
        }
      });
    }
    return { missing, opened, sigs, slots: [...slots], lowTraders: lowTraders || undefined, error: opened < missing ? lastError : undefined };
  } catch (e) {
    return { ...none, error: explain(e instanceof Error ? e.message : String(e)) };
  } finally {
    running = false;
  }
}
