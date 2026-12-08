// Move the demo mark price. Run from web/:   npx tsx scripts/lastcall-price.ts 133.5
// The price account is written by the market's price authority, a demo key. In production this
// account is replaced by an oracle read; nothing else in the program changes.
import "../src/lib/polyfill";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { fmtPrice, sendTx, setPriceIx, snapshot } from "../src/lib/lastcall";
import { explorerTx, market, type Config } from "../src/lib/chain";
import { oracleKey } from "../src/lib/demo-keys";

try { process.loadEnvFile(".env.local"); } catch { /* optional: RPC=<dedicated endpoint> */ }
async function main() {
  const cfg: Config = JSON.parse(readFileSync(join(process.cwd(), "src/lib/lastcall.json"), "utf8"));
  if (!cfg.oracle) throw new Error("market not provisioned: run scripts/lastcall-seed.ts first");
  const usd = Number(process.argv[2]);
  if (!(usd > 0)) throw new Error("usage: lastcall-price.ts <price in USD>");
  const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
  const mk = market(cfg);
  const oracle = oracleKey();
  const before = (await snapshot(conn, mk)).price;
  const { sig } = await sendTx(conn, [setPriceIx(mk, oracle.publicKey, BigInt(Math.round(usd * 1000)))], [oracle]);
  console.log(`mark $${fmtPrice(before)} -> $${usd.toFixed(2)}  ${explorerTx(sig)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
