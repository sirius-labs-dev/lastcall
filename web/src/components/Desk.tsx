"use client";

// The whole product on one screen. The liquidation map IS the on-chain tree: everything is read
// from accounts every two seconds (two RPC calls, no indexer). The browser never signs anything:
// the price, open and keeper buttons call server routes that send real devnet transactions with
// throwaway demo keys kept on the server.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LONG, SHORT, type Position, type Side, type Snapshot, type TreeView,
  crossed, fmtPrice, fmtUsd, leverage, liquidatable, notional, snapshot,
} from "@/lib/lastcall";
import { CONFIG, connection, explorerAddr, explorerTx, isProvisioned, market, shorten } from "@/lib/chain";
import { Stage, type Bar } from "./Stage";

const POLL_MS = 2000;
const ANCHOR = Number(CONFIG.anchor ?? "140000") / 1000;   // the market's resting price, USD
const DEVNET_LO = ANCHOR * 0.7, DEVNET_HI = ANCHOR * 1.3;   // the devnet map shows it ± 30%
const STEPS = [-5, -3, -1, 1, 3, 5];

type Event = { id: number; at: number; kind: "liq" | "price" | "open" | "warn"; text: string; sig?: string; side?: Side };
type LeafFx = Record<string, { kind: "par" | "ser" | "hit"; n: number; delay: number }>;
type OpenResult =
  | { ok: true; side: Side; sig: string; slot: number; leaf: string; cold: boolean; liq: string }
  | { ok: false; side: Side; error: string };
