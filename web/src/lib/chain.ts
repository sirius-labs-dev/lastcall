// The deployed devnet market (written by scripts/lastcall-seed.ts) and the PUBLIC keys of the demo
// identities (oracle, keeper, six traders). Their secret keys are server-side only: see demo-keys.ts.
import "./polyfill";
import { Connection, PublicKey } from "@solana/web3.js";
import configJson from "./lastcall.json";
import type { Market } from "./lastcall";

export interface Config {
  cluster: string; rpcUrl: string; symbol: string;
  programId: string; tornaProgramId: string; marketId: string; creator: string;
  longTreeId: number; shortTreeId: number; mmrBps: number; rewardBps: number;
  oracle: string | null; keeper: string | null; traders: string[];
  /** the market's resting price in milli-USD (what Reset returns to); $140 if absent */
  anchor?: string;
  /** set when the book was seeded from a snapshot of real positions */
  replay?: { source: string; slot: number; fetchedAt: string; count: number };
}
export const CONFIG = configJson as Config;
export const isProvisioned = (): boolean => CONFIG.programId !== "" && CONFIG.creator !== "";

export const market = (c: Config = CONFIG): Market => ({
  program: new PublicKey(c.programId), torna: new PublicKey(c.tornaProgramId),
  marketId: BigInt(c.marketId), creator: new PublicKey(c.creator),
  longTreeId: c.longTreeId, shortTreeId: c.shortTreeId, mmrBps: c.mmrBps, rewardBps: c.rewardBps,
});

// The browser talks to our own /api/rpc proxy (cached, rate-limited, method-whitelisted) so a
// page full of visitors does not trip the public endpoint's per-IP limit.
export const rpcUrl = (): string => {
  if (process.env.NEXT_PUBLIC_RPC_URL) return process.env.NEXT_PUBLIC_RPC_URL;
  if (typeof window !== "undefined") return `${window.location.origin}/api/rpc`;
  return process.env.RPC_URL ?? process.env.RPC ?? CONFIG.rpcUrl;
};
let _conn: Connection | undefined;
export const connection = (): Connection => (_conn ??= new Connection(rpcUrl(), "confirmed"));

export const shorten = (s: string): string => `${s.slice(0, 4)}…${s.slice(-4)}`;
const EXPLORER = "https://explorer.solana.com";
export const explorerAddr = (addr: string): string => `${EXPLORER}/address/${addr}?cluster=devnet`;
export const explorerTx = (sig: string): string => `${EXPLORER}/tx/${sig}?cluster=devnet`;
