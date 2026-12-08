// Reads real open SOL perp positions from Jupiter Perps on mainnet-beta and writes a liquidation
// map snapshot to src/lib/mainnet-snapshot.json. Read-only: it sends no transaction.
//
//   cd web && npx tsx scripts/mainnet-snapshot.ts            write the snapshot
//   cd web && npx tsx scripts/mainnet-snapshot.ts --probe    print a few decoded accounts, write nothing
//
// The RPC key comes from .env.local (RPC=...); the same Helius key serves mainnet on another host.
// The key is never printed: every error message is passed through mask().
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";

try { process.loadEnvFile(".env.local"); } catch {}

const PROGRAM = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const SOL_CUSTODY = "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz";
const SOL_MINT = "So11111111111111111111111111111111111111112";

// Position account (Anchor): 8 disc | owner 32 | pool 32 | custody 32 | collateralCustody 32 |
// openTime i64 | updateTime i64 | side u8 (1 long, 2 short) | price u64 | sizeUsd u64 |
// collateralUsd u64 | realisedPnlUsd i64 | cumulativeInterestSnapshot u128 | lockedAmount u64 | bump u8
const OFF_CUSTODY = 72;
const OFF_UPDATE = 144;
const OFF_SIDE = 152;
const SLICE_LEN = 8 + 1 + 8 + 8 + 8; // updateTime .. collateralUsd
const USD = 1e6;                      // price, sizeUsd and collateralUsd carry 6 decimals

// Simplified Jupiter Perps liquidation rule: a position is liquidated when collateral, after the
// closing fee and unrealised loss, falls below size / max leverage.
const CLOSE_FEE = 0.0006;      // 6 bps of size
const MAINT = 1 / 500;         // max leverage 500x
const KEEP = 1500;

