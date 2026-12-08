"use client";

// "Indexer keeper vs Lastcall": a REPRESENTATIVE animation of the idea, not a measurement.
// It prints no numbers on purpose and carries an "illustrative" tag.
//
// One clock drives both panels (times from loop start):
//
//      0 ms   calm. Left: the scanner starts a sweep over every cell. Right: the sorted strip rests
//   1300 ms   price drops. Left: a few cells far ahead of the scanner turn amber and wait
//             Right: the mark line slides past the front bars, they turn amber
//   1750 ms   right: the front bars are taken one after another (green flash)
//   2800 ms   right: done, "taken in order". Left: still scanning
//   3200 ms+  left: the scanner reaches the crossed cells one by one, "found late"
//   6400 ms   left: the sweep ends
//   7600 ms   everything fades back, loop
import { useEffect, useRef, useState } from "react";

const TIMING = {
  drop: 1300,        // the price drops
  slide: 420,        // the mark line crossing the front of the strip
  take: 1750,        // first bar taken on the right
  takeStagger: 95,   // between two bars
  flash: 420,        // one bar's green flash
  sweep: 6400,       // the scanner covering the whole grid once
  fade: 380,         // return to the calm state before the loop
  loop: 7600,
} as const;

const CROSSED = 8;   // positions that cross when the price drops (the same on both sides)
const TRAIL = 14;    // cells of afterglow behind the scanner
const GREEN = "#00ff88", PINK = "#ff2d8e", AMBER = "#ffb020", BLUE = "#0088ff";

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOut = (x: number) => 1 - (1 - x) ** 3;

/** Small seeded generator, so the picture is the same on every visit. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- left: every position in a grid, in no useful order ----
interface Grid { cols: number; count: number; ox: number; oy: number; cell: number; pitch: number; width: number; crossed: number[] }

function gridFor(w: number, h: number): Grid {
  const cell = 8, pitch = 13;
  const cols = Math.max(6, Math.floor((w + pitch - cell) / pitch));
  const rows = Math.max(3, Math.floor((h + pitch - cell) / pitch));
  const count = cols * rows;
  const width = cols * pitch - (pitch - cell), height = rows * pitch - (pitch - cell);
  // the crossed cells sit in the second half of the sweep: the scanner is still far away when they cross
  const rnd = seeded(7), taken = new Set<number>(), crossed: number[] = [];
  for (let i = 0; i < CROSSED; i++) {
    let idx = Math.min(count - 1, Math.floor((0.5 + ((i + 0.15 + rnd() * 0.7) * 0.46) / CROSSED) * count));
    while (taken.has(idx)) idx = (idx + 1) % count;
    taken.add(idx);
    crossed.push(idx);
  }
  return { cols, count, ox: (w - width) / 2, oy: (h - height) / 2, cell, pitch, width, crossed: crossed.sort((a, b) => a - b) };
}

/** Returns how many crossed cells the scanner has reached. */
function drawLeft(ctx: CanvasRenderingContext2D, w: number, h: number, g: Grid, t: number, still: boolean): number {
  ctx.clearRect(0, 0, w, h);
  const scan = still ? g.count : Math.min(1, t / TIMING.sweep) * g.count;
  const head = Math.floor(scan);
  const scanning = !still && t < TIMING.sweep;
  const state = still ? 1 : 1 - clamp01((t - (TIMING.loop - TIMING.fade)) / TIMING.fade);
  const xy = (i: number): [number, number] => [g.ox + (i % g.cols) * g.pitch, g.oy + Math.floor(i / g.cols) * g.pitch];

  if (scanning) {
    ctx.fillStyle = "rgba(0,136,255,0.07)";
    ctx.fillRect(g.ox - 3, g.oy + Math.floor(head / g.cols) * g.pitch - 2.5, g.width + 6, g.cell + 5);
  }
  ctx.fillStyle = "rgba(245,246,250,0.1)";
  for (let i = 0; i < g.count; i++) {
    const [x, y] = xy(i);
    ctx.fillRect(x, y, g.cell, g.cell);
  }

  if (scanning) {
    for (let k = TRAIL; k >= 0; k--) {
      const i = head - k;
      if (i < 0 || i >= g.count) continue;
      const [x, y] = xy(i);
      if (k === 0) { ctx.shadowColor = BLUE; ctx.shadowBlur = 12; }
      ctx.fillStyle = k === 0 ? "#7cc4ff" : `rgba(0,136,255,${(0.8 * (1 - k / TRAIL) ** 2).toFixed(3)})`;
      ctx.fillRect(x, y, g.cell, g.cell);
      ctx.shadowBlur = 0;
    }
  }

  let found = 0;
  if (still || t >= TIMING.drop) {
    for (const idx of g.crossed) {
      const [x, y] = xy(idx);
      const foundAt = (idx / g.count) * TIMING.sweep;
      if (still || t >= foundAt) {
        found++;
        // reached at last: a short white blink, then it stays marked as late
        const blink = still ? 0 : 1 - clamp01((t - foundAt) / 260);
        ctx.globalAlpha = state;
        ctx.fillStyle = blink > 0 ? `rgba(255,${Math.round(45 + 210 * blink)},${Math.round(142 + 113 * blink)},${(0.5 + 0.5 * blink).toFixed(3)})` : "rgba(255,45,142,0.42)";
        ctx.fillRect(x, y, g.cell, g.cell);
        ctx.strokeStyle = PINK;
        ctx.lineWidth = 1;
        ctx.strokeRect(x - 0.5, y - 0.5, g.cell + 1, g.cell + 1);
      } else {
        // crossed, and nobody has looked here yet
        const grow = easeOut(clamp01((t - TIMING.drop) / 220));
        const pulse = 0.78 + 0.22 * Math.sin(t / 140);
        ctx.globalAlpha = state * pulse * grow;
        ctx.shadowColor = AMBER;
        ctx.shadowBlur = 10;
        ctx.fillStyle = AMBER;
        ctx.fillRect(x - grow, y - grow, g.cell + 2 * grow, g.cell + 2 * grow);
        ctx.shadowBlur = 0;
      }
      ctx.globalAlpha = 1;
    }
  }
  return found;
}

