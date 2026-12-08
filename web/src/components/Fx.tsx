"use client";

// Small motion pieces shared by the page: scroll reveal, rolling numbers, the transaction ticker
// and the numbered section heading. CSS does the animating (see globals.css); these only decide when.
import { type ReactNode, useEffect, useRef, useState } from "react";

const REVEAL_MARGIN = "0px 0px -10% 0px"; // a section starts when its top is a little inside the viewport
const ROLL_MS = 900;

/** Fades and lifts its children in the first time they scroll into view. */
export function Reveal({ children, delay = 0, className = "" }: { children: ReactNode; delay?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) { setOn(true); io.disconnect(); }
    }, { rootMargin: REVEAL_MARGIN, threshold: 0.05 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className={`reveal ${on ? "reveal-on" : ""} ${className}`} style={{ transitionDelay: `${delay}ms` }}>
      {children}
    </div>
  );
}

/** A number that rolls to its new value instead of jumping. */
export function Roll({ value, format, className }: { value: number; format: (n: number) => string; className?: string }) {
  const [shown, setShown] = useState(value);
  const cur = useRef(value);
  useEffect(() => {
    const start = cur.current, delta = value - start;
    if (delta === 0) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { cur.current = value; setShown(value); return; }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const k = Math.min(1, (t - t0) / ROLL_MS), eased = 1 - (1 - k) ** 3;
      cur.current = start + delta * eased;
      setShown(cur.current);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span className={className}>{format(shown)}</span>;
}

export interface Tick { id: number; label: string; href: string; tone: "liq" | "price" | "open" }

/** Transaction links drifting past. Hover or focus pauses it; with reduced motion it is a plain scrollable row. */
export function Ticker({ items, empty }: { items: Tick[]; empty: string }) {
  if (items.length === 0) {
    return <p className="nums truncate px-1 py-2.5 text-xs text-faint">{empty}</p>;
  }
  const tone = { liq: "bg-long", price: "bg-amber", open: "bg-parallel" } as const;
  const row = (dup: boolean) => (
    <ul className="flex min-w-full shrink-0 items-center justify-around gap-8 pr-8" aria-hidden={dup || undefined}>
      {items.map((t) => (
        <li key={t.id} className="flex shrink-0 items-center gap-2">
          <span className={`h-1.5 w-1.5 rounded-full ${tone[t.tone]}`} />
          <a
            href={t.href} target="_blank" rel="noreferrer" tabIndex={dup ? -1 : undefined}
            className="nums whitespace-nowrap py-2.5 text-xs text-muted underline decoration-white/15 underline-offset-4 transition-colors duration-100 hover:text-fg hover:decoration-white/50"
          >
            {t.label} ↗
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="ticker" aria-label="Recent transactions on devnet">
      <div className="ticker-track" style={{ animationDuration: `${Math.max(24, items.length * 5)}s` }}>
        {row(false)}{row(true)}
      </div>
    </div>
  );
}

/** Numbered heading of a story section. */
export function SectionHead({ n, kicker, title, children }: { n: string; kicker: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="max-w-3xl">
      <p className="nums flex items-center gap-3 text-[11px] uppercase tracking-[0.2em] text-faint">
        <span className="text-brand">{n}</span>
        <span className="h-px w-8 bg-white/15" aria-hidden />
        {kicker}
      </p>
      <h2 className="display mt-4 text-balance text-3xl leading-[1.05] sm:text-5xl">{title}</h2>
      {children && <p className="mt-4 text-pretty text-[15px] leading-relaxed text-muted sm:text-base">{children}</p>}
    </div>
  );
}
