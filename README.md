# Lastcall

An on-chain liquidation book for perps on Solana. Positions are stored in a B+ tree sorted by
their liquidation price, so when the price moves, the positions that crossed are already the
first entries of the tree. A keeper reads them straight from the accounts, with no indexer, and
the program re-checks the price before it removes anything or pays anyone.

- Live demo: https://lastcall-perps.vercel.app
- Program (devnet): [`4UVaDBJ6JdcTmCA1dfYeCSu6JU4ymxaCZLqrhF6c2Btu`](https://explorer.solana.com/address/4UVaDBJ6JdcTmCA1dfYeCSu6JU4ymxaCZLqrhF6c2Btu?cluster=devnet)
- Built for the Solana "Perps and Prediction Markets" hackathon (topic: liquidations and keepers)
- Built on [Torna](https://github.com/nzengi/torna), an open-source on-chain B+ tree index, used here as a dependency

## The problem

A perps keeper has to know which positions are under water. Today that means running an
off-chain indexer over every open position, recomputing health on each price tick, and racing
to send the liquidation. The indexer is the slow and fragile part, and it falls behind exactly
when the market moves fast, which is when liquidations matter most. Late liquidations turn into
bad debt for the exchange.

## The idea

Do the sorting once, on-chain, at the moment a position is opened or its margin changes.

A market is two Torna B+ trees, one for longs and one for shorts. The key of a position is its
liquidation price:

```
longs  : key = u64::MAX - liq_price   -> leftmost = highest liq price = first to go as price FALLS
shorts : key = liq_price              -> leftmost = lowest  liq price = first to go as price RISES
```

So "which positions does this price liquidate?" is not a scan. It is the front of the tree.
A keeper reads the leftmost leaves, and if the mark price has crossed them, calls `liquidate`.
The liquidation map on the demo page is not a chart computed from an index. It is the tree,
read leaf by leaf.

```
 trader ──> perp DEX program ──CPI──> Lastcall ──CPI──> Torna trees (one account per node)
            open / margin change /    risk engine,       longs : by liq price, highest first
            close                     margin accounts    shorts: by liq price, lowest first
                                          ▲                        │
                                          │ Liquidate              │ read the leftmost leaves
                                          └──────── keeper <───────┘ (2 RPC calls, no indexer)
```

In the demo there is no DEX in front: demo traders call Lastcall directly.

## How it works

### Position layout

```
key   (32 B): sort_be(8) | owner[0..16] | nonce_be(8)
value (64 B): owner(32) | size_be(8) | collateral_be(8) | entry_be(8) | margin_bump(1) | side(1) | pad(6)
```

Tree fanout is 8, so a leaf account holds up to 8 positions. Each tree starts with one
zero-size sentinel entry at its far end, which `liquidate` skips.

### Risk engine

One integer function, in the program, mirrored byte for byte in the TypeScript client. The
liquidation price is always computed by the program from entry, size and collateral. The trader
never supplies it.

```
maint   = entry * mmr_bps / 10_000
cushion = collateral * 1_000_000 / size          (price distance the margin covers)

long  : liq = entry + maint - cushion            liquidated when price <= liq
short : liq = entry - maint + cushion            liquidated when price >= liq
```

Demo units: price is milli-USD per contract, size is micro-contracts, collateral is lamports
standing in for milli-USD. The demo market uses a 2.5% maintenance margin (`mmr_bps = 250`).
Example: a 10x long entered at $140.00 has `liq = 140 + 3.50 - 14.00 = $129.50`.

### Accounts

All program-owned PDAs, seeded by the market id (u64, little endian):

| Account | Seeds | Contents |
|---|---|---|
| Market config | `["lc", market]` | admin, price authority, Torna program, the two tree headers, mmr, reward |
| Price | `["price", market]` | price, slot, sequence number |
| Insurance | `["ins", market]` | liquidation count, rewards paid, collateral collected (and the lamports) |
| Book authority | `["book", market]` | no data; the PDA that signs every Torna call, sole writer of both trees |
| Margin | `["margin", market, owner]` | no data; holds that owner's collateral lamports |

The tree nodes themselves (header, allocator, one account per node) belong to the Torna
program. `init` only accepts headers whose authority is the book PDA and that start clean, so
nobody can pre-seed positions that have no margin behind them.

### Instructions

| # | Instruction | Who | What it does |
|---|---|---|---|
| 0 | `Init` | admin | Binds two clean Torna trees to a new market, creates config, price and insurance accounts |
| 1 | `OpenPosition` | trader | Escrows collateral into the owner's margin PDA, computes the liquidation price, inserts the position at that price |
| 2 | `UpdatePosition` | owner | Adds or removes collateral. The liquidation price moves, so the position is re-keyed (removed and re-inserted). Cannot withdraw into liquidation |
| 3 | `ClosePosition` | owner | Removes the position and returns the collateral |
| 4 | `SetPrice` | price authority | Publishes the mark price (a controlled key in this demo) |
| 5 | `Liquidate` | anyone | Sweeps the front of a tree, removes every crossed position (up to 8 per call), pays the keeper, sends the rest to insurance |
| 6 | `SweepInsurance` | admin | Withdraws from the insurance account, never below rent |

Custom errors: `6000` price moved since the position was priced, `6001` position would be
liquidatable immediately, `6002` nothing to liquidate, `6003` leverage out of range, `6004` not
the position owner.

### Hot path and cold path

- Hot: the target leaf has room. The program calls Torna `insert_fast`, which writes only that
  leaf. The tree header is read-only.
- Cold: the target leaf is full and must split. The program calls Torna `insert_cold`, which
  also writes the header and the allocator and creates a new node account. The owner pays the
  new node's rent. `OpenPosition` and `UpdatePosition` both support the cold path; the client
  picks it automatically.

### Liquidation is permissionless and checked on-chain

`Liquidate` does not trust the keeper. The keeper passes the leaves it wants swept; the program
requires that the first one is the header's leftmost leaf, that each next one is the previous
leaf's `next_leaf`, and that all of them are nodes of the tree bound to this market. It then
compares every position with the price account, in tree order, and stops at the first position
that has not crossed (the tree is globally sorted, so nothing behind it has crossed either).

For each crossed position it removes the entry, pays the keeper `reward_bps` of that position's
collateral (5% in the demo) out of that position's own margin account, and sends the remainder
to the insurance account. If nothing at the front has crossed, the instruction fails with
`6002`. A keeper cannot liquidate a healthy position, and cannot be paid for doing nothing.

The instruction returns, as return data, the owner, liquidation price, size, collateral and
reward of each position it liquidated.

### Why writes run in parallel

Every tree node is its own Solana account, the book authority is a read-only PDA signer, and
collateral sits in a per-owner margin account instead of a shared vault. A hot `OpenPosition`
writes three accounts: the owner, the owner's margin PDA and one leaf. Two traders whose
positions land in different leaves have disjoint write sets, so their transactions do not lock
each other and can commit in the same slot. Two positions that land in the same leaf serialize,
and so do splits (they write the header). `Liquidate` writes the market's insurance account, so
liquidations of one market run one after another, which is the intended order anyway.

### What a keeper does

The whole keeper is [`web/scripts/lastcall-keeper.ts`](web/scripts/lastcall-keeper.ts), about
60 lines. Each tick it reads the book in two RPC calls (`getMultipleAccounts` for price,
insurance, headers and allocators, then all node accounts), looks at the front of each tree,
and if the mark price has crossed the positions there, sends `Liquidate`. No indexer, no
database, no `getProgramAccounts`. Anyone can run it with any funded key. The demo site runs
the same step in a server route (`POST /api/keeper`).

## How a perps exchange integrates Lastcall

This section is about how to integrate. No exchange has integrated Lastcall yet.

An exchange keeps its own matching, funding and settlement. It hands Lastcall one job: keep
every open position filed under its liquidation price, and let anyone liquidate what crossed.
The exchange's program calls Lastcall by CPI at three moments:

| Exchange event | Lastcall instruction |
|---|---|
| A position is opened | `OpenPosition` (discriminator `1`) |
| Margin is added or removed, so the liquidation price moves | `UpdatePosition` (`2`) |
| The position is closed | `ClosePosition` (`3`) |

`Liquidate` (`5`) is not called by the exchange. It is permissionless and keepers call it
directly.

### Calling `OpenPosition` from another program

There is no published `lastcall-cpi` crate yet, so the instruction is built by hand. All
integers in instruction data are little endian (the big-endian fields are only inside the tree
key and value). This is the hot path; field order and account order are the ones in
[`src/lib.rs`](src/lib.rs).

```rust
// data: [1][side u8][market_id u64][size u64][collateral u64][nonce u64][entry_price u64][cold u8]
let mut data = vec![1u8, side];                        // OPEN; side 0 = long, 1 = short
for v in [market_id, size, collateral, nonce, entry_price] { data.extend_from_slice(&v.to_le_bytes()); }
data.push(0);                                          // 0 = hot path (the leaf has room)

// accounts: [owner(s,w), cfg, price, book_pda, torna, header, margin(w), system, path(root..leaf, leaf w)]
let ro = |a: &AccountInfo| AccountMeta::new_readonly(*a.key, false);
let mut metas = vec![AccountMeta::new(*owner.key, true), ro(cfg), ro(price), ro(book_pda), ro(torna),
                     ro(header), AccountMeta::new(*margin.key, false), ro(system)];
metas.extend(path[..path.len() - 1].iter().map(ro));   // inner tree nodes, read-only
metas.push(AccountMeta::new(*path[path.len() - 1].key, false)); // the leaf: the only node written
invoke(&Instruction { program_id: LASTCALL_ID, accounts: metas, data }, account_infos)?;
```

Notes for an integrator:

- `owner` must be a signer. The trader's signature on the outer transaction carries through
  the CPI, so the exchange does not need a PDA to sign for them.
- `entry_price` must equal the market's price account, otherwise the call fails with `6000`.
  `nonce` is any number that makes the key unique per owner.
- The tree path (root to leaf) is resolved off-chain by the client, the same way the
  TypeScript client here does it with `torna-sdk`, and passed in as accounts. If the target
  leaf is full, the client sets `cold = 1` and passes the allocator and spare node accounts
  (layout in the doc comment of `open` in `src/lib.rs`).
- Call depth: exchange -> Lastcall -> Torna -> System program (Torna creates a node account on
  a split). That is four levels counting the exchange's own instruction, which is inside
  Solana's limit on nested program calls.
- What an integration still needs from Lastcall, and is not built: a caller check so that only
  the host exchange can open or change positions in its market (today any signer can call
  `OpenPosition` on the demo market), an oracle price instead of the demo price account, and
  partial liquidation. PnL settlement stays in the exchange.

### Reading the front of the tree as a keeper

These are the real functions of [`web/src/lib/lastcall.ts`](web/src/lib/lastcall.ts):

```ts
import { Connection, Keypair } from "@solana/web3.js";
import { LONG, SHORT, cuLimit, liquidatable, liquidateIx, sendTx, snapshot, type Market } from "./lastcall";

async function keeperStep(conn: Connection, mk: Market, keeper: Keypair) {
  const snap = await snapshot(conn, mk);                  // the whole book: two RPC calls
  for (const side of [LONG, SHORT] as const) {
    if (liquidatable(snap, side).length === 0) continue;  // the front of this tree has not crossed
    const built = await liquidateIx({ snap, mk, side, keeper: keeper.publicKey, max: 4 });
    if (built) await sendTx(conn, [cuLimit(), built.ix], [keeper]);
  }
}
```

`liquidatable` walks the positions in tree order and stops at the first one the mark price has
not crossed. `liquidateIx` turns the crossed positions into one `Liquidate` instruction with
their leaves and margin accounts.

## What is new this week, and what already existed

Hackathon rules score only the work done during the hackathon, so this is the exact split.

**Already existed before the hackathon (not our submission, used as open-source dependencies):**

- The Torna engine: the on-chain B+ tree program, deployed on devnet at
  `C2vPNBochYrcF4yCHDrtn9SPXUobsjrfPnZ2RPHUcAN5`
- `torna-cpi` 0.1 on crates.io: the Rust crate for calling Torna from another program
- `torna-sdk` 0.1 on npm: the TypeScript client that resolves tree paths
- TornaDEX, Torna's reference order book and demo site
- Source: https://github.com/nzengi/torna (MIT)

**Written this week (the submission):**

- The `lastcall` program ([`src/lib.rs`](src/lib.rs)): market setup, the risk engine,
  open / update / close, the price account, permissionless on-chain-checked liquidation, keeper
  rewards, the insurance account
- The TypeScript client ([`web/src/lib/lastcall.ts`](web/src/lib/lastcall.ts)): instruction
  builders, the two-call book reader, the liquidation builder
- The scripts in [`web/scripts/`](web/scripts): market bring-up and seeding, keeper bot, price
  mover, owner-flow smoke test, a program deployer for SBPF v3, and a read-only mainnet
  position snapshot
- The web app in [`web/`](web): the live liquidation map, price controls, demo keeper,
  activity feed with explorer links, tree view, and the server routes behind them
- The devnet deployment and market

No Torna code is copied into this repository. Torna is pulled from crates.io and npm. Two
things were adapted from Torna's open-source demo site rather than written from scratch: the
Next.js project scaffold with the server-side RPC proxy route, and the tree bring-up sequence
(init tree, insert sentinel, transfer authority to a PDA). The header and node byte offsets in
`src/lib.rs` mirror Torna's published account layout.

## Devnet deployment

| What | Address |
|---|---|
| Lastcall program | [`4UVaDBJ6JdcTmCA1dfYeCSu6JU4ymxaCZLqrhF6c2Btu`](https://explorer.solana.com/address/4UVaDBJ6JdcTmCA1dfYeCSu6JU4ymxaCZLqrhF6c2Btu?cluster=devnet) |
| Torna engine (pre-existing) | [`C2vPNBochYrcF4yCHDrtn9SPXUobsjrfPnZ2RPHUcAN5`](https://explorer.solana.com/address/C2vPNBochYrcF4yCHDrtn9SPXUobsjrfPnZ2RPHUcAN5?cluster=devnet) |
| Demo keeper | [`EELWac94mxx5ksknp9QdD2XeuoUr7b6z8JDPFTmbzrkk`](https://explorer.solana.com/address/EELWac94mxx5ksknp9QdD2XeuoUr7b6z8JDPFTmbzrkk?cluster=devnet) |
| Demo price authority | [`H8MoTyWbtdYMjJmtx51nvWTUqcTFyj6SC5FUNRUZczjq`](https://explorer.solana.com/address/H8MoTyWbtdYMjJmtx51nvWTUqcTFyj6SC5FUNRUZczjq?cluster=devnet) |

Market id `7103` (SOL-PERP demo): long tree id `7103`, short tree id `7104`, maintenance margin
2.5%, keeper reward 5% of the liquidated collateral. Its resting price is $60.49, the SOL mark of
the mainnet snapshot its book was seeded from (see "Real position data" below). An earlier test
market, `7101`, rested at $140.00 with random positions and is no longer shown by the site.

### Transactions you can check

All on devnet, all from December 8, 2026.

Program:

- First deploy: [`3PBcTaxW…`](https://explorer.solana.com/tx/3PBcTaxWB6JUcUhiXoFvYggnh2hPb4V7ZBnRQeFPFdG5seTq7WvbU2ZyuyKLt1NYfYinJqdqBxwHxGobshaPVtLu?cluster=devnet)
- Upgrade (split path for `UpdatePosition`): [`3RXiX2sv…`](https://explorer.solana.com/tx/3RXiX2svyw4YLfaGgpv7MrGxuwBvA1bBWFFQhUEWV3SzxcKTbdt3RBkSSZFxcVsbn4e1GCZUeRd5KmQ3DY5BB7HR?cluster=devnet)

A liquidation run on the current market (`7103`) from the web page. The −5% button (now "Crash SOL −5%") moved the
mark from $60.49 to $57.47, and the demo keeper liquidated the 10 longs it crossed in 3
transactions:

- SetPrice, slot 530926821: [`5XfbgLKM…`](https://explorer.solana.com/tx/5XfbgLKMBkjyKzktdMPBwGG7M68nkzknrQHFKCrGKzVxS9siYtVPsVhwHzPzJScbBbvu8v98PdxUDP2QujKyjoWh?cluster=devnet)
- Liquidate, slot 530926829: [`5fgxDK45…`](https://explorer.solana.com/tx/5fgxDK45z74azVFFDpNoeMBF9u7oBJpDeA8G6JqiYWeXWDVqBpPUTPavAHoTEfVmxATT7S2btKJ8MYGVDLcHRdac?cluster=devnet)
- Liquidate, slot 530926839: [`3J3sVnaT…`](https://explorer.solana.com/tx/3J3sVnaTccZWr9dLjcu5FouJBMTBqmqm2YY6Y3CS8YdpkyqYVPEmnvVm1Bb96t5mrNGunZczCSszErk8LXdV5vWf?cluster=devnet)
- Liquidate, slot 530926852: [`4MtpXmPn…`](https://explorer.solana.com/tx/4MtpXmPnhi9LJeuzXxzz9tJcUkbXsnFYLtn6mCTfc3fzsivVVisEmLVVyzVdLoQu4h7mckXounK5keGeoJz8ui4b?cluster=devnet)

The runs below were made earlier the same day on the first test market (`7101`, resting price
$140.00, random demo positions). Same program, same keeper.

A liquidation run from the command line. The price authority moved the mark from $140.00 to
$135.80, and the keeper script liquidated 10 longs in 3 transactions:

- SetPrice, slot 530920144: [`VDugUSSb…`](https://explorer.solana.com/tx/VDugUSSbSDmNsmEuHkVqbwZ3FLGUXukLZ8u2GiBYQYDiBy8CmuyriZd6CWnp3FdFK4anoLWDTK1qM7Y7sToszoZ?cluster=devnet)
- Liquidate, slot 530920155: [`3D4WVZoh…`](https://explorer.solana.com/tx/3D4WVZoh3ptmSEfVMijwivpcvwhaY8NRxDohcdaPTkzfFcbJbAUd9v4t97sqJDkW4XCpKTceTu8pFA61KWriMg9m?cluster=devnet)
- Liquidate, slot 530920162: [`5q6MteZr…`](https://explorer.solana.com/tx/5q6MteZrrwq2TS1MQunbsCd5fLe6j9v9vJ7uN2WsBB5YQ9bsg3dmnJ58xkUGdXCdd8iv1FqfvFJJ2wSGyh2Gvoy7?cluster=devnet)
- Liquidate, slot 530920170: [`3S8uC2QW…`](https://explorer.solana.com/tx/3S8uC2QW6aLR3ZznBYNLaPXbQ2JmV6cgD6nuqewJh3qyPcVn43SVuMXTZDC2uHPtU2t4VEBSzPAwsHdR94C8RUeH?cluster=devnet)

A liquidation run from the web page (a price button, then the demo keeper), 7 longs in 2
transactions:

- SetPrice, slot 530920465: [`63LXRPVB…`](https://explorer.solana.com/tx/63LXRPVBWyHfnJsPBVJdXPfy9234MQ4C5esskFRAi3yMqi3fvxQAatvZBeuaxzs2J8MZsEbAfiqwDnfLeQEaUJcA?cluster=devnet)
- Liquidate, slot 530920472: [`41nsi6k1…`](https://explorer.solana.com/tx/41nsi6k1KxdHzEupxGDxXRW2xjzRG1km1Ng7UA9No4ULZQeVezeudnEL7QZ8jLWjbWTLVnDejwng4ccM1SxsqNXA?cluster=devnet)
- Liquidate, slot 530920482: [`4Qt3DPH7…`](https://explorer.solana.com/tx/4Qt3DPH7crgq4ydKLTrVLGpPWe1tiuzXuupdwzL1BrA6XHMg4geLwvHwbk1PyrEcSFohRU27QcFVSeEY7VtakrGH?cluster=devnet)

The owner flow, from `scripts/lastcall-smoke.ts` (one trader, one position):

- Open a 10x long: [`NFoVPSfF…`](https://explorer.solana.com/tx/NFoVPSfFwaAkkmXhXYVy1LnbXg5rVCRjbzJzJybNNxQ8eZj796xpBBgMwtxE9xaNB4VXp8yc1fw8DvjpYy4xxB3?cluster=devnet)
- Add collateral (liquidation price $121.85 to $115.26, position re-keyed): [`4KQBEQVQ…`](https://explorer.solana.com/tx/4KQBEQVQypwEyfdrNqHjtMr9zXyJUeRpu6iAi4s2MtoU633Ad6559xHnjRrY6Zm3FiSXk38z9U1kcpeh5TAxRvUd?cluster=devnet)
- Remove collateral ($115.26 to $118.55): [`3AcSaGpe…`](https://explorer.solana.com/tx/3AcSaGpe9CZZqtsBwWSQXMQGWeMMZTpw3ubBjVBGqF5YyWB1RTJxgxsJjhY6f95KmKJNsZ6NFL6oBhKQoUo6F7Aa?cluster=devnet)
- Close, collateral returned: [`2qNzPMMS…`](https://explorer.solana.com/tx/2qNzPMMSj37UNQPb1vnWzJNEKxFPnJ6WGdPqYupxoR6t6dGS7X6hjrg58BFr7KDYAi3j5uzQAuF2DL8mpR7dHErX?cluster=devnet)
- The same script then simulates a `Liquidate` against healthy positions and checks that the
  program refuses it with error `6002`. That is a simulation, so there is no transaction to link.

Every later liquidation is listed on the keeper's explorer page linked above.

## How the demo site is wired

Visitors need no wallet, and no secret key reaches the browser.

- The browser only reads. It talks to the site's own `/api/rpc` proxy, which forwards a
  whitelist of read-only RPC methods, caches identical reads and rate-limits each IP.
- Everything that signs runs in server routes, with throwaway devnet identities whose secret
  keys live in environment variables:
  - `POST /api/price` moves the demo mark price with a real `SetPrice` transaction. The caller
    picks a step (−5, −3, −1, +1, +3, +5 percent, or reset), never a price. One call moves the
    mark by at most 5%, the result stays within 25% of the market's resting price ($45.37 to
    $75.61 on the current market), and calls are spaced by a
    cooldown, so one visitor cannot wreck the demo for the next.
  - `POST /api/open` has the six demo traders each open one position at the same moment, and
    reports which leaf each transaction wrote and which slot it landed in. Also on a cooldown.
  - `POST /api/keeper` is one keeper step: read the book, and if the front of a tree has
    crossed the mark price, send a single `Liquidate` transaction.
- [`web/src/lib/lastcall.json`](web/src/lib/lastcall.json) holds the deployed market and the
  public keys of the demo identities only.

## Real position data (mainnet, read-only)

[`web/scripts/mainnet-snapshot.ts`](web/scripts/mainnet-snapshot.ts) reads the open SOL perp
positions of Jupiter Perps on mainnet-beta (program
`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) and writes
`web/src/lib/mainnet-snapshot.json` with its source, slot and fetch time. It sends no
transaction. The snapshot in this repo was taken on December 8, 2026 at 19:09 UTC (slot
479104340): 2,830 open positions, of which the 1,500 largest by notional are kept. Owner
addresses are not stored.

The demo page shows it in a second tab of the map ("Real positions · mainnet snapshot"), with the
positions within 30% of the mark grouped into narrow price bands. That tab is a picture only:
its price cannot be moved and nothing in it can be liquidated.

Read these labels with it:

- It is public on-chain data read from mainnet. There is no partnership or integration with
  Jupiter.
- The liquidation prices in the snapshot are our approximation from entry, size and collateral.
  Accrued borrow fees and price impact fees are ignored, so real liquidation prices sit
  somewhat closer to the mark.
- Liquidations in the demo happen on the devnet book only. Nothing is ever sent to mainnet.
- The current demo market was seeded from this file. `lastcall-seed.ts --new-market --file ...`
  kept 36 of the positions (22 longs and 14 shorts, weighted to 3-10% from the mark, spread
  evenly, no randomness), and opened each one in the devnet book at the same liquidation price
  and a reduced size. The market's resting price is the snapshot's mark, so the two tabs of the
  map show the same price. Positions added later with the page's "Open 6 positions at once"
  button are random demo ones.

## Repository layout

```
Cargo.toml, src/lib.rs            the lastcall program (native Rust, no Anchor)
web/src/lib/lastcall.ts           TypeScript client, mirrors the program byte for byte
web/src/lib/chain.ts              devnet config, connection, explorer links
web/src/lib/lastcall.json         the deployed market and demo public keys (written by the seed script)
web/src/lib/demo-keys.ts          loads the demo signing keys from the environment (server and scripts only)
web/src/lib/mainnet-snapshot.json the mainnet position snapshot
web/src/app, web/src/components   the Next.js demo site
web/src/app/api/rpc               read-only RPC proxy (method whitelist, cache, rate limit)
web/src/app/api/price|open|keeper the server routes that sign demo transactions
web/scripts/deploy-program.ts     deploy or upgrade the program (SBPF v3)
web/scripts/lastcall-seed.ts      bring a market up, open demo positions
web/scripts/lastcall-keeper.ts    the keeper bot
web/scripts/lastcall-price.ts     move the demo mark price
web/scripts/lastcall-smoke.ts     owner flow + refusal test
web/scripts/mainnet-snapshot.ts   read-only snapshot of real open positions
```

## Build and run

### Program

Devnet now only accepts SBPF v3 programs (SIMD-0500), so the build targets v3 explicitly:

```bash
cargo-build-sbf --tools-version v1.58 --arch v3
```

This needs a recent `cargo-build-sbf` (3.1 was used here); platform-tools v1.58 are downloaded
on first use. The output is `target/deploy/lastcall.so`.

### Deploy or upgrade

`solana` CLI versions that cannot parse a v3 ELF refuse to deploy it. The repo ships a small
deployer that sends the upgradeable-loader instructions directly:

```bash
cd web
npm install
npx tsx scripts/deploy-program.ts
```

It reads the payer from `~/.config/solana/id.json` and the program keypair from
`deploy/lastcall-keypair.json` (not committed; generate your own to deploy your own copy). If
the program already exists it upgrades it.

### Environment

`web/.env.local` (gitignored) holds everything that must not be public. Values are never
committed.

```
RPC=<devnet RPC URL, used by the scripts>
RPC_URL=<devnet RPC URL, used by the server-side proxy and routes>
DEMO_ORACLE_KEY=<base64 secret key of the demo price authority>
DEMO_KEEPER_KEY=<base64 secret key of the demo keeper>
DEMO_TRADER_KEYS=<comma-separated base64 secret keys of the six demo traders>
```

The seed script generates the three `DEMO_*` values at market bring-up and writes them to
`web/.env.local`. The RPC variables are optional: without them everything falls back to the
public devnet endpoint, which rate-limits quickly. To host the site, set the same variables in
the host's environment (for example Vercel project environment variables). None of them is
exposed to the browser.

### Market, keeper, price

All scripts run from `web/` and read the demo keys from `web/.env.local`.

```bash
npx tsx scripts/lastcall-seed.ts           # bring the market up if needed, then open 36 positions
npx tsx scripts/lastcall-seed.ts --new-market --file src/lib/mainnet-snapshot.json
                                           # new market at the snapshot's mark, seeded from real positions
npx tsx scripts/lastcall-seed.ts --n 12    # open 12 more
npx tsx scripts/lastcall-keeper.ts         # run the keeper (add --once for a single pass)
npx tsx scripts/lastcall-price.ts 133.5    # set the demo mark price to $133.50
npx tsx scripts/lastcall-smoke.ts          # open, update, update, close, then the refusal test
npx tsx scripts/mainnet-snapshot.ts        # refresh the mainnet snapshot (read-only)
```

The seed script also accepts `--file <json>` with `{ mark, positions: [{ side, liq, notional }] }`
to seed the book from a list of positions instead of random ones.

### Web app

```bash
cd web
npm install
npm run dev
```

## Honest limits

- Lastcall is not an exchange. It is the liquidation engine an exchange would plug in. There is
  no matching, no funding and no PnL settlement here; closing a position returns its collateral.
  No exchange has integrated it.
- The price comes from a demo price account written by a controlled key, so that the demo can
  move it. Reading an oracle such as Pyth is the next step and only replaces that one account.
- Everything runs on devnet. Collateral is devnet lamports standing in for dollars.
- A liquidation takes the whole position: 5% of its collateral to the keeper, the rest to the
  insurance account. There is no partial liquidation yet.
- Any signer can open a position on the demo market. An exchange integration needs a caller
  check, which is not built.
- Torna's `delete_fast` does not rebalance, so leaves emptied by liquidations stay in the leaf
  chain. `Liquidate` walks over them, which costs accounts per transaction as they pile up.
- A transaction is built against a snapshot of the tree. If its leaf fills or splits before it
  lands, it fails cleanly and has to be rebuilt.
- The demo identities (price authority, keeper, six traders) are throwaway devnet keys held by
  the site's server so that visitors need no wallet. They hold no real funds.
- The mainnet snapshot is a point-in-time file with approximated liquidation prices, not a
  live feed.
- No audit.

## Next steps

- Read the mark price from Pyth instead of the demo price account.
- A caller check and a small `lastcall-cpi` crate, so an exchange program can integrate in a
  few lines.
- Keep the mainnet map fresh on a schedule and add a second venue (Drift).
- Partial liquidations and a liquidation penalty that is separate from the collateral.
- Funding and PnL settlement hooks for a host exchange.
- Reclaim empty leaves left behind by liquidations.

## Credits

Lastcall uses [Torna](https://github.com/nzengi/torna) (MIT licensed) as an open-source component,
through the published `torna-cpi` crate and `torna-sdk` package.
