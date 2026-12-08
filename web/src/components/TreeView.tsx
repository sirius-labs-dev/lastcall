"use client";

// The book as it sits on chain: two B+ trees, every node its own Solana account. Everything drawn
// here comes from the snapshot (root index, height, the leaf chain, the positions in each leaf).
// Each tile links to that node's account on the explorer.
//
//   open batch lands
//      0ms   leaves written alone pulse blue, all at the same moment   (parallel)
//   700ms+   leaves that had to queue light amber, one after another   (serial, delay from fx)
//   on read  a leaf that lost a position flashes pink                  (liquidated / closed)
import { useEffect, useRef, useState } from "react";
import {
  LONG, SHORT, type Position, type Side, type Snapshot, type TreeView,
  crossed, fmtPrice, fmtUsd, leverage, notional,
} from "@/lib/lastcall";
import { explorerAddr, shorten } from "@/lib/chain";

export type LeafFx = Record<string, { kind: "par" | "ser" | "hit"; n: number; delay: number }>;
export type OpenNote = { alone: number; queued: number; failed: number; slots: number[] };

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// node account addresses are derived once per (tree, node index)
const addrCache = new Map<string, string>();
function nodeAddr(v: TreeView, idx: bigint): string {
  const k = `${v.tree.treeId}:${idx}`;
  let a = addrCache.get(k);
  if (!a) { a = v.tree.nodePda(idx)[0].toBase58(); addrCache.set(k, a); }
  return a;
}

const CSS = `
@keyframes tv-par {
  0%   { transform: scale(1);    box-shadow: 0 0 0 0 rgba(0,136,255,0);                                   border-color: #0088ff; background-color: rgba(0,136,255,0.10); }
  12%  { transform: scale(1.14); box-shadow: 0 0 0 1px #0088ff, 0 0 30px 6px rgba(0,136,255,0.95);        border-color: #0088ff; background-color: rgba(0,136,255,0.34); }
  26%  { transform: scale(1);    box-shadow: 0 0 0 1px #0088ff, 0 0 10px 1px rgba(0,136,255,0.45);        border-color: #0088ff; background-color: rgba(0,136,255,0.16); }
  40%  { transform: scale(1.09); box-shadow: 0 0 0 1px #0088ff, 0 0 24px 4px rgba(0,136,255,0.8);         border-color: #0088ff; background-color: rgba(0,136,255,0.28); }
  58%  { transform: scale(1);    box-shadow: 0 0 0 1px rgba(0,136,255,0.7), 0 0 12px 1px rgba(0,136,255,0.4); border-color: #0088ff; background-color: rgba(0,136,255,0.14); }
  100% { transform: scale(1);    box-shadow: 0 0 0 0 rgba(0,136,255,0); }
}
@keyframes tv-ser {
  0%   { transform: scale(1);    box-shadow: 0 0 0 0 rgba(255,176,32,0);                                  border-color: #ffb020; background-color: rgba(255,176,32,0.10); }
  14%  { transform: scale(1.1);  box-shadow: 0 0 0 1px #ffb020, 0 0 28px 5px rgba(255,176,32,0.9);        border-color: #ffb020; background-color: rgba(255,176,32,0.30); }
  45%  { transform: scale(1);    box-shadow: 0 0 0 1px rgba(255,176,32,0.8), 0 0 12px 1px rgba(255,176,32,0.45); border-color: #ffb020; background-color: rgba(255,176,32,0.14); }
  100% { transform: scale(1);    box-shadow: 0 0 0 0 rgba(255,176,32,0); }
}
@keyframes tv-hit {
  0%   { box-shadow: 0 0 0 1px #ff2d8e, 0 0 26px 5px rgba(255,45,142,0.9);  border-color: #ff2d8e; background-color: rgba(255,45,142,0.30); }
  40%  { box-shadow: 0 0 0 1px #ffb020, 0 0 14px 2px rgba(255,176,32,0.55); border-color: #ffb020; background-color: rgba(255,176,32,0.14); }
  100% { box-shadow: 0 0 0 0 rgba(255,176,32,0); }
}
@keyframes tv-wire {
  0%   { opacity: 0; transform: scaleY(0); }
  20%  { opacity: 1; transform: scaleY(1); }
  100% { opacity: 0; transform: scaleY(1); }
}
@keyframes tv-fade-par { 0% { border-color: #0088ff; background-color: rgba(0,136,255,0.30); } 100% { background-color: transparent; } }
@keyframes tv-fade-ser { 0% { border-color: #ffb020; background-color: rgba(255,176,32,0.28); } 100% { background-color: transparent; } }
@keyframes tv-fade-hit { 0% { border-color: #ff2d8e; background-color: rgba(255,45,142,0.28); } 100% { background-color: transparent; } }
.tv-par { animation: tv-par 1.9s cubic-bezier(0.2, 0.7, 0.2, 1); }
.tv-ser { animation: tv-ser 1.7s cubic-bezier(0.2, 0.7, 0.2, 1); }
.tv-hit { animation: tv-hit 1.3s ease-out; }
.tv-wire { transform-origin: top; opacity: 0; }
.tv-wire-par { background: #0088ff; box-shadow: 0 0 8px 1px rgba(0,136,255,0.9); animation: tv-wire 1.2s ease-out; }
.tv-wire-ser { background: #ffb020; box-shadow: 0 0 8px 1px rgba(255,176,32,0.9); animation: tv-wire 1.2s ease-out; }
.tv-press { transition: transform 120ms cubic-bezier(0.2, 0.7, 0.2, 1), background-color 120ms linear; }
.tv-press:active:not(:disabled) { transform: scale(0.97); }
.tv-tile { transition: border-color 150ms linear; }
a:hover > .tv-tile { border-color: rgba(255,255,255,0.32); }
@media (prefers-reduced-motion: reduce) {
  .tv-par { animation: tv-fade-par 1.6s linear; }
  .tv-ser { animation: tv-fade-ser 1.6s linear; }
  .tv-hit { animation: tv-fade-hit 1.2s linear; }
  .tv-wire-par, .tv-wire-ser { animation: none; }
  .tv-press:active:not(:disabled) { transform: none; }
}
`;

