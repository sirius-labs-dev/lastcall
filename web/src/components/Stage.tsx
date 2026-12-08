"use client";

// The liquidation map, drawn on one canvas as a lit skyline. Every tower is a position (or, for
// the mainnet snapshot, a narrow price band of positions) standing at its liquidation price: green
// longs below the mark, pink shorts above it, height and brightness by notional, mirrored on the
// floor. The amber laser is the mark price.
//
// Nothing here is decoration with made-up numbers. The laser travels between two on-chain prices,
// a tower turns amber when the laser has crossed it, and a tower only bursts when the position has
// actually disappeared from the tree after being crossed, i.e. a Liquidate transaction removed it.
//
//   on-chain price changes   laser travels to it            2200ms ease-in-out
//   laser crosses a tower    tower turns amber, pulses       held at least 160ms
//   position leaves the tree tower bursts, in laser order    130ms apart, light shake
//   keeper reward            "+x SOL" floats off the tower   1900ms
import { useEffect, useMemo, useRef, useState } from "react";

export interface Bar {
  id: string;
  side: 0 | 1;          // 0 long, 1 short
  liq: number;          // liquidation price, USD
  usd: number;          // notional, USD
  reward?: number;      // keeper reward if liquidated, SOL (devnet book only)
  lev?: number;         // leverage, shown in the hover card
  tag?: string;         // where the position comes from, shown in the hover card
}

interface Node extends Bar { born: number; x?: number; top?: number; dieAt?: number; boom?: boolean; order?: number; hitAt?: number }
interface Part { x: number; y: number; vx: number; vy: number; t0: number; life: number; size: number; c: number; shard: number }
interface Ring { x: number; y: number; base: number; bw: number; t0: number }
interface Float { x: number; y: number; t0: number; text: string }
interface Tip { bar: Bar; x: number; top: number; w: number; h: number }

