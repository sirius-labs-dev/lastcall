# Lastcall: hackathon submission text

Copy-paste fields for the Solana "Perps and Prediction Markets" hackathon form.

---

## Project name

Lastcall

## One sentence

An on-chain liquidation book for perps: positions sit in a B+ tree sorted by liquidation price,
so keepers read the next liquidations straight from the accounts, with no indexer, and the
program checks the price before it pays.

## Track / topic

Perps: liquidations and keepers.

## Short description (about 100 words)

Perps keepers find liquidations by scanning every open position with an off-chain indexer, and
they fall behind exactly when the market moves fast. Lastcall moves that work on-chain. Each
market is two B+ trees, longs and shorts, whose key is the position's liquidation price. When
the price moves, the positions that crossed are the first entries of the tree. A keeper reads
them in two RPC calls and calls a permissionless `liquidate`; the program re-checks every
position against the price account, removes the crossed ones, pays the keeper and sends the
rest to an insurance account. It runs on devnet with a live liquidation map. An exchange
integrates it with three CPI calls: open, update, close.

## Long description (about 300 words)

**Problem.** A perps exchange is only as safe as its liquidations. Today a keeper learns who is
under water by indexing every open position off-chain and recomputing health on each price
tick. That indexer is the slow, fragile part of the system, and it is late exactly during
volatility. Late liquidations become bad debt.

**What Lastcall does.** It stores positions on-chain already sorted by the one number that
matters to a keeper: the liquidation price. A market is two B+ trees (longs and shorts). The
program computes each position's liquidation price from entry, size and collateral and uses it
as the tree key, so the next position to be liquidated is always the first key. "Who does this
price liquidate?" stops being a scan and becomes "read the front of the tree".

**Liquidation.** `liquidate` is permissionless. The keeper passes the leaves at the front of the
tree. The program verifies they really are the front (leftmost pointer, then the leaf chain),
compares every position with the price account, removes the ones that crossed, pays the keeper
a share of that position's collateral and sends the rest to the market's insurance account. If
nothing has crossed, the call fails. A keeper cannot liquidate a healthy position.

**Why Solana.** The tree is built on Torna, where every tree node is its own account. Collateral
sits in a per-owner margin account, not a shared vault. Two traders whose positions land in
different leaves write disjoint accounts, so their opens and margin updates do not block each
other and can land in the same slot.

**The demo.** The web page shows the liquidation map (the tree itself, read from accounts), lets
you move a demo price, and has a demo keeper. The book is seeded with 36 real Jupiter Perps
positions from a mainnet snapshot, replayed on devnet at the same liquidation prices and
reduced size. Drop the price and the positions at the front are
liquidated in real devnet transactions, each with an explorer link. A second tab draws the same
map from real open SOL positions on Jupiter Perps, read once from mainnet accounts (read-only,
approximate liquidation prices, no connection to Jupiter).

**Honest scope.** Lastcall is an engine an exchange plugs in, not an exchange. The demo price
comes from a controlled account, and everything is on devnet.

## What we built this week, and what existed before

Built during the hackathon:

- The `lastcall` on-chain program (native Rust): market setup, risk engine, open / update /
  close position, price account, permissionless on-chain-checked liquidation, keeper rewards,
  insurance account
- A TypeScript client that mirrors the program, including a two-call book reader and the
  liquidation builder
- Scripts: market bring-up and seeding, keeper bot, price mover, smoke test, an SBPF v3 program
  deployer, and a read-only snapshot of real open SOL positions from Jupiter Perps on mainnet
- The web app: live liquidation map, price controls, demo keeper, activity feed with explorer
  links, tree view, and the server routes that sign the demo transactions
- The devnet deployment and demo market

Existed before the hackathon and used as open-source dependencies:

- Torna, the on-chain B+ tree engine (devnet program `C2vPNBochYrcF4yCHDrtn9SPXUobsjrfPnZ2RPHUcAN5`)
- `torna-cpi` 0.1 (crates.io) and `torna-sdk` 0.1 (npm)
- TornaDEX, Torna's reference order book and demo site
- Source: https://github.com/nzengi/torna

No Torna code is copied into the Lastcall repository. The web scaffold with its RPC proxy route
and the tree bring-up sequence were adapted from Torna's open-source demo.