const mask = (s: string) => s.replace(/api-key=[^\s"'&)]+/g, "api-key=***");

function mainnetUrl(): string {
  const raw = process.env.RPC ?? process.env.RPC_URL;
  if (!raw) throw new Error("RPC is not set in .env.local");
  const u = new URL(raw);
  u.host = "mainnet.helius-rpc.com";
  return u.toString();
}

async function rpc<T>(method: string, params: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(mainnetUrl(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    } catch (e) {
      throw new Error(mask(e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : String(e)));
    }
    if (res.status === 429 && attempt < 6) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(mask(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`));
    const body = JSON.parse(text) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(mask(`${method}: ${body.error.message}`));
    return body.result as T;
  }
}

const b58 = (bytes: Uint8Array) => new PublicKey(bytes).toBase58();
const discriminator = (name: string): string => {
  // base58 of the 8-byte Anchor discriminator, padded through PublicKey is wrong; encode by hand
  const d = createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + d.toString("hex")), out = "";
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of d) { if (byte === 0) out = "1" + out; else break; }
  return out;
};

type Row = { side: "long" | "short"; entry: number; notional: number; collateral: number; updated: number };

function decode(slice: Buffer): Row | null {
  const updated = Number(slice.readBigInt64LE(0));
  const side = slice[8];
  const price = Number(slice.readBigUInt64LE(9)) / USD;
  const size = Number(slice.readBigUInt64LE(17)) / USD;
  const collateral = Number(slice.readBigUInt64LE(25)) / USD;
  if (side !== 1 && side !== 2) return null;
  if (size <= 0 || price <= 0) return null;
  return { side: side === 1 ? "long" : "short", entry: price, notional: size, collateral, updated };
}

function liqOf(r: Row): number | null {
  const cushion = (r.collateral - r.notional * CLOSE_FEE - r.notional * MAINT) / r.notional;
  const liq = r.side === "long" ? r.entry * (1 - cushion) : r.entry * (1 + cushion);
  return Number.isFinite(liq) && liq > 0 ? liq : null;
}

async function markPrice(): Promise<{ price: number; source: string }> {
  const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`);
  if (!res.ok) throw new Error(`price api: HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, { usdPrice?: number }>;
  const price = body[SOL_MINT]?.usdPrice;
  if (!price || !(price > 0)) throw new Error("price api: no SOL price in the response");
  return { price, source: "Jupiter Price API v3 (lite-api.jup.ag), SOL/USD at fetch time" };
}

type GpaItem = { pubkey: string; account: { data: [string, string] } };

async function fetchPositions(): Promise<{ slot: number; items: GpaItem[] }> {
  const filters = [
    { memcmp: { offset: 0, bytes: discriminator("Position") } },
    { memcmp: { offset: OFF_CUSTODY, bytes: SOL_CUSTODY } },
  ];
  const out = await rpc<{ context: { slot: number }; value: GpaItem[] }>("getProgramAccounts", [
    PROGRAM,
    { encoding: "base64", commitment: "confirmed", withContext: true, filters, dataSlice: { offset: OFF_UPDATE, length: SLICE_LEN } },
  ]);
  return { slot: out.context.slot, items: out.value };
}

async function main() {
  const probe = process.argv.includes("--probe");
  if (probe) {
    // sanity: the custody account must exist and be owned by the perps program
    const info = await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [SOL_CUSTODY, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    console.log("custody owner:", info.value?.owner ?? "(missing)", "position disc (b58):", discriminator("Position"));
  }
  const t0 = Date.now();
  const [{ slot, items }, mark] = await Promise.all([fetchPositions(), markPrice()]);
  console.log(`fetched ${items.length} SOL position accounts at slot ${slot} in ${((Date.now() - t0) / 1000).toFixed(1)}s; mark $${mark.price.toFixed(2)}`);

  const rows: (Row & { liq: number })[] = [];
  let closed = 0, bad = 0;
  for (const it of items) {
    const buf = Buffer.from(it.account.data[0], "base64");
    if (buf.length < SLICE_LEN) { bad++; continue; }
    const r = decode(buf);
    if (!r) { closed++; continue; }
    const liq = liqOf(r);
    if (liq === null) { bad++; continue; }
    rows.push({ ...r, liq });
  }
  rows.sort((a, b) => b.notional - a.notional);
  console.log(`open ${rows.length}, closed/empty ${closed}, undecodable ${bad}`);

  if (probe) {
    for (const r of rows.slice(0, 12)) {
      console.log(`${r.side.padEnd(5)} entry $${r.entry.toFixed(2)}  size $${r.notional.toFixed(0)}  coll $${r.collateral.toFixed(0)}  lev ${(r.notional / r.collateral).toFixed(1)}x  liq $${r.liq.toFixed(2)}  updated ${new Date(r.updated * 1000).toISOString()}`);
    }
    const longs = rows.filter((r) => r.side === "long"), shorts = rows.filter((r) => r.side === "short");
    const sum = (a: Row[]) => a.reduce((s, r) => s + r.notional, 0);
    console.log(`longs ${longs.length} ($${(sum(longs) / 1e6).toFixed(1)}M)  shorts ${shorts.length} ($${(sum(shorts) / 1e6).toFixed(1)}M)`);
    const under = rows.filter((r) => (r.side === "long" ? r.liq >= mark.price : r.liq <= mark.price)).length;
    console.log(`already past the mark by this simplified rule: ${under}`);
    return;
  }

  if (rows.length === 0) throw new Error("no open positions decoded; not writing a snapshot");
  const kept = rows.slice(0, KEEP);
  const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
  const snapshot = {
    source: `Jupiter Perps (mainnet-beta), program ${PROGRAM}`,
    market: "SOL",
    fetchedAt: new Date().toISOString(),
    slot,
    mark: round(mark.price),
    note:
      `Position accounts with custody ${SOL_CUSTODY} and sizeUsd > 0, read with getProgramAccounts. ` +
      `Liquidation price is an approximation: entry x (1 -/+ (collateral - 0.06% close fee - size/500 maintenance) / size). ` +
      `Accrued borrow fees and price impact fees are ignored, so real liquidation prices sit somewhat closer to the mark. ` +
      `Mark price: ${mark.source}. Kept the ${kept.length} largest positions by notional out of totalOpen. Owner addresses are not stored.`,
    count: kept.length,
    totalOpen: rows.length,
    totalNotional: round(rows.reduce((s, r) => s + r.notional, 0), 0),
    keptNotional: round(kept.reduce((s, r) => s + r.notional, 0), 0),
    positions: kept.map((r) => ({ side: r.side, liq: round(r.liq), notional: round(r.notional), collateral: round(r.collateral), entry: round(r.entry) })),
  };
  const path = "src/lib/mainnet-snapshot.json";
  const json = JSON.stringify(snapshot);
  writeFileSync(path, json + "\n");
  console.log(`wrote ${path}: ${kept.length} of ${rows.length} open positions, ${(json.length / 1024).toFixed(0)} KB`);
}

main().catch((e) => {
  console.error(mask(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