// ---- right: the same kind of positions, stored in liquidation order ----
interface Strip { n: number; k: number; padL: number; bw: number; pitch: number; heights: Float32Array; fills: string[] }

function stripFor(w: number): Strip {
  const bw = 4, pitch = 7, padL = 12;
  const n = Math.max(CROSSED + 6, Math.floor((w - padL - 8 + pitch - bw) / pitch));
  // sorted by distance to the mark: heights only ever grow, in uneven steps
  const rnd = seeded(11), steps = Array.from({ length: n }, () => 0.35 + rnd());
  const total = steps.reduce((a, b) => a + b, 0);
  const heights = new Float32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += steps[i]; heights[i] = 0.14 + 0.82 * (acc / total) ** 0.85; }
  const fills = Array.from({ length: n }, (_, i) => `rgba(245,246,250,${(0.44 - 0.3 * (i / (n - 1))).toFixed(3)})`);
  return { n, k: CROSSED, padL, bw, pitch, heights, fills };
}

function drawRight(ctx: CanvasRenderingContext2D, w: number, h: number, s: Strip, t: number, still: boolean) {
  ctx.clearRect(0, 0, w, h);
  const base = h - 18, top = 16, H = base - top;
  const back = still ? 0 : clamp01((t - (TIMING.loop - TIMING.fade)) / TIMING.fade);
  const slide = still ? 1 : easeOut(clamp01((t - TIMING.drop) / TIMING.slide)) * (1 - back);
  const x0 = s.padL - 5, x1 = s.padL + s.k * s.pitch - (s.pitch - s.bw) / 2;
  const lineX = x0 + (x1 - x0) * slide;

  for (let i = 0; i < s.n; i++) {
    const x = s.padL + i * s.pitch, bh = s.heights[i] * H, y = base - bh;
    if (i >= s.k) { ctx.fillStyle = s.fills[i]; ctx.fillRect(x, y, s.bw, bh); continue; }
    if (still) { ctx.fillStyle = "rgba(0,255,136,0.8)"; ctx.fillRect(x, y, s.bw, bh); continue; }
    const crossAt = TIMING.drop + TIMING.slide * ((i + 0.6) / s.k);
    const takeAt = TIMING.take + i * TIMING.takeStagger;
    if (t >= takeAt) {
      // taken: a ghost stays where it was, the bar itself flashes green and is gone
      ctx.fillStyle = "rgba(0,255,136,0.09)";
      ctx.fillRect(x, y, s.bw, bh);
      const e = clamp01((t - takeAt) / TIMING.flash);
      if (e < 1) {
        ctx.globalAlpha = 1 - e;
        ctx.shadowColor = GREEN;
        ctx.shadowBlur = 16;
        ctx.fillStyle = e < 0.25 ? "#d6ffe9" : GREEN;
        ctx.fillRect(x - e * 2, y - e * 8, s.bw + e * 4, bh + e * 8);
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
      if (back > 0) { ctx.globalAlpha = back; ctx.fillStyle = s.fills[i]; ctx.fillRect(x, y, s.bw, bh); ctx.globalAlpha = 1; }
    } else if (t >= crossAt) {
      ctx.shadowColor = AMBER;
      ctx.shadowBlur = 10;
      ctx.fillStyle = AMBER;
      ctx.fillRect(x, y, s.bw, bh);
      ctx.shadowBlur = 0;
    } else {
      ctx.fillStyle = s.fills[i];
      ctx.fillRect(x, y, s.bw, bh);
    }
  }

  // the mark price
  ctx.shadowColor = AMBER;
  ctx.shadowBlur = 12;
  ctx.strokeStyle = AMBER;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(lineX, 4);
  ctx.lineTo(lineX, base + 4);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "rgba(255,176,32,0.9)";
  ctx.fillText("mark", lineX + 6, 12);
  ctx.fillStyle = "rgba(245,246,250,0.45)";
  ctx.fillText("front of the tree", s.padL, h - 4);
}

const LEFT_STATUS = [
  { text: "scanning every position…", tone: "text-parallel", dot: "bg-parallel" },
  { text: "price dropped · not seen yet", tone: "text-amber", dot: "bg-amber" },
  { text: "found late · still scanning…", tone: "text-short", dot: "bg-short" },
  { text: "found late", tone: "text-short", dot: "bg-short" },
] as const;
const RIGHT_STATUS = [
  { text: "sorted by liquidation price", tone: "text-muted", dot: "bg-white/40" },
  { text: "already at the front", tone: "text-amber", dot: "bg-amber" },
  { text: "taken in order", tone: "text-long", dot: "bg-long" },
] as const;

export function Versus() {
  const rootRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLCanvasElement>(null);
  const rightRef = useRef<HTMLCanvasElement>(null);
  // one integer per panel says where its story is; it only moves forward within a loop
  const [stage, setStage] = useState({ l: 0, r: 0 });

  useEffect(() => {
    const root = rootRef.current, lc = leftRef.current, rc = rightRef.current;
    const lctx = lc?.getContext("2d"), rctx = rc?.getContext("2d");
    if (!root || !lc || !rc || !lctx || !rctx) return;

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let still = reduce.matches, visible = false, raf = 0, clock = 0, lastTs = 0;
    let grid: Grid | null = null, strip: Strip | null = null;
    let lw = 0, lh = 0, rw = 0, rh = 0, shown = "0:0";

    const fit = (c: HTMLCanvasElement, ctx: CanvasRenderingContext2D): [number, number] => {
      const r = c.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return [r.width, r.height];
    };
    const paint = () => {
      if (!grid || !strip) return;
      const t = still ? 0 : clock % TIMING.loop;
      const found = drawLeft(lctx, lw, lh, grid, t, still);
      drawRight(rctx, rw, rh, strip, t, still);
      const done = TIMING.take + (strip.k - 1) * TIMING.takeStagger + TIMING.flash;
      const l = still ? 3 : t < TIMING.drop ? 0 : found === 0 ? 1 : found < grid.crossed.length ? 2 : 3;
      const r = still ? 2 : t < TIMING.drop ? 0 : t < done ? 1 : 2;
      if (`${l}:${r}` !== shown) { shown = `${l}:${r}`; setStage({ l, r }); }
    };
    const layout = () => {
      [lw, lh] = fit(lc, lctx);
      [rw, rh] = fit(rc, rctx);
      grid = gridFor(lw, lh);
      strip = stripFor(rw);
      paint();
    };
    const frame = (ts: number) => {
      if (lastTs) clock += Math.min(64, ts - lastTs);
      lastTs = ts;
      paint();
      raf = requestAnimationFrame(frame);
    };
    // run only while on screen and motion is welcome; otherwise leave one painted frame
    const sync = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      lastTs = 0;
      if (visible && !still) raf = requestAnimationFrame(frame);
      else paint();
    };

    const ro = new ResizeObserver(layout); // also fires once on observe: that is the first paint
    ro.observe(lc);
    ro.observe(rc);
    const io = new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.05 });
    io.observe(root);
    const onMotion = () => { still = reduce.matches; sync(); };
    reduce.addEventListener("change", onMotion);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      reduce.removeEventListener("change", onMotion);
    };
  }, []);

  const left = LEFT_STATUS[stage.l], right = RIGHT_STATUS[stage.r];
  return (
    <div ref={rootRef}>
      <div className="mb-3 flex justify-end">
        <span className="rounded-full border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.18em] text-muted">
          illustrative
        </span>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <figure className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4 sm:p-5">
          <p className="text-[11px] uppercase tracking-[0.18em] text-faint">Today</p>
          <h3 className="display mt-1 text-lg text-fg sm:text-xl">Keeper with an off-chain indexer</h3>
          <div className="relative mt-4 h-44 sm:h-52">
            <canvas
              ref={leftRef} role="img" className="absolute inset-0 h-full w-full"
              aria-label="Illustration: a keeper bot scans a grid of positions one at a time. When the price drops, a few positions cross their liquidation price and wait until the scan reaches them, so they are found late."
            />
          </div>
          <p className={`mt-3 flex min-h-5 items-center gap-2 text-xs font-medium ${left.tone}`} aria-hidden="true">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${left.dot}`} />
            {left.text}
          </p>
          <figcaption className="mt-2 text-sm leading-relaxed text-muted">
            The bot re-reads every position off-chain to find the few that crossed.
          </figcaption>
        </figure>

        <figure className="min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4 sm:p-5">
          <p className="text-[11px] uppercase tracking-[0.18em] text-long">Lastcall</p>
          <h3 className="display mt-1 text-lg text-fg sm:text-xl">Positions stored in liquidation order</h3>
          <div className="relative mt-4 h-44 sm:h-52">
            <canvas
              ref={rightRef} role="img" className="absolute inset-0 h-full w-full"
              aria-label="Illustration: the same positions sorted by liquidation price. When the price drops, the crossed positions are already next to each other at the front edge and are taken immediately, in order, with no scan."
            />
          </div>
          <p className={`mt-3 flex min-h-5 items-center gap-2 text-xs font-medium ${right.tone}`} aria-hidden="true">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${right.dot}`} />
            {right.text}
          </p>
          <figcaption className="mt-2 text-sm leading-relaxed text-muted">
            The crossed positions are the front of the tree, so the keeper takes them without a scan.
          </figcaption>
        </figure>
      </div>
    </div>
  );
}