## How to try it (3 steps)

1. Open https://lastcall-perps.vercel.app. No wallet is needed: the site's server signs with throwaway devnet
   demo keys, and the browser only reads.
2. Press "Crash SOL −5%" (or one of the smaller price buttons). The mark line moves into the long
   positions, and the demo keeper liquidates the ones it crossed. Each event in the feed links
   to the transaction on Solana Explorer.
3. Press "Open 6 positions at once" to see six traders write at the same moment, and
   "Reset to $60.49 and refill" to bring the price back and reopen the replayed positions a crash took (at most once a minute).

## How a perps exchange integrates Lastcall

The exchange keeps its own matching, funding and settlement, and calls Lastcall by CPI at three
moments: `OpenPosition` when a position opens, `UpdatePosition` when margin changes (the
position is re-filed at its new liquidation price), and `ClosePosition` when it closes. The
trader's signature carries through the CPI, and the call chain (exchange, Lastcall, Torna,
System program) is four levels, inside Solana's limit. `Liquidate` is permissionless: keepers
read the front of the tree from accounts and call it directly, and the program checks every
position against the price before paying. The README has a Rust `invoke` example with the exact
wire format and a keeper example in TypeScript. This describes how to integrate; no exchange
has integrated Lastcall yet, and there is no published CPI crate yet.

## Would real people use it?

The users are perps protocol teams and the keeper operators who serve them. A protocol that
stores positions through Lastcall gets a liquidation queue that is always sorted and readable
from accounts, so any keeper with an RPC connection can liquidate without building or trusting
an indexer. More keepers can compete, they see the same queue, and the on-chain check means the
protocol does not have to trust any of them. Traders get a public liquidation map that is the
actual on-chain state, not a third-party estimate. What stands between this demo and that use
is integration work we name openly: an oracle price instead of the demo account, partial
liquidations, and a host exchange that routes its margin changes through the book. No exchange
has integrated it yet.

## Technology

- Solana program in native Rust (`solana-program` 3.0, no Anchor), built as SBPF v3
- Torna B+ tree engine through `torna-cpi` (cross-program calls signed by a market PDA)
- TypeScript, `@solana/web3.js`, `torna-sdk`
- Next.js 16, React 19, Tailwind CSS 4
- Devnet

## Links

- Live demo: https://lastcall-perps.vercel.app
- Repository: https://github.com/sirius-labs-dev/lastcall (currently private)
- Program on Solana Explorer: https://explorer.solana.com/address/4UVaDBJ6JdcTmCA1dfYeCSu6JU4ymxaCZLqrhF6c2Btu?cluster=devnet
- Demo keeper (every liquidation transaction): https://explorer.solana.com/address/EELWac94mxx5ksknp9QdD2XeuoUr7b6z8JDPFTmbzrkk?cluster=devnet
- A liquidation transaction: https://explorer.solana.com/tx/3D4WVZoh3ptmSEfVMijwivpcvwhaY8NRxDohcdaPTkzfFcbJbAUd9v4t97sqJDkW4XCpKTceTu8pFA61KWriMg9m?cluster=devnet
- Torna (dependency): https://github.com/nzengi/torna

## Honest limits

- An engine for exchanges, not an exchange: no matching, funding or PnL settlement.
- The price is a demo account written by a controlled key. An oracle read (Pyth) is next.
- Devnet only. Collateral is devnet lamports standing in for dollars.
- Whole-position liquidation only: 5% of collateral to the keeper, the rest to insurance.
- Leaves emptied by liquidations stay in the tree until reclaimed.
- Demo transactions are signed by throwaway devnet keys held on the site's server, so visitors
  need no wallet.
- The mainnet position snapshot is public on-chain data read once, with approximated
  liquidation prices. It is not a live feed and not a partnership with Jupiter. Liquidations
  only ever run on the devnet book.
- Any signer can open a position on the demo market; an exchange integration needs a caller
  check that is not built yet.
- Not audited.

## Next steps

- Pyth price read in place of the demo price account
- A caller check and a small `lastcall-cpi` crate for exchange programs
- Keep the mainnet map fresh on a schedule and add a second venue (Drift)
- Partial liquidations and a separate liquidation penalty
- Funding and PnL settlement hooks for a host exchange
- Reclaiming empty leaves
