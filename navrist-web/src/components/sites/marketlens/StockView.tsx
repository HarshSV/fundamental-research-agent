"use client";

import { WatchStar } from "./WatchlistPage";
import { ArrowLeft, CalendarDays, ChartCandlestick, ChartLine, ChevronDown, TrendingDown, TrendingUp } from "lucide-react";
import { SlidingTabs, Switch } from "./controls";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchJson, searchSymbols, type CompanyHit } from "@/lib/api";
import { ActiveSetups } from "./ActiveSetups";
import { Dropdown } from "./Dropdown";
import { About, PeerTable, QuarterlyResults, ShareholdingPattern, Unavailable, type FinTab, type Overview, type Profile } from "./OverviewSections";
import {
  STATUS_LABEL, displayName, fetchCatalogue, fetchEvidence, fetchPatterns,
  type CatalogueEntry, type EvidenceRes, type PatternOcc, type PatternStatus, type PatternsResponse,
} from "./patterns";
import { marketOpen } from "./marketHours";
import { ForecastCard, Highlights, News } from "./ForecastCard";
import { DrawToolbar, type DrawState } from "./DrawToolbar";
import { COLORS, type DrawLayer } from "./drawLayer";
import { CandleLoader } from "./CandleLoader";
import { ChartLinesMenu, type LineGroup } from "./ChartLinesMenu";
import { fetchForecast, forecastCone, forecastLevels, type FcWindow, type Forecast } from "./forecast";
import type { ScanContext } from "./patternScan";
import { Detail as PatternDetail, type Candle } from "./PriceChart";
import { StockChart, type ChartStyle, type ScanOverlay } from "./StockChart";
import { IntervalPopup, type IntervalChoice } from "./IntervalPopup";
import { isPlainKey } from "./searchEvents";

interface Quote {
  ltp: number | null;
  change?: number | null;
  change_pct?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  close?: number | null;
  volume?: number | null;
  avg_price?: number | null; // exchange-computed day VWAP (average traded price)
}

const RANGES = ["1D", "1W", "1M", "3M", "6M", "1Y", "3Y", "5Y", "All"] as const;
type Range = (typeof RANGES)[number];

const DAY = 86400;
const RANGE_DAYS: Record<string, number> = { "1M": 30, "3M": 91, "6M": 182, "1Y": 365, "3Y": 1096, "5Y": 1826 };

/** What to load for a range. `tf` is the pattern-agent timeframe that matches the bars drawn, so the
 *  flags always sit on the same candles. `days` = daily bars sliced to that many days (null = intraday).
 *  LIVE keeps the same range but polls; for 1M it also switches to finer (hourly) bars. */
interface Spec { interval: string; period: string; tf: string; everyMs: number | null; days: number | null; intraday: boolean }
function specFor(range: Range, live: boolean): Spec {
  // 1D uses 1-minute bars and 1W 5-minute bars (about 375 points a session, like the reference site's
  // roughly-per-minute series). The pattern agent still runs on 5m / 15m bars; those timestamps are a
  // subset of the finer bars, so the flags land on the same candles.
  if (range === "1D") return { interval: "1m", period: "7d", tf: "5m", everyMs: live ? 5000 : null, days: null, intraday: true };
  if (range === "1W") return { interval: "5m", period: "60d", tf: "15m", everyMs: live ? 5000 : null, days: null, intraday: true };
  if (range === "1M" && live) return { interval: "60m", period: "730d", tf: "60m", everyMs: 15000, days: null, intraday: true };
  // "All": the stock's whole daily history (loaded on its own; the daily set kept for the page is five years)
  if (range === "All") return { interval: "1d", period: "max", tf: "1d", everyMs: live ? 30000 : null, days: null, intraday: false };
  return { interval: "1d", period: "max", tf: "1d", everyMs: live ? 30000 : null, days: RANGE_DAYS[range], intraday: false };
}
type CandleSize = "d" | "w" | "m" | "y";
const SIZE_NAME: Record<CandleSize, string> = { d: "Daily", w: "Weekly", m: "Monthly", y: "Yearly" };
const SIZE_UNIT: Record<CandleSize, string> = { d: "day", w: "week", m: "month", y: "year" };
const istDate = (t: number) => new Date((t + 19800) * 1000);
/** Which week / month / year (IST) a daily bar belongs to: the candles of one period share a key. */
const periodKey = (size: Exclude<CandleSize, "d">, t: number) =>
  size === "w" ? Math.floor((Math.floor((t + 19800) / DAY) + 3) / 7) : size === "m" ? istDate(t).getUTCFullYear() * 12 + istDate(t).getUTCMonth() : istDate(t).getUTCFullYear();
/** Daily candles folded into one candle per week (Monday to Sunday), month or year, in IST. The last candle is the current period so far. */
function foldBars(c: Candle[], size: Exclude<CandleSize, "d">): Candle[] {
  const out: Candle[] = [];
  let key = -1;
  for (const b of c) {
    const k = periodKey(size, b.time);
    const last = out[out.length - 1];
    if (k !== key || !last) {
      out.push({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });
      key = k;
    } else {
      last.high = Math.max(last.high, b.high);
      last.low = Math.min(last.low, b.low);
      last.close = b.close;
      if (b.volume != null) last.volume = (last.volume ?? 0) + b.volume;
    }
  }
  return out;
}
const foldWeekly = (c: Candle[]) => foldBars(c, "w");

/** Calendar button: pick a From and To date and the chart shows that stretch of candles. */
function RangeCalendar({ value, onApply, onClear }: { value: { from: string; to: string } | null; onApply: (r: { from: string; to: string }) => void; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(value?.from ?? "");
  const [to, setTo] = useState(value?.to ?? today);
  const [err, setErr] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const apply = () => {
    if (!from || !to) return setErr("Pick both dates");
    if (from > to) return setErr("The start is after the end");
    if (to > today) return setErr("The end is in the future");
    setErr("");
    onApply({ from, to });
    setOpen(false);
  };
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="Custom date range"
        title={value ? `${value.from} to ${value.to}` : "Pick a custom date range"}
        className="flex min-h-10 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium sm:min-h-8"
        style={{ borderColor: value ? "var(--accent-border, var(--border-default))" : "var(--border-default)", color: value ? "var(--accent)" : "var(--text-secondary)", background: value ? "var(--accent-surface, transparent)" : "transparent" }}
      >
        <CalendarDays className="h-4 w-4" aria-hidden />
        {value ? `${value.from} to ${value.to}` : null}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-2 w-[260px] rounded-xl border p-3 text-xs shadow-xl" style={{ background: "var(--surface-2, var(--surface-1))", borderColor: "var(--border-default)" }} role="dialog" aria-label="Custom date range">
          <label className="block" style={{ color: "var(--text-secondary)" }}>From
            <input type="date" value={from} max={today} onChange={(e) => { setFrom(e.target.value); setErr(""); }} className="mt-1 h-10 w-full rounded-lg border px-2 text-sm" style={{ background: "var(--surface-1)", borderColor: "var(--border-default)", color: "var(--text-primary)" }} />
          </label>
          <label className="mt-2 block" style={{ color: "var(--text-secondary)" }}>To
            <input type="date" value={to} max={today} onChange={(e) => { setTo(e.target.value); setErr(""); }} className="mt-1 h-10 w-full rounded-lg border px-2 text-sm" style={{ background: "var(--surface-1)", borderColor: "var(--border-default)", color: "var(--text-primary)" }} />
          </label>
          {err && <p className="mt-2" style={{ color: "var(--loss)" }}>{err}</p>}
          <div className="mt-3 flex items-center justify-between gap-2">
            <button type="button" onClick={() => { onClear(); setFrom(""); setTo(today); setErr(""); setOpen(false); }} className="min-h-10 px-2 font-medium sm:min-h-8" style={{ color: "var(--text-secondary)" }}>Clear</button>
            <button type="button" onClick={apply} className="min-h-10 rounded-lg px-4 font-semibold text-white sm:min-h-8" style={{ background: "var(--btn-primary-bg, #635ec8)" }}>Apply</button>
          </div>
        </div>
      )}
    </div>
  );
}

