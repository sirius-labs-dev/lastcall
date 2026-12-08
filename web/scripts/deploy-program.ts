// Deploy (or upgrade) the Lastcall program with the upgradeable BPF loader, using plain
// loader instructions over RPC. Run from web/:   npx tsx scripts/deploy-program.ts
//
// Why this exists: devnet only accepts SBPF v3 programs now (SIMD-0500), and a `solana` CLI
// older than 4.3 cannot parse a v3 ELF, so `solana program deploy` refuses locally. This
// script does the same three steps the CLI does (create buffer, write chunks, deploy/upgrade)
// and lets the cluster do the verification.
//
// Build first, from the repo root:   cargo-build-sbf --tools-version v1.58 --arch v3
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY,
  Transaction, TransactionInstruction,
} from "@solana/web3.js";

try { process.loadEnvFile(".env.local"); } catch { /* optional: RPC=<dedicated endpoint> */ }
const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const BUFFER_META = 37;   // UpgradeableLoaderState::Buffer header
const PROGRAM_LEN = 36;   // UpgradeableLoaderState::Program
const HEADROOM = 16_384;  // room for upgrades without ExtendProgram
const CHUNK = 980;
const conn = new Connection(RPC, { commitment: "confirmed", disableRetryOnRateLimit: true });

const loadKp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function confirm(sig: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`tx failed: ${JSON.stringify(st.err)} ${sig}`);
    if (st && st.confirmationStatus !== "processed") return;
  }
  throw new Error(`not confirmed: ${sig}`);
}
async function send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 8 });
  await confirm(sig);
  return sig;
}

async function main() {
  const payer = loadKp(join(homedir(), ".config/solana/id.json"));
  const program = loadKp(join(process.cwd(), "../deploy/lastcall-keypair.json"));
  const elf = readFileSync(join(process.cwd(), "../target/deploy/lastcall.so"));
  console.log(`program ${program.publicKey.toBase58()}  elf ${elf.length} bytes  sbpf v${elf.readUInt32LE(48)}`);

  // 1) buffer (keypair kept on disk so an interrupted run can resume and nothing is stranded)
  const bufPath = join(process.cwd(), "../deploy/buffer-keypair.json");
  const buffer = existsSync(bufPath) ? loadKp(bufPath) : Keypair.generate();
  writeFileSync(bufPath, JSON.stringify(Array.from(buffer.secretKey)));
  const bufLen = BUFFER_META + elf.length;
  let acct = await conn.getAccountInfo(buffer.publicKey);
  if (acct && acct.data.length !== bufLen) throw new Error("stale buffer of a different size: close it or delete deploy/buffer-keypair.json");
  if (!acct) {
    await send([
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey,
        lamports: await conn.getMinimumBalanceForRentExemption(bufLen), space: bufLen, programId: LOADER,
      }),
      new TransactionInstruction({ // InitializeBuffer
        programId: LOADER, data: u32(0),
        keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
      }),
    ], [payer, buffer]);
    console.log("buffer", buffer.publicKey.toBase58());
  }

  // 2) write every chunk the buffer does not already hold; repeat until it matches the ELF
  const chunks = Math.ceil(elf.length / CHUNK);
  for (let round = 1; round <= 12; round++) {
    acct = await conn.getAccountInfo(buffer.publicKey);
    const have = acct!.data.subarray(BUFFER_META);
    const missing: number[] = [];
    for (let c = 0; c < chunks; c++) {
      const a = c * CHUNK, b = Math.min(a + CHUNK, elf.length);
      if (!have.subarray(a, b).equals(elf.subarray(a, b))) missing.push(c);
    }
    console.log(`round ${round}: ${chunks - missing.length}/${chunks} chunks in place`);
    if (missing.length === 0) break;
    if (round === 12) throw new Error("buffer still incomplete");
    // Paced, not parallel: the public endpoint allows ~40 sends per 10s per IP, and a burst that
    // trips it stalls long enough for the blockhash to expire. ~3 sends/s with a fresh blockhash
    // every 20 chunks lands a whole program in well under a minute.
    let bh = await conn.getLatestBlockhash("confirmed");
    for (let i = 0; i < missing.length; i++) {
      if (i > 0 && i % 20 === 0) bh = await conn.getLatestBlockhash("confirmed");
      const a = missing[i] * CHUNK, bytes = elf.subarray(a, Math.min(a + CHUNK, elf.length));
      const tx = new Transaction({ feePayer: payer.publicKey, ...bh }).add(
        new TransactionInstruction({ // Write { offset, bytes }
          programId: LOADER, data: Buffer.concat([u32(1), u32(a), u64(bytes.length), bytes]),
          keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }],
        }));
      tx.sign(payer);
      for (let t = 0; t < 5; t++) {
        try { await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 10 }); break; }
        catch { await sleep(1500); }
      }
      await sleep(300);
    }
    await sleep(3500); // let the writes land before re-reading
  }

  // 3) deploy, or upgrade if the program already exists
  const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBytes()], LOADER);
  const exists = await conn.getAccountInfo(program.publicKey);
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
  let sig: string;
  if (!exists) {
    sig = await send([
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey, newAccountPubkey: program.publicKey,
        lamports: await conn.getMinimumBalanceForRentExemption(PROGRAM_LEN), space: PROGRAM_LEN, programId: LOADER,
      }),
      new TransactionInstruction({ // DeployWithMaxDataLen
        programId: LOADER, data: Buffer.concat([u32(2), u64(elf.length + HEADROOM)]),
        keys: [
          meta(payer.publicKey, true, true), meta(programData, false, true), meta(program.publicKey, false, true),
          meta(buffer.publicKey, false, true), meta(SYSVAR_RENT_PUBKEY, false, false), meta(SYSVAR_CLOCK_PUBKEY, false, false),
          meta(SystemProgram.programId, false, false), meta(payer.publicKey, true, false),
        ],
      }),
    ], [payer, program]);
    console.log("deployed");
  } else {
    sig = await send([
      new TransactionInstruction({ // Upgrade
        programId: LOADER, data: u32(3),
        keys: [
          meta(programData, false, true), meta(program.publicKey, false, true), meta(buffer.publicKey, false, true),
          meta(payer.publicKey, false, true), meta(SYSVAR_RENT_PUBKEY, false, false), meta(SYSVAR_CLOCK_PUBKEY, false, false),
          meta(payer.publicKey, true, false),
        ],
      }),
    ], [payer]);
    console.log("upgraded");
  }
  writeFileSync(bufPath, JSON.stringify(Array.from(Keypair.generate().secretKey))); // next run starts a fresh buffer
  console.log(`https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  console.log(`https://explorer.solana.com/address/${program.publicKey.toBase58()}?cluster=devnet`);
}

main().catch((e) => { console.error(e); process.exit(1); });
