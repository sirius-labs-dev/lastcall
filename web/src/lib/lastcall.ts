// TS client for the Lastcall program (mirrors ../../../src/lib.rs byte-for-byte).
//
// Used by the site, the seed script and the keeper. Everything a keeper needs is here and it
// is all read from accounts: `snapshot()` pulls the whole liquidation book in two RPC calls
// (no indexer, no getProgramAccounts), and `liquidateIx()` turns the front of the tree into a
// transaction. Path / spare resolution is torna-sdk's.
import "./polyfill";
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountMeta,
} from "@solana/web3.js";
import { Tree, type AccountReader } from "torna-sdk";

// ---- discriminators ----
const INIT = 0, OPEN = 1, UPDATE = 2, CLOSE = 3, SET_PRICE = 4, LIQUIDATE = 5, SWEEP_INSURANCE = 6;
const TORNA_TRANSFER_AUTHORITY = 11;

export const LONG = 0;
export const SHORT = 1;
export type Side = typeof LONG | typeof SHORT;

export const VALUE_SIZE = 64;
export const FANOUT = 8;
export const SIZE_SCALE = 1_000_000n; // size is in micro-contracts
export const PRICE_DECIMALS = 3;      // price is milli-USD per contract
const U64_MAX = (1n << 64n) - 1n;

export const ERRORS: Record<number, string> = {
  6000: "price moved since the position was priced",
  6001: "position would be liquidatable immediately",
  6002: "nothing at the front of the book has crossed the mark price",
  6003: "leverage out of range",
  6004: "not the position owner",
};

// torna node layout (abi.md)
const NODE_HDR = 44, KEY_SIZE = 32, N_KEY_COUNT = 2, N_NODE_IDX = 12, N_NEXT_LEAF = 20;
const H_FANOUT = 48, H_ROOT = 54, H_HEIGHT = 62, H_LEFTMOST = 66, A_HIGH_WATER = 8;
export const nodeSize = (f = FANOUT, vs = VALUE_SIZE): number =>
  Math.max(NODE_HDR + (f + 1) * 32 + (f + 1) * vs, NODE_HDR + (f + 1) * 32 + (f + 2) * 8);

// ---- bytes ----
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const rdU16 = (d: Uint8Array, o: number) => dv(d).getUint16(o, true);
const rdU32 = (d: Uint8Array, o: number) => dv(d).getUint32(o, true);
const rdU64 = (d: Uint8Array, o: number) => dv(d).getBigUint64(o, true);
const rdU64be = (d: Uint8Array, o: number) => dv(d).getBigUint64(o, false);
function u64le(v: bigint): Uint8Array { const b = new Uint8Array(8); dv(b).setBigUint64(0, v, true); return b; }
function u64be(v: bigint): Uint8Array { const b = new Uint8Array(8); dv(b).setBigUint64(0, v, false); return b; }
function u16le(v: number): Uint8Array { const b = new Uint8Array(2); dv(b).setUint16(0, v, true); return b; }
function concat(parts: Uint8Array[]): Buffer {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return Buffer.from(out);
}
const m = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta => ({ pubkey, isSigner, isWritable });
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---- market ----
export interface Market {
  program: PublicKey; torna: PublicKey; marketId: bigint; creator: PublicKey;
  longTreeId: number; shortTreeId: number; mmrBps: number; rewardBps: number;
}
const seedPda = (tag: string, mk: Market, extra: Uint8Array[] = []) =>
  PublicKey.findProgramAddressSync([Buffer.from(tag), u64le(mk.marketId), ...extra], mk.program);
export const cfgPda = (mk: Market) => seedPda("lc", mk)[0];
export const pricePda = (mk: Market) => seedPda("price", mk)[0];
export const insPda = (mk: Market) => seedPda("ins", mk)[0];
export const bookPda = (mk: Market) => seedPda("book", mk)[0];
export const marginPda = (mk: Market, owner: PublicKey) => seedPda("margin", mk, [owner.toBytes()])[0];
export const treeOf = (mk: Market, side: Side): Tree =>
  new Tree(mk.torna, mk.creator, side === LONG ? mk.longTreeId : mk.shortTreeId);

