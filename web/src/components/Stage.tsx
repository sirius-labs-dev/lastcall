"use client";

// The liquidation map, drawn on one canvas. Every bar is a position (or, for the mainnet snapshot,
// a narrow price band of positions) standing at its liquidation price: green longs below the mark,
// pink shorts above it, height and brightness by notional. The amber line is the mark price.
//
// Nothing here is decoration with made-up numbers. The line glides between two on-chain prices,
// a bar turns amber when the line has crossed it, and a bar only bursts when the position has
// actually disappeared from the tree after being crossed, i.e. a Liquidate transaction removed it.
import { useEffect, useMemo, useRef, useState } from "react";

export interface Bar {
  id: string;
  side: 0 | 1;          // 0 long, 1 short
  liq: number;          // liquidation price, USD
  usd: number;          // notional, USD
  reward?: number;      // keeper reward if liquidated, SOL (devnet book only)
}

interface Node extends Bar { born: number; x?: number; top?: number; dieAt?: number; boom?: boolean; order?: number }
interface Part { x: number; y: number; vx: number; vy: number; t0: number; life: number; size: number; rgb: string; shard?: number }
interface Ring { x: number; y: number; t0: number; rgb: string }
interface Float { x: number; y: number; t0: number; text: string }

const GREEN = "0,255,136", PINK = "255,45,142", AMBER = "255,176,32";
const usd = (v: number): string =>
  v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`;

export function Stage({ bars, price, lo, hi, live, symbol, unit }: {
  bars: Bar[]; price: number | null; lo: number; hi: number;
  /** live book: bars that vanish after being crossed burst (they were liquidated) */
  live: boolean; symbol: string; unit: string;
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
  const [hover, setHover] = useState<number | null>(null); // hovered price, USD
  view.current = { lo, hi, live };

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
      if (n) { n.usd = b.usd; n.reward = b.reward; }
      else nodes.current.set(b.id, { ...b, born: now + (first ? Math.min(i, 90) * 9 : 0) });
    });
    const before = prevPrice.current ?? price;
    const wasCrossed = (n: Node) => [price, before].some((p) => p !== null && (n.side === 0 ? p <= n.liq : p >= n.liq));
    const gone = [...nodes.current.values()].filter((n) => !seen.has(n.id) && n.dieAt === undefined);
    const booms = gone.filter((n) => live && wasCrossed(n)).sort((a, b) => (a.side === 0 ? b.liq - a.liq : a.liq - b.liq));
    booms.forEach((n, i) => { n.boom = true; n.order = i; n.dieAt = now + i * 120; });
    gone.filter((n) => !n.boom).forEach((n) => { n.dieAt = now + 350; });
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
    let W = 0, H = 0, raf = 0, last = performance.now();

    const fit = () => {
      const r = box.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(1, Math.floor(r.width)); H = Math.max(1, Math.floor(r.height));
      cv.width = Math.floor(W * dpr); cv.height = Math.floor(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    fit();

    const burst = (n: Node, now: number, base: number, bw: number) => {
      const x = n.x ?? 0, top = n.top ?? base - 40;
      const rgb = n.side === 0 ? GREEN : PINK;
      const f = fx.current;
      if (!calm) {
        for (let i = 0; i < 22; i++) {
          const a = Math.random() * Math.PI * 2, v = 50 + Math.random() * 230;
          f.parts.push({
            x, y: top + Math.random() * (base - top) * 0.5, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 90,
            t0: now, life: 500 + Math.random() * 600, size: 1.2 + Math.random() * 2.2, rgb: Math.random() < 0.6 ? rgb : AMBER,
          });
        }
        // the bar itself breaks into shards that fall
        const pieces = 6, seg = (base - top) / pieces;
        for (let i = 0; i < pieces; i++) {
          f.parts.push({
            x, y: top + i * seg, vx: (Math.random() - 0.5) * 160, vy: -40 - Math.random() * 120,
            t0: now, life: 650 + Math.random() * 350, size: bw, rgb, shard: seg,
          });
        }
        f.rings.push({ x, y: top, t0: now, rgb: AMBER });
      }
      if (n.reward) f.floats.push({ x, y: top - 8 - ((n.order ?? 0) % 3) * 15, t0: now, text: `+${n.reward.toFixed(6)} SOL` });
    };

    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { lo, hi } = view.current;
      const padX = 12, top = 44, base = H - 30;
      const X = (p: number) => padX + ((p - lo) / (hi - lo)) * (W - 2 * padX);
      ctx.clearRect(0, 0, W, H);

      // the mark glides between the last two on-chain prices
      const g = glide.current;
      let cur = g.to;
      if (!Number.isNaN(g.cur)) {
        const t = calm ? 1 : Math.min(1, (now - g.t0) / 1400);
        const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        cur = g.from + (g.to - g.from) * e;
        g.cur = cur;
      }
      const hasPrice = !Number.isNaN(g.cur);

      // price axis
      const step = hi - lo > 50 ? 10 : hi - lo > 20 ? 5 : 2;
      ctx.font = `10px ${mono}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      const skip = W < 560 ? 2 : 1;
      let k = 0;
      for (let v = Math.ceil(lo / step) * step; v <= hi; v += step, k++) {
        const x = X(v);
        ctx.fillStyle = "rgba(255,255,255,0.045)";
        ctx.fillRect(x, top, 1, base - top);
        if (k % skip === 0) { ctx.fillStyle = "rgba(154,160,180,0.9)"; ctx.fillText(`$${v}`, x, H - 10); }
      }
      ctx.fillStyle = "rgba(255,255,255,0.10)";
      ctx.fillRect(padX, base, W - 2 * padX, 1);

      // the zone within 5% of the mark: what the next move takes
      if (hasPrice) {
        for (const dir of [-1, 1]) {
          const x0 = X(cur), x1 = X(cur * (1 + dir * 0.05));
          const zone = ctx.createLinearGradient(x0, 0, x1, 0);
          zone.addColorStop(0, `rgba(${AMBER},0.13)`);
          zone.addColorStop(1, `rgba(${AMBER},0)`);
          ctx.fillStyle = zone;
          ctx.fillRect(Math.min(x0, x1), top, Math.abs(x1 - x0), base - top);
        }
      }

      // the walls
      const bw = Math.max(2, Math.min(4.5, W / 280));
      const span = base - top - 8;
      ctx.globalCompositeOperation = "lighter";
      for (const n of nodes.current.values()) {
        if (now < n.born) continue;
        const grow = calm ? 1 : 1 - Math.pow(1 - Math.min(1, (now - n.born) / 600), 3);
        let fade = 1;
        if (n.dieAt !== undefined) {
          if (n.boom) {
            if (now >= n.dieAt) { burst(n, now, base, bw); nodes.current.delete(n.id); continue; }
          } else {
            fade = Math.max(0, (n.dieAt - now) / 350);
            if (fade <= 0) { nodes.current.delete(n.id); continue; }
          }
        }
        const x = X(n.liq);
        if (x < padX - 1 || x > W - padX + 1) continue;
        const s = Math.sqrt(n.usd / maxUsd.current);
        const h = (0.14 + 0.86 * s) * span * grow;
        const hit = hasPrice && (n.side === 0 ? cur <= n.liq : cur >= n.liq);
        const rgb = hit ? AMBER : n.side === 0 ? GREEN : PINK;
        const a = (0.42 + 0.58 * s) * fade * (hit && !calm ? 0.72 + 0.28 * Math.sin(now / 80) : 1);
        const body = ctx.createLinearGradient(0, base - h, 0, base);
        body.addColorStop(0, `rgba(${rgb},${a})`);
        body.addColorStop(1, `rgba(${rgb},${a * 0.07})`);
        ctx.fillStyle = `rgba(${rgb},${a * 0.09})`;
        ctx.fillRect(x - bw / 2 - 3, base - h, bw + 6, h);
        ctx.fillStyle = body;
        ctx.fillRect(x - bw / 2, base - h, bw, h);
        ctx.fillStyle = `rgba(${rgb},${Math.min(1, a + 0.35)})`;
        ctx.fillRect(x - bw / 2 - 0.5, base - h - 1, bw + 1, 2.5);
        n.x = x; n.top = base - h;
      }

      // debris
      const f = fx.current;
      f.parts = f.parts.filter((p) => now - p.t0 < p.life);
      for (const p of f.parts) {
        p.vy += 520 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
        const a = 1 - (now - p.t0) / p.life;
        ctx.fillStyle = `rgba(${p.rgb},${a})`;
        if (p.shard) ctx.fillRect(p.x - p.size / 2, p.y, p.size, p.shard * a);
        else ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
      }
      f.rings = f.rings.filter((r) => now - r.t0 < 520);
      for (const r of f.rings) {
        const t = (now - r.t0) / 520;
        ctx.strokeStyle = `rgba(${r.rgb},${(1 - t) * 0.9})`;
        ctx.lineWidth = 2 * (1 - t) + 0.5;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 4 + t * 46, 0, Math.PI * 2);
        ctx.stroke();
        const col = ctx.createLinearGradient(r.x - 14, 0, r.x + 14, 0);
        col.addColorStop(0, "rgba(255,255,255,0)");
        col.addColorStop(0.5, `rgba(255,255,255,${(1 - t) * 0.16})`);
        col.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = col;
        ctx.fillRect(r.x - 14, top, 28, base - top);
      }
      ctx.globalCompositeOperation = "source-over";

      // the mark line
      if (hasPrice) {
        const mx = X(Math.min(hi, Math.max(lo, cur)));
        const beam = ctx.createLinearGradient(mx - 30, 0, mx + 30, 0);
        beam.addColorStop(0, `rgba(${AMBER},0)`);
        beam.addColorStop(0.5, `rgba(${AMBER},0.20)`);
        beam.addColorStop(1, `rgba(${AMBER},0)`);
        ctx.fillStyle = beam;
        ctx.fillRect(mx - 30, top - 10, 60, base - top + 10);
        ctx.shadowColor = `rgb(${AMBER})`;
        ctx.shadowBlur = calm ? 12 : 14 + 5 * Math.sin(now / 420);
        ctx.fillStyle = `rgb(${AMBER})`;
        ctx.fillRect(mx - 1, top - 10, 2, base - top + 10);
        ctx.shadowBlur = 0;
        const label = `MARK $${cur.toFixed(2)}`;
        ctx.font = `600 11px ${mono}`;
        const tw = ctx.measureText(label).width + 16;
        const lx = Math.min(W - tw - 2, Math.max(2, mx - tw / 2));
        ctx.fillStyle = `rgb(${AMBER})`;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(lx, top - 34, tw, 21, 6); else ctx.rect(lx, top - 34, tw, 21);
        ctx.fill();
        ctx.fillStyle = "#000";
        ctx.textAlign = "center";
        ctx.fillText(label, lx + tw / 2, top - 19.5);
      }

      // keeper rewards flying off
      f.floats = f.floats.filter((t) => now - t.t0 < 1900);
      ctx.font = `600 11px ${mono}`;
      for (const t of f.floats) {
        const u = (now - t.t0) / 1900;
        const tw = ctx.measureText(t.text).width;
        const x = Math.min(W - tw / 2 - 4, Math.max(tw / 2 + 4, t.x));
        ctx.fillStyle = `rgba(${AMBER},${u < 0.15 ? u / 0.15 : 1 - (u - 0.15) / 0.85})`;
        ctx.fillText(t.text, x, Math.max(12, t.y - u * 46));
      }

      // hover hairline
      if (hoverX.current !== null) {
        ctx.fillStyle = "rgba(245,246,250,0.35)";
        ctx.fillRect(hoverX.current, top, 1, base - top);
      }

      if (nodes.current.size === 0 && !hasPrice) {
        ctx.fillStyle = "rgba(154,160,180,0.9)";
        ctx.font = `12px ${mono}`;
        ctx.textAlign = "center";
        ctx.fillText("Reading the book from the chain…", W / 2, H / 2);
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, []);

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.min(r.width - 12, Math.max(12, e.clientX - r.left));
    hoverX.current = x;
    setHover(lo + ((x - 12) / (r.width - 24)) * (hi - lo));
  };
  const onLeave = () => { hoverX.current = null; setHover(null); };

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

  return (
    <div>
      <div
        ref={wrap} onPointerMove={onMove} onPointerLeave={onLeave} onPointerDown={onMove}
        className="relative h-[300px] touch-pan-y select-none sm:h-[400px]"
      >
        <canvas
          ref={canvas} role="img" className="nums absolute inset-0 h-full w-full"
          aria-label={`Liquidation map for ${symbol}: ${bars.filter((b) => b.side === 0).length} long and ${bars.filter((b) => b.side === 1).length} short ${unit} placed at their liquidation prices${price !== null ? `, mark price $${price.toFixed(2)}` : ""}.`}
        />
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