type OpenNote = { alone: number; queued: number; failed: number; slots: number[] };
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
    (async () => {
      try {
        const r = await post<KeeperReply>("/api/keeper");
        if (r.sig && r.victims) {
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
        refresh();
      }
    })();
  }, [snap, keeperOn, log, refresh]);

  // ---- actions (each is a real devnet transaction, signed server-side)
  const movePrice = async (move: number | "reset") => {
    if (!snap || pending) return;
    setPending(move === "reset" ? "reset" : "price");
    try {
      const r = await post<{ sig?: string; from: string; to: string; unchanged?: boolean; refill?: RefillReply }>("/api/price", { move });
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
  const devnetBars = useMemo<Bar[]>(() => {
    if (!snap) return [];
    return [...snap.long.positions, ...snap.short.positions].map((p) => ({
      id: hex(p.key), side: p.side, liq: Number(p.liq) / 1000, usd: Number(notional(p, snap.price)) / 1000,
      reward: Number((p.collateral * BigInt(mk.rewardBps)) / 10_000n) / 1e9,
    }));
  }, [snap, mk]);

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
  return (
    <div className="relative">
      <div className="grid-texture pointer-events-none absolute inset-x-0 top-0 -z-10 h-[760px]" aria-hidden />
      <div className="mx-auto w-full max-w-6xl px-4 pb-20 sm:px-6">
        <Header />
        <Hero />

        {readErr && !snap && (
          <p role="alert" className="glass mt-8 rounded-xl px-4 py-3 text-sm text-muted">
            Could not read the market from devnet yet ({readErr}). Retrying…
          </p>
        )}

        <section className="stage rise mt-8 rounded-3xl p-4 sm:p-6" style={{ animationDelay: "120ms" }} aria-label="Liquidation map">
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-faint">
                {onDevnet ? `${CONFIG.symbol} mark · demo price account on devnet` : "SOL mark · Jupiter price at read time"}
              </p>
              <p className="nums mt-1 text-4xl font-semibold text-amber sm:text-5xl" style={{ textShadow: "0 0 28px rgba(255,176,32,0.45)" }} aria-live="polite">
                {onDevnet ? (snap ? `$${fmtPrice(snap.price)}` : "—") : mainnet ? `$${mainnet.mark.toFixed(2)}` : "—"}
              </p>
            </div>
            {onDevnet ? (
              <div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Move the demo price">
                  {STEPS.map((s) => (
                    <button
                      key={s} type="button" disabled={!snap || pending !== null} onClick={() => movePrice(s)}
                      className="nums min-h-10 min-w-[3.25rem] rounded-lg border border-white/10 bg-white/[0.03] px-2.5 text-sm font-medium text-fg transition-colors duration-100 hover:border-amber/70 hover:bg-amber/10 hover:text-amber disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {s > 0 ? `+${s}%` : `−${Math.abs(s)}%`}
                    </button>
                  ))}
                  <button
                    type="button" disabled={!snap || pending !== null} onClick={() => movePrice("reset")}
                    className="min-h-10 rounded-lg border border-white/10 px-3 text-sm text-muted transition-colors duration-100 hover:bg-white/[0.05] hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Reset to ${ANCHOR.toFixed(2)}
                  </button>
                </div>
                <p className="mt-2 min-h-4 text-xs text-faint">
                  {pending === "reset" ? "Refilling the book…" : pending === "price" ? "Sending SetPrice…" : "Move the price. Each button is a real transaction."}
                </p>
              </div>
            ) : (
              mainnet && real && (
                <p className="nums max-w-md text-xs leading-relaxed text-muted">
                  Jupiter Perps, mainnet · slot {mainnet.slot.toLocaleString("en-US")} · read {new Date(mainnet.fetchedAt).toUTCString().slice(5, 22)} UTC
                  <br />
                  {mainnet.totalOpen.toLocaleString("en-US")} open SOL positions, ${(mainnet.totalNotional / 1e6).toFixed(1)}M notional
                </p>
              )
            )}
          </div>

          <div className="mt-5 inline-flex rounded-xl border border-white/10 bg-black/40 p-1 text-xs" role="tablist" aria-label="Which book to show">
            <button
              type="button" role="tab" aria-selected={onDevnet} onClick={() => setView("devnet")}
              className={`min-h-9 rounded-lg px-3 font-medium transition-colors duration-100 ${onDevnet ? "bg-brand text-onbrand" : "text-muted hover:text-fg"}`}
            >
              Lastcall book · live on devnet
            </button>
            <button
              type="button" role="tab" aria-selected={!onDevnet} onClick={showMainnet}
              className={`min-h-9 rounded-lg px-3 font-medium transition-colors duration-100 ${!onDevnet ? "bg-fg text-black" : "text-muted hover:text-fg"}`}
            >
              Real positions · mainnet snapshot
            </button>
          </div>

          <div className="mt-2">
            {onDevnet ? (
              <Stage key="devnet" bars={devnetBars} price={snap ? Number(snap.price) / 1000 : null} lo={DEVNET_LO} hi={DEVNET_HI} live symbol={CONFIG.symbol} unit="positions" />
            ) : (
              <Stage key="mainnet" bars={real?.bars ?? []} price={mainnet?.mark ?? null} lo={real?.lo ?? 0} hi={real?.hi ?? 1} live={false} symbol="SOL" unit="price bands" />
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-long" />Longs, liquidated as the price falls</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-short" />Shorts, liquidated as it rises</span>
            {onDevnet && <span className="flex items-center gap-1.5"><span className="h-2.5 w-1 rounded-sm bg-amber" />Crossed by the mark, about to go</span>}
            <span className="text-faint">Height and glow = notional</span>
          </div>
          {onDevnet && CONFIG.replay && (
            <p className="mt-3 max-w-4xl text-xs leading-relaxed text-faint">
              This book was seeded with {CONFIG.replay.count} real {CONFIG.replay.source.split(" (")[0]} positions (mainnet snapshot, slot{" "}
              <span className="nums">{CONFIG.replay.slot.toLocaleString("en-US")}</span>, {new Date(CONFIG.replay.fetchedAt).toUTCString().slice(5, 22)} UTC), replayed on devnet
              at the same liquidation prices and reduced size. Positions opened with the button further down are random demo ones. Not affiliated with Jupiter.
            </p>
          )}
          {!onDevnet && mainnet && real && (
            <p className="mt-3 max-w-4xl text-xs leading-relaxed text-faint">
              These are real open positions, read straight from Jupiter Perps accounts on mainnet: the {mainnet.count.toLocaleString("en-US")} largest
              of {mainnet.totalOpen.toLocaleString("en-US")}, {real.inRange.toLocaleString("en-US")} of them within 30% of the mark, grouped into ${real.band.toFixed(2)} price bands.
              Liquidation prices are our approximation from entry, size and collateral (accrued borrow fees are ignored, so the real ones sit a little closer to the mark).
              It is a read-only picture of what a book like this would hold. Lastcall is not connected to Jupiter, and the liquidations on this page happen in the devnet book.
            </p>
          )}
        </section>

        <section className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
          <Feed events={events} />
          <KeeperCard snap={snap} keeperOn={keeperOn} onToggle={() => setKeeperOn((v) => !v)} />
        </section>

        <Trees snap={snap} fx={leafFx} onOpen={openBatch} opening={pending === "open"} busy={pending !== null} note={openNote} />
        <Integrate />
        <How programId={CONFIG.programId} />
      </div>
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

function Hero() {
  return (
    <div className="rise mt-6 sm:mt-10">
      <h1 className="display text-balance text-[2.6rem] leading-[0.98] sm:text-7xl">
        Liquidations that <span className="text-gradient">can&apos;t be late.</span>
      </h1>
      <p className="mt-5 max-w-2xl text-pretty text-base leading-relaxed text-muted sm:text-lg">
        Lastcall keeps every open perp position on-chain, already sorted by liquidation price. When the price moves,
        the next liquidation is the first key in the tree. A keeper reads it straight from the accounts, with no indexer
        and no scan, and the program checks the price before it pays.
      </p>
    </div>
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

// ---------------------------------------------------------------- the trees

function Trees(p: { snap: Snapshot | null; fx: LeafFx; onOpen: () => void; opening: boolean; busy: boolean; note: OpenNote | null }) {
  return (
    <section className="mt-16">
      <h2 className="display text-balance text-3xl sm:text-4xl">Why it can&apos;t be late</h2>
      <p className="mt-3 max-w-2xl text-pretty text-[15px] leading-relaxed text-muted">
        The book is a B+ tree, and every node is its own Solana account. Liquidation order is simply the order of the keys.
        Two traders who land in different leaves write different accounts, so one does not wait for the other.
      </p>

      <div className="glass mt-6 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[3px] bg-parallel shadow-[0_0_10px_rgba(0,136,255,0.9)]" />wrote its leaf alone: parallel</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[3px] bg-amber shadow-[0_0_10px_rgba(255,176,32,0.9)]" />shared a leaf or split: queued</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[3px] bg-fg" />lost a position</span>
          </div>
          <button
            type="button" onClick={p.onOpen} disabled={!p.snap || p.busy}
            className="min-h-10 rounded-lg bg-brand px-4 text-sm font-semibold text-onbrand transition-colors duration-100 hover:bg-brand-hi disabled:cursor-not-allowed disabled:opacity-50"
          >
            {p.opening ? "Sending 6 transactions…" : "Open 6 positions at once"}
          </button>
        </div>
        <p className="nums mt-3 min-h-5 text-xs leading-5 text-muted" aria-live="polite">
          {p.note ? (
            <>
              <span className="text-parallel">{p.note.alone} wrote {p.note.alone === 1 ? "a leaf" : "different leaves"} with no shared lock</span>
              {p.note.queued > 0 && <> · <span className="text-amber">{p.note.queued} queued behind a shared leaf or a split</span></>}
              {p.note.failed > 0 && <> · {p.note.failed} did not land</>}
              {p.note.slots.length > 0 && <> · {p.note.slots.length === 1 ? `slot ${p.note.slots[0]}` : `slots ${p.note.slots.join(", ")}`}</>}
            </>
          ) : (
            <span className="text-faint">Six demo traders send one Open each at the same moment. The leaves they write light up below.</span>
          )}
        </p>

        <div className="mt-4 grid gap-6 lg:grid-cols-2">
          <TreePanel snap={p.snap} side={LONG} fx={p.fx} />
          <TreePanel snap={p.snap} side={SHORT} fx={p.fx} />
        </div>
      </div>
    </section>
  );
}

function TreePanel({ snap, side, fx }: { snap: Snapshot | null; side: Side; fx: LeafFx }) {
  const v: TreeView | null = snap ? (side === LONG ? snap.long : snap.short) : null;
  const tone = side === LONG ? "text-long" : "text-short";
  const byLeaf = new Map<string, Position[]>();
  v?.positions.forEach((p) => {
    const k = p.leaf.toString();
    byLeaf.set(k, [...(byLeaf.get(k) ?? []), p]);
  });
  const front = v?.chain.find((l) => (byLeaf.get(l.toString())?.length ?? 0) > 0);
  const rows = v ? v.positions.slice(0, 4) : [];
  const empties = v ? v.chain.filter((l) => !byLeaf.has(l.toString())).length : 0;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-sm font-semibold"><span className={tone}>{side === LONG ? "Longs" : "Shorts"}</span> tree</h3>
        <p className="nums text-[11px] text-faint">{v ? `${v.positions.length} positions · ${v.chain.length} leaf accounts · height ${v.height}` : "reading…"}</p>
      </div>

      {v && snap && (
        <div className="mt-3 overflow-x-auto pb-2">
          <div className="inline-flex min-w-full flex-col items-center">
            <span className="nums rounded-md border border-line bg-panel-hi px-2.5 py-1 text-[10px] text-muted">root</span>
            <span className="h-3 w-px bg-line" />
            <div className="flex">
              {v.chain.map((leaf, i) => {
                const ps = byLeaf.get(leaf.toString()) ?? [];
                const f = fx[`${side}:${leaf}`];
                return (
                  <div key={leaf.toString()} className="relative flex shrink-0 flex-col items-center px-[3px] pt-3">
                    <span className="absolute top-0 h-px bg-line" style={{ left: i === 0 ? "50%" : 0, right: i === v.chain.length - 1 ? "50%" : 0 }} />
                    <span className="absolute left-1/2 top-0 h-3 w-px bg-line" />
                    <div
                      key={f?.n ?? 0} title={`leaf account #${leaf}: ${ps.length} of ${v.fanout} slots used`}
                      className={`grid grid-cols-[repeat(4,6px)] gap-[2px] rounded-md border border-line bg-panel p-1 ${f ? `leaf-${f.kind}` : ""}`}
                      style={f ? { animationDelay: `${f.delay}ms` } : undefined}
                    >
                      {Array.from({ length: v.fanout }, (_, c) => {
                        const pos = ps[c];
                        const hit = pos && crossed(side, snap.price, pos.liq);
                        return <span key={c} className={`h-1.5 w-1.5 rounded-[1.5px] ${!pos ? "bg-line" : hit ? "bg-amber" : side === LONG ? "bg-long" : "bg-short"}`} />;
                      })}
                    </div>
                    <span className={`nums mt-1 text-[9px] ${front === leaf ? "text-amber" : "text-faint"}`}>{front === leaf ? "front" : `#${leaf}`}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {empties > 0 && (
        <p className="mt-1 text-[11px] leading-relaxed text-faint">
          {empties} empty {empties === 1 ? "leaf" : "leaves"}: emptied by liquidations. The engine does not merge them back yet, so the keeper walks past them.
        </p>
      )}

      <table className="nums mt-2 w-full text-left text-xs">
        <thead className="text-[10px] uppercase tracking-wide text-faint">
          <tr>
            <th className="pb-1.5 font-normal">Next in line</th>
            <th className="pb-1.5 font-normal">Away</th>
            <th className="pb-1.5 text-right font-normal">Notional</th>
            <th className="hidden pb-1.5 text-right font-normal sm:table-cell">Lev.</th>
            <th className="hidden pb-1.5 text-right font-normal sm:table-cell">Owner</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((pos) => {
            const away = snap ? ((Number(pos.liq) - Number(snap.price)) / Number(snap.price)) * 100 : 0;
            const hit = snap ? crossed(side, snap.price, pos.liq) : false;
            return (
              <tr key={hex(pos.key)} className={`border-t border-line ${hit ? "bg-amber/10" : ""}`}>
                <td className={`py-1.5 font-medium ${tone}`}>${fmtPrice(pos.liq)}</td>
                <td className="py-1.5 text-muted">{hit ? <span className="text-amber">crossed</span> : `${away > 0 ? "+" : ""}${away.toFixed(2)}%`}</td>
                <td className="py-1.5 text-right text-fg">{fmtUsd(notional(pos, snap!.price))}</td>
                <td className="hidden py-1.5 text-right text-muted sm:table-cell">{leverage(pos).toFixed(1)}x</td>
                <td className="hidden py-1.5 text-right text-faint sm:table-cell">{shorten(pos.owner.toBase58())}</td>
              </tr>
            );
          })}
          {v && rows.length === 0 && (
            <tr><td colSpan={5} className="border-t border-line py-5 text-center text-faint">Empty. Open six positions to refill it.</td></tr>
          )}
        </tbody>
      </table>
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
    <section className="mt-16">
      <h2 className="display text-balance text-3xl sm:text-4xl">How an exchange plugs it in</h2>
      <p className="mt-3 max-w-2xl text-pretty text-[15px] leading-relaxed text-muted">
        Lastcall is an engine, not an exchange. No exchange has integrated it yet; this is what the integration looks like.
        The exchange keeps its own matching and margin rules and calls Lastcall whenever a position changes.
      </p>
      <ol className="mt-6 grid gap-2 lg:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] lg:items-center">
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

function How({ programId }: { programId: string }) {
  const items = [
    ["Sorted where it lives", "A position's key is its liquidation price, computed by the program from entry, size and collateral. Longs sort highest first, shorts lowest first, so the next liquidation is always the first key."],
    ["Checked, not trusted", "Liquidate walks the leaf chain from the tree's leftmost pointer and compares every position with the price account. It stops at the first one that has not crossed, and fails if none has."],
    ["Paid on the spot", "The keeper's reward comes out of the liquidated position's own margin account in the same transaction. The rest goes to the insurance account. Anyone can be the keeper."],
  ];
  return (
    <section className="mt-16">
      <div className="grid gap-4 md:grid-cols-3">
        {items.map(([t, d]) => (
          <div key={t} className="glass rounded-2xl p-5">
            <h3 className="display text-lg">{t}</h3>
            <p className="mt-2 text-sm leading-relaxed text-muted">{d}</p>
          </div>
        ))}
      </div>
      <p className="mt-8 max-w-3xl text-[13px] leading-relaxed text-faint">
        What this is, plainly: a liquidation engine a perps exchange can plug in, not an exchange. It runs on devnet. The price comes from a
        demo account we control so you can move it; reading an oracle is the next step. Collateral is devnet lamports standing in for dollars.
        The transactions this page triggers are signed on our server by throwaway devnet keys. Program{" "}
        <a className="nums text-muted underline decoration-line underline-offset-2 hover:text-fg" href={explorerAddr(programId)} target="_blank" rel="noreferrer">{shorten(programId)}</a>
        {" "}· built this week on the open-source{" "}
        <a className="text-muted underline decoration-line underline-offset-2 hover:text-fg" href="https://github.com/nzengi/torna" target="_blank" rel="noreferrer">Torna</a> B+ tree index, which existed before.
      </p>
    </section>
  );
}