// ---- the risk engine (mirror of lib.rs::liq_price) ----
/** Liquidation price of a position, or null if the program would reject it. */
export function liqPrice(side: Side, entry: bigint, size: bigint, collateral: bigint, mmrBps: number): bigint | null {
  if (size <= 0n || collateral <= 0n || entry <= 0n) return null;
  const maint = (entry * BigInt(mmrBps)) / 10_000n;
  const cushion = (collateral * SIZE_SCALE) / size;
  const liq = side === LONG ? entry + maint - cushion : entry - maint + cushion;
  if (liq <= 0n || liq >= U64_MAX / 2n) return null;
  return liq;
}
export const crossed = (side: Side, price: bigint, liq: bigint): boolean => (side === LONG ? price <= liq : price >= liq);
const sortOf = (side: Side, liq: bigint): bigint => (side === LONG ? U64_MAX - liq : liq);

export function posKey(side: Side, liq: bigint, owner: PublicKey, nonce: bigint): Uint8Array {
  const k = new Uint8Array(32);
  k.set(u64be(sortOf(side, liq)), 0);
  k.set(owner.toBytes().subarray(0, 16), 8);
  k.set(u64be(nonce), 24);
  return k;
}
export const SENTINEL_KEY = new Uint8Array(32).fill(0xff); // sorts last on both sides, size 0

export interface Position {
  side: Side; key: Uint8Array; owner: PublicKey; size: bigint; collateral: bigint; entry: bigint;
  liq: bigint; leaf: bigint;
}
/** Notional in milli-USD at a given price. */
export const notional = (p: Position, price: bigint = p.entry): bigint => (p.size * price) / SIZE_SCALE;
export const leverage = (p: Position): number => Number(notional(p)) / Number(p.collateral);

function decodePos(side: Side, key: Uint8Array, v: Uint8Array, leaf: bigint): Position {
  return {
    side, key, leaf,
    owner: new PublicKey(v.subarray(0, 32)),
    size: rdU64be(v, 32), collateral: rdU64be(v, 40), entry: rdU64be(v, 48),
    liq: sortOf(side, rdU64be(key, 0)),
  };
}

// ---- reading the book: two RPC calls, no indexer ----
export interface TreeView {
  side: Side; tree: Tree; height: number; fanout: number; root: bigint; leftmost: bigint; highWater: bigint;
  /** leaf node indexes in chain order, starting at the header's leftmost pointer */
  chain: bigint[];
  /** live positions in tree order = liquidation order (sentinel excluded) */
  positions: Position[];
}
export interface Snapshot {
  price: bigint; priceSlot: bigint; priceSeq: bigint;
  liquidations: bigint; rewardsPaid: bigint; insuranceCollected: bigint;
  long: TreeView; short: TreeView;
  /** every account the snapshot read, so torna-sdk can plan against it without more RPC */
  reader: AccountReader;
}