export function Trees(p: { snap: Snapshot | null; fx: LeafFx; onOpen: () => void; opening: boolean; busy: boolean; note: OpenNote | null }) {
  const sameSlot = p.note ? p.note.slots.length === 1 : false;
  return (
    <section className="mt-16">
      <style>{CSS}</style>
      <h2 className="display text-balance text-3xl sm:text-4xl">Why it can&apos;t be late</h2>
      <p className="mt-3 max-w-2xl text-pretty text-[15px] leading-relaxed text-muted">
        The book is a B+ tree, and every node is its own Solana account. Liquidation order is simply the order of the keys.
        Two traders who land in different leaves write different accounts, so one does not wait for the other.
      </p>

      <div className="glass mt-6 rounded-2xl p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted">
            <li className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-parallel shadow-[0_0_10px_rgba(0,136,255,0.9)]" />wrote its leaf alone: parallel</li>
            <li className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-amber shadow-[0_0_10px_rgba(255,176,32,0.9)]" />had to queue: same leaf or a split</li>
            <li className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-short shadow-[0_0_10px_rgba(255,45,142,0.8)]" />lost a position</li>
          </ul>
          <button
            type="button" onClick={p.onOpen} disabled={!p.snap || p.busy} aria-busy={p.opening}
            className="tv-press min-h-11 w-full rounded-xl bg-brand px-5 text-sm font-semibold text-onbrand hover:bg-brand-hi disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            {p.opening ? "Sending 6 transactions…" : "Open 6 positions at once"}
          </button>
        </div>

        <div className="nums mt-4 flex min-h-7 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs leading-5 text-muted" aria-live="polite">
          {p.note ? (
            <>
              {p.note.slots.length > 0 && (
                <span
                  className={`inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium ${
                    sameSlot ? "border-parallel/60 bg-parallel/15 text-fg shadow-[0_0_18px_-4px_rgba(0,136,255,0.9)]" : "border-white/15 bg-white/[0.04] text-muted"
                  }`}
                >
                  {sameSlot && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-parallel" />}
                  {sameSlot ? `same slot · ${p.note.slots[0]}` : `slots ${p.note.slots.join(", ")}`}
                </span>
              )}
              <span className="text-parallel">{p.note.alone} wrote {p.note.alone === 1 ? "a leaf" : "different leaves"} with no shared lock</span>
              {p.note.queued > 0 && <span className="text-amber">· {p.note.queued} queued behind a shared leaf or a split</span>}
              {p.note.failed > 0 && <span>· {p.note.failed} did not land</span>}
            </>
          ) : (
            <span className="text-faint">Six demo traders send one Open each at the same moment. The leaf accounts they write light up below.</span>
          )}
        </div>

        <div className="mt-5 grid gap-x-8 gap-y-8 lg:grid-cols-2">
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
    const list = byLeaf.get(k);
    if (list) list.push(p); else byLeaf.set(k, [p]);
  });
  const rows = v ? v.positions.slice(0, 4) : [];
  const empties = v ? v.chain.filter((l) => !byLeaf.has(l.toString())).length : 0;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-sm font-semibold"><span className={tone}>{side === LONG ? "Longs" : "Shorts"}</span> tree</h3>
        {v ? (
          <p className="nums text-[11px] text-faint">{v.positions.length} positions · {v.chain.length} leaf {v.chain.length === 1 ? "account" : "accounts"} · height {v.height}</p>
        ) : (
          <span className="h-3 w-40 animate-pulse rounded bg-white/[0.06]" aria-hidden />
        )}
      </div>

      {v && snap ? <Chain v={v} side={side} price={snap.price} byLeaf={byLeaf} fx={fx} /> : <ChainSkeleton />}

      {empties > 0 && (
        <p className="mt-1 text-[11px] leading-relaxed text-faint">
          {empties} empty {empties === 1 ? "leaf" : "leaves"}: emptied by liquidations. The engine does not merge them back yet, so the keeper walks past them.
        </p>
      )}

      <table className="nums mt-3 w-full text-left text-xs">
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
          {!snap && Array.from({ length: 4 }, (_, i) => (
            <tr key={i} className="border-t border-line" aria-hidden>
              <td colSpan={5} className="py-2"><span className="block h-3 animate-pulse rounded bg-white/[0.05]" style={{ width: `${88 - i * 9}%` }} /></td>
            </tr>
          ))}
          {snap && rows.map((pos) => {
            const away = ((Number(pos.liq) - Number(snap.price)) / Number(snap.price)) * 100;
            const hit = crossed(side, snap.price, pos.liq);
            return (
              <tr key={hex(pos.key)} className={`border-t border-line ${hit ? "bg-amber/10" : ""}`}>
                <td className={`py-1.5 font-medium ${tone}`}>${fmtPrice(pos.liq)}</td>
                <td className="py-1.5 text-muted">{hit ? <span className="text-amber">crossed</span> : `${away > 0 ? "+" : ""}${away.toFixed(2)}%`}</td>
                <td className="py-1.5 text-right text-fg">{fmtUsd(notional(pos, snap.price))}</td>
                <td className="hidden py-1.5 text-right text-muted sm:table-cell">{leverage(pos).toFixed(1)}x</td>
                <td className="hidden py-1.5 text-right text-faint sm:table-cell">{shorten(pos.owner.toBase58())}</td>
              </tr>
            );
          })}
          {v && rows.length === 0 && (
            <tr><td colSpan={5} className="border-t border-line py-6 text-center text-faint">Empty. Open six positions to refill it.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

const WIRE = "bg-white/15";

/** Root account on top, the leaf chain below, wired together. Scrolls sideways inside itself when
 *  the chain is wider than the panel, with a fade on the edge that has more. */
function Chain({ v, side, price, byLeaf, fx }: { v: TreeView; side: Side; price: bigint; byLeaf: Map<string, Position[]>; fx: LeafFx }) {
  const box = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => {
      const l = el.scrollLeft > 2, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setEdge((c) => (c.l === l && c.r === r ? c : { l, r }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { el.removeEventListener("scroll", read); ro.disconnect(); };
  }, []);

  const front = v.chain.find((l) => (byLeaf.get(l.toString())?.length ?? 0) > 0);
  const rootIsLeaf = v.chain.length === 1 && v.chain[0] === v.root;
  const innerLevels = Math.max(0, v.height - 2);
  const mask = edge.l || edge.r
    ? `linear-gradient(90deg, transparent 0, #000 ${edge.l ? 28 : 0}px, #000 calc(100% - ${edge.r ? 28 : 0}px), transparent 100%)`
    : undefined;

  return (
    <div
      ref={box} tabIndex={edge.l || edge.r ? 0 : undefined} role="group" aria-label={`${side === LONG ? "Longs" : "Shorts"} tree: root and ${v.chain.length} leaf accounts`}
      className="mt-3 overflow-x-auto overscroll-x-contain pb-2 pt-1" style={{ maskImage: mask, WebkitMaskImage: mask }}
    >
      <div className="inline-flex min-w-full flex-col items-center px-1">
        {!rootIsLeaf && (
          <>
            <a
              href={explorerAddr(nodeAddr(v, v.root))} target="_blank" rel="noreferrer" title={`root account #${v.root}: open on the explorer`}
              className="group flex min-h-10 flex-col items-center justify-center"
            >
              <span className="tv-tile nums flex items-center gap-1.5 rounded-lg border border-white/15 bg-panel-hi px-3 py-1.5 text-[11px] text-fg">
                <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${side === LONG ? "bg-long" : "bg-short"}`} />
                root <span className="text-faint">#{v.root.toString()}</span>
              </span>
            </a>
            <span aria-hidden className={`h-3 w-px ${WIRE}`} />
            {innerLevels > 0 && (
              <>
                <span
                  className="nums rounded-md border border-dashed border-white/20 px-2.5 py-1 text-[10px] text-faint"
                  title="Inner nodes are separate accounts too. This view draws the root and the leaf chain."
                >
                  {innerLevels} inner {innerLevels === 1 ? "level" : "levels"} · accounts not drawn
                </span>
                <span aria-hidden className={`h-3 w-px ${WIRE}`} />
              </>
            )}
          </>
        )}
        <div className="flex">
          {v.chain.map((leaf, i) => {
            const ps = byLeaf.get(leaf.toString()) ?? [];
            const f = fx[`${side}:${leaf}`];
            const isFront = front === leaf;
            const only = v.chain.length === 1;
            return (
              <a
                key={leaf.toString()} href={explorerAddr(nodeAddr(v, leaf))} target="_blank" rel="noreferrer"
                title={`leaf account #${leaf}: ${ps.length} of ${v.fanout} slots used. Open on the explorer.`}
                className={`relative flex shrink-0 flex-col items-center px-1 ${rootIsLeaf ? "" : "pt-3"}`}
              >
                {!rootIsLeaf && (
                  <>
                    {!only && <span aria-hidden className={`absolute top-0 h-px ${WIRE}`} style={{ left: i === 0 ? "50%" : 0, right: i === v.chain.length - 1 ? "50%" : 0 }} />}
                    <span aria-hidden className={`absolute left-1/2 top-0 h-3 w-px ${WIRE}`} />
                    {f && f.kind !== "hit" && (
                      <span
                        key={f.n} aria-hidden className={`tv-wire tv-wire-${f.kind} absolute left-1/2 top-0 h-3 w-px`}
                        style={{ animationDelay: `${f.delay}ms` }}
                      />
                    )}
                  </>
                )}
                <span
                  key={f?.n ?? 0}
                  className={`tv-tile grid shrink-0 grid-cols-[repeat(4,6px)] gap-[2px] rounded-lg border bg-panel p-1.5 sm:grid-cols-[repeat(4,8px)] ${
                    isFront ? "border-amber/50" : "border-white/12"
                  } ${f ? `tv-${f.kind}` : ""}`}
                  style={f ? { animationDelay: `${f.delay}ms` } : undefined}
                >
                  {Array.from({ length: v.fanout }, (_, c) => {
                    const pos = ps[c];
                    const hit = pos && crossed(side, price, pos.liq);
                    return (
                      <span
                        key={c} aria-hidden
                        className={`h-1.5 w-1.5 shrink-0 rounded-[2px] sm:h-2 sm:w-2 ${
                          !pos ? "bg-white/[0.07]" : hit ? "bg-amber shadow-[0_0_6px_rgba(255,176,32,0.9)]" : side === LONG ? "bg-long" : "bg-short"
                        }`}
                      />
                    );
                  })}
                </span>
                <span className="nums mt-1 text-[9px] leading-3 text-faint">{rootIsLeaf ? `root #${leaf}` : `#${leaf}`}</span>
                <span className={`nums h-3 text-[9px] font-medium uppercase leading-3 tracking-wide ${isFront ? "text-amber" : "text-transparent"}`} aria-hidden={!isFront}>
                  {isFront ? "front" : "·"}
                </span>
              </a>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ChainSkeleton() {
  return (
    <div className="mt-3 flex flex-col items-center pb-2 pt-1" aria-hidden>
      <span className="h-8 w-20 animate-pulse rounded-lg bg-white/[0.06]" />
      <span className={`h-3 w-px ${WIRE}`} />
      <div className="flex gap-2 pt-3">
        {Array.from({ length: 5 }, (_, i) => (
          <span key={i} className="h-8 w-11 animate-pulse rounded-lg bg-white/[0.05] sm:h-9 sm:w-[52px]" style={{ animationDelay: `${i * 90}ms` }} />
        ))}
      </div>
      <span className="mt-1 h-6" />
    </div>
  );
}
