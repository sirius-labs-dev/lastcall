"use client";

// The whole product on one screen. The liquidation map IS the on-chain tree: everything is read
// from accounts every two seconds (two RPC calls, no indexer). The browser never signs anything:
// the price, open and keeper buttons call server routes that send real devnet transactions with
// throwaway demo keys kept on the server.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LONG, SHORT, type Side, type Snapshot,
  fmtPrice, fmtUsd, leverage, liqPrice, liquidatable, notional, snapshot,
} from "@/lib/lastcall";
import { CONFIG, connection, explorerAddr, explorerTx, isProvisioned, market, shorten } from "@/lib/chain";
import { replayWants, type Row } from "@/lib/replay";
import { Stage, type Bar } from "./Stage";
import { Trees, type LeafFx, type OpenNote } from "./TreeView";
import { Versus } from "./Versus";
import { Reveal, Roll, SectionHead, Ticker, type Tick } from "./Fx";

const POLL_MS = 2000;
const ANCHOR_MILLI = BigInt(CONFIG.anchor ?? "140000");
const ANCHOR = Number(ANCHOR_MILLI) / 1000;                 // the market's resting price, USD
const DEVNET_LO = ANCHOR * 0.7, DEVNET_HI = ANCHOR * 1.3;   // the devnet map shows it ± 30%
const SECONDARY = [-1, 1, 5];
const posId = (side: Side, liq: bigint, size: bigint, collateral: bigint) => `${side}:${liq}:${size}:${collateral}`;

type Event = { id: number; at: number; kind: "liq" | "price" | "open" | "warn"; text: string; sig?: string; side?: Side };
type OpenResult =
  | { ok: true; side: Side; sig: string; slot: number; leaf: string; cold: boolean; liq: string }
  | { ok: false; side: Side; error: string };
type Mainnet = {
  source: string; fetchedAt: string; slot: number; mark: number; note: string;
  count: number; totalOpen: number; totalNotional: number; keptNotional: number;
  positions: { side: "long" | "short"; liq: number; notional: number }[];
};
type RefillReply = { missing: number; opened: number; sigs: string[]; slots: number[]; skipped?: string; retryInMs?: number; error?: string };
type KeeperReply = {
  sig?: string; slot?: number; side?: Side; none?: boolean; busy?: boolean;
  victims?: { key: string; liq: string; leaf: string; notional: string; reward: string }[];
};

let eventId = 0;
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clock = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });

async function post<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : `request failed (${r.status})`);
  return j as T;
}

export function Desk() {
  if (!isProvisioned()) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-24 text-center text-muted">
        The devnet market has not been provisioned yet. Run <code className="nums text-fg">npx tsx scripts/lastcall-seed.ts</code> from <code className="nums text-fg">web/</code>.
      </div>
    );
  }
  return <LiveDesk />;
}

