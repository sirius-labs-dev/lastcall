// Demo signing keys. SERVER AND SCRIPTS ONLY: never import this from a client component.
//
// The oracle, the keeper and the six demo traders are throwaway devnet identities. Their secret
// keys live in web/.env.local (gitignored) and in the host's environment, never in the repo or in
// the browser bundle. src/lib/lastcall.json carries the matching public keys only.
import { Keypair } from "@solana/web3.js";

const decode = (b64: string): Keypair => Keypair.fromSecretKey(Uint8Array.from(Buffer.from(b64.trim(), "base64")));
const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: add it to web/.env.local (scripts/lastcall-seed.ts writes it at bring-up)`);
  return v;
};

export const encodeKey = (k: Keypair): string => Buffer.from(k.secretKey).toString("base64");
export const oracleKey = (): Keypair => decode(need("DEMO_ORACLE_KEY"));
export const keeperKey = (): Keypair => decode(need("DEMO_KEEPER_KEY"));
export const traderKeys = (): Keypair[] => need("DEMO_TRADER_KEYS").split(",").map(decode);
