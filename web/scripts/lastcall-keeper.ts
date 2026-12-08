// The Lastcall keeper. Run from web/:   npx tsx scripts/lastcall-keeper.ts [--once]
//
// This is the whole bot. There is no indexer and no database: each tick reads the liquidation
// book straight from its accounts (two RPC calls), looks at the FRONT of each tree, and if the
// mark price has crossed the positions there, sends Liquidate. The program re-checks every
// position on-chain and pays this key the reward. Anyone can run this with any funded key.
import "../src/lib/polyfill";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { LONG, SHORT, type Side, cuLimit, explain, fmtPrice, fmtUsd, liquidateIx, notional, sendTx, snapshot } from "../src/lib/lastcall";
import { explorerTx, market, type Config } from "../src/lib/chain";
import { keeperKey } from "../src/lib/demo-keys";

try { process.loadEnvFile(".env.local"); } catch { /* optional: RPC=<dedicated endpoint> */ }
const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const TICK_MS = Number(process.env.TICK_MS ?? 1500);
const MAX_PER_TX = Number(process.env.MAX_PER_TX ?? 4);
const once = process.argv.includes("--once");

async function main() {
  const cfg: Config = JSON.parse(readFileSync(join(process.cwd(), "src/lib/lastcall.json"), "utf8"));
  if (!cfg.keeper) throw new Error("market not provisioned: run scripts/lastcall-seed.ts first");
  const conn = new Connection(RPC, "confirmed");
  const mk = market(cfg);
  const keeper = keeperKey();
  console.log(`keeper ${keeper.publicKey.toBase58()} watching market ${cfg.marketId} (${cfg.symbol})`);

  let lastPrice = -1n;
  for (;;) {
    let worked = false;
    try {
      const snap = await snapshot(conn, mk);
      if (snap.price !== lastPrice) {
        console.log(`mark $${fmtPrice(snap.price)}  longs ${snap.long.positions.length}  shorts ${snap.short.positions.length}`);
        lastPrice = snap.price;
      }
      for (const side of [LONG, SHORT] as Side[]) {
        const built = await liquidateIx({ snap, mk, side, keeper: keeper.publicKey, max: MAX_PER_TX });
        if (!built) continue;
        const { sig, slot } = await sendTx(conn, [cuLimit(), built.ix], [keeper]);
        worked = true;
        const total = built.victims.reduce((s, p) => s + notional(p, snap.price), 0n);
        const reward = built.victims.reduce((s, p) => s + (p.collateral * BigInt(mk.rewardBps)) / 10_000n, 0n);
        console.log(`LIQUIDATED ${built.victims.length} ${side === LONG ? "long" : "short"}(s) ` +
          `[liq $${built.victims.map((p) => fmtPrice(p.liq)).join(", $")}]  ${fmtUsd(total)} notional  ` +
          `reward ${reward} lamports  slot ${slot}\n  ${explorerTx(sig)}`);
      }
    } catch (e) {
      console.log("tick failed:", explain(String((e as Error).message ?? e)));
    }
    if (once && !worked) return;
    if (!worked) await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