export async function snapshot(conn: Connection, mk: Market): Promise<Snapshot> {
  const cache = new Map<string, Uint8Array>();
  const fetchAll = async (keys: PublicKey[]) => {
    for (let i = 0; i < keys.length; i += 100) {
      const part = keys.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(part, "confirmed");
      infos.forEach((a, j) => { if (a) cache.set(part[j].toBase58(), Uint8Array.from(a.data)); });
    }
  };
  const trees = [treeOf(mk, LONG), treeOf(mk, SHORT)];
  const heads = trees.flatMap((t) => [t.headerPda()[0], t.allocPda()[0]]);
  await fetchAll([pricePda(mk), insPda(mk), ...heads]);
  const get = (k: PublicKey) => cache.get(k.toBase58());
  const pd = get(pricePda(mk)), id = get(insPda(mk));
  if (!pd || !id) throw new Error("market not initialized");

  const hws = trees.map((t) => { const a = get(t.allocPda()[0]); return a ? rdU64(a, A_HIGH_WATER) : 0n; });
  const nodeKeys: PublicKey[] = [];
  trees.forEach((t, i) => { for (let n = 1n; n <= hws[i]; n++) nodeKeys.push(nodePda(t, n)); });
  await fetchAll(nodeKeys);

  const view = (side: Side, t: Tree, hw: bigint): TreeView => {
    const h = get(t.headerPda()[0]);
    if (!h) throw new Error("tree header missing");
    const fanout = rdU16(h, H_FANOUT), height = rdU32(h, H_HEIGHT);
    const voff = NODE_HDR + (fanout + 1) * KEY_SIZE;
    const chain: bigint[] = [];
    const positions: Position[] = [];
    let idx = rdU64(h, H_LEFTMOST);
    while (idx !== 0n && chain.length < 4096) {
      const d = get(nodePda(t, idx));
      if (!d) break;
      chain.push(idx);
      const cnt = rdU16(d, N_KEY_COUNT);
      for (let i = 0; i < cnt; i++) {
        const key = d.slice(NODE_HDR + i * KEY_SIZE, NODE_HDR + (i + 1) * KEY_SIZE);
        const v = d.subarray(voff + i * VALUE_SIZE, voff + (i + 1) * VALUE_SIZE);
        if (rdU64be(v, 32) === 0n) continue; // sentinel
        positions.push(decodePos(side, key, v, idx));
      }
      idx = rdU64(d, N_NEXT_LEAF);
    }
    return { side, tree: t, height, fanout, root: rdU64(h, H_ROOT), leftmost: rdU64(h, H_LEFTMOST), highWater: hw, chain, positions };
  };

  const reader: AccountReader = {
    async accountData(k: PublicKey) {
      const hit = cache.get(k.toBase58());
      if (hit) return hit;
      const a = await conn.getAccountInfo(k, "confirmed");
      return a ? Uint8Array.from(a.data) : null;
    },
  };
  return {
    price: rdU64(pd, 0), priceSlot: rdU64(pd, 8), priceSeq: rdU64(pd, 16),
    liquidations: rdU64(id, 0), rewardsPaid: rdU64(id, 8), insuranceCollected: rdU64(id, 16),
    long: view(LONG, trees[0], hws[0]), short: view(SHORT, trees[1], hws[1]),
    reader,
  };
}

const pdaCache = new Map<string, PublicKey>();
function nodePda(t: Tree, idx: bigint): PublicKey {
  const k = `${t.treeId}:${idx}`;
  let p = pdaCache.get(k);
  if (!p) { p = t.nodePda(idx)[0]; pdaCache.set(k, p); }
  return p;
}
const viewOf = (s: Snapshot, side: Side): TreeView => (side === LONG ? s.long : s.short);

/** Positions the mark price has crossed, in the order the program will take them. */
export const liquidatable = (s: Snapshot, side: Side): Position[] => {
  const out: Position[] = [];
  for (const p of viewOf(s, side).positions) { if (!crossed(side, s.price, p.liq)) break; out.push(p); }
  return out;
};

// ---- setup instructions ----
export function transferAuthorityIx(torna: PublicKey, header: PublicKey, current: PublicKey, next: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: torna,
    data: concat([Uint8Array.of(TORNA_TRANSFER_AUTHORITY), next.toBytes()]),
    keys: [m(header, false, true), m(current, true, false)],
  });
}

