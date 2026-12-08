// Devnet bring-up + seeding for Lastcall. Run from web/:
//
//   npx tsx scripts/lastcall-seed.ts            # bring the market up if needed, then open 36 positions
//   npx tsx scripts/lastcall-seed.ts --n 12     # open 12 more
//   npx tsx scripts/lastcall-seed.ts --file data/drift-sample.json   # seed from a position file
//
// Bring-up (first run only): creates the two Torna trees (longs, shorts), seeds a 0-size
// sentinel into each, hands tree authority to the market's book PDA, runs Lastcall Init, funds
// the demo identities and writes src/lib/lastcall.json.
//
// Seeding opens positions in WAVES, one per demo trader, sent at the same moment. Positions that
// land in different leaves write disjoint accounts, so a wave commits in one slot: the script
// prints the slot of every open so you can see it.
import "../src/lib/polyfill";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import type { AccountReader } from "torna-sdk";
import {
  LONG, SHORT, SENTINEL_KEY, SIZE_SCALE, VALUE_SIZE, FANOUT, type Market, type Side,
  bookPda, cfgPda, cuLimit, explain, fmtPrice, initIx, liqPrice, nodeSize, openIx, sendTx, snapshot,
  transferAuthorityIx, treeOf,
} from "../src/lib/lastcall";
import { explorerTx, market, type Config } from "../src/lib/chain";
import { encodeKey, keeperKey, oracleKey, traderKeys } from "../src/lib/demo-keys";

try { process.loadEnvFile(".env.local"); } catch { /* optional: RPC=<dedicated endpoint> */ }
const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const TORNA = new PublicKey("C2vPNBochYrcF4yCHDrtn9SPXUobsjrfPnZ2RPHUcAN5");
const CONFIG_PATH = join(process.cwd(), "src/lib/lastcall.json");
const PRICE0 = 140_000n; // $140.000
const conn = new Connection(RPC, "confirmed");

