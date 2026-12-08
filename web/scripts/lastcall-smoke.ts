// End-to-end smoke test of the owner flow on devnet: open -> add collateral (re-key) ->
// remove collateral (re-key) -> close. Run from web/:   npx tsx scripts/lastcall-smoke.ts
import "../src/lib/polyfill";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Transaction } from "@solana/web3.js";
import {
  LONG, SIZE_SCALE, closeIx, cuLimit, eqBytes, explain, fmtPrice, liquidateIx, nodeSize, openIx, sendTx, snapshot,
  updateIx, type Position,
} from "../src/lib/lastcall";
import { explorerTx, market, type Config } from "../src/lib/chain";
import { keeperKey, traderKeys } from "../src/lib/demo-keys";

try { process.loadEnvFile(".env.local"); } catch { /* optional: RPC=<dedicated endpoint> */ }
async function main() {
  const cfg: Config = JSON.parse(readFileSync(join(process.cwd(), "src/lib/lastcall.json"), "utf8"));
  const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
  const mk = market(cfg);
  const owner = traderKeys()[0];
  const rentNode = BigInt(await conn.getMinimumBalanceForRentExemption(nodeSize()));
  const find = async (key: Uint8Array): Promise<Position> => {
    const s = await snapshot(conn, mk);
    const p = s.long.positions.find((x) => eqBytes(x.key, key));
    if (!p) throw new Error("position not found in the tree");
    return p;
  };

  let snap = await snapshot(conn, mk);
  const collateral = 400_000n;
  const size = (collateral * 10n * SIZE_SCALE) / snap.price; // 10x long
  const o = await openIx({ reader: snap.reader, mk, side: LONG, owner: owner.publicKey, size, collateral, nonce: BigInt(Date.now()), entry: snap.price, rentNode });
  let r = await sendTx(conn, [cuLimit(), o.ix], [owner]);
  console.log(`open    10x long, liq $${fmtPrice(o.liq)}  ${explorerTx(r.sig)}`);

  let pos = await find(o.key);
  snap = await snapshot(conn, mk);
  const u1 = await updateIx({ reader: snap.reader, mk, pos, add: 200_000n, remove: 0n, rentNode });
  r = await sendTx(conn, [cuLimit(), u1.ix], [owner]);
  console.log(`update  +200000 collateral, liq $${fmtPrice(pos.liq)} -> $${fmtPrice(u1.newLiq)}  ${explorerTx(r.sig)}`);

  pos = await find(u1.newKey);
  snap = await snapshot(conn, mk);
  const u2 = await updateIx({ reader: snap.reader, mk, pos, add: 0n, remove: 100_000n, rentNode });
  r = await sendTx(conn, [cuLimit(), u2.ix], [owner]);
  console.log(`update  -100000 collateral, liq $${fmtPrice(pos.liq)} -> $${fmtPrice(u2.newLiq)}  ${explorerTx(r.sig)}`);

  pos = await find(u2.newKey);
  snap = await snapshot(conn, mk);
  const before = await conn.getBalance(owner.publicKey);
  r = await sendTx(conn, [cuLimit(), await closeIx({ reader: snap.reader, mk, pos })], [owner]);
  const after = await conn.getBalance(owner.publicKey);
  console.log(`close   collateral back: +${after - before} lamports (500000 minus the fee)  ${explorerTx(r.sig)}`);

  // The check that matters: a keeper cannot liquidate a position the mark price has not crossed.
  // Build the transaction a dishonest keeper would (pretend the price fell 40%) and simulate it.
  snap = await snapshot(conn, mk);
  const lie = { ...snap, price: (snap.price * 6n) / 10n };
  const keeper = keeperKey();
  const forged = await liquidateIx({ snap: lie, mk, side: LONG, keeper: keeper.publicKey, max: 2 });
  if (!forged) { console.log("reject  (no longs in the book to test with)"); return; }
  const tx = new Transaction({ feePayer: keeper.publicKey, ...(await conn.getLatestBlockhash()) }).add(cuLimit(), forged.ix);
  tx.sign(keeper);
  const sim = await conn.simulateTransaction(tx);
  const err = JSON.stringify(sim.value.err);
  if (!err.includes("6002")) throw new Error(`expected the program to refuse (6002), got ${err}`);
  console.log(`reject  liquidating ${forged.victims.length} healthy longs is refused on-chain: ${explain(err)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