function LiveDesk() {
  const mk = useMemo(() => market(), []);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [readErr, setReadErr] = useState<string | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [keeperOn, setKeeperOn] = useState(true);
  const [pending, setPending] = useState<"price" | "reset" | "open" | null>(null);
  const [leafFx, setLeafFx] = useState<LeafFx>({});
  const [openNote, setOpenNote] = useState<OpenNote | null>(null);
  const [view, setView] = useState<"devnet" | "mainnet">("devnet");
  const [mainnet, setMainnet] = useState<Mainnet | null>(null);
  const [keeping, setKeeping] = useState(false);
  // counted from this tab's own transactions: every value comes back from a confirmed tx
  const [tally, setTally] = useState({ usd: 0, reward: 0, txs: 0, slots: [] as number[] });
  const count = useCallback((txs: number, slots: number[], usd = 0, reward = 0) => {
    setTally((t) => ({ usd: t.usd + usd, reward: t.reward + reward, txs: t.txs + txs, slots: [...new Set([...t.slots, ...slots])] }));
  }, []);
  const keeperBusy = useRef(false);
  const prev = useRef<Snapshot | null>(null);
  const fxN = useRef(0);

  const log = useCallback((e: Omit<Event, "id" | "at">) => {
    setEvents((cur) => [{ ...e, id: ++eventId, at: Date.now() }, ...cur].slice(0, 50));
  }, []);

  const flash = useCallback((hits: { leaf: string; kind: "par" | "ser" | "hit"; delay: number }[]) => {
    setLeafFx((cur) => {
      const out = { ...cur };
      for (const h of hits) out[h.leaf] = { kind: h.kind, n: ++fxN.current, delay: h.delay };
      return out;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await snapshot(connection(), mk);
      const old = prev.current;
      if (old) {
        // leaf accounts that lost a position since the last read light up in the tree view
        const alive = new Set([...next.long.positions, ...next.short.positions].map((p) => hex(p.key)));
        const lost = [...old.long.positions, ...old.short.positions].filter((p) => !alive.has(hex(p.key)));
        if (lost.length) flash(lost.map((p) => ({ leaf: `${p.side}:${p.leaf}`, kind: "hit" as const, delay: 0 })));
      }
      prev.current = next;
      setSnap(next);
      setReadErr(null);
    } catch (e) {
      setReadErr(e instanceof Error ? e.message : String(e));
    }
  }, [mk, flash]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  // ---- the keeper. The bot holds its key on the server; this tab only notices that the front of
  // a tree has crossed the mark and asks for one keeper step. That is the whole bot.
  useEffect(() => {
    if (!snap || !keeperOn || keeperBusy.current) return;
    if (!liquidatable(snap, LONG).length && !liquidatable(snap, SHORT).length) return;
    keeperBusy.current = true;
    setKeeping(true);
    (async () => {
      try {
        const r = await post<KeeperReply>("/api/keeper");
        if (r.sig && r.victims) {
          count(1, r.slot ? [r.slot] : [], r.victims.reduce((a, v) => a + Number(v.notional) / 1000, 0), r.victims.reduce((a, v) => a + Number(v.reward) / 1e9, 0));
          for (const v of r.victims) {
            log({
              kind: "liq", sig: r.sig, side: r.side,
              text: `${r.side === LONG ? "Long" : "Short"} liquidated at $${fmtPrice(BigInt(v.liq))} · ${fmtUsd(BigInt(v.notional))} notional · keeper +${(Number(v.reward) / 1e9).toFixed(6)} SOL · slot ${r.slot}`,
            });
          }
        }
      } catch (e) {
        // another keeper taking the same positions first is normal: the program refuses the second
        log({ kind: "warn", text: `Keeper attempt did not land: ${e instanceof Error ? e.message : String(e)}` });
      } finally {
        await sleep(600);
        keeperBusy.current = false;
        setKeeping(false);
        refresh();
      }
    })();
  }, [snap, keeperOn, log, refresh, count]);

  // ---- actions (each is a real devnet transaction, signed server-side)
  const movePrice = async (move: number | "reset") => {
    if (!snap || pending) return;
    setPending(move === "reset" ? "reset" : "price");
    try {
      const r = await post<{ sig?: string; slot?: number; from: string; to: string; unchanged?: boolean; refill?: RefillReply }>("/api/price", { move });
      if (r.sig) count(1, r.slot ? [r.slot] : []);
      if (r.refill && r.refill.opened > 0) count(r.refill.opened, r.refill.slots);
      if (r.sig) log({ kind: "price", sig: r.sig, text: `Mark price $${fmtPrice(BigInt(r.from))} → $${fmtPrice(BigInt(r.to))}` });
      else if (move !== "reset") log({ kind: "warn", text: `The demo price is already at its limit ($${fmtPrice(BigInt(r.to))}). It moves between $${(ANCHOR * 0.75).toFixed(2)} and $${(ANCHOR * 1.25).toFixed(2)}.` });
      const f = r.refill;
      if (f && f.opened > 0) {
        log({
          kind: "open", sig: f.sigs[0],
          text: `Book refilled: ${f.opened} snapshot position${f.opened === 1 ? "" : "s"} reopened at the same liquidation price${f.opened === 1 ? "" : "s"} · ${f.slots.length === 1 ? `slot ${f.slots[0]}` : `${f.slots.length} slots`}` +
            `${f.opened < f.missing ? ` · ${f.missing - f.opened} still missing, press Reset again` : ""}`,
        });
      } else if (f && f.missing > 0) {
        log({
          kind: "warn",
          text: f.skipped === "cooldown" ? `The book was refilled a moment ago. Press Reset again in ${Math.ceil((f.retryInMs ?? 0) / 1000)} s to put back ${f.missing} more.`
            : f.skipped === "low-balance" ? "The demo traders are out of devnet SOL, so the book could not be refilled."
            : `The book could not be refilled: ${f.error ?? f.skipped ?? "try Reset again"}.`,
        });
      }
      await refresh();
    } catch (e) {
      log({ kind: "warn", text: `Price update did not go through: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setPending(null);
    }
  };

  const openBatch = async () => {
    if (!snap || pending) return;
    setPending("open");
    try {
      const { results } = await post<{ results: OpenResult[] }>("/api/open");
      const ok = results.flatMap((r) => (r.ok ? [r] : [])).sort((a, b) => a.slot - b.slot);
      // Who shared a write lock? Within one slot, the first transaction on a leaf wrote it alone;
      // a second one on the same leaf, or a split (which also writes the tree header), had to queue.
      const taken = new Set<string>();
      let alone = 0, queued = 0;
      const hits = ok.map((r) => {
        const leaf = `${r.side}:${r.leaf}`, lock = `${r.slot}:${leaf}`;
        const solo = !r.cold && !taken.has(lock);
        taken.add(lock);
        if (solo) alone++; else queued++;
        return { leaf, kind: solo ? ("par" as const) : ("ser" as const), delay: solo ? 0 : 700 + queued * 350 };
      });
      flash(hits);
      const slots = [...new Set(ok.map((r) => r.slot))];
      count(ok.length, slots);
      setOpenNote({ alone, queued, failed: results.length - ok.length, slots });
      if (ok.length) {
        log({
          kind: "open", sig: ok[0].sig,
          text: `${ok.length} traders opened at the same moment: ${alone} wrote ${alone === 1 ? "a leaf account" : "different leaf accounts"} with no shared lock` +
            `${queued ? `, ${queued} queued` : ""}. ${slots.length === 1 ? `Slot ${slots[0]}` : `Slots ${slots.join(", ")}`}.`,
        });
      } else {
        log({ kind: "warn", text: `No open landed: ${results[0] && !results[0].ok ? results[0].error : "try again"}` });
      }
      await refresh();
    } catch (e) {
      log({ kind: "warn", text: `Open did not go through: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setPending(null);
    }
  };

  const showMainnet = () => {
    setView("mainnet");
    if (!mainnet) import("@/lib/mainnet-snapshot.json").then((m) => setMainnet(m.default as Mainnet)).catch(() => setView("devnet"));
  };

  // ---- what the stage draws
  // which positions in the book are the replayed Jupiter ones (same deterministic set the server reopens)
  const replayIds = useMemo(() => {
    if (!mainnet) return null;
    const ids = new Set<string>();
    for (const w of replayWants(mainnet as { mark: number; positions: Row[] }, ANCHOR_MILLI, mk.mmrBps)) {
      const liq = liqPrice(w.side, ANCHOR_MILLI, w.size, w.collateral, mk.mmrBps);
      if (liq !== null) ids.add(posId(w.side, liq, w.size, w.collateral));
    }
    return ids;
  }, [mainnet, mk]);
  useEffect(() => {
    if (!CONFIG.replay || mainnet) return;
    const t = setTimeout(() => import("@/lib/mainnet-snapshot.json").then((m) => setMainnet(m.default as Mainnet)).catch(() => {}), 1200);
    return () => clearTimeout(t);
  }, [mainnet]);

  const devnetBars = useMemo<Bar[]>(() => {
    if (!snap) return [];
    return [...snap.long.positions, ...snap.short.positions].map((p) => ({
      id: hex(p.key), side: p.side, liq: Number(p.liq) / 1000, usd: Number(notional(p, snap.price)) / 1000,
      reward: Number((p.collateral * BigInt(mk.rewardBps)) / 10_000n) / 1e9,
      lev: leverage(p),
      tag: p.entry === ANCHOR_MILLI && replayIds?.has(posId(p.side, p.liq, p.size, p.collateral))
        ? "Jupiter snapshot, replayed on devnet" : replayIds ? "demo position" : undefined,
    }));
  }, [snap, mk, replayIds]);

  const ticks = useMemo<Tick[]>(() => {
    const seen = new Set<string>();
    const out: Tick[] = [];
    for (const e of events) {
      if (!e.sig || seen.has(e.sig) || e.kind === "warn") continue;
      seen.add(e.sig);
      const what = e.kind === "liq" ? "Liquidate" : e.kind === "price" ? "SetPrice" : "Open";
      out.push({ id: e.id, label: `${what} ${e.sig.slice(0, 8)}…`, href: explorerTx(e.sig), tone: e.kind as Tick["tone"] });
      if (out.length >= 14) break;
    }
    return out;
  }, [events]);

  const real = useMemo(() => {
    if (!mainnet) return null;
    const lo = mainnet.mark * 0.7, hi = mainnet.mark * 1.3, bands = 180, w = (hi - lo) / bands;
    const acc = new Map<string, Bar>();
    let inRange = 0;
    for (const p of mainnet.positions) {
      if (p.liq < lo || p.liq > hi) continue;
      inRange++;
      const side = p.side === "long" ? LONG : SHORT, i = Math.floor((p.liq - lo) / w), id = `${side}:${i}`;
      const b = acc.get(id);
      if (b) b.usd += p.notional; else acc.set(id, { id, side, liq: lo + (i + 0.5) * w, usd: p.notional });
    }
    return { lo, hi, bars: [...acc.values()], inRange, band: w };
  }, [mainnet]);

  const onDevnet = view === "devnet";
  const busyText = pending === "reset" ? "Refilling the book…" : pending === "price" ? "Sending SetPrice…" : pending === "open" ? "Opening 6 positions…"
    : keeping ? "Keeper is liquidating…" : "Each button sends a real devnet transaction.";
  return (
    <div className="relative">
      <div className="grid-texture pointer-events-none absolute inset-x-0 top-0 -z-10 h-[900px]" aria-hidden />
      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6">
        <Header />
        <div className="rise pt-8 sm:pt-14">
          <p className="nums text-[11px] uppercase tracking-[0.2em] text-faint">On-chain liquidation book for perps · live on Solana devnet</p>
          <h1 className="display mt-4 text-balance text-[2.75rem] leading-[0.95] sm:text-7xl lg:text-8xl">
            Liquidations that <span className="text-gradient">can&apos;t be late.</span>
          </h1>
          <p className="mt-5 max-w-2xl text-pretty text-base leading-relaxed text-muted sm:text-lg">
            Every position sits on-chain, already sorted by liquidation price. When the price moves, the next liquidation is the
            first key in the tree: a keeper takes it straight from the accounts, with no indexer and no scan.
          </p>
        </div>
      </div>

      {/* the product: the live map, full width */}
      <div className="mx-auto mt-8 w-full max-w-7xl px-2 sm:mt-10 sm:px-4">
        <section className="stage rise rounded-3xl p-3 sm:p-6" style={{ animationDelay: "120ms" }} aria-label="Liquidation map">
          {readErr && !snap && (
            <p role="alert" className="mb-3 rounded-xl border border-white/10 px-4 py-3 text-sm text-muted">
              Could not read the market from devnet yet ({readErr}). Retrying…
            </p>
          )}
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 px-1">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-faint">
                {onDevnet ? `${CONFIG.symbol} mark · demo price account on devnet` : "SOL mark · Jupiter price at read time"}
              </p>
              {(onDevnet ? snap : mainnet) ? (
                <p className="nums mt-1 text-4xl font-semibold text-amber sm:text-6xl" style={{ textShadow: "0 0 32px rgba(255,176,32,0.5)" }} aria-live="polite">
                  {onDevnet ? `$${fmtPrice(snap!.price)}` : `$${mainnet!.mark.toFixed(2)}`}
                </p>
              ) : (
                <div className="skeleton mt-2 h-12 w-44" aria-hidden />
              )}
            </div>
            <div className="inline-flex rounded-xl border border-white/10 bg-black/40 p-1 text-xs" role="tablist" aria-label="Which book to show">
              <button
                type="button" role="tab" aria-selected={onDevnet} onClick={() => setView("devnet")}
                className={`press min-h-10 rounded-lg px-3 font-medium ${onDevnet ? "bg-brand text-onbrand" : "text-muted hover:text-fg"}`}
              >
                Lastcall book · devnet
              </button>
              <button
                type="button" role="tab" aria-selected={!onDevnet} onClick={showMainnet}
                className={`press min-h-10 rounded-lg px-3 font-medium ${!onDevnet ? "bg-fg text-black" : "text-muted hover:text-fg"}`}
              >
                Real positions · mainnet
              </button>
            </div>
          </div>

          <div className="mt-3">
            {onDevnet ? (
              <Stage key="devnet" tall bars={devnetBars} price={snap ? Number(snap.price) / 1000 : null} lo={DEVNET_LO} hi={DEVNET_HI} live symbol={CONFIG.symbol} unit="positions" />
            ) : (
              <Stage key="mainnet" tall bars={real?.bars ?? []} price={mainnet?.mark ?? null} lo={real?.lo ?? 0} hi={real?.hi ?? 1} live={false} symbol="SOL" unit="price bands" />
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1.5 px-1 text-xs text-muted">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-long" />Longs, liquidated as the price falls</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-short" />Shorts, as it rises</span>
            {onDevnet && <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-amber" />Crossed by the mark</span>}
            <span className="text-faint">Height and glow = notional · hover a tower for the position</span>
          </div>

          {onDevnet ? (
            <>
              <div className="mt-8 flex flex-col items-center gap-4">
                <button
                  type="button" disabled={!snap || pending !== null} onClick={() => movePrice(-5)}
                  className="crash display w-full max-w-md rounded-2xl px-8 py-5 text-2xl sm:w-auto sm:text-3xl"
                >
                  Crash SOL −5%
                </button>
                <div className="flex flex-wrap items-center justify-center gap-1.5" role="group" aria-label="Other price moves">
                  {SECONDARY.map((s) => (
                    <button
                      key={s} type="button" disabled={!snap || pending !== null} onClick={() => movePrice(s)}
                      className="press nums min-h-10 min-w-[3.5rem] rounded-lg border border-white/10 bg-white/[0.03] px-3 text-sm text-fg hover:border-amber/70 hover:bg-amber/10 hover:text-amber disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {s > 0 ? `+${s}%` : `−${Math.abs(s)}%`}
                    </button>
                  ))}
                  <button
                    type="button" disabled={!snap || pending !== null} onClick={() => movePrice("reset")}
                    className="press min-h-10 rounded-lg border border-white/10 px-3 text-sm text-muted hover:bg-white/[0.05] hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Reset to ${ANCHOR.toFixed(2)} and refill
                  </button>
                </div>
                <p className="min-h-4 text-center text-xs text-faint" aria-live="polite">{busyText}</p>
              </div>

              <dl className="nums mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Counter label="liquidated notional" value={tally.usd} format={(n) => `$${n >= 1000 ? `${(n / 1000).toFixed(1)}K` : n.toFixed(0)}`} tone="text-long" />
                <Counter label="paid to the keeper" value={tally.reward} format={(n) => `${n.toFixed(6)} SOL`} tone="text-brand" />
                <Counter label="transactions sent" value={tally.txs} format={(n) => Math.round(n).toString()} tone="text-fg" />
                <Counter label="slots they landed in" value={tally.slots.length} format={(n) => Math.round(n).toString()} tone="text-parallel" />
              </dl>
              <p className="mt-2 text-center text-[11px] text-faint">Counted from this page&apos;s own devnet transactions since you opened it.</p>

              <div className="mt-4 rounded-xl border border-white/[0.06] bg-black/30 px-2">
                <Ticker items={ticks} empty="Transactions appear here as they land. Press Crash to send the first one." />
              </div>

              {CONFIG.replay && (
                <p className="mt-4 max-w-4xl px-1 text-xs leading-relaxed text-faint">
                  Seeded with {CONFIG.replay.count} real {CONFIG.replay.source.split(" (")[0]} positions (mainnet snapshot, slot{" "}
                  <span className="nums">{CONFIG.replay.slot.toLocaleString("en-US")}</span>, {new Date(CONFIG.replay.fetchedAt).toUTCString().slice(5, 22)} UTC), replayed on devnet
                  at the same liquidation prices and reduced size. Reset puts back the ones a crash took. Positions from &quot;Open 6 positions&quot; further down are random demo ones. Not affiliated with Jupiter.
                </p>
              )}
            </>
          ) : (
            mainnet && real && (
              <p className="mt-4 max-w-4xl px-1 text-xs leading-relaxed text-faint">
                Real open positions read from Jupiter Perps accounts on mainnet (slot <span className="nums">{mainnet.slot.toLocaleString("en-US")}</span>,{" "}
                {new Date(mainnet.fetchedAt).toUTCString().slice(5, 22)} UTC): the {mainnet.count.toLocaleString("en-US")} largest of {mainnet.totalOpen.toLocaleString("en-US")},{" "}
                {real.inRange.toLocaleString("en-US")} within 30% of the mark, in ${real.band.toFixed(2)} price bands. Liquidation prices are our approximation from entry, size
                and collateral (accrued borrow fees ignored). A read-only picture; Lastcall is not connected to Jupiter.
              </p>
            )
          )}
        </section>
      </div>

      <div className="mx-auto w-full max-w-6xl px-4 pb-24 sm:px-6">
        <Reveal className="mt-28">
          <SectionHead n="01" kicker="The problem" title="Keepers find liquidations by scanning. In a crash, scanning is late.">
            On today&apos;s perps venues a keeper indexes every open position off-chain and scans them for the ones the price has crossed. When the
            market moves fast, that scan is exactly when it falls behind: liquidations are missed, and the loss lands on the insurance fund.
          </SectionHead>
          <div className="mt-8"><Versus /></div>
        </Reveal>

        <Reveal className="mt-28">
          <SectionHead n="02" kicker="The product" title="The book is sorted where it lives.">
            Lastcall is a Solana program that keeps positions in an on-chain B+ tree keyed by liquidation price. Every node is its own account.
          </SectionHead>
          <Mechanics />
          <Trees snap={snap} fx={leafFx} onOpen={openBatch} opening={pending === "open"} busy={pending !== null} note={openNote} />
        </Reveal>

        <Reveal className="mt-28">
          <SectionHead n="03" kicker="Proof" title="Every line below is a devnet transaction.">
            The page reads the whole book in two RPC calls, with no indexer. The keeper is an ordinary bot; the program checks the price before it pays.
          </SectionHead>
          <div className="mt-8 grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
            <Feed events={events} />
            <KeeperCard snap={snap} keeperOn={keeperOn} onToggle={() => setKeeperOn((v) => !v)} />
          </div>
          <ul className="nums mt-4 flex flex-wrap gap-2 text-xs">
            {[
              ["Lastcall program", CONFIG.programId],
              ["Torna engine", CONFIG.tornaProgramId],
              ["Market creator", CONFIG.creator],
            ].map(([k, v]) => (
              <li key={k}>
                <a href={explorerAddr(v)} target="_blank" rel="noreferrer" className="press flex min-h-10 items-center gap-2 rounded-full border border-white/10 bg-white/[0.02] px-3 text-muted hover:border-white/25 hover:text-fg">
                  <span className="text-faint">{k}</span> {shorten(v)} ↗
                </a>
              </li>
            ))}
          </ul>
        </Reveal>

        <Reveal className="mt-28">
          <SectionHead n="04" kicker="Why Solana" title="Separate accounts write in parallel.">
            Solana runs transactions that write different accounts side by side in the same slot. Because every tree node is its own account,
            traders updating different parts of the book do not wait for each other, while the keeper works at the front.
          </SectionHead>
          <div className="mt-8 grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="glass rounded-2xl p-6">
              <p className="nums display text-gradient text-5xl font-semibold sm:text-6xl">4.6–7.1×</p>
              <p className="mt-3 text-sm leading-relaxed text-muted">
                more transactions per slot when writes land on different leaf accounts than when they share one: 4.6× in the peak slot, 7.1× in the
                median busy slot.
              </p>
              <p className="mt-3 text-xs text-faint">
                Measured by Torna&apos;s own benchmark before this hackathon (
                <a className="underline decoration-white/20 underline-offset-2 hover:text-fg" href="https://github.com/nzengi/torna" target="_blank" rel="noreferrer">nzengi/torna</a>, bench).
              </p>
            </div>
            <div className="glass rounded-2xl p-6">
              <p className="text-[11px] uppercase tracking-[0.18em] text-faint">See it on this page</p>
              <p className="mt-3 text-sm leading-relaxed text-muted">
                &quot;Open 6 positions at once&quot; in the tree above sends six real transactions together. The ones that hit different leaves pulse blue and
                land in the same slot; two on one leaf queue, and turn amber. The slot numbers come from the chain.
              </p>
            </div>
          </div>
        </Reveal>

        <Reveal className="mt-28">
          <Integrate />
        </Reveal>

        <Reveal className="mt-28">
          <Limits programId={CONFIG.programId} />
        </Reveal>
      </div>
    </div>
  );
}

function Counter({ label, value, format, tone }: { label: string; value: number; format: (n: number) => string; tone: string }) {
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-3 text-center">
      <dd className={`text-lg font-semibold sm:text-xl ${tone}`}><Roll value={value} format={format} /></dd>
      <dt className="mt-0.5 text-[10px] uppercase tracking-wide text-faint">{label}</dt>
    </div>
  );
}

// ---------------------------------------------------------------- chrome

function Header() {
  return (
    <header className="flex items-center gap-3 py-5">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-base font-bold text-onbrand shadow-[0_0_24px_rgba(0,255,136,0.45)]">L</span>
      <span className="display text-xl">Lastcall</span>
      <a
        href={explorerAddr(CONFIG.programId)} target="_blank" rel="noreferrer"
        className="ml-auto flex min-h-9 items-center gap-2 rounded-full border border-brand/30 bg-brand/10 px-3 text-xs text-brand transition-colors duration-100 hover:bg-brand/20"
      >
        <span className="relative flex h-1.5 w-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-60" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-brand" />
        </span>
        live on devnet <span className="nums hidden text-brand/70 sm:inline">{shorten(CONFIG.programId)} ↗</span>
      </a>
    </header>
  );
}

// ---------------------------------------------------------------- feed + keeper

function Feed({ events }: { events: Event[] }) {
  return (
    <div className="glass flex flex-col rounded-2xl p-4 sm:p-5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="display text-lg">Live feed</h2>
        <p className="text-xs text-faint">every line is a devnet transaction</p>
      </div>
      <ol className="mt-3 flex max-h-80 min-h-44 flex-col gap-1.5 overflow-y-auto pr-1" aria-live="polite">
        {events.length === 0 && (
          <li className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-faint">
            Nothing yet. Drop the price a few percent: the longs at the front of the tree go first.
          </li>
        )}
        {events.map((e) => {
          const dot = e.kind === "liq" ? (e.side === SHORT ? "bg-short" : "bg-long") : e.kind === "price" ? "bg-amber" : e.kind === "open" ? "bg-parallel" : "bg-faint";
          return (
            <li key={e.id} className="feed-in flex items-start gap-2.5 rounded-lg px-2.5 py-2 text-[13px] leading-relaxed">
              <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
              <span className="min-w-0 flex-1">
                <span className={e.kind === "warn" ? "text-faint" : "text-fg"}>{e.text}</span>{" "}
                {e.sig && (
                  <a className="nums whitespace-nowrap text-parallel underline decoration-parallel/40 underline-offset-2 hover:decoration-parallel" href={explorerTx(e.sig)} target="_blank" rel="noreferrer">
                    tx {e.sig.slice(0, 6)}… ↗
                  </a>
                )}
              </span>
              <time className="nums shrink-0 pt-0.5 text-[11px] text-faint">{clock(e.at)}</time>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function KeeperCard({ snap, keeperOn, onToggle }: { snap: Snapshot | null; keeperOn: boolean; onToggle: () => void }) {
  const accounts = snap ? 6 + Number(snap.long.highWater + snap.short.highWater) : 0;
  return (
    <div className="glass flex flex-col rounded-2xl p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="display text-lg">Keeper</h2>
        <button
          type="button" role="switch" aria-checked={keeperOn} aria-label="Keeper" onClick={onToggle}
          className={`flex min-h-9 items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors duration-100 ${
            keeperOn ? "border-brand/50 bg-brand/15 text-brand" : "border-line text-muted hover:text-fg"
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${keeperOn ? "bg-brand" : "bg-faint"}`} />
          {keeperOn ? "On" : "Off"}
        </button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-faint">
        A bot with a devnet key,{" "}
        {CONFIG.keeper && (
          <a className="nums text-muted underline decoration-line underline-offset-2 hover:text-fg" href={explorerAddr(CONFIG.keeper)} target="_blank" rel="noreferrer">
            {shorten(CONFIG.keeper)}
          </a>
        )}
        . It reads the front of each tree and sends Liquidate when the mark has crossed it. Turn it off to watch crossed positions wait.
      </p>
      <dl className="nums mt-4 grid grid-cols-3 gap-2 text-center">
        <Stat label="liquidated" value={snap ? snap.liquidations.toString() : "—"} />
        <Stat label="keeper earned" value={snap ? (Number(snap.rewardsPaid) / 1e9).toFixed(4) : "—"} unit="SOL" />
        <Stat label="insurance" value={snap ? (Number(snap.insuranceCollected) / 1e9).toFixed(4) : "—"} unit="SOL" />
      </dl>
      <p className="mt-3 text-xs leading-relaxed text-faint">
        Counters live in the program&apos;s insurance account. Whole book read:{" "}
        <span className="text-muted">2 RPC calls, {accounts} accounts, no indexer.</span>
      </p>
    </div>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-2 py-2.5">
      <dd className="text-[15px] font-semibold text-fg">{value}{unit && <span className="ml-1 text-[10px] font-normal text-faint">{unit}</span>}</dd>
      <dt className="mt-0.5 text-[10px] uppercase tracking-wide text-faint">{label}</dt>
    </div>
  );
}

// ---------------------------------------------------------------- integration

const RUST = `// inside your exchange's open-position handler
let mut data = vec![1u8 /* OPEN */, side];
for v in [market_id, size, collateral, nonce, entry_price] {
    data.extend_from_slice(&v.to_le_bytes());
}
data.push(0); // 0 = the destination leaf has room
invoke(
    &Instruction { program_id: LASTCALL_ID, accounts: metas, data },
    &[owner, cfg, price, book, torna, header, margin, system,
      root, leaf], // path from the root to the leaf
)?;
// UPDATE (2) re-keys it when collateral changes. CLOSE (3) removes it.`;

const TS = `// a keeper: the front of the tree is the work queue
const snap = await snapshot(connection, market); // 2 RPC calls
if (liquidatable(snap, LONG).length > 0) {
  const built = await liquidateIx({
    snap, mk: market, side: LONG, keeper: me.publicKey, max: 4,
  });
  await sendTx(connection, [cuLimit(), built!.ix], [me]);
}
// the program re-checks each position against the price`;

function Integrate() {
  const flow: [string, string][] = [
    ["Perp exchange", "its own program and margin rules"],
    ["Lastcall", "computes the liquidation price, keeps the order"],
    ["Torna trees", "one account per node, longs and shorts"],
    ["Keeper", "anyone: sends Liquidate to Lastcall, gets paid"],
  ];
  const arrows = ["CPI: open · update · close", "CPI: insert · update · delete", "reads the front leaf"];
  return (
    <section>
      <SectionHead n="05" kicker="Integration" title="How an exchange plugs it in.">
        Lastcall is an engine, not an exchange. No exchange has integrated it yet; this is what the integration looks like. The exchange keeps
        its own matching and margin rules and calls Lastcall whenever a position changes.
      </SectionHead>
      <ol className="mt-8 grid gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] lg:items-center">
        {flow.map(([t, d], i) => (
          <li key={t} className="contents">
            <div className={`glass rounded-xl px-4 py-3 ${i === 1 ? "border-brand/40 shadow-[0_0_30px_-8px_rgba(0,255,136,0.5)]" : ""}`}>
              <p className={`text-sm font-semibold ${i === 1 ? "text-brand" : "text-fg"}`}>{t}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-faint">{d}</p>
            </div>
            {i < flow.length - 1 && (
              <p className="nums px-1 text-center text-[10px] leading-tight text-muted lg:max-w-[7.5rem]">
                <span className="lg:hidden">{i === 2 ? "↑ " : "↓ "}</span>{arrows[i]}<span className="hidden lg:inline"><br />{i === 2 ? "←" : "→"}</span>
              </p>
            )}
          </li>
        ))}
      </ol>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Code title="Exchange side, Rust (CPI)" code={RUST} />
        <Code title="Keeper side, TypeScript" code={TS} />
      </div>
    </section>
  );
}

function Code({ title, code }: { title: string; code: string }) {
  return (
    <figure className="glass min-w-0 rounded-2xl">
      <figcaption className="border-b border-white/[0.06] px-4 py-2.5 text-xs text-faint">{title}</figcaption>
      <pre className="nums overflow-x-auto px-4 py-3 text-[12px] leading-relaxed text-muted"><code>{code}</code></pre>
    </figure>
  );
}

// ---------------------------------------------------------------- explanation

function Mechanics() {
  const items = [
    ["Sorted where it lives", "A position's key is its liquidation price, computed by the program from entry, size and collateral. Longs sort highest first, shorts lowest first, so the next liquidation is always the first key."],
    ["Checked, not trusted", "Liquidate walks the leaf chain from the tree's leftmost pointer and compares every position with the price account. It stops at the first one that has not crossed, and fails if none has."],
    ["Paid on the spot", "The keeper's reward comes out of the liquidated position's own margin account in the same transaction. The rest goes to the insurance account. Anyone can be the keeper."],
  ];
  return (
    <div className="mt-8 grid gap-4 md:grid-cols-3">
      {items.map(([t, d], i) => (
        <div key={t} className="glass rounded-2xl p-5">
          <p className="nums text-xs text-brand">0{i + 1}</p>
          <h3 className="display mt-2 text-lg">{t}</h3>
          <p className="mt-2 text-sm leading-relaxed text-muted">{d}</p>
        </div>
      ))}
    </div>
  );
}

function Limits({ programId }: { programId: string }) {
  const items = [
    "A liquidation engine a perps exchange plugs in, not an exchange. No exchange has integrated it yet.",
    "Devnet only. The price comes from a demo account we control so you can move it; reading an oracle (Pyth) is the next step.",
    "Collateral is devnet lamports standing in for dollars. The replayed Jupiter positions are scaled down.",
    "The transactions this page sends are signed on our server by throwaway devnet keys. Button cooldowns are per server instance.",
  ];
  return (
    <section>
      <SectionHead n="06" kicker="Honest limits" title="What this is, plainly." />
      <ul className="mt-8 grid gap-3 md:grid-cols-2">
        {items.map((t) => (
          <li key={t} className="flex gap-3 rounded-2xl border border-white/[0.07] px-5 py-4 text-sm leading-relaxed text-muted">
            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-amber" aria-hidden />
            {t}
          </li>
        ))}
      </ul>
      <p className="mt-8 text-[13px] leading-relaxed text-faint">
        Program{" "}
        <a className="nums text-muted underline decoration-line underline-offset-2 hover:text-fg" href={explorerAddr(programId)} target="_blank" rel="noreferrer">{shorten(programId)}</a>
        {" "}· built this week on the open-source{" "}
        <a className="text-muted underline decoration-line underline-offset-2 hover:text-fg" href="https://github.com/nzengi/torna" target="_blank" rel="noreferrer">Torna</a> B+ tree index, which existed before.
      </p>
    </section>
  );
}
