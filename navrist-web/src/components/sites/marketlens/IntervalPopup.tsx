"use client";

import { useEffect, useRef, useState } from "react";

export type CandleSizeId = "d" | "w" | "m" | "y";
export type IntervalChoice =
  | { ok: true; kind: "min"; minutes: number; label: string }
  | { ok: true; kind: "size"; size: CandleSizeId; label: string }
  | { ok: true; kind: "span"; days: number; label: string }
  | { ok: false; label: string };

/** Any bar length from 1 minute up to a day is allowed: bars the feed does not give directly are built from finer ones. */
export const MAX_MINUTES = 1439;
const HELP = "Not available. Try a number of minutes (1 to 1439), 1h, 1D, 1W, 1M, 1Y, or a span like 5D, 3M, 5Y.";

export function minutesLabel(n: number): string {
  if (n % 60 === 0) return `${n / 60} hour${n === 60 ? "" : "s"}`;
  return `${n} minute${n === 1 ? "" : "s"}`;
}

/**
 * What the user typed, read as TradingView reads it: a bare number is minutes ("5"), then h, D, W, M (capital: month) and
 * Y; a small "m" after a number is minutes too. Only lengths the feed can really give are accepted.
 */
export function parseInterval(text: string): IntervalChoice | null {
  const t = text.trim();
  if (!t) return null;
  const m = /^(\d*)\s*([a-zA-Z]?)$/.exec(t);
  if (!m) return { ok: false, label: HELP };
  const n = m[1] === "" ? 1 : Number(m[1]);
  const u = m[2];
  if (!Number.isFinite(n) || n < 1) return { ok: false, label: HELP };
  if (u === "" || u === "m") {
    return n <= MAX_MINUTES ? { ok: true, kind: "min", minutes: n, label: minutesLabel(n) } : { ok: false, label: HELP };
  }
  if (u === "h" || u === "H") return n * 60 <= MAX_MINUTES ? { ok: true, kind: "min", minutes: n * 60, label: minutesLabel(n * 60) } : { ok: false, label: HELP };
  if (n > 1) {
    // 5D, 2W, 3M, 5Y: that much time in view, on daily candles
    const per = u === "d" || u === "D" ? 1 : u === "w" || u === "W" ? 7 : u === "M" ? 30 : u === "y" || u === "Y" ? 365 : 0;
    const name = per === 1 ? "day" : per === 7 ? "week" : per === 30 ? "month" : "year";
    return per && n * per <= 365 * 60 ? { ok: true, kind: "span", days: n * per, label: `${n} ${name}s` } : { ok: false, label: HELP };
  }
  if (u === "d" || u === "D") return { ok: true, kind: "size", size: "d", label: "1 day" };
  if (u === "w" || u === "W") return { ok: true, kind: "size", size: "w", label: "1 week" };
  if (u === "M") return { ok: true, kind: "size", size: "m", label: "1 month" };
  if (u === "y" || u === "Y") return { ok: true, kind: "size", size: "y", label: "1 year" };
  return { ok: false, label: HELP };
}

/** "Change interval": opened by typing a number on the chart; Enter applies, Esc or a click outside closes. */
export function IntervalPopup({ initial, onApply, onClose }: { initial: string; onApply: (c: Extract<IntervalChoice, { ok: true }>) => void; onClose: () => void }) {
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const choice = parseInterval(text);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.25)" }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label="Change interval" className="w-[320px] max-w-[90vw] rounded-xl border p-6 text-center shadow-2xl" style={{ background: "var(--surface-1)", borderColor: "var(--border-default)", color: "var(--text-primary)" }}>
        <div className="mb-4 text-lg font-semibold">Change interval</div>
        <input
          ref={ref}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "Enter" && choice?.ok) onApply(choice);
          }}
          aria-label="Interval"
          className="w-full rounded-lg border bg-transparent px-3 py-2 text-center text-base outline-none"
          style={{ borderColor: "var(--border-default)" }}
        />
        <div className="mt-3 min-h-[1.25rem] text-xs" style={{ color: choice && !choice.ok ? "var(--loss)" : "var(--text-tertiary)" }}>
          {choice ? choice.label : "Type a number of minutes, or 1D, 1W, 1M"}
        </div>
      </div>
    </div>
  );
}