const loadKp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
// secret keys of the demo identities go to .env.local (gitignored), never into the repo
function saveDemoKeys(oracle: Keypair, keeper: Keypair, traders: Keypair[]) {
  const path = join(process.cwd(), ".env.local");
  const kept = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l && !l.startsWith("DEMO_")) : [];
  const mine = [`DEMO_ORACLE_KEY=${encodeKey(oracle)}`, `DEMO_KEEPER_KEY=${encodeKey(keeper)}`, `DEMO_TRADER_KEYS=${traders.map(encodeKey).join(",")}`];
  writeFileSync(path, [...kept, ...mine].join("\n") + "\n");
  for (const l of mine) process.env[l.slice(0, l.indexOf("="))] = l.slice(l.indexOf("=") + 1);
}
const rent = async (n: number) => BigInt(await conn.getMinimumBalanceForRentExemption(n));
const reader: AccountReader = {
  async accountData(k: PublicKey) {
    const a = await conn.getAccountInfo(k, "confirmed");
    return a ? Uint8Array.from(a.data) : null;
  },
};
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function bringup(payer: Keypair): Promise<Config> {
  const program = loadKp(join(process.cwd(), "../deploy/lastcall-keypair.json")).publicKey;
  console.log("bring-up: program", program.toBase58(), "payer", payer.publicKey.toBase58());

  // Torna tree PDAs are (creator, treeId): pick a pair this creator has not used.
  let longId = 7101;
  const tmp = (id: number): Market => ({ program, torna: TORNA, marketId: BigInt(id), creator: payer.publicKey, longTreeId: id, shortTreeId: id + 1, mmrBps: 250, rewardBps: 500 });
  while ((await conn.getAccountInfo(treeOf(tmp(longId), LONG).headerPda()[0])) || (await conn.getAccountInfo(cfgPda(tmp(longId))))) longId += 2;
  const mk = tmp(longId);
  // the market's resting price: --price <usd>, or the mark of the --file snapshot, or $140
  const file = arg("file");
  const price0 = arg("price") ? BigInt(Math.round(Number(arg("price")) * 1000))
    : file ? BigInt(Math.round(JSON.parse(readFileSync(file, "utf8")).mark * 1000)) : PRICE0;

  const [rHdr, rAlloc, rNode] = [await rent(146), await rent(32), await rent(nodeSize())];
  for (const side of [LONG, SHORT] as Side[]) {
    const tree = treeOf(mk, side);
    console.log(`  tree ${tree.treeId} (${side === LONG ? "longs" : "shorts"}): init, sentinel, authority -> book PDA`);
    await sendTx(conn, [tree.initTreeIx(payer.publicKey, VALUE_SIZE, FANOUT, rHdr, rAlloc)], [payer]);
    const sentinel = await tree.insertIx(reader, payer.publicKey, SENTINEL_KEY, new Uint8Array(VALUE_SIZE), rNode);
    if (!sentinel) throw new Error("sentinel insert unresolved");
    await sendTx(conn, [sentinel], [payer]);
    await sendTx(conn, [transferAuthorityIx(TORNA, tree.headerPda()[0], payer.publicKey, bookPda(mk))], [payer]);
  }

  // A second market reuses the demo identities already in .env.local, so the host's environment
  // does not have to change; a first bring-up generates them.
  const reuse = Boolean(process.env.DEMO_ORACLE_KEY && process.env.DEMO_KEEPER_KEY && process.env.DEMO_TRADER_KEYS);
  const oracle = reuse ? oracleKey() : Keypair.generate(), keeper = reuse ? keeperKey() : Keypair.generate();
  const traders = reuse ? traderKeys() : Array.from({ length: 6 }, () => Keypair.generate());
  console.log(reuse ? "  topping up the existing demo traders" : "  funding demo identities (oracle, keeper, 6 traders)");
  await sendTx(conn, reuse
    ? traders.map((t) => SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: t.publicKey, lamports: 250_000_000 }))
    : [
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: oracle.publicKey, lamports: 30_000_000 }),
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: keeper.publicKey, lamports: 30_000_000 }),
      ...traders.map((t) => SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: t.publicKey, lamports: 100_000_000 })),
    ], [payer]);

  const roots = await Promise.all(([LONG, SHORT] as Side[]).map(async (s) => {
    const t = treeOf(mk, s);
    return t.nodePda((await t.header(reader))!.root)[0];
  }));
  const { sig } = await sendTx(conn, [initIx(mk, payer.publicKey, oracle.publicKey, price0, roots[0], roots[1])], [payer]);
  console.log("  Init", explorerTx(sig));

  const cfg: Config = {
    cluster: "devnet", rpcUrl: "https://api.devnet.solana.com", symbol: "SOL-PERP",
    programId: program.toBase58(), tornaProgramId: TORNA.toBase58(),
    marketId: mk.marketId.toString(), creator: payer.publicKey.toBase58(),
    longTreeId: mk.longTreeId, shortTreeId: mk.shortTreeId, mmrBps: mk.mmrBps, rewardBps: mk.rewardBps,
    oracle: oracle.publicKey.toBase58(), keeper: keeper.publicKey.toBase58(), traders: traders.map((t) => t.publicKey.toBase58()),
    anchor: price0.toString(),
  };
  if (!reuse) saveDemoKeys(oracle, keeper, traders);
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
  console.log("  wrote src/lib/lastcall.json, market", cfgPda(mk).toBase58());
  return cfg;
}

interface Want { side: Side; size: bigint; collateral: bigint; tries: number }

/** A spread of leverage so the map has depth: liquidation distances from ~1% to ~25%. */
function randomWants(n: number, price: bigint, mmrBps: number): Want[] {
  return Array.from({ length: n }, () => {
    const side: Side = Math.random() < 0.6 ? LONG : SHORT;
    const dist = 0.008 + 0.24 * Math.random() ** 1.7;
    const lev = 1 / (dist + mmrBps / 10_000);
    const collateral = BigInt(200_000 + Math.floor(Math.random() * 900_000));
    const notionalMilli = BigInt(Math.floor(Number(collateral) * lev));
    return { side, collateral, size: (notionalMilli * SIZE_SCALE) / price, tries: 0 };
  });
}

interface Row { side: string; liq: number; notional: number }

/** From a large snapshot, keep ~36 positions: both sides, weighted to 3-10% from the mark (what
 *  the next real move would take), spread evenly over each band. No randomness: same file, same book. */
function sample(rows: Row[], mark: number): Row[] {
  const dist = (r: Row) => Math.abs(r.liq - mark) / mark;
  const spread = (xs: Row[], n: number) => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor(((i + 0.5) * xs.length) / n)]));
  const plan: [string, [number, number, number][]][] = [
    ["long", [[0.012, 0.03, 4], [0.03, 0.1, 14], [0.1, 0.25, 4]]],
    ["short", [[0.012, 0.03, 3], [0.03, 0.1, 8], [0.1, 0.25, 3]]],
  ];
  return plan.flatMap(([side, bands]) => bands.flatMap(([lo, hi, n]) =>
    spread(rows.filter((r) => r.side === side && dist(r) >= lo && dist(r) < hi).sort((a, b) => a.liq - b.liq), n)));
}