export function initIx(mk: Market, admin: PublicKey, oracle: PublicKey, price0: bigint, longRoot: PublicKey, shortRoot: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: mk.program,
    data: concat([Uint8Array.of(INIT), u64le(mk.marketId), u16le(mk.mmrBps), u16le(mk.rewardBps), u64le(price0)]),
    keys: [
      m(admin, true, true), m(cfgPda(mk), false, true), m(pricePda(mk), false, true), m(insPda(mk), false, true),
      m(bookPda(mk), false, false), m(oracle, false, false), m(mk.torna, false, false),
      m(treeOf(mk, LONG).headerPda()[0], false, false), m(treeOf(mk, SHORT).headerPda()[0], false, false),
      m(longRoot, false, false), m(shortRoot, false, false), m(SystemProgram.programId, false, false),
    ],
  });
}

// ---- trading instructions ----

/** OpenPosition. Picks the hot path (InsertFast, only the leaf is written) unless the target
 *  leaf is full, in which case it builds the cold path that splits it. */
export async function openIx(a: {
  reader: AccountReader; mk: Market; side: Side; owner: PublicKey;
  size: bigint; collateral: bigint; nonce: bigint; entry: bigint; rentNode: bigint;
}): Promise<{ ix: TransactionInstruction; key: Uint8Array; liq: bigint; cold: boolean; leaf: bigint }> {
  const liq = liqPrice(a.side, a.entry, a.size, a.collateral, a.mk.mmrBps);
  if (liq === null || crossed(a.side, a.entry, liq)) throw new Error("position would be rejected by the risk engine");
  const key = posKey(a.side, liq, a.owner, a.nonce);
  const tree = treeOf(a.mk, a.side);
  const header = tree.headerPda()[0];
  const path = await tree.path(a.reader, key);
  if (!path || path.length === 0) throw new Error("tree not initialized");
  const leafIdx = path[path.length - 1];
  const leaf = await a.reader.accountData(tree.nodePda(leafIdx)[0]);
  if (!leaf) throw new Error("leaf unresolved");
  const cold = rdU16(leaf, N_KEY_COUNT) >= FANOUT;

  const head = [
    Uint8Array.of(OPEN, a.side), u64le(a.mk.marketId), u64le(a.size), u64le(a.collateral),
    u64le(a.nonce), u64le(a.entry), Uint8Array.of(cold ? 1 : 0),
  ];
  const fixed = (headerWritable: boolean): AccountMeta[] => [
    m(a.owner, true, true), m(cfgPda(a.mk), false, false), m(pricePda(a.mk), false, false),
    m(bookPda(a.mk), false, false), m(a.mk.torna, false, false), m(header, false, headerWritable),
    m(marginPda(a.mk, a.owner), false, true), m(SystemProgram.programId, false, false),
  ];
  if (!cold) {
    const keys = [...fixed(false), ...path.map((n, i) => m(tree.nodePda(n)[0], false, i === path.length - 1))];
    return { ix: new TransactionInstruction({ programId: a.mk.program, data: concat(head), keys }), key, liq, cold, leaf: leafIdx };
  }
  const plan = await tree.coldPlan(a.reader, key);
  if (!plan) throw new Error("cold plan unresolved");
  const data = concat([
    ...head, Uint8Array.of(plan.path.length), Uint8Array.of(plan.spares.length), u64le(a.rentNode),
    Uint8Array.from(plan.spares.map(([, b]) => b)),
  ]);
  const keys = [
    ...fixed(true), m(tree.allocPda()[0], false, true),
    ...plan.path.map((n) => m(tree.nodePda(n)[0], false, true)),
    ...plan.spares.map(([pk]) => m(pk, false, true)),
  ];
  return { ix: new TransactionInstruction({ programId: a.mk.program, data, keys }), key, liq, cold, leaf: leafIdx };
}