const BAR_SECONDS: Record<string, number> = { "1m": 60, "2m": 120, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600, "90m": 5400, "1d": 86400 };
// the longest history the feed gives for each intraday bar length
const IV_PERIOD: Record<number, string> = { 1: "7d", 2: "60d", 5: "60d", 15: "60d", 30: "60d", 60: "730d" };
// a typed length the feed does not give (6, 10, 45, 120 ...) is built from the longest finer bar that divides it
const IV_BASES = [60, 30, 15, 5, 2, 1];
const ivBase = (minutes: number) => IV_BASES.find((b) => minutes % b === 0) ?? 1;
/** Joins finer intraday bars into bars of `n` minutes, counted from the 09:15 IST open of each day. */
function aggregateMinutes(bars: Candle[], n: number): Candle[] {
  const out: Candle[] = [];
  let key = -1;
  for (const b of bars) {
    const ist = b.time + 19800;
    const day = Math.floor(ist / 86400);
    const k = day * 10000 + Math.floor(Math.max(0, ist - day * 86400 - 33300) / (n * 60));
    const cur = out[out.length - 1];
    if (k === key && cur) {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      if (b.volume != null) cur.volume = (cur.volume ?? 0) + b.volume;
    } else {
      key = k;
      out.push({ ...b });
    }
  }
  return out;
}
function intervalSpec(minutes: number, live: boolean): Spec {
  const base = ivBase(minutes);
  return { interval: `${base}m`, period: IV_PERIOD[base], tf: minutes <= 5 ? "5m" : minutes <= 30 ? "15m" : "60m", everyMs: live ? 5000 : null, days: null, intraday: true };
}

// label shown -> key of the backend's return_bases
const RETURNS: [string, string][] = [
  ["1 Week", "1W"],
  ["1 Month", "1M"],
  ["3 Months", "3M"],
  ["6 Months", "6M"],
  ["1 Year", "1Y"],
  ["3 Years", "3Y"],
  ["5 Years", "5Y"],
];

const GAIN = "var(--gain)";
const LOSS = "#f93c65";

function fmt(v: number | null | undefined, digits = 2) {
  return v == null ? "—" : v.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
const SMA_PERIODS = [10, 20, 40, 50, 100, 200];
const SIZE_UNIT_NAME: Record<string, string> = { d: "day", w: "week", m: "month", y: "year" };
const SMA_COLORS: Record<number, string> = { 20: "#f59e0b", 50: "#3b82f6", 100: "#a855f7", 200: "#ec4899" };
const inr = (v: number | null | undefined) => (v == null ? "—" : `₹${fmt(v)}`);

// All data calls retry transient failures (network error, 5xx, provider returning nothing) before giving up.
const getJson = <T,>(path: string) => fetchJson<T>(path);

async function getCandles(sym: string, interval: string, period: string): Promise<Candle[]> {
  const d = await fetchJson<{ candles?: Candle[] }>(`/api/live-chart/${sym}?interval=${interval}&period=${period}`, {
    usable: (x) => (x.candles?.length ?? 0) > 1,
  });
  return d.candles ?? [];
}

function SectionTitle({ children, aside, beside, tight }: { children: React.ReactNode; aside?: React.ReactNode; beside?: React.ReactNode; tight?: boolean }) {
  return (
    <div className={`relative ${tight ? "mb-2" : "mb-5"} flex flex-wrap items-center justify-between gap-3`}>
      <div className="flex items-center gap-3">
        <div className="h-6 w-1 rounded-full" style={{ background: "var(--accent-muted, #635ec8)" }} />
        <h2 className="text-xl font-semibold">{children}</h2>
        {beside}
      </div>
      {aside}
    </div>
  );
}

function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={`min-w-0 rounded-xl border p-4 ${className}`}
      style={{ background: "var(--surface-1)", borderColor: "var(--border-subtle)", boxShadow: "var(--shadow-md)" }}
    >
      {children}
    </div>
  );
}

function Loading() {
  return (
    <div className="flex h-40 items-center justify-center text-sm" style={{ color: "var(--text-tertiary)" }}>
      Loading…
    </div>
  );
}

function RangeBar({ low, high, now, lowLabel, highLabel, title }: { low: number | null; high: number | null; now: number | null; lowLabel: string; highLabel: string; title: string }) {
  const known = low != null && high != null && now != null && high > low;
  const pos = known ? Math.min(100, Math.max(0, ((now - low) / (high - low)) * 100)) : null;
  return (
    <Card>
      <div className="mb-3 text-sm" style={{ color: "var(--text-secondary)" }}>{title}</div>
      <div className="flex items-center gap-4">
        <span className="text-sm font-semibold" style={{ color: LOSS }}>{lowLabel}</span>
        <div className="relative h-1 flex-1 rounded-full" style={{ background: "var(--overlay-strong)" }}>
          {pos != null && <span className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ left: `${pos}%`, background: "var(--accent)" }} />}
        </div>
        <span className="text-sm font-semibold" style={{ color: GAIN }}>{highLabel}</span>
      </div>
    </Card>
  );
}