const RGB = ["0,255,136", "255,45,142", "255,176,32"] as const; // long, short, crossed by the mark
const SOLID = RGB.map((c) => `rgb(${c})`);
const TIMING = { glide: 2200, stagger: 130, amberHold: 160, grow: 700, fade: 350, ring: 520, float: 1900 };
const PAD_X = 12, TOP = 48;
const usd = (v: number): string =>
  v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`;

export function Stage({ bars, price, lo, hi, live, symbol, unit, tall }: {
  bars: Bar[]; price: number | null; lo: number; hi: number;
  /** live book: towers that vanish after being crossed burst (they were liquidated) */
  live: boolean; symbol: string; unit: string;
  /** hero size: a taller canvas on wide screens */
  tall?: boolean;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const nodes = useRef(new Map<string, Node>());
  const fx = useRef({ parts: [] as Part[], rings: [] as Ring[], floats: [] as Float[] });
  const glide = useRef({ from: 0, to: 0, t0: 0, cur: NaN });
  const prevPrice = useRef<number | null>(null);
  const maxUsd = useRef(1);
  const view = useRef({ lo, hi, live });
  const hoverX = useRef<number | null>(null);
  const hoverId = useRef<string | null>(null);
  const [hover, setHover] = useState<number | null>(null); // hovered price, USD
  const [tip, setTip] = useState<Tip | null>(null);
  const [tipOn, setTipOn] = useState(false);
  view.current = { lo, hi, live };
  const banded = unit === "price bands";

  // ---- fold the newest on-chain state into the scene
  useEffect(() => {
    const now = performance.now();
    const g = glide.current;
    if (price !== null) {
      if (Number.isNaN(g.cur)) { g.from = g.to = g.cur = price; }
      else if (price !== g.to) { g.from = g.cur; g.to = price; g.t0 = now; }
    }
    const seen = new Set<string>();
    const first = nodes.current.size === 0;
    bars.forEach((b, i) => {
      seen.add(b.id);
      const n = nodes.current.get(b.id);
      if (n) { n.usd = b.usd; n.reward = b.reward; n.lev = b.lev; n.tag = b.tag; }
      else nodes.current.set(b.id, { ...b, born: now + (first ? Math.min(i, 90) * 9 : 0) });
    });
    const before = prevPrice.current ?? price;
    const wasCrossed = (n: Node) => [price, before].some((p) => p !== null && (n.side === 0 ? p <= n.liq : p >= n.liq));
    const gone = [...nodes.current.values()].filter((n) => !seen.has(n.id) && n.dieAt === undefined);
    // liquidated towers go in the order the laser passed them: nearest to the old mark first
    const booms = gone.filter((n) => live && wasCrossed(n)).sort((a, b) => (a.side === 0 ? b.liq - a.liq : a.liq - b.liq));
    booms.forEach((n, i) => { n.boom = true; n.order = i; n.dieAt = now + i * TIMING.stagger; });
    gone.filter((n) => !n.boom).forEach((n) => { n.dieAt = now + TIMING.fade; });
    if (hoverId.current && !seen.has(hoverId.current)) { hoverId.current = null; setTipOn(false); }
    prevPrice.current = price;
    maxUsd.current = Math.max(1, ...bars.map((b) => b.usd));
  }, [bars, price, live]);

  // ---- the frame loop
  useEffect(() => {
    const cv = canvas.current, box = wrap.current;
    if (!cv || !box) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mono = getComputedStyle(cv).fontFamily || "monospace";
    let W = 0, H = 0, dpr = 1, raf = 0, last = performance.now();
    let shake = 0, sx = 0, sy = 0, emptySince = 0;
    let chipCents = NaN, chipText = "", chipW = 0;
    let ticks: { v: number; label: string }[] = [], tickLo = NaN, tickHi = NaN;

    // Gradients live in a unit box and are stretched over each tower with the transform, so the
    // frame loop never builds one.
    const grad = (x0: number, y0: number, x1: number, y1: number, stops: [number, string][]) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      for (const [o, c] of stops) g.addColorStop(o, c);
      return g;
    };
    const body = RGB.map((c) => grad(0, -1, 0, 0, [[0, `rgba(${c},1)`], [0.45, `rgba(${c},0.6)`], [1, `rgba(${c},0.16)`]]));
    const mirror = RGB.map((c) => grad(0, 0, 0, 1, [[0, `rgba(${c},0.36)`], [1, `rgba(${c},0)`]]));
    const beam = grad(-1, 0, 1, 0, [[0, `rgba(${RGB[2]},0)`], [0.5, `rgba(${RGB[2]},0.26)`], [1, `rgba(${RGB[2]},0)`]]);
    const tail = grad(0, 0, 1, 0, [[0, `rgba(${RGB[2]},0.30)`], [1, `rgba(${RGB[2]},0)`]]);
    const zone = grad(0, 0, 1, 0, [[0, `rgba(${RGB[2]},0.13)`], [1, `rgba(${RGB[2]},0)`]]);
    const column = grad(-1, 0, 1, 0, [[0, "rgba(255,255,255,0)"], [0.5, "rgba(255,255,255,1)"], [1, "rgba(255,255,255,0)"]]);
    const haze = grad(0, -1, 0, 0, [[0, "rgba(255,255,255,0)"], [1, "rgba(255,255,255,0.06)"]]);
    // thin dark rows carved out of every tower at once: floors of windows
    let floors: CanvasPattern | null = null;
    const tile = document.createElement("canvas");
    tile.width = 4; tile.height = 6;
    const tctx = tile.getContext("2d");
    if (tctx) { tctx.fillStyle = "#000"; tctx.fillRect(0, 5, 4, 1); floors = ctx.createPattern(tile, "repeat"); }

    /** unit box at (x, y), stretched by (kx, ky) */
    const T = (x: number, y: number, kx: number, ky: number) => ctx.setTransform(dpr * kx, 0, 0, dpr * ky, dpr * (x + sx), dpr * (y + sy));
    const T0 = () => ctx.setTransform(dpr, 0, 0, dpr, dpr * sx, dpr * sy);

    const fit = () => {
      const r = box.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(1, Math.floor(r.width)); H = Math.max(1, Math.floor(r.height));
      cv.width = Math.floor(W * dpr); cv.height = Math.floor(H * dpr);
      chipCents = NaN; // re-measure the label with the new context state
    };

    const burst = (n: Node, now: number, base: number, bw: number) => {
      const x = n.x ?? 0, top = n.top ?? base - 40;
      const f = fx.current;
      if (!calm) {
        for (let i = 0; i < 24; i++) {
          const a = Math.random() * Math.PI * 2, v = 50 + Math.random() * 240;
          f.parts.push({
            x, y: top + Math.random() * (base - top) * 0.5, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 90,
            t0: now, life: 500 + Math.random() * 600, size: 1.2 + Math.random() * 2.2, c: Math.random() < 0.6 ? n.side : 2, shard: 0,
          });
        }
        // the tower itself breaks into shards that fall
        const pieces = 6, seg = (base - top) / pieces;
        for (let i = 0; i < pieces; i++) {
          f.parts.push({
            x, y: top + i * seg, vx: (Math.random() - 0.5) * 170, vy: -40 - Math.random() * 120,
            t0: now, life: 650 + Math.random() * 350, size: bw, c: n.side, shard: seg,
          });
        }
        f.rings.push({ x, y: top, base, bw, t0: now });
        shake = Math.min(3, shake + 1.4);
      }
      if (n.reward) f.floats.push({ x, y: top - 8 - ((n.order ?? 0) % 3) * 15, t0: now, text: `+${n.reward.toFixed(6)} SOL` });
    };

    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { lo, hi, live } = view.current;
      const reflH = Math.min(44, H * 0.11), base = H - 24 - reflH, span = base - TOP - 10;
      const kX = (W - 2 * PAD_X) / (hi - lo);
      const f = fx.current;

      if (shake > 0.05) {
        shake *= Math.exp(-dt * 6.5);
        sx = shake * Math.sin(now / 21); sy = shake * Math.cos(now / 17) * 0.7;
      } else { shake = 0; sx = 0; sy = 0; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.clearRect(0, 0, W, H);
      T0();

      // the mark travels between the last two on-chain prices
      const g = glide.current;
      const hasPrice = !Number.isNaN(g.cur);
      let cur = g.to, moving = 0, arrived = true;
      if (hasPrice) {
        const t = calm ? 1 : Math.min(1, (now - g.t0) / TIMING.glide);
        const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        cur = g.from + (g.to - g.from) * e;
        g.cur = cur;
        arrived = t >= 1;
        moving = arrived ? 0 : Math.sin(Math.PI * t);
      }

      // loading: faint towers with a shimmer, no numbers
      if (!hasPrice) {
        const count = Math.max(12, Math.floor(W / 34));
        ctx.fillStyle = "#fff";
        for (let i = 0; i < count; i++) {
          const r = ((i * 9301 + 49297) % 233280) / 233280;
          const h = (0.18 + 0.62 * r) * span;
          const x = PAD_X + ((i + 0.5) / count) * (W - 2 * PAD_X);
          ctx.globalAlpha = 0.045 + (calm ? 0 : 0.06 * Math.max(0, Math.sin(now / 420 - i * 0.42)));
          ctx.fillRect(x - 3, base - h, 6, h);
        }
        ctx.globalAlpha = 0.1;
        ctx.fillRect(PAD_X, base, W - 2 * PAD_X, 1);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "rgba(154,160,180,0.9)";
        ctx.font = `12px ${mono}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(live ? "Reading the book from the chain…" : "Loading the snapshot…", W / 2, TOP - 14);
        return;
      }

      // price axis
      if (lo !== tickLo || hi !== tickHi) {
        tickLo = lo; tickHi = hi; ticks = [];
        const step = hi - lo > 50 ? 10 : hi - lo > 20 ? 5 : 2;
        for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push({ v, label: `$${v}` });
      }
      ctx.font = `10px ${mono}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      const skip = W < 560 ? 2 : 1;
      for (let i = 0; i < ticks.length; i++) {
        const x = PAD_X + (ticks[i].v - lo) * kX;
        ctx.fillStyle = "rgba(255,255,255,0.045)";
        ctx.fillRect(x, TOP, 1, base - TOP);
        if (i % skip === 0) { ctx.fillStyle = "rgba(154,160,180,0.9)"; ctx.fillText(ticks[i].label, x, H - 7); }
      }

      // the floor: an edge, a few receding lines, and haze above it
      ctx.fillStyle = "#fff";
      ctx.globalAlpha = 0.16;
      ctx.fillRect(PAD_X, base, W - 2 * PAD_X, 1);
      for (let k = 1; k <= 3; k++) {
        ctx.globalAlpha = 0.055 * (1 - k / 4);
        ctx.fillRect(PAD_X + k * 6, base + reflH * Math.pow(k / 3.3, 1.7), W - 2 * PAD_X - k * 12, 1);
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = haze;
      T(0, base, 1, 64);
      ctx.fillRect(PAD_X, -1, W - 2 * PAD_X, 1);

      // the zone within 5% of the mark: what the next move takes
      const mark = PAD_X + (cur - lo) * kX;
      const zw = cur * 0.05 * kX;
      ctx.fillStyle = zone;
      T(mark, 0, -zw, 1);
      ctx.fillRect(0, TOP, 1, base - TOP);
      T(mark, 0, zw, 1);
      ctx.fillRect(0, TOP, 1, base - TOP);

      // the towers
      const bw = Math.max(3, Math.min(7, W / 190));
      const depth = Math.max(1.5, Math.min(4, bw * 0.55)), rise = depth * 0.7;
      const hovered = hoverId.current;
      ctx.globalCompositeOperation = "lighter";
      for (const n of nodes.current.values()) {
        if (now < n.born) continue;
        const hit = n.side === 0 ? cur <= n.liq : cur >= n.liq;
        if (!hit) n.hitAt = undefined;
        else if (n.hitAt === undefined) n.hitAt = now;
        let fade = 1;
        if (n.dieAt !== undefined) {
          if (n.boom) {
            // wait for the laser to get there, unless it has stopped short of this tower
            const ready = n.hitAt !== undefined ? now >= n.hitAt + TIMING.amberHold : arrived;
            if (now >= n.dieAt && (ready || calm)) { burst(n, now, base, bw); nodes.current.delete(n.id); continue; }
          } else {
            fade = Math.max(0, (n.dieAt - now) / TIMING.fade);
            if (fade <= 0) { nodes.current.delete(n.id); continue; }
          }
        }
        const x = PAD_X + (n.liq - lo) * kX;
        if (x < PAD_X - 1 || x > W - PAD_X + 1) continue;
        const grow = calm ? 1 : 1 - Math.pow(1 - Math.min(1, (now - n.born) / TIMING.grow), 3);
        const s = Math.sqrt(n.usd / maxUsd.current);
        const h = Math.max(1, (0.14 + 0.86 * s) * span * grow);
        const c = hit ? 2 : n.side;
        const lit = n.id === hovered ? 1.25 : 1;
        const a = Math.min(1, (0.46 + 0.54 * s) * fade * lit * (hit && !calm ? 0.72 + 0.28 * Math.sin(now / 80) : 1));
        const top = base - h, xl = x - bw / 2, xr = x + bw / 2;

        // halo, then the front face
        ctx.fillStyle = body[c];
        T(x, base, 1, h);
        ctx.globalAlpha = a * (0.07 + 0.11 * s);
        ctx.fillRect(-bw / 2 - 5, -1, bw + 10, 1);
        ctx.globalAlpha = a;
        ctx.fillRect(-bw / 2, -1, bw, 1);
        // its reflection on the floor
        ctx.fillStyle = mirror[c];
        T(x, base + 1, 1, Math.min(h * 0.55, reflH));
        ctx.globalAlpha = a * 0.8;
        ctx.fillRect(-bw / 2, 0, bw + depth, 1);
        // the side and the roof, for depth
        T0();
        ctx.fillStyle = SOLID[c];
        ctx.globalAlpha = a * 0.26;
        ctx.beginPath();
        ctx.moveTo(xr, top); ctx.lineTo(xr + depth, top - rise); ctx.lineTo(xr + depth, base - rise); ctx.lineTo(xr, base);
        ctx.fill();
        ctx.globalAlpha = Math.min(1, a * 0.85 + 0.25);
        ctx.beginPath();
        ctx.moveTo(xl, top); ctx.lineTo(xl + depth, top - rise); ctx.lineTo(xr + depth, top - rise); ctx.lineTo(xr, top);
        ctx.fill();
        ctx.fillRect(xl, top, bw, 1.5);
        if (n.id === hovered) {
          ctx.globalAlpha = 0.75;
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = 1;
          ctx.strokeRect(xl - 2, top - rise - 2, bw + depth + 4, h + rise + 3);
        }
        n.x = x; n.top = top;
      }
      T0();
      if (floors) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.globalAlpha = 0.3;
        ctx.fillStyle = floors;
        ctx.fillRect(PAD_X - 8, TOP - 8, W - 2 * PAD_X + 16, base - TOP + 8);
      }

      // debris
      ctx.globalCompositeOperation = "lighter";
      let keep = 0;
      for (let i = 0; i < f.parts.length; i++) {
        const p = f.parts[i], age = now - p.t0;
        if (age >= p.life) continue;
        p.vy += 520 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
        const a = 1 - age / p.life;
        ctx.globalAlpha = a;
        ctx.fillStyle = SOLID[p.c];
        if (p.shard) ctx.fillRect(p.x - p.size / 2, p.y, p.size, p.shard * a);
        else ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
        f.parts[keep++] = p;
      }
      f.parts.length = keep;
      keep = 0;
      for (let i = 0; i < f.rings.length; i++) {
        const r = f.rings[i], t = (now - r.t0) / TIMING.ring;
        if (t >= 1) continue;
        T0();
        ctx.globalAlpha = (1 - t) * 0.9;
        ctx.strokeStyle = SOLID[2];
        ctx.lineWidth = 2 * (1 - t) + 0.5;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 4 + t * 48, 0, Math.PI * 2);
        ctx.stroke();
        // the flash: the tower goes white for a moment, and a column of light stands where it was
        if (t < 0.27) {
          ctx.globalAlpha = (1 - t / 0.27) * 0.85;
          ctx.fillStyle = "#fff";
          ctx.fillRect(r.x - r.bw / 2 - 1, r.y, r.bw + 2, r.base - r.y);
        }
        ctx.globalAlpha = (1 - t) * 0.2;
        ctx.fillStyle = column;
        T(r.x, 0, 16, 1);
        ctx.fillRect(-1, TOP, 2, r.base - TOP);
        f.rings[keep++] = r;
      }
      f.rings.length = keep;
      ctx.globalCompositeOperation = "source-over";

      // the laser
      const mx = PAD_X + (Math.min(hi, Math.max(lo, cur)) - lo) * kX;
      ctx.globalAlpha = 1;
      ctx.fillStyle = beam;
      T(mx, 0, 46, 1);
      ctx.fillRect(-1, TOP - 12, 2, base - TOP + 12);
      if (moving > 0) {
        // its wake, on the side it came from
        const len = Math.min(120, Math.abs(g.to - g.from) * kX) * (g.to < g.from ? 1 : -1);
        ctx.globalAlpha = moving;
        ctx.fillStyle = tail;
        T(mx, 0, len, 1);
        ctx.fillRect(0, TOP, 1, base - TOP);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = mirror[2];
      T(mx, base + 1, 1, reflH);
      ctx.fillRect(-1.5, 0, 3, 1);
      ctx.fillStyle = beam;
      T(mx, base, 30 + 26 * moving, 1);
      ctx.fillRect(-1, -1.5, 2, 3);
      T0();
      ctx.shadowColor = SOLID[2];
      ctx.shadowBlur = calm ? 14 : 16 + 5 * Math.sin(now / 420) + 10 * moving;
      ctx.fillStyle = SOLID[2];
      ctx.fillRect(mx - 1.25, TOP - 12, 2.5, base - TOP + 12);
      ctx.shadowBlur = 0;
      ctx.fillStyle = "rgba(255,248,230,0.9)";
      ctx.fillRect(mx - 0.5, TOP - 12, 1, base - TOP + 12);
      ctx.font = `600 11px ${mono}`;
      const cents = Math.round(cur * 100);
      if (cents !== chipCents) { chipCents = cents; chipText = `MARK $${(cents / 100).toFixed(2)}`; chipW = ctx.measureText(chipText).width + 16; }
      const lx = Math.min(W - chipW - 2, Math.max(2, mx - chipW / 2));
      ctx.fillStyle = SOLID[2];
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(lx, TOP - 36, chipW, 21, 6); else ctx.rect(lx, TOP - 36, chipW, 21);
      ctx.fill();
      ctx.fillStyle = "#000";
      ctx.textAlign = "center";
      ctx.fillText(chipText, lx + chipW / 2, TOP - 21.5);

      // keeper rewards flying off
      keep = 0;
      for (let i = 0; i < f.floats.length; i++) {
        const t = f.floats[i], u = (now - t.t0) / TIMING.float;
        if (u >= 1) continue;
        const tw = ctx.measureText(t.text).width;
        const x = Math.min(W - tw / 2 - 4, Math.max(tw / 2 + 4, t.x));
        ctx.globalAlpha = u < 0.15 ? u / 0.15 : 1 - (u - 0.15) / 0.85;
        ctx.fillStyle = SOLID[2];
        ctx.fillText(t.text, x, Math.max(12, t.y - (calm ? 0 : u * 46)));
        f.floats[keep++] = t;
      }
      f.floats.length = keep;
      ctx.globalAlpha = 1;

      // hover hairline
      if (hoverX.current !== null && hovered === null) {
        ctx.fillStyle = "rgba(245,246,250,0.35)";
        ctx.fillRect(hoverX.current, TOP, 1, base - TOP);
      }

      // empty book: say so, once the last burst has settled
      if (nodes.current.size === 0) {
        if (!emptySince) emptySince = now;
        const a = Math.min(1, Math.max(0, (now - emptySince - 900) / 500));
        if (a > 0) {
          ctx.globalAlpha = a;
          ctx.fillStyle = "rgba(154,160,180,0.95)";
          ctx.font = `12px ${mono}`;
          ctx.fillText(live ? "The book is empty. Press Reset to refill it." : "No positions in this price range.", W / 2, TOP + span * 0.5);
          ctx.globalAlpha = 1;
        }
      } else emptySince = 0;
    };

    // one loop, asleep while the map is off screen or the tab is hidden
    let onScreen = true, tabVisible = !document.hidden;
    const loop = (now: number) => {
      frame(now);
      raf = onScreen && tabVisible ? requestAnimationFrame(loop) : 0;
    };
    const resume = () => {
      if (raf || !onScreen || !tabVisible) return;
      last = performance.now();
      raf = requestAnimationFrame(loop);
    };
    const ro = new ResizeObserver(() => { fit(); if (!raf) frame(performance.now()); });
    ro.observe(box);
    const io = new IntersectionObserver((es) => { onScreen = es[es.length - 1].isIntersecting; resume(); }, { rootMargin: "120px" });
    io.observe(box);
    const onVisibility = () => { tabVisible = !document.hidden; resume(); };
    document.addEventListener("visibilitychange", onVisibility);
    fit();
    resume();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect(); io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    const x = Math.min(r.width - PAD_X, Math.max(PAD_X, px));
    hoverX.current = x;
    setHover(lo + ((x - PAD_X) / (r.width - 2 * PAD_X)) * (hi - lo));
    // the tower under the pointer, if there is one
    let best: Node | undefined;
    let bestD = Math.max(7, r.width / 170);
    for (const n of nodes.current.values()) {
      if (n.x === undefined || n.top === undefined || n.dieAt !== undefined) continue;
      const d = Math.abs(n.x - px);
      if (d < bestD || (d === bestD && best !== undefined && n.usd > best.usd)) { best = n; bestD = d; }
    }
    if (!best) { hoverId.current = null; setTipOn(false); return; }
    if (best.id !== hoverId.current) {
      hoverId.current = best.id;
      setTip({ bar: best, x: best.x ?? px, top: best.top ?? 0, w: r.width, h: r.height });
    }
    setTipOn(true);
  };
  const onLeave = () => { hoverX.current = null; hoverId.current = null; setHover(null); setTipOn(false); };

  // "if the price goes to X, this much is liquidated": everything between the mark and X
  const readout = useMemo(() => {
    if (price === null) return null;
    const sweep = (target: number) => {
      const side: 0 | 1 = target <= price ? 0 : 1;
      const hit = bars.filter((b) => b.side === side && (side === 0 ? target <= b.liq : target >= b.liq));
      return { side, n: hit.length, usd: hit.reduce((s, b) => s + b.usd, 0) };
    };
    return { at: hover === null ? null : sweep(hover), down: sweep(price * 0.95), up: sweep(price * 1.05) };
  }, [bars, price, hover]);

  const tb = tip?.bar;
  const tipCrossed = Boolean(tb && live && price !== null && (tb.side === 0 ? price <= tb.liq : price >= tb.liq));

  return (
    <div>
      <div
        ref={wrap} onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={onLeave} onPointerCancel={onLeave}
        className={`relative touch-pan-y select-none ${tall ? "h-[300px] sm:h-[400px] lg:h-[460px]" : "h-[300px] sm:h-[400px]"}`}
      >
        <canvas
          ref={canvas} role="img" className="nums absolute inset-0 h-full w-full"
          aria-label={`Liquidation map for ${symbol}: ${bars.filter((b) => b.side === 0).length} long and ${bars.filter((b) => b.side === 1).length} short ${unit} placed at their liquidation prices${price !== null ? `, mark price $${price.toFixed(2)}` : ""}.`}
        />
        {tip && tb && (
          <div
            aria-hidden
            className={`pointer-events-none absolute z-10 min-w-36 rounded-lg border border-white/10 bg-black/85 px-2.5 py-2 text-[11px] leading-4 shadow-[0_8px_30px_rgba(0,0,0,0.55)] backdrop-blur-sm transition-opacity duration-100 ${tipOn ? "opacity-100" : "opacity-0"}`}
            style={{
              top: Math.max(4, Math.min(tip.h - 124, tip.top - 6)),
              ...(tip.x < tip.w / 2 ? { left: tip.x + 14 } : { right: tip.w - tip.x + 14 }),
            }}
          >
            <p className="flex items-center gap-1.5 font-medium text-fg">
              <span className={`h-2 w-2 shrink-0 rounded-[2px] ${tipCrossed ? "bg-amber" : tb.side === 0 ? "bg-long" : "bg-short"}`} />
              {tb.side === 0 ? "Long" : "Short"} {banded ? "price band" : "position"}
            </p>
            <dl className="nums mt-1.5 grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
              <dt className="text-muted">{banded ? "Liquidates near" : "Liquidates at"}</dt>
              <dd className="text-right text-fg">${tb.liq.toFixed(2)}</dd>
              <dt className="text-muted">Notional</dt>
              <dd className="text-right text-fg">{usd(tb.usd)}</dd>
              {!banded && tb.lev !== undefined && (
                <>
                  <dt className="text-muted">Leverage</dt>
                  <dd className="text-right text-fg">{tb.lev.toFixed(1)}×</dd>
                </>
              )}
            </dl>
            {tipCrossed && <p className="mt-1.5 text-amber">Crossed by the mark</p>}
            {tb.tag && <p className="mt-1.5 text-[10px] uppercase tracking-[0.14em] text-faint">{tb.tag}</p>}
          </div>
        )}
      </div>
      <p className="nums mt-2 min-h-[2.5rem] text-xs leading-5 text-muted sm:min-h-5" aria-live="polite">
        {readout?.at && hover !== null ? (
          <>
            If {symbol} {readout.at.side === 0 ? "falls" : "rises"} to <span className="text-fg">${hover.toFixed(2)}</span>:{" "}
            <span className={readout.at.side === 0 ? "text-long" : "text-short"}>
              {readout.at.n} {unit}, {usd(readout.at.usd)}
            </span>{" "}liquidated
          </>
        ) : readout ? (
          <>
            Next 5% down takes <span className="text-long">{usd(readout.down.usd)}</span> of longs ({readout.down.n} {unit}) · next 5% up takes{" "}
            <span className="text-short">{usd(readout.up.usd)}</span> of shorts ({readout.up.n})
          </>
        ) : (
          <>&nbsp;</>
        )}
      </p>
    </div>
  );
}