/** UpdatePosition: add / remove collateral. The position is re-keyed at its new liquidation price. */
export async function updateIx(a: {
  reader: AccountReader; mk: Market; pos: Position; add: bigint; remove: bigint; rentNode: bigint;
}): Promise<{ ix: TransactionInstruction; newKey: Uint8Array; newLiq: bigint; cold: boolean }> {
  const { pos, mk } = a;
  const tree = treeOf(mk, pos.side);
  const collateral = pos.collateral + a.add - a.remove;
  const newLiq = liqPrice(pos.side, pos.entry, pos.size, collateral, mk.mmrBps);
  if (newLiq === null) throw new Error("update would be rejected by the risk engine");
  const newKey = pos.key.slice();
  newKey.set(u64be(sortOf(pos.side, newLiq)), 0);
  const oldPath = await tree.path(a.reader, pos.key);
  const newPath = await tree.path(a.reader, newKey);
  if (!oldPath || !newPath) throw new Error("path unresolved");
  // Same leaf: the delete frees the slot the insert needs. A different, full leaf must split.
  const oldLeaf = oldPath[oldPath.length - 1], newLeaf = newPath[newPath.length - 1];
  const dest = await a.reader.accountData(tree.nodePda(newLeaf)[0]);
  if (!dest) throw new Error("leaf unresolved");
  const cold = newLeaf !== oldLeaf && rdU16(dest, N_KEY_COUNT) >= FANOUT;

  const head = [Uint8Array.of(UPDATE, pos.side), u64le(mk.marketId), pos.key, u64le(a.add), u64le(a.remove), Uint8Array.of(oldPath.length)];
  const fixed = [
    m(pos.owner, true, true), m(cfgPda(mk), false, false), m(pricePda(mk), false, false),
    m(bookPda(mk), false, false), m(mk.torna, false, false), m(tree.headerPda()[0], false, cold),
    m(marginPda(mk, pos.owner), false, true), m(SystemProgram.programId, false, false),
  ];
  const leafOnly = (p: bigint[]) => p.map((n, i) => m(tree.nodePda(n)[0], false, i === p.length - 1));
  if (!cold) {
    return {
      newKey, newLiq, cold,
      ix: new TransactionInstruction({ programId: mk.program, data: concat(head), keys: [...fixed, ...leafOnly(oldPath), ...leafOnly(newPath)] }),
    };
  }
  const plan = await tree.coldPlan(a.reader, newKey);
  if (!plan) throw new Error("cold plan unresolved");
  return {
    newKey, newLiq, cold,
    ix: new TransactionInstruction({
      programId: mk.program,
      data: concat([...head, Uint8Array.of(1, plan.spares.length), u64le(a.rentNode), Uint8Array.from(plan.spares.map(([, b]) => b))]),
      keys: [
        ...fixed, ...leafOnly(oldPath), ...plan.path.map((n) => m(tree.nodePda(n)[0], false, true)),
        m(tree.allocPda()[0], false, true), ...plan.spares.map(([pk]) => m(pk, false, true)),
      ],
    }),
  };
}

/** ClosePosition: remove the position and return its collateral to the owner. */
export async function closeIx(a: { reader: AccountReader; mk: Market; pos: Position }): Promise<TransactionInstruction> {
  const { pos, mk } = a;
  const tree = treeOf(mk, pos.side);
  const path = await tree.path(a.reader, pos.key);
  if (!path) throw new Error("path unresolved");
  return new TransactionInstruction({
    programId: mk.program,
    data: concat([Uint8Array.of(CLOSE, pos.side), u64le(mk.marketId), pos.key]),
    keys: [
      m(pos.owner, true, true), m(cfgPda(mk), false, false), m(bookPda(mk), false, false),
      m(mk.torna, false, false), m(tree.headerPda()[0], false, false), m(marginPda(mk, pos.owner), false, true),
      ...path.map((n, i) => m(tree.nodePda(n)[0], false, i === path.length - 1)),
    ],
  });
}

export function setPriceIx(mk: Market, oracle: PublicKey, price: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: mk.program,
    data: concat([Uint8Array.of(SET_PRICE), u64le(mk.marketId), u64le(price)]),
    keys: [m(oracle, true, false), m(cfgPda(mk), false, false), m(pricePda(mk), false, true)],
  });
}