/** Positions from a file: [{ side: "long"|"short", liq: number, notional: number }] in USD. Each is
 *  re-created at the demo price with the leverage that puts it at the same RELATIVE distance from the
 *  mark (the same liquidation price when the demo price equals the file's mark), at reduced size:
 *  notional is scaled so the largest position kept is about $20K of demo collateral units. */
function fileWants(path: string, price: bigint, mmrBps: number): Want[] {
  const j = JSON.parse(readFileSync(path, "utf8"));
  const mark: number = j.mark;
  const all: Row[] = j.positions;
  const rows = all.length > 60 ? sample(all, mark) : all;
  const maxNotional = Math.max(...rows.map((r) => r.notional));
  return rows.flatMap((r) => {
    const side: Side = r.side === "long" ? LONG : SHORT;
    const dist = Math.abs(r.liq - mark) / mark;
    if (dist < 0.004 || dist > 0.6) return [];
    const lev = 1 / (dist + mmrBps / 10_000);
    const notionalMilli = Math.floor(Math.max(0.06, r.notional / maxNotional) * 20_000_000);
    const collateral = BigInt(Math.max(40_000, Math.floor(notionalMilli / lev)));
    return [{ side, collateral, size: (BigInt(Math.floor(Number(collateral) * lev)) * SIZE_SCALE) / price, tries: 0 }];
  });
}

async function main() {
  const payer = loadKp(join(homedir(), ".config/solana/id.json"));
  let cfg: Config = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : null;
  if (process.argv.includes("--new-market") || !cfg || !cfg.programId || !(await conn.getAccountInfo(cfgPda(market(cfg))))) cfg = await bringup(payer);
  const mk = market(cfg);
  const traders = traderKeys();
  const rNode = await rent(nodeSize());

  let snap = await snapshot(conn, mk);
  const file = arg("file");
  const queue = file ? fileWants(file, snap.price, mk.mmrBps) : randomWants(Number(arg("n") ?? 36), snap.price, mk.mmrBps);
  console.log(`seeding ${queue.length} positions at mark $${fmtPrice(snap.price)}${file ? ` from ${file}` : ""}`);

  let nonce = BigInt(Date.now()) * 1000n;
  let opened = 0, wave = 0;
  while (queue.length > 0) {
    wave++;
    snap = await snapshot(conn, mk);
    const batch = queue.splice(0, traders.length);
    const results = await Promise.allSettled(batch.map(async (w, i) => {
      const owner = traders[i];
      if (liqPrice(w.side, snap.price, w.size, w.collateral, mk.mmrBps) === null) throw new Error("skip");
      const { ix, liq, cold, leaf } = await openIx({
        reader: snap.reader, mk, side: w.side, owner: owner.publicKey,
        size: w.size, collateral: w.collateral, nonce: nonce++, entry: snap.price, rentNode: rNode,
      });
      const { sig, slot } = await sendTx(conn, [cuLimit(), ix], [owner]);
      return { sig, slot, liq, cold, leaf, side: w.side };
    }));
    const slots = new Set<number>();
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        opened++; slots.add(r.value.slot);
        const v = r.value;
        console.log(`  ${v.side === LONG ? "long " : "short"} liq $${fmtPrice(v.liq)}  leaf ${v.leaf}${v.cold ? " (split)" : ""}  slot ${v.slot}  ${explorerTx(v.sig)}`);
      } else {
        const msg = explain(String(r.reason?.message ?? r.reason));
        if (msg !== "skip" && ++batch[i].tries < 4) queue.push(batch[i]);
        else if (msg !== "skip") console.log(`  dropped: ${msg}`);
      }
    });
    const ok = results.filter((r) => r.status === "fulfilled").length;
    console.log(`wave ${wave}: ${ok}/${batch.length} opens landed in ${slots.size} slot(s) [${[...slots].join(", ")}]`);
  }

  snap = await snapshot(conn, mk);
  console.log(`\ndone: opened ${opened}. book now holds ${snap.long.positions.length} longs in ${snap.long.chain.length} leaves, ` +
    `${snap.short.positions.length} shorts in ${snap.short.chain.length} leaves.`);

  // remember where a replayed book came from, so the page can label it
  if (file && opened > 0) {
    const src = JSON.parse(readFileSync(file, "utf8"));
    if (src.slot && src.fetchedAt) {
      const saved: Config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
      saved.replay = { source: String(src.source ?? "snapshot").split(",")[0], slot: src.slot, fetchedAt: src.fetchedAt, count: (saved.replay?.count ?? 0) + opened };
      writeFileSync(CONFIG_PATH, JSON.stringify(saved, null, 2) + "\n");
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