/** Eases a displayed number from its previous value to a new target (cubic ease-out); the first value is shown as is. */
function useTween(target: number | null, ms = 480): number | null {
  const [shown, setShown] = useState<number | null>(target);
  const from = useRef<number | null>(target);
  useEffect(() => {
    if (target == null) {
      from.current = null;
      return;
    }
    const start = from.current ?? target;
    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      const cur = start + (target - start) * (1 - Math.pow(1 - p, 3));
      from.current = cur;
      setShown(cur);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return target == null ? null : shown ?? target;
}

type Basis = "ttm" | "annual";

/** Horizontal TTM | Annual switch for the whole Key Metrics block. `value` is null when the cards disagree. */
function BasisSwitch({ value, onChange }: { value: Basis | null; onChange: (b: Basis) => void }) {
  return (
    <div className="relative grid w-[132px] grid-cols-2 rounded-md p-[3px]" style={{ background: "var(--overlay-weak)" }} role="group" aria-label="All ratios basis" title="Switch every ratio below between the last 12 months and the last annual report">
      <span
        aria-hidden
        className="absolute inset-y-[3px] left-[3px] w-[calc(50%-3px)] rounded-[5px]"
        style={{ background: "var(--text-primary)", opacity: value ? 0.18 : 0, transform: `translateX(${value === "annual" ? 100 : 0}%)`, transition: "transform 320ms cubic-bezier(.22,.61,.36,1), opacity 250ms ease" }}
      />
      {([["ttm", "TTM"], ["annual", "Annual"]] as const).map(([id, text]) => (
        <button
          key={id}
          onClick={() => onChange(id)}
          aria-pressed={value === id}
          className="relative z-10 py-3 text-center text-xs font-medium leading-none sm:py-1.5"
          style={{ color: value === id ? "var(--text-primary)" : "var(--text-tertiary)", transition: "color 250ms ease" }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** Vertical TTM | Annual switch for a Key Metrics card; the highlight slides between the two. */
function BasisToggle({ basis, onChange, title }: { basis: Basis; onChange: (b: Basis) => void; title: string }) {
  return (
    <div
      className="absolute right-3 top-1/2 grid w-[54px] -translate-y-1/2 grid-rows-2 rounded-md p-[3px]"
      style={{ background: "var(--overlay-weak)" }}
      role="group"
      aria-label="Basis"
      title={title}
    >
      <span
        aria-hidden
        className="absolute inset-x-[3px] top-[3px] h-[calc(50%-3px)] rounded-[5px]"
        style={{ background: "var(--text-primary)", opacity: 0.18, transform: `translateY(${basis === "ttm" ? 0 : 100}%)`, transition: "transform 320ms cubic-bezier(.22,.61,.36,1)" }}
      />
      {([["ttm", "TTM"], ["annual", "Annual"]] as const).map(([id, text]) => (
        <button
          key={id}
          onClick={() => onChange(id)}
          aria-pressed={basis === id}
          className="relative z-10 whitespace-nowrap py-[10px] text-center text-[11px] font-medium leading-none sm:py-[5px] sm:text-[10px]"
          style={{ color: basis === id ? "var(--text-primary)" : "var(--text-tertiary)", transition: "color 250ms ease" }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function StockView({
  stock, onBack, onOpenStock, scan,
}: { stock: CompanyHit; onBack: () => void; onOpenStock?: (s: CompanyHit) => void; scan?: ScanContext }) {
  const sym = encodeURIComponent(stock.symbol);
  const name = stock.name ?? stock.company_name ?? stock.symbol;
  // Peer Comparison: clicking a peer opens that company's own page. The peer table carries short names, so look the
  // company up by symbol for its full record (falls back to the short name if the lookup fails).
  const openPeer = async (p: { symbol: string; name: string }) => {
    if (!onOpenStock) return;
    let hit: CompanyHit = { symbol: p.symbol, name: p.name };
    try {
      const found = (await searchSymbols(p.symbol)).find((h) => h.symbol.toUpperCase() === p.symbol.toUpperCase());
      if (found) hit = found;
    } catch {
      /* keep the short record */
    }
    onOpenStock(hit);
  };
  const [quote, setQuote] = useState<Quote | null>(null);
  const [daily, setDaily] = useState<Candle[] | null>(null);
  const [bars, setBars] = useState<{ key: string; data: Candle[] } | null>(null);
  const [ticks, setTicks] = useState<{ key: string; data: Candle[] }>({ key: "", data: [] });
  const [todayBars, setTodayBars] = useState<Candle[] | null>(null);
  const [pickedRange, setRange] = useState<Range>(scan?.candle === "w" ? "1Y" : scan?.listScan ? "3M" : "6M");      // opened from a weekly list: weekly candles over about three years
  const [customIv, setCustomIv] = useState<number | null>(null);      // a bar length in minutes typed on the chart (the "Change interval" box)
  const [ivPopup, setIvPopup] = useState<string | null>(null);
  const [span, setSpan] = useState<{ days: number; label: string } | null>(null);      // a typed span (5D, 3M, 5Y): that much time in view on daily candles
  const [customRange, setCustomRange] = useState<{ from: string; to: string } | null>(null);      // a From / To picked on the calendar
  // live from the start while the market is open (Mon-Fri 09:15-15:30 IST, not on exchange holidays)
  const [live, setLive] = useState(() => marketOpen());
  // Is the exchange open right now (Mon-Fri 09:15-15:30 IST, not on holidays)? Re-checked every 30s; LIVE switches itself off at the close.
  const [open, setOpen] = useState(() => marketOpen());
  useEffect(() => {
    const t = setInterval(() => {
      const m = marketOpen();
      setOpen(m);
      if (!m) setLive(false);
    }, 30000);
    return () => clearInterval(t);
  }, []);
  const [liveAt, setLiveAt] = useState<Date | null>(null);
  const [error, setError] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [finTab, setFinTab] = useState<FinTab>("results");
  const [profile, setProfile] = useState<Profile | null>(null);
  // Basic (non-TTM) EPS from the latest Annual Report. undefined = still loading, null eps = not available.
  const [annualEps, setAnnualEps] = useState<{ eps: number | null; period: string | null; basis?: string | null } | undefined>(undefined);
  // Patterns are off unless the page was opened from a scanner for that pattern, then its marking is shown straight away.
  const [showPatterns, setShowPatterns] = useState(Boolean(scan?.pattern));
  const [chartStyle, setChartStyle] = useState<ChartStyle>("candles");
  // Forecast: outlook odds, one trade plan or "No trade", replay odds, evidence. Re-read every minute while the market is open.
  const [forecast, setForecast] = useState<{ sym: string; data: Forecast | null; error: boolean } | null>(null);
  // which past the forecast learns from: the stock's whole history, or only the last five years
  const [fcWindow, setFcWindow] = useState<FcWindow>("max");
  // Which lines the chart draws. By default only today's trade plan (entry, stop, two targets); the rest are one tap away in "Chart lines".
  // opened from a setup / market list: the scanner's own chart (50 / 200-day averages, or 10 / 40-week ones on weekly candles), not the trade plan
  const DEFAULT_LINES: Record<string, boolean> = scan?.listScan ? (scan.candle === "w" ? { sma10: true, sma40: true } : { sma50: true, sma200: true }) : {};
  const [lineOn, setLineOn] = useState<Record<string, boolean>>(DEFAULT_LINES);
  const toggleLine = (id: string) => setLineOn((m) => ({ ...m, [id]: !m[id] }));
  const showForecastLevels = Boolean(lineOn.today);
  const setShowForecastLevels = (f: (v: boolean) => boolean) => setLineOn((m) => ({ ...m, today: f(Boolean(m.today)) }));
  // Which basis each two-basis Key Metric shows; the switch beside the section title sets them all at once.
  const [views, setViews] = useState<Record<string, Basis>>({});
  const [showMore, setShowMore] = useState(false);
  const [drawState, setDrawState] = useState<DrawState>({ tool: "cursor", magnet: false, hidden: false, color: COLORS[0] });      // the drawing tools bar
  const [drawLayer, setDrawLayer] = useState<DrawLayer | null>(null);
  const [showCone, setShowCone] = useState(!scan?.listScan);      // the forecast drawn ahead of the last candle, like TradingView's price target
  const [candleSize, setCandleSize] = useState<CandleSize>(scan?.candle ?? "d");     // one candle per day, week, month or year (daily-based ranges only)
  // A newly listed stock has only a handful of daily bars, so a multi-month chart has nothing to draw.
  // Until it has some history, longer ranges fall back to the intraday 1D view (and say so).
  const MIN_DAILY_BARS = 5;
  const thinHistory = daily !== null && daily.length < MIN_DAILY_BARS;
  const range: Range = thinHistory && pickedRange !== "1D" && pickedRange !== "1W" ? "1D" : pickedRange;
  // a custom date range loads the whole history and cuts it to the dates picked
  const spec = useMemo(() => (customIv ? intervalSpec(customIv, live) : specFor(customRange ? "All" : range, live)), [customIv, customRange, range, live]);
  const specKey = `${spec.interval}|${spec.period}`;

  // typing a number on the page opens "Change interval", as TradingView does; Enter applies it
  useEffect(() => {
    if (ivPopup !== null) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isPlainKey(e) || !/^[0-9]$/.test(e.key) || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      setIvPopup(e.key);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [ivPopup]);
  const applyInterval = (c: Extract<IntervalChoice, { ok: true }>) => {
    setIvPopup(null);
    setCustomRange(null);
    setSpan(null);
    if (c.kind === "span") {
      setCustomIv(null);
      setCandleSize("d");
      setRange("5Y");
      setSpan({ days: c.days, label: c.label });
      return;
    }
    if (c.kind === "min") {
      setCustomIv(c.minutes);
      return;
    }
    setCustomIv(null);
    setCandleSize(c.size);
    setRange(c.size === "d" ? "6M" : c.size === "w" ? "3Y" : c.size === "m" ? "5Y" : "All");
  };
  const [reloadTick, setReloadTick] = useState(0); // bumped by the Retry button
  const chartBox = useRef<HTMLDivElement>(null);
  const [chartH, setChartH] = useState(440);      // the chart is as tall as the window allows, from its top to just above the range row


  useEffect(() => {
    let live = true;
    let epsTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (e: Error) => live && setError(e.message);
    getJson<Overview>(`/api/v1/stock-overview/${sym}`)
      .then((o) => live && setOverview(o))
      .catch((e: Error) => {
        fail(e);
        if (live) setOverview((prev) => prev ?? { source: "unavailable" }); // nothing came back: say so instead of "Loading…"
      });
    getJson<Profile>(`/api/v1/stock-profile/${sym}`)
      .then((p) => live && setProfile(p))
      .catch(() => live && setProfile((prev) => prev ?? { paragraphs: [], headquarters: null, incorporation_year: null, leader: null, website: null, annual_report: null }));
    // First read of a company's Annual Report can take minutes: the backend answers `pending` and we poll.
    const pollEps = (tries: number) =>
      getJson<{ eps: number | null; period: string | null; basis?: string | null; pending?: boolean }>(`/api/v1/stock-eps/${sym}`)
        .then((e) => {
          if (!live) return;
          if (e.pending && tries < 120) epsTimer = setTimeout(() => pollEps(tries + 1), 5000);
          else setAnnualEps({ eps: e.eps, period: e.period, basis: e.basis });
        })
        .catch(() => live && setAnnualEps({ eps: null, period: null }));
    pollEps(0);
    getJson<Quote>(`/api/quote?symbol=${sym}`).then((q) => live && setQuote((prev) => (q.ltp != null ? q : prev ?? q))).catch(fail);
    // Never replace data we already have with an empty answer.
    getCandles(sym, "1d", "max").then((c) => live && setDaily((prev) => (c.length ? c : prev ?? c))).catch(fail);
    // Today's 5-minute bars: used for VWAP (the headline range views load their own).
    getCandles(sym, "5m", "1d").then((c) => live && setTodayBars(c)).catch(() => {});
    return () => {
      live = false;
      clearTimeout(epsTimer);
    };
  }, [sym, reloadTick]);

  // VWAP: the exchange's own average traded price when the quote carries it; otherwise an approximation from today's
  // bars = sum(typical price x volume) / sum(volume), only from bars that carry volume.
  const barVwap = useMemo(() => {
    let pv = 0;
    let v = 0;
    for (const b of todayBars ?? []) {
      if (b.volume != null && b.volume > 0) {
        pv += ((b.high + b.low + b.close) / 3) * b.volume;
        v += b.volume;
      }
    }
    return v > 0 ? pv / v : null;
  }, [todayBars]);
  const vwap = quote?.avg_price ?? barVwap;

  // Bars for the selected range. Intraday ranges load their own bars; daily ranges slice `daily`.
  // LIVE re-fetches on a timer (the backend has no push feed, so this polls) and refreshes the
  // headline price on the same tick.
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (live) {
        getJson<Quote>(`/api/quote?symbol=${sym}`)
          .then((q) => {
            if (!alive || q.ltp == null) return;
            setQuote(q);
            // LIVE on an intraday range: keep every distinct price we see, stamped to the second, so the
            // chart (and its hover) gets finer than the candles. Only while the market is open - after the
            // close the quote does not change and a stamp would claim a trade at a time none happened.
            if (spec.intraday && marketOpen()) {
              const price = q.ltp;
              const nowSec = Math.floor(Date.now() / 1000);
              setTicks((prev) => {
                const base = prev.key === specKey ? prev.data : [];
                if (base.length && base[base.length - 1].close === price) return prev.key === specKey ? prev : { key: specKey, data: base };
                return { key: specKey, data: [...base, { time: nowSec, open: price, high: price, low: price, close: price, tick: true as const }].slice(-1500) };
              });
            }
          })
          .catch(() => {});
      }
      getCandles(sym, spec.interval, spec.period)
        .then((c) => {
          if (!alive) return;
          // A poll that comes back empty must not wipe the chart: keep the last good bars.
          if (spec.days === null) setBars((prev) => (c.length || prev?.key !== specKey ? { key: specKey, data: c } : prev));
          else if (c.length) setDaily(c);
          if (c.length) setLiveAt(new Date());
        })
        .catch((e: Error) => alive && setError(e.message));
    };
    // Intraday ranges load their own bars. Turning LIVE on also fetches straight away, so "connecting…"
    // never waits for the first timer tick.
    if (spec.days === null || live) load();
    const timer = live && spec.everyMs ? setInterval(load, spec.everyMs) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [sym, spec, specKey, live, reloadTick]);

  useEffect(() => {
    let alive = true;
    const run = () =>
      fetchForecast(sym, fcWindow)
        .then((d) => alive && setForecast({ sym: `${sym}|${fcWindow}`, data: d, error: false }))
        .catch(() => alive && setForecast((prev) => (prev?.sym === `${sym}|${fcWindow}` && prev.data ? prev : { sym: `${sym}|${fcWindow}`, data: null, error: true })));
    run();
    const t = open ? setInterval(run, 60000) : null;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [sym, open, fcWindow]);
  const forecastData = forecast?.sym === `${sym}|${fcWindow}` ? forecast : null;
  const coneData = useMemo(() => forecastCone(forecastData?.data ?? null), [forecastData]);

  // Pattern agent (backend): occurrences with their status lifecycle, per timeframe. The first run
  // for a stock/timeframe replays its history and can take ~10-30s; later requests come from the store.
  const [patternsByTf, setPatternsByTf] = useState<Record<string, PatternsResponse>>({});
  const [patternErrors, setPatternErrors] = useState<Record<string, string>>({});
  const [catalogue, setCatalogue] = useState<Record<string, CatalogueEntry>>({});
  const [evidence, setEvidence] = useState<EvidenceRes | null>(null);
  const requestedTf = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const patternKey = `${sym}|${spec.tf}`;
  const patterns: PatternsResponse | null = patternsByTf[patternKey] ?? null;
  const patternError = patternErrors[patternKey] ?? "";
  const [statusOn, setStatusOn] = useState<Record<PatternStatus, boolean>>({
    forming: true, awaiting_breakout: true, confirmed: true, invalidated: false,
  });
  const [patternFilter, setPatternFilter] = useState(scan?.pattern ?? "all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchCatalogue().then((c) => alive && setCatalogue(c)).catch(() => {});
    fetchEvidence().then((e) => alive && setEvidence(e)).catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const tf = spec.tf;
    const key = `${sym}|${tf}`;
    // Results are applied while this component is mounted (not per effect run): React strict mode runs
    // effects twice in dev, and a per-run guard would discard the one request we deduplicate to.
    const run = () =>
      fetchPatterns(sym, tf)
        .then((p) => mounted.current && setPatternsByTf((cur) => ({ ...cur, [key]: p })))
        .catch((e: Error) => {
          requestedTf.current.delete(key); // allow a later attempt (range switch, LIVE tick, Retry)
          if (mounted.current) setPatternErrors((cur) => ({ ...cur, [key]: e.message }));
        });
    if (!requestedTf.current.has(key)) {
      requestedTf.current.add(key);
      run();
    }
    // LIVE on an intraday timeframe: pick up newly closed bars once a minute.
    const timer = live && spec.intraday ? setInterval(run, 60000) : null;
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [sym, spec.tf, spec.intraday, live]);

  const shownOccs = useMemo<PatternOcc[]>(
    () => (patterns?.occurrences ?? []).filter((o) => statusOn[o.status] && (patternFilter === "all" || o.pattern === patternFilter)),
    [patterns, statusOn, patternFilter],
  );
  const selectedOcc = useMemo(
    () => (patterns?.occurrences ?? []).find((o) => o.occ_id === selectedId) ?? null,
    [patterns, selectedId],
  );
  const activeOccs = useMemo(
    () => (patterns?.occurrences ?? []).filter((o) => o.status === "forming" || o.status === "awaiting_breakout"),
    [patterns],
  );

  const isIntraday = spec.intraday;
  const ownBars = spec.days === null; // intraday ranges and "All" load their own bars; the rest slice the daily set
  const series = useMemo(() => {
    if (ownBars) {
      let b = bars?.key === specKey ? bars.data : null;
      if (b && customIv && customIv !== ivBase(customIv)) b = aggregateMinutes(b, customIv);
      if (!b || !live || ticks.key !== specKey || !ticks.data.length) return b;
      // live ticks that fall after the last candle's bucket extend the line with second-level points
      const after = (b[b.length - 1]?.time ?? 0) + BAR_SECONDS[spec.interval];
      const extra = ticks.data.filter((t) => t.time > after);
      return extra.length ? [...b, ...extra] : b;
    }
    if (!daily) return null;
    return daily; // the whole history: the range only decides what is in view (viewFrom), earlier candles can be panned back to
  }, [ownBars, bars, specKey, daily, live, ticks, spec.interval, customIv]);

  // While a new range loads, keep the previous chart on screen (with a spinner) so the switch can morph
  // from the old shape to the new one instead of flashing a blank "Loading…" box. This is React's
  // "adjust state while rendering" pattern: guarded, so it settles in one extra pass.
  const seriesKey = ownBars ? specKey : `d${spec.days}`;
  const [held, setHeld] = useState<{ key: string; data: Candle[] } | null>(null);
  if (series && series !== held?.data) setHeld({ key: seriesKey, data: series });
  const shownAll = series ?? held?.data ?? null;
  const shownDaily = useMemo(() => {
    if (!shownAll || !customRange) return shownAll;
    const from = Date.parse(`${customRange.from}T00:00:00+05:30`) / 1000;
    const to = Date.parse(`${customRange.to}T00:00:00+05:30`) / 1000 + DAY;
    return shownAll.filter((c) => c.time >= from && c.time < to);
  }, [shownAll, customRange]);
  // where the view opens: the range's length back from the latest candle (1D: the latest session; 1W: seven days)
  const viewFrom = useMemo(() => {
    const last = shownDaily?.[shownDaily.length - 1]?.time;
    if (customRange || customIv || last == null) return null;
    if (span) return last - span.days * DAY;
    if (range === "1D") return Math.floor((last + 19800) / DAY) * DAY - 19800;
    if (range === "1W") return last - 7 * DAY;
    if (range === "1M") return last - 30 * DAY;
    return spec.days != null ? last - spec.days * DAY : null;
  }, [shownDaily, customRange, customIv, range, spec.days, span]);
  const foldedOn = candleSize !== "d" && !isIntraday;            // weekly / monthly / yearly candles
  const weeklyOn = candleSize === "w" && !isIntraday;
  const shown = useMemo(() => (shownDaily && foldedOn ? foldBars(shownDaily, candleSize as Exclude<CandleSize, "d">) : shownDaily), [shownDaily, foldedOn, candleSize]);
  const weeklyHistory = useMemo(() => (weeklyOn && daily ? foldWeekly(daily) : undefined), [weeklyOn, daily]);
  // the full history in the candle size on show (weeks, months or years), the averages are worked out from it
  const foldedHistory = useMemo(() => (foldedOn && daily ? foldBars(daily, candleSize as Exclude<CandleSize, "d">) : undefined), [foldedOn, daily, candleSize]);
  const shownKey = (series ? seriesKey : held?.key ?? seriesKey) + (foldedOn ? `|${candleSize}` : "") + (customRange ? `|${customRange.from}:${customRange.to}` : "");
  const switching = series === null && held !== null;

  // Returns = live price / the close on the latest trading day on or before (today - period), minus 1 - the exchange's
  // Market Lens definition. The base closes come from the backend's full history (calendar arithmetic); a period the
  // history does not reach is "—", never extrapolated.
  const returns = (() => {
    const bases = overview?.return_bases;
    if (!bases) return null;
    const end = quote?.ltp ?? daily?.[daily.length - 1]?.close ?? null;
    const rows = RETURNS.map(([label, key]) => {
      const b = bases[key];
      return { label, pct: end != null && b ? (end / b.price - 1) * 100 : null };
    });
    // Listed less than a year ago: the periods it has not lived through stay "—", and the return since the first close is added.
    if (!bases["1Y"] && daily?.length && daily[0].close && end != null) rows.push({ label: "Since listing", pct: (end / daily[0].close - 1) * 100 });
    return rows;
  })();

  const week52 = useMemo(() => {
    if (!daily?.length) return null;
    const cutoff = daily[daily.length - 1].time - 365 * DAY;
    // A stock listed less than a year ago has no 52-week window: its range since listing is shown instead, and labelled so.
    const sinceListing = daily[0].time > cutoff + 7 * DAY;
    const win = sinceListing ? daily : daily.filter((c) => c.time >= cutoff);
    return { low: Math.min(...win.map((c) => c.low)), high: Math.max(...win.map((c) => c.high)), sinceListing };
  }, [daily]);

  // All-time extremes come from the backend's FULL price history (split/bonus-adjusted, not
  // dividend-adjusted), not from the 5-year chart window.
  const allTime =
    overview?.all_time_high && overview?.all_time_low
      ? { low: overview.all_time_low.price, high: overview.all_time_high.price }
      : null;

  const scanOverlay: ScanOverlay | null = scan ? { occurrence: scan.occurrence, resistance: scan.showResistance ? scan.resistance : null, marks: scan.marks, hits: scan.hits } : null;

  // the lines the chart can draw, and the ones switched on
  const allLevels = forecastLevels(forecastData?.data ?? null);
  const has = (g: string) => allLevels.some((l) => l.group === g);
  const noPlan = forecastData?.data ? "No plan for this stock right now" : "Waiting for the forecast";
  const chartLevels = [
    ...(scan?.levels ?? []).map((l) => ({ price: l.price, title: `${l.label} ${inr(l.price)}`, color: /high/i.test(l.label) ? "#10b981" : "#ef4444", dashed: true, group: "today" as const })),
    ...allLevels.filter((l) => lineOn[l.group]),
    ...(lineOn.wk52 && week52 ? [{ price: week52.high, title: `52-week high ${inr(week52.high)}`, color: "#f59e0b", dashed: true, group: "wk52" as const }, { price: week52.low, title: `52-week low ${inr(week52.low)}`, color: "#f59e0b", dashed: true, group: "wk52" as const }] : []),
  ];
  const lineGroups: LineGroup[] = [
    {
      title: "Trade plan (from the forecast)",
      options: [
        { id: "today", label: "Today's plan", hint: "Entry, stop-loss, targets 1 and 2", color: "#10b981", disabled: has("today") ? undefined : noPlan },
        { id: "swing", label: "Swing plan", hint: "Entry, stop-loss, targets, up to 10 sessions", color: "#34d399", disabled: has("swing") ? undefined : noPlan },
        { id: "range", label: "Opening range", hint: "Today's range high and low", color: "#8b8b9a", disabled: has("range") ? undefined : noPlan },
      ],
    },
    { title: "Price levels", options: [{ id: "wk52", label: "52-week high/low", color: "#f59e0b", disabled: week52 ? undefined : "Not enough history" }] },
    {
      title: `Moving averages (${SIZE_UNIT_NAME[candleSize]} candles)`,
      note: candleSize === "d" ? "Dashed continuation: where the average goes if the price follows the middle of the forecast." : `Averages of the last N ${SIZE_UNIT_NAME[candleSize]}s' closes.`,
      options: SMA_PERIODS.map((n) => ({ id: `sma${n}`, label: `${n}-${SIZE_UNIT_NAME[candleSize]}`, color: SMA_COLORS[n], disabled: isIntraday ? "Switch to a daily range" : !(foldedOn ? foldedHistory : daily) || (foldedOn ? foldedHistory : daily)!.length < n ? "Not enough history" : undefined })),
    },
  ];

  const pct = quote?.change_pct;
  const up = (pct ?? 0) >= 0;
  const ltp = quote?.ltp ?? null;
  // P/E = live price / Basic EPS (non-TTM) from the latest audited Annual Report, only when that EPS is positive
  // (negative or unknown earnings give "—", never a made-up number).
  const annEps = annualEps?.eps ?? null;
  const pe = annEps != null && annEps > 0 && ltp ? ltp / annEps : null;
  const arYear = annualEps?.period?.slice(-4);

  // Colours of the Key Metrics: green = favourable, red = unfavourable, plain = no judgement (a level or a label).
  //   P/E (TTM)      Screener's trailing-12-month P/E against the sector median: more than 20% under it green, more than double it red.
  //                  The headline P/E uses the last annual report's EPS, which can be a year old, so it is not coloured.
  //   EPS            positive earnings green, a loss red
  //   Debt / equity  at most 0.5 green, 1.5 or more red (the figure is left out for banks and lenders, where it means little)
  //   All time high  within 10% of it green, less than half of it red
  const sectorPe = Number(forecastData?.data?.evidence?.find((e) => e.label.startsWith("P/E"))?.label.match(/median ([\d.]+)/)?.[1]);
  // TTM P/E = the live price over the TTM EPS shown beside it, so the two always agree (a loss gives no P/E). Screener's own P/E is
  // computed at its price from up to 12 hours earlier, so it is only the fallback when the TTM EPS is unknown.
  const ttmEps = overview?.eps_ttm ?? null;
  const ttmPe = ttmEps != null ? (ltp && ttmEps > 0 ? ltp / ttmEps : null) : overview?.pe ?? null;
  const toneOf = (v: number | null): "good" | "bad" | null => (!sectorPe || v == null || v <= 0 ? null : v < 0.8 * sectorPe ? "good" : v > 2 * sectorPe ? "bad" : null);
  // Every two-basis metric: shown on its own basis (set by the cards' switches or the block switch); when only one basis
  // exists that one is shown, with no switch.
  const basisOf = (k: string, ttm: number | null, annual: number | null) => {
    const both = ttm != null && annual != null;
    const basis: Basis = both ? views[k] ?? "ttm" : annual != null ? "annual" : "ttm";
    return { both, basis, value: basis === "ttm" ? ttm : annual };
  };
  const R = overview?.ratios ?? null;
  const fy = R?.annual_label ?? (arYear ? `FY${arYear.slice(-2)}` : "the last annual report");
  const peM = basisOf("pe", ttmPe, pe);
  const epsM = basisOf("eps", overview?.eps_ttm ?? null, annEps);
  const roeM = basisOf("roe", R?.roe.ttm ?? null, R?.roe.annual ?? null);
  const marginM = basisOf("margin", R?.net_margin.ttm ?? null, R?.net_margin.annual ?? null);
  const growthM = basisOf("growth", R?.revenue_growth.ttm ?? null, R?.revenue_growth.annual ?? null);
  const covM = basisOf("cov", R?.interest_coverage?.ttm ?? null, R?.interest_coverage?.annual ?? null);
  const peTween = useTween(peM.value);
  const epsTween = useTween(epsM.value);
  const roeTween = useTween(roeM.value);
  const marginTween = useTween(marginM.value);
  const growthTween = useTween(growthM.value);
  const covTween = useTween(covM.value);
  const switchable = [peM, epsM, roeM, marginM, growthM, covM].filter((m) => m.both);
  const allBasis: Basis | null = switchable.length && switchable.every((m) => m.basis === switchable[0].basis) ? switchable[0].basis : null;
  const setAll = (b: Basis) => setViews(Object.fromEntries(["pe", "eps", "roe", "margin", "growth", "cov"].map((k) => [k, b])));
  const setOne = (k: string) => (b: Basis) => setViews((v) => ({ ...v, [k]: b }));
  const epsTone: "good" | "bad" | null = epsM.value == null ? null : epsM.value > 0 ? "good" : "bad";
  const level = (v: number | null, good: number, bad: number): "good" | "bad" | null => (v == null ? null : v >= good ? "good" : v < bad ? "bad" : null);
  const deTone: "good" | "bad" | null = overview?.debt_to_equity == null ? null : overview.debt_to_equity <= 0.5 ? "good" : overview.debt_to_equity >= 1.5 ? "bad" : null;
  const athTone: "good" | "bad" | null =
    allTime && ltp ? (ltp >= 0.9 * allTime.high ? "good" : ltp < 0.5 * allTime.high ? "bad" : null) : null;

  // the chart is sized to the window: from where it starts to just above the range row (about 100 px with its margins), so the chart and its row
  // are on screen together without scrolling
  const chartShown = Boolean(shown && shown.length > 1);
  useEffect(() => {
    const calc = () => {
      const el = chartBox.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const h = Math.max(300, Math.min(920, Math.round(window.innerHeight - top - 100)));
      setChartH((p) => (Math.abs(h - p) < 3 ? p : h));
    };
    calc();
    const raf = requestAnimationFrame(calc);
    const t = window.setTimeout(calc, 500);
    window.addEventListener("resize", calc);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t);
      window.removeEventListener("resize", calc);
    };
  }, [chartShown, quote != null]);  // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="w-full">
      {ivPopup !== null && <IntervalPopup initial={ivPopup} onApply={applyInterval} onClose={() => setIvPopup(null)} />}
      <section className="relative mx-auto w-full max-w-7xl px-4 pb-4 pt-4">
        <button onClick={onBack} className="mb-2 flex min-h-[44px] items-center gap-2 text-sm hover:text-[var(--accent)] sm:mb-3 sm:min-h-0 min-[1440px]:absolute min-[1440px]:right-full min-[1440px]:top-8 min-[1440px]:mb-0 min-[1440px]:mr-3 min-[1440px]:min-h-0 min-[1440px]:whitespace-nowrap" style={{ color: "var(--text-secondary)" }}>
          <ArrowLeft className="h-4 w-4" /> Back
        </button>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-2xl font-bold tracking-tight">{name}</h1>
          {stock.primary_exchange ? (
            <span className="rounded-full border px-3 py-0.5 text-xs" style={{ color: "var(--text-tertiary)", borderColor: "var(--border-default)" }}>
              {String(stock.primary_exchange)}
            </span>
          ) : null}
          {stock.status === "Suspended" ? (
            <span className="rounded-full border px-3 py-0.5 text-xs" title="Listed on BSE but not trading. The chart and figures are the last available ones." style={{ color: "#e5a54b", borderColor: "#e5a54b" }}>
              Suspended
            </span>
          ) : null}
          <WatchStar symbol={stock.symbol} name={String(name)} />
          <span className="text-sm" style={{ color: "var(--text-tertiary)" }}>{stock.symbol}</span>
          <div className="flex flex-wrap items-center gap-x-3 sm:ml-auto">
          <span className="text-2xl font-bold">{quote ? inr(ltp) : "Loading…"}</span>
          {pct != null && (
            <span className="flex items-center gap-1 text-base font-medium" style={{ color: up ? GAIN : LOSS }}>
              {up ? <TrendingUp className="h-4 w-4" /> : <TrendingDown className="h-4 w-4" />}
              {up ? "+" : ""}{fmt(quote?.change)} ({up ? "+" : ""}{fmt(pct)}%)
            </span>
          )}
          </div>
        </div>
        {error && <p className="mt-3 text-sm" style={{ color: "#f5a9a9" }}>{error}</p>}
      </section>

      <section className="border-t py-3" style={{ background: "var(--surface-0)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle
            tight
            aside={
              <div className="flex gap-1 rounded-full p-1" style={{ background: "var(--surface-1)" }}>
                {open ? (
                  <button
                    onClick={() => setLive((v) => !v)}
                    title={live ? "Live updates on. Click to turn off" : "Turn on live updates for the selected range"}
                    className="flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors"
                    style={{ background: live ? "#dc2626" : "transparent", color: live ? "#fff" : "var(--text-secondary)" }}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${live ? "animate-pulse" : ""}`} style={{ background: live ? "#fff" : "#ef4444" }} />
                    LIVE
                  </button>
                ) : (
                  <span
                    className="flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold"
                    style={{ color: "var(--text-tertiary)" }}
                    title="NSE trades Monday to Friday, 9:15 am to 3:30 pm IST. Prices shown are from the last session."
                  >
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--text-tertiary)" }} />
                    Market closed
                  </span>
                )}
              </div>
            }
          >
            Price Chart
            {live && (
              <span className="ml-3 align-middle text-xs font-normal" style={{ color: "#f87171" }}>
                ● Live · {liveAt ? `updated ${liveAt.toLocaleTimeString("en-IN", { hour12: false })}` : "connecting…"}
              </span>
            )}
          </SectionTitle>
          {thinHistory && daily && (
            <p className="mb-3 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: "#f59e0b55", background: "#f59e0b12", color: "#f5c46a" }}>
              Recently listed: only {daily.length} trading day{daily.length === 1 ? "" : "s"} of price history so far, so
              longer ranges, returns and the 52-week range can&apos;t be calculated yet. Showing today&apos;s intraday chart;
              they fill in as history builds up.
            </p>
          )}
          <div className="mb-2">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <Switch
                on={showPatterns}
                onChange={() => {
                  setShowPatterns((v) => !v);
                  setSelectedId(null);
                }}
                label="Patterns"
                title={showPatterns ? "Hide pattern markers" : "Show pattern markers"}
              />
              <DrawToolbar state={drawState} onChange={setDrawState} layer={drawLayer} />
              <div className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-2" role="group" aria-label="Candle size and history">
                  <SlidingTabs
                    ariaLabel="Candle size"
                    size="sm"
                    value={isIntraday ? "d" : candleSize}
                    onChange={(id) => {
                      setCandleSize(id);
                      if (id === "w" && ["1D", "1W", "1M", "3M", "6M"].includes(range)) setRange("3Y");
                      if (id === "m" && ["1D", "1W", "1M", "3M", "6M", "1Y", "3Y"].includes(range)) setRange("5Y");
                      if (id === "y") setRange("All");
                    }}
                    options={(Object.keys(SIZE_NAME) as CandleSize[]).map((k) => ({ id: k, label: k.toUpperCase(), title: `${SIZE_NAME[k]}: one candle per ${SIZE_UNIT[k]}` }))}
                  />
                  <RangeCalendar value={customRange} onApply={setCustomRange} onClear={() => setCustomRange(null)} />
                </div>
                <ChartLinesMenu groups={lineGroups} on={lineOn} onToggle={toggleLine} onReset={() => setLineOn(DEFAULT_LINES)} count={Object.entries(lineOn).filter(([k, v]) => v && !(isIntraday && k.startsWith("sma"))).length} />
              </div>
              {showPatterns && (
                <span className="nv-rise text-xs" style={{ color: "var(--text-tertiary)" }}>
                  {patterns !== null
                    ? (foldedOn ? "Pattern flags are drawn on daily candles" : `${shownOccs.length} shown · ${spec.tf} bars`)
                    : patternError
                      ? `Pattern agent unavailable (${patternError}). It will retry; or switch range and back`
                      : `Pattern agent running on ${spec.tf} bars… (first run can take up to ~30s)`}
                </span>
              )}
            </div>
            {showPatterns && (
              <p className="nv-rise mt-3 text-[11px] leading-relaxed" style={{ color: "var(--text-tertiary)" }}>
                ▲ bullish below the candle, ▼ bearish above it. Colour shows what happened 5 sessions later:
                <b style={{ color: "#10b981" }}> green</b> gained, <b style={{ color: "#ef4444" }}>red</b> fell, <b style={{ color: "#3b82f6" }}>blue</b> too recent to know, grey flat.
                Big, labelled arrows are patterns developing now; small faded ones are old. Developing patterns also draw their outline, breakout, fail level and a rule-of-thumb target.
              </p>
            )}
            {showPatterns && (
              <div className="nv-rise mt-3 flex flex-wrap items-center gap-2 text-xs">
                {(Object.keys(STATUS_LABEL) as PatternStatus[]).map((st) => (
                  <button
                    key={st}
                    onClick={() => setStatusOn((cur) => ({ ...cur, [st]: !cur[st] }))}
                    aria-pressed={statusOn[st]}
                    className="rounded-md border px-2.5 py-1 font-medium"
                    style={{
                      borderColor: statusOn[st] ? "var(--text-tertiary)" : "var(--border-subtle)",
                      color: statusOn[st] ? "var(--text-primary)" : "var(--text-tertiary)",
                      background: statusOn[st] ? "var(--overlay)" : "transparent",
                      transition: "background 250ms ease, color 250ms ease, border-color 250ms ease",
                    }}
                  >
                    {STATUS_LABEL[st]}
                    {patterns?.counts.by_status?.[st] != null ? <span className="ml-1.5 opacity-60">{patterns.counts.by_status[st]}</span> : null}
                  </button>
                ))}
                <Dropdown
                  ariaLabel="Filter by pattern"
                  value={patternFilter}
                  onChange={setPatternFilter}
                  options={[
                    { value: "all", label: "All patterns" },
                    ...Object.entries(patterns?.counts.by_pattern ?? {})
                      .map(([id, n]) => ({ value: id, label: displayName(catalogue, id), hint: String(n) }))
                      .sort((x, y) => x.label.localeCompare(y.label)),
                  ]}
                />
              </div>
            )}
          </div>
          {shown === null && !error ? (
            <div className="flex h-[320px] items-center justify-center"><CandleLoader label="Loading chart…" /></div>
          ) : shown && shown.length > 1 ? (
            <div className="flex flex-col gap-2">
            <div ref={chartBox} className="relative min-w-0">
            <StockChart
              candles={shown}
              dataKey={shownKey}
              viewFrom={viewFrom}
              viewBars={customIv ? 120 : null}
              intraday={isIntraday}
              chartStyle={chartStyle}
              showVolume
              occs={showPatterns && !foldedOn ? shownOccs : []}
              selectedId={selectedId}
              onSelect={setSelectedId}
              scan={scanOverlay}
              levels={chartLevels}
              averages={isIntraday ? undefined : SMA_PERIODS.filter((n) => lineOn[`sma${n}`])}      // weekly: the 10 and 40 week averages, as MarketSmith draws them
              history={foldedOn ? foldedHistory : daily ?? undefined}
              cone={!isIntraday && !foldedOn ? coneData : null}
              coneShow={showCone}
              projectFrom={foldedOn ? null : coneData}
              height={chartH}
              drawKey={stock.symbol}
              draw={drawState}
              onDrawTool={(t) => setDrawState((d) => (d.tool === t ? d : { ...d, tool: t }))}
              onDrawLayer={setDrawLayer}
            />
            {switching && (
              <span
                className="pointer-events-none absolute left-1/2 top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 animate-spin rounded-full border-2"
                style={{ borderColor: "var(--accent)", borderTopColor: "transparent" }}
                role="status"
                aria-label="Loading chart"
              />
            )}
            </div>
            </div>
          ) : (
            <div className="flex h-[320px] flex-col items-center justify-center gap-3 text-sm" style={{ color: "var(--text-tertiary)" }}>
              <span>No chart data came back for this range. This is usually a temporary hiccup from the data provider.</span>
              <button
                onClick={() => {
                  requestedTf.current.clear();
                  setReloadTick((n) => n + 1);
                }}
                className="rounded-full border px-4 py-1.5 text-xs font-semibold transition-colors hover:bg-[#b7b4e71a]"
                style={{ borderColor: "#b7b4e7", color: "#b7b4e7" }}
              >
                Retry
              </button>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex max-w-full flex-wrap items-center gap-3">
              <div className="max-w-full overflow-x-auto"><SlidingTabs ariaLabel="Chart range" options={RANGES.map((r) => ({ id: r, label: r }))} value={(customRange || customIv || span ? "" : range) as Range} onChange={(r) => { setRange(r); setCustomRange(null); setCustomIv(null); setSpan(null); if (r === "1D" || r === "1W") setCandleSize("d"); }} /></div>
              {span && <button type="button" onClick={() => { setSpan(null); setRange("6M"); }} title="Back to the range buttons" className="rounded-full border px-3 py-1 text-xs font-semibold" style={{ borderColor: "var(--accent)", color: "var(--accent)" }}>{span.label} ✕</button>}
              {customIv && <button type="button" onClick={() => setCustomIv(null)} title="Back to the range buttons" className="rounded-full border px-3 py-1 text-xs font-semibold" style={{ borderColor: "var(--accent)", color: "var(--accent)" }}>{customIv % 60 === 0 ? `${customIv / 60}h` : `${customIv}m`} ✕</button>}
              {!isIntraday && coneData && <Switch on={showCone} onChange={() => setShowCone((v) => !v)} label="Forecast" title="Show where the price ended up 20 sessions after similar past days: the high, the middle and the low" />}
              <SlidingTabs
                ariaLabel="Chart style"
                size="icon"
                value={chartStyle}
                onChange={setChartStyle}
                options={[
                  { id: "candles", label: <ChartCandlestick className="h-4 w-4" />, title: "Candlestick chart" },
                  { id: "line", label: <ChartLine className="h-4 w-4" />, title: "Line chart" },
                ]}
              />
            </div>
          </div>
          {showPatterns && selectedOcc && (
            <Card className="mt-4">
              <div className="flex items-start justify-between gap-3">
                <div className="text-base font-semibold">
                  {displayName(catalogue, selectedOcc.pattern)}
                  
                </div>
                <button onClick={() => setSelectedId(null)} aria-label="Close details" className="px-1 text-lg leading-none" style={{ color: "var(--text-tertiary)" }}>×</button>
              </div>
              <PatternDetail o={selectedOcc} catalogue={catalogue} />
            </Card>
          )}
          {showPatterns && <ActiveSetups occs={activeOccs} catalogue={catalogue} ltp={ltp} selectedId={selectedId} onSelect={setSelectedId} evidence={evidence} />}
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-0)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle
            beside={<span className="flex items-center gap-4"><News symbol={stock.symbol} /><Highlights data={forecastData?.data ?? null} loading={forecastData === null} error={Boolean(forecastData?.error)} /></span>}
            aside={
              <div className="flex items-center gap-2 text-xs" style={{ color: "var(--text-tertiary)" }}>
                <span className="hidden sm:inline">Learns from</span>
                <SlidingTabs
                  ariaLabel="Forecast history"
                  size="sm"
                  value={fcWindow}
                  onChange={setFcWindow}
                  options={[{ id: "max", label: "Full history" }, { id: "5y", label: "Last 5 years" }]}
                />
              </div>
            }
          >
            Forecast
          </SectionTitle>
          <ForecastCard
            data={forecastData?.data ?? null}
            error={Boolean(forecastData?.error)}
            showLevels={showForecastLevels}
            onToggleLevels={() => setShowForecastLevels((v) => !v)}
          />
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-1)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle aside={switchable.length ? <BasisSwitch value={allBasis} onChange={setAll} /> : null}>Key Metrics</SectionTitle>
          {(() => {
            const wait = overview === null ? "…" : null;
            const x = (v: number | null, f: (n: number) => string) => (v != null ? f(v) : wait);
            type Metric = { id: string; label: string; value: string | null; tone: "good" | "bad" | null; sw?: { m: { both: boolean; basis: Basis }; set: (b: Basis) => void; title: string } };
            const primary: Metric[] = [
              { id: "mcap", label: "Market Cap", value: overview?.market_cap_cr != null ? `₹${fmt(overview.market_cap_cr)} Cr` : null, tone: null },
              { id: "pe", label: "P/E Ratio", value: peTween != null ? fmt(peTween) : annualEps === undefined ? "…" : null, tone: peM.basis === "ttm" ? toneOf(ttmPe) : null,
                sw: { m: peM, set: setOne("pe"), title: peM.basis === "ttm" ? `Last 12 months${sectorPe ? ` · sector median ${fmt(sectorPe)}` : ""}` : `On the ${fy} annual report` } },
              { id: "eps", label: epsM.basis === "ttm" ? "EPS (TTM)" : `${arYear ? `EPS (FY${arYear.slice(-2)}` : "EPS (annual"}${annualEps?.basis === "standalone" ? ", standalone" : ""})`,
                value: epsTween != null ? `₹${fmt(epsTween)}` : annualEps === undefined ? "…" : null, tone: epsTone,
                sw: { m: epsM, set: setOne("eps"), title: epsM.basis === "ttm" ? "Sum of the last four reported quarters" : `Basic EPS on the ${fy} annual report` } },
              { id: "fv", label: "Face Value", value: overview?.face_value != null ? `₹${fmt(overview.face_value, overview.face_value % 1 ? 2 : 0)}` : null, tone: null },
              { id: "ath", label: "All Time High", value: allTime ? inr(allTime.high) : null, tone: athTone },
              { id: "atl", label: "All Time Low", value: allTime ? inr(allTime.low) : null, tone: null },
              { id: "de", label: "Debt/Equity", value: overview?.debt_to_equity != null ? fmt(overview.debt_to_equity) : null, tone: deTone },
            ];
            const book = R?.book_value ?? null;
            const more: Metric[] = [
              { id: "roe", label: "ROE", value: x(roeTween, (n) => `${fmt(n)}%`), tone: level(roeM.value, 15, 8),
                sw: { m: roeM, set: setOne("roe"), title: roeM.basis === "ttm" ? "Last 12 months profit on the latest equity" : `${fy} profit on ${fy} year-end equity` } },
              { id: "pb", label: "Price to Book", value: ltp && book ? (ltp / book <= 300 ? `${fmt(ltp / book)}x` : null) : wait, tone: null },     // beyond 300x the book value is not a real net worth
              { id: "dy", label: "Dividend Yield", value: x(R?.dividend_yield ?? null, (n) => `${fmt(n)}%`), tone: null },
              { id: "promoter", label: "Promoter Holding", value: x(R?.promoter ?? null, (n) => `${fmt(n)}%`), tone: level(R?.promoter ?? null, 50, 25) },
              { id: "margin", label: "Net Profit Margin", value: x(marginTween, (n) => `${fmt(n)}%`), tone: level(marginM.value, 10, 0),
                sw: { m: marginM, set: setOne("margin"), title: marginM.basis === "ttm" ? "Last 12 months net profit on sales" : `${fy} net profit on ${fy} sales` } },
              { id: "growth", label: "Revenue Growth", value: x(growthTween, (n) => `${n > 0 ? "+" : ""}${fmt(n)}%`), tone: level(growthM.value, 10, 0),
                sw: { m: growthM, set: setOne("growth"), title: growthM.basis === "ttm" ? "Last four quarters of sales against the four before" : `${fy} sales against the year before` } },
              ...(R && R.interest_coverage === null ? [] : [{ id: "cov", label: "Interest Coverage", value: x(covTween, (n) => `${fmt(n)}x`), tone: level(covM.value, 3, 1.5),
                sw: { m: covM, set: setOne("cov"), title: covM.basis === "ttm" ? "Last 12 months operating profit over interest paid" : `${fy} operating profit over interest paid` } } as Metric]),
            ];
            const card = (c: Metric) => (
              <Card key={c.id} className={c.sw?.m.both ? "relative min-h-[84px] sm:min-h-0" : ""}>
                <div className="flex items-center justify-between gap-2 text-xs" style={{ color: "var(--text-tertiary)" }}>
                  <span>{c.label}</span>
                </div>
                <div className="mt-1 text-[15px] font-semibold sm:text-lg" style={{ color: c.tone === "good" ? GAIN : c.tone === "bad" ? LOSS : undefined, transition: "color 350ms ease" }}>{c.value ?? "—"}</div>
                {c.id === "pe" && peM.value == null && epsM.value != null && epsM.value <= 0 && (
                  <div className="mt-0.5 text-xs" style={{ color: "var(--text-tertiary)" }}>Negative earnings, so no P/E</div>
                )}
                {c.id === "pe" && peM.value != null && !peM.both && (
                  <div className="mt-0.5 text-xs" style={{ color: "var(--text-tertiary)" }}>
                    {peM.basis === "ttm" ? "Last 12 months" : `On the ${fy} annual report`}
                    {sectorPe && peM.basis === "ttm" ? <> · sector median <span className="nv-num">{fmt(sectorPe)}</span></> : null}
                  </div>
                )}
                {c.sw?.m.both && <BasisToggle basis={c.sw.m.basis} onChange={c.sw.set} title={c.sw.title} />}
              </Card>
            );
            return (
              <>
                <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-5">{primary.map(card)}</div>
                <div className="grid transition-[grid-template-rows] duration-500 ease-out" style={{ gridTemplateRows: showMore ? "1fr" : "0fr" }}>
                  <div className="-mx-1 overflow-hidden px-1" inert={!showMore}>
                    <div className="grid grid-cols-2 gap-4 pb-1 pt-4 transition-opacity duration-500 md:grid-cols-3 lg:grid-cols-5" style={{ opacity: showMore ? 1 : 0 }}>{more.map(card)}</div>
                  </div>
                </div>
                <div className="mt-4 flex justify-center">
                  <button
                    onClick={() => setShowMore((v) => !v)}
                    aria-expanded={showMore}
                    className="flex min-h-10 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium sm:min-h-0"
                    style={{ color: "var(--text-secondary)", background: "var(--overlay-weak)" }}
                  >
                    {showMore ? "Show less" : "Show more"}
                    <ChevronDown className="h-3.5 w-3.5 transition-transform duration-500" style={{ transform: showMore ? "rotate(180deg)" : "none" }} />
                  </button>
                </div>
              </>
            );
          })()}
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-0)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle
            beside={ltp != null ? <span className="nv-num text-xl font-semibold" style={{ color: pct == null ? undefined : up ? GAIN : LOSS }}>{inr(ltp)}</span> : undefined}
          >
            Price Range
          </SectionTitle>
          <div className="mb-4 grid gap-4 md:grid-cols-2">
            <RangeBar title="Today's Range" low={quote?.low ?? null} high={quote?.high ?? null} now={ltp} lowLabel={inr(quote?.low)} highLabel={inr(quote?.high)} />
            <RangeBar title={week52?.sinceListing ? "Range since listing (under 52 weeks of history)" : "52 Week Range"} low={week52?.low ?? null} high={week52?.high ?? null} now={ltp} lowLabel={inr(week52?.low)} highLabel={inr(week52?.high)} />
          </div>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            {([
              // Open: green when the stock opened above yesterday's close (a gap up), red below it
              ["Open", inr(quote?.open), quote?.open != null && quote?.close != null && quote.open !== quote.close ? (quote.open > quote.close ? "good" : "bad") : null],
              ["Prev Close", inr(quote?.close), null],
              ["Volume", quote?.volume == null ? "—" : quote.volume.toLocaleString("en-IN"), null],
              // VWAP: green when the price is above the day's volume-weighted average, red below it
              ["VWAP", vwap != null ? inr(vwap) : "—", vwap != null && ltp != null && ltp !== vwap ? (ltp > vwap ? "good" : "bad") : null],
            ] as [string, string, "good" | "bad" | null][]).map(([label, value, tone]) => (
              <Card key={label}>
                <div className="text-sm" style={{ color: "var(--text-secondary)" }}>{label}</div>
                <div className="mt-1 text-lg font-semibold" style={{ color: tone === "good" ? GAIN : tone === "bad" ? LOSS : undefined }}>{value}</div>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-1)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle>Returns Performance</SectionTitle>
          <div className={`grid grid-cols-2 gap-4 md:grid-cols-4 ${(returns?.length ?? 7) > 7 ? "xl:grid-cols-8" : "lg:grid-cols-7"}`}>
            {(returns ?? RETURNS.map(([label]) => ({ label, pct: null as number | null }))).map((r) => (
              <Card key={r.label} className="text-center">
                <div className="text-xs" style={{ color: "var(--text-secondary)" }}>{r.label}</div>
                <div className="mt-2 text-base font-semibold" style={{ color: r.pct == null ? "var(--text-tertiary)" : r.pct >= 0 ? GAIN : LOSS }}>
                  {r.pct == null ? "—" : `${r.pct >= 0 ? "+" : ""}${fmt(r.pct)}%`}
                </div>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-0)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto grid w-full max-w-7xl gap-6 px-4 lg:grid-cols-2">
          <Card className="p-4 sm:p-6">
            <SectionTitle>Shareholding Pattern (in %)</SectionTitle>
            {overview === null ? <Loading /> : overview.shareholding ? <ShareholdingPattern data={overview.shareholding} symbol={sym} /> : <Unavailable what="Shareholding pattern" />}
          </Card>
          <Card className="p-4 sm:p-6">
            <SectionTitle>{finTab === "results" || finTab === "pat" ? "Financial Result (Amount in ₹ Lakhs)" : finTab === "fcf" ? "Financial Result (Amount in ₹ Crore)" : "Financial Result"}</SectionTitle>
            {overview === null ? <Loading /> : overview.quarterly?.length ? <QuarterlyResults quarters={overview.quarterly} tab={finTab} onTab={setFinTab} symbol={sym} /> : <Unavailable what="Quarterly financial results" />}
          </Card>
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-1)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle>About {name}</SectionTitle>
          {overview === null && profile === null ? <Loading /> : <About profile={profile} fallbackText={overview?.about ?? null} />}
        </div>
      </section>

      <section className="border-t py-10" style={{ background: "var(--surface-0)", borderColor: "var(--border-subtle)" }}>
        <div className="mx-auto w-full max-w-7xl px-4">
          <SectionTitle>Peer Comparison</SectionTitle>
          {overview === null ? <Loading /> : overview.peers?.length ? (
            <>
              <PeerTable peers={overview.peers} current={stock.symbol} onSelect={onOpenStock ? openPeer : undefined} />
              {overview.peers_source === "mixed" && (
                <p className="mt-3 text-xs" style={{ color: "var(--text-tertiary)" }}>
                  Screener.in has no peer table for this company, so these are companies that {overview.peers_used?.length ? overview.peers_used.join(", ") : "several sources"} group with it, those that more sources agree on first and then closest in market cap. ROCE is Screener.in&apos;s where we have read it, otherwise worked out from Yahoo&apos;s latest annual statements (EBIT over total assets less current liabilities); a dash means neither is available.
                </p>
              )}
              {overview.peers_source === "sector" && (
                <p className="mt-3 text-xs" style={{ color: "var(--text-tertiary)" }}>
                  Screener.in has no peer table for this company, so these are companies in the same NSE sector closest in market cap. ROCE is Screener.in&apos;s where we have read it, otherwise worked out from Yahoo&apos;s latest annual statements; a dash means neither is available.
                </p>
              )}
            </>
          ) : (
            <Card>
              <Unavailable what="Peer comparison" />
              <p className="px-4 pb-4 text-center text-xs" style={{ color: "var(--text-tertiary)" }}>
                Peers come from Screener.in, our NSE sector list, or other companies in the same industry. This company has none of these yet: a very recent listing, or a BSE-listed company whose industry has not been classified yet (that runs in the background and can take hours).
              </p>
            </Card>
          )}
        </div>
      </section>
    </div>
  );
}