export function sweepInsuranceIx(mk: Market, admin: PublicKey, amount: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: mk.program,
    data: concat([Uint8Array.of(SWEEP_INSURANCE), u64le(mk.marketId), u64le(amount)]),
    keys: [m(admin, true, true), m(cfgPda(mk), false, false), m(insPda(mk), false, true)],
  });
}

/** Liquidate: take up to `max` crossed positions off the front of one side's tree. Returns null
 *  when nothing has crossed (the program would reject the transaction anyway). The keeper
 *  supplies the leaf chain from the leftmost leaf up to the last one it liquidates from;
 *  leaves already emptied by earlier liquidations are walked over. */
export async function liquidateIx(a: {
  snap: Snapshot; mk: Market; side: Side; keeper: PublicKey; max?: number;
}): Promise<{ ix: TransactionInstruction; victims: Position[] } | null> {
  const { snap, mk, side } = a;
  const v = viewOf(snap, side);
  const victims = liquidatable(snap, side).slice(0, Math.min(a.max ?? 4, 8));
  if (victims.length === 0 || v.height === 0) return null;
  const lastLeaf = victims[victims.length - 1].leaf;
  const leaves = v.chain.slice(0, v.chain.indexOf(lastLeaf) + 1);
  if (leaves.length === 0 || leaves.length > 32) return null;

  // one root..leaf path per swept leaf. Leaves we only walk over reuse the interior of a real path.
  const tree = v.tree;
  const firstPath = await tree.path(snap.reader, victims[0].key);
  if (!firstPath) return null;
  const groups: AccountMeta[] = [];
  for (const leaf of leaves) {
    const hit = victims.find((p) => p.leaf === leaf);
    let path: bigint[];
    if (hit) {
      const p = await tree.path(snap.reader, hit.key);
      if (!p) return null;
      path = p;
    } else {
      path = [...firstPath.slice(0, -1), leaf];
    }
    path.forEach((n, i) => groups.push(m(nodePda(tree, n), false, i === path.length - 1 && !!hit)));
  }
  const data = concat([
    Uint8Array.of(LIQUIDATE, side), u64le(mk.marketId),
    Uint8Array.of(victims.length, leaves.length, v.height),
  ]);
  const keys = [
    m(a.keeper, true, true), m(cfgPda(mk), false, false), m(pricePda(mk), false, false),
    m(bookPda(mk), false, false), m(mk.torna, false, false), m(tree.headerPda()[0], false, false),
    m(insPda(mk), false, true),
    ...victims.map((p) => m(marginPda(mk, p.owner), false, true)),
    ...groups,
  ];
  return { ix: new TransactionInstruction({ programId: mk.program, data, keys }), victims };
}

// ---- sending ----
export const cuLimit = (units = 400_000) => ComputeBudgetProgram.setComputeUnitLimit({ units });

/** Sign, send and confirm by polling signature status (works through an HTTP-only proxy:
 *  no websocket subscription). Returns the signature and the slot it landed in. */
export async function sendTx(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<{ sig: string; slot: number }> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(explain(JSON.stringify(st.err)));
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return { sig, slot: st.slot };
  }
  throw new Error(`not confirmed in 30s: ${sig}`);
}

/** Turn a raw program error into the sentence it stands for. */
export function explain(raw: string): string {
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(raw);
  const dec = /"Custom":\s*(\d+)/.exec(raw);
  const code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : NaN;
  if (ERRORS[code]) return ERRORS[code];
  if (code === 102) return "leaf is full (needs the split path)";
  if (code === 105) return "tree changed under us (stale path)";
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}

// ---- formatting ----
export const fmtPrice = (p: bigint): string => (Number(p) / 10 ** PRICE_DECIMALS).toFixed(2);
export const fmtUsd = (milli: bigint): string => {
  const v = Number(milli) / 10 ** PRICE_DECIMALS;
  return v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e4 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`;
};
export const fmtSize = (s: bigint): string => (Number(s) / Number(SIZE_SCALE)).toFixed(3);
export const eqBytes = eq;
