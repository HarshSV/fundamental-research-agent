"use client";

import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConePrimitive, type Cone } from "./cone";
import { DrawLayer, type Drawing, type Tool } from "./drawLayer";
import type { DrawState } from "./DrawToolbar";
import { OUTCOME_COLOR, STATUS_COLOR, markerOf, measuredTarget, type MarkerKind, type PatternOcc } from "./patterns";
import type { Resistance, ScanOccurrence } from "./patternScan";
import type { Candle } from "./PriceChart";
import { removeChartSafely } from "./chartDispose";

export type ChartStyle = "candles" | "line";

/** What a scanner row says about this stock: its pattern's own lines and levels, and any horizontal resistance. */
export interface ScanOverlay {
  occurrence: ScanOccurrence | null;
  resistance: Resistance | null;
  marks?: { t: number; label: string }[];
  hits?: number[];
}

const IST = 19800;
const SMA_COLORS: Record<number, string> = { 10: "#f0613d", 20: "#f59e0b", 40: "#d4a72c", 50: "#3b82f6", 100: "#a855f7", 200: "#ec4899" };      // 10 / 40 are the weekly view's averages (in weeks)
const KIND_COLOR: Record<MarkerKind, string> = {
  forming: STATUS_COLOR.forming,
  awaiting: STATUS_COLOR.awaiting_breakout,
  positive: OUTCOME_COLOR.positive,
  negative: OUTCOME_COLOR.negative,
  pending: OUTCOME_COLOR.pending,
  flat: OUTCOME_COLOR.flat,
  not_evaluable: OUTCOME_COLOR.not_evaluable,
  invalidated: STATUS_COLOR.invalidated,
};

// intraday bars go on a seconds axis shifted to IST; daily bars on a calendar-day axis (shifted too, or every bar lands a day early)
const toTime = (ts: number, intraday: boolean): Time =>
  intraday ? ((ts + IST) as UTCTimestamp) : (new Date((ts + IST) * 1000).toISOString().slice(0, 10) as Time);
const after = (a: Time, b: Time) => (typeof a === "number" && typeof b === "number" ? a > b : String(a) > String(b));
const css = (name: string, fallback: string) =>
  (typeof document !== "undefined" && getComputedStyle(document.documentElement).getPropertyValue(name).trim()) || fallback;
const price = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const volumeFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

interface Bar { time: Time; open: number; high: number; low: number; close: number; volume?: number }

function defaultLegendBar(bars: Bar[]) {
  const last = bars.at(-1) ?? null;
  const previous = bars.at(-2);
  if (typeof last?.time !== "number" || typeof previous?.time !== "number") return last;

  // Yahoo does not label auction bars. Recognize an isolated closing print
  // after a pause near the NSE continuous-session cutoff (timestamps are IST-shifted).
  const day = Math.floor(last.time / 86400);
  const sessionStart = day * 86400;
  const revisedSchedule = sessionStart >= Date.UTC(2026, 11, 7) / 1000;
  const regularClose = sessionStart + (revisedSchedule ? 15 * 60 + 30 : 15 * 60 + 15) * 60;
  const auctionEnd = sessionStart + (revisedSchedule ? 15 * 60 + 45 : 15 * 60 + 35) * 60;
  if (
    last.time < regularClose + 5 * 60 || last.time >= auctionEnd ||
    previous.time < regularClose - 5 * 60 || previous.time > regularClose ||
    last.open !== last.high || last.open !== last.low || last.open !== last.close
  ) return last;

  // Some feeds include a small print stamped exactly at the transition.
  const beforeTransition = bars.at(-3);
  if (previous.time === regularClose && typeof beforeTransition?.time === "number" &&
      beforeTransition.time >= regularClose - 5 * 60) return beforeTransition;
  return previous;
}

/** Strictly ascending, de-duplicated bars (the chart library rejects anything else). Live ticks are kept apart. */
function toBars(cs: Candle[], intraday: boolean) {
  const bars: Bar[] = [];
  const ticks: { time: Time; value: number }[] = [];
  for (const c of cs) {
    const t = toTime(c.time, intraday);
    if (c.tick) {
      if ((!bars.length || after(t, bars[bars.length - 1].time)) && (!ticks.length || after(t, ticks[ticks.length - 1].time))) ticks.push({ time: t, value: c.close });
      continue;
    }
    // old history can carry gaps (a missing price): skip those bars rather than invent a value
    if (![c.open, c.high, c.low, c.close].every((v) => typeof v === "number" && Number.isFinite(v))) continue;
    if (bars.length && !after(t, bars[bars.length - 1].time)) continue;
    bars.push({ time: t, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
  }
  return { bars, ticks };
}

/**
 * The stock page's price chart: TradingView's Lightweight Charts with candles or a line, optional volume, a hover legend
 * (open / high / low / close / volume), trackpad pinch / scroll-wheel zoom and drag to pan, live updating, pattern markers and, when
 * the stock was opened from a scanner, that scan's pattern lines, levels and horizontal resistance.
 */
export function StockChart({
  candles, dataKey, viewFrom, viewBars, intraday, chartStyle, showVolume, occs, selectedId, onSelect, scan, levels, cone, averages, history, projectFrom, coneShow = true, height = 440, drawKey, draw, onDrawTool, onDrawLayer,
}: {
  candles: Candle[];
  viewBars?: number | null; // or: the view opens on this many of the latest bars (a typed interval)
  viewFrom?: number | null; // unix seconds: the view opens from here, all earlier history stays loaded and can be panned back to
  dataKey: string; // changes when the DATASET changes (range switch), not on live updates: refits the view
  intraday: boolean;
  chartStyle: ChartStyle;
  showVolume: boolean;
  occs: PatternOcc[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  scan?: ScanOverlay | null;
  levels?: { price: number; title: string; color: string; dashed?: boolean }[];
  cone?: Cone | null; // the forecast fan drawn to the right of the last bar (daily charts only); room is kept for it whenever it exists
  coneShow?: boolean;
  averages?: number[]; // simple moving averages to draw, in days (daily charts only)
  history?: Candle[]; // the full daily history the averages are worked out from (the shown range alone is too short for a 200-day average)
  projectFrom?: Cone | null; // when set, each average continues to the right as a dashed line, assuming the price follows the forecast's middle
  height?: number;
  /** drawing tools: the stock the drawings belong to, the toolbar's state, and where the layer is handed back to the toolbar */
  drawKey?: string;
  draw?: DrawState;
  onDrawTool?: (t: Tool) => void;
  onDrawLayer?: (l: DrawLayer | null) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const drawCv = useRef<HTMLCanvasElement>(null);
  const layerRef = useRef<DrawLayer | null>(null);
  const onDrawToolRef = useRef(onDrawTool);
  const onDrawLayerRef = useRef(onDrawLayer);
  useEffect(() => {
    onDrawToolRef.current = onDrawTool;
    onDrawLayerRef.current = onDrawLayer;
  }, [onDrawTool, onDrawLayer]);
  const chartRef = useRef<IChartApi | null>(null);
  const savedRange = useRef<{ from: number; to: number } | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
    const extraRef = useRef<{ series: ISeriesApi<"Line">[]; lines: IPriceLine[] }>({ series: [], lines: [] });
  const shownKey = useRef("");
  const counts = useRef({ n: 0, first: "", last: "" });
  const byTime = useRef(new Map<string, Bar>());
  const groups = useRef(new Map<string, PatternOcc[]>());
  const onSelectRef = useRef(onSelect);
  // the hover legend lives in its own small component: moving the mouse over the chart (or panning it) must not re-render this whole component
  const legendApi = useRef<((b: Bar | null) => void) | null>(null);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  const data = useMemo(() => toBars(candles, intraday), [candles, intraday]);
  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  // 1. the chart itself (rebuilt only when the time axis kind changes: seconds vs calendar days)
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const chart = createChart(el, {
      width: el.clientWidth,
      height,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--text-tertiary", "#8b8b9a"), fontFamily: "inherit", attributionLogo: false },
      grid: { vertLines: { color: "transparent" }, horzLines: { color: css("--grid", "rgba(255,255,255,0.06)") } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.18 } },
      timeScale: { borderVisible: false, timeVisible: intraday, secondsVisible: false, rightOffset: 6, minBarSpacing: 0.02, fixLeftEdge: true },
      crosshair: { mode: CrosshairMode.Normal },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
      kineticScroll: { mouse: false, touch: true },
      // the room kept under the candles for the volume can push the axis below zero on a very long history: a price below zero is not shown
      localization: { priceFormatter: (p: number) => (p < 0 ? "" : price(p)) },
    });
    chartRef.current = chart;
    chart.subscribeCrosshairMove((p) => legendApi.current?.(p.time ? byTime.current.get(String(p.time)) ?? null : null));
    chart.subscribeClick((p) => {
      const g = p.time ? groups.current.get(String(p.time)) : undefined;
      if (g?.length) onSelectRef.current(g[0].occ_id);
    });
    // a resize callback already queued when the chart is removed would touch a disposed chart ("Object is disposed")
    let gone = false;
    const ro = new ResizeObserver(() => {
      if (!gone) chart.applyOptions({ width: el.clientWidth });
    });
    ro.observe(el);
    return () => {
      gone = true;
      ro.disconnect();
      removeChartSafely(chart);
      chartRef.current = null;
      seriesRef.current = null;
      volRef.current = null;
      markersRef.current = null;
      extraRef.current = { series: [], lines: [] };
      shownKey.current = "";
    };
  }, [intraday, height]);

  // 1b. the drawing layer over the chart: drawings are kept per stock in this browser, in time and price
  useEffect(() => {
    const el = boxRef.current;
    const cv = drawCv.current;
    const chart = chartRef.current;
    if (!el || !cv || !chart || !drawKey) return;
    const storeKey = `navrist.drawings.${drawKey}`;
    const layer = new DrawLayer(cv, el, chart, {
      changed: (list) => {
        try {
          localStorage.setItem(storeKey, JSON.stringify(list));
        } catch {
          /* storage is full or blocked: the drawings stay for this visit */
        }
      },
      tool: (t) => onDrawToolRef.current?.(t),
      askText: () => window.prompt("Note text") || null,
      ohlcAt: (t) => {
        const bars = dataRef.current.bars;
        if (!bars.length) return null;
        const secs = (b: Time) => (typeof b === "number" ? b : Date.parse(`${b}T00:00:00Z`) / 1000);
        let lo = 0;
        let hi = bars.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (secs(bars[mid].time) <= t) lo = mid;
          else hi = mid - 1;
        }
        const b = bars[lo];
        return [b.open, b.high, b.low, b.close];
      },
    });
    try {
      const saved = JSON.parse(localStorage.getItem(storeKey) ?? "[]") as Drawing[];
      layer.setDrawings(Array.isArray(saved) ? saved : []);
    } catch {
      layer.setDrawings([]);
    }
    layer.resize(el.clientWidth, height);
    const ro = new ResizeObserver(() => layer.resize(el.clientWidth, height));
    ro.observe(el);
    layerRef.current = layer;
    onDrawLayerRef.current?.(layer);
    return () => {
      ro.disconnect();
      layer.destroy();
      layerRef.current = null;
      onDrawLayerRef.current?.(null);
    };
  }, [intraday, height, drawKey]);

  // 2. the price series (candles or line) and the volume bars, rebuilt when the style or volume toggles
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    // the view was saved by the previous series' cleanup, before removing it (an empty chart loses its position)
    const range = savedRange.current ?? chart.timeScale().getVisibleLogicalRange();
    savedRange.current = null;
    const gain = css("--gain", "#10b981");
    const loss = css("--loss", "#ef4444");
    const { bars, ticks } = dataRef.current;
    const series = chartStyle === "candles"
      ? chart.addSeries(CandlestickSeries, { upColor: gain, downColor: loss, borderUpColor: gain, borderDownColor: loss, wickUpColor: gain, wickDownColor: loss })
      : chart.addSeries(LineSeries, { color: bars.length > 1 && bars[bars.length - 1].close < bars[0].close ? loss : gain, lineWidth: 2, crosshairMarkerRadius: 4 });
    if (chartStyle === "candles") (series as ISeriesApi<"Candlestick">).setData(bars.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
    else (series as ISeriesApi<"Line">).setData([...bars.map((b) => ({ time: b.time, value: b.close })), ...ticks]);
    seriesRef.current = series;
    layerRef.current?.setSeries(series);
    markersRef.current = createSeriesMarkers(series, []);
    if (showVolume) {
      const vol = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false });
      chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
      vol.setData(bars.filter((b) => b.volume != null).map((b) => ({ time: b.time, value: b.volume as number, color: (b.close >= b.open ? gain : loss) + "66" })));
      volRef.current = vol;
    }
    if (range) chart.timeScale().setVisibleLogicalRange(range);
    else chart.timeScale().fitContent();
    return () => {
      try {
        savedRange.current = chart.timeScale().getVisibleLogicalRange();
        chart.removeSeries(series);
        if (volRef.current) chart.removeSeries(volRef.current);
      } catch {
        /* the chart was already torn down */
      }
      seriesRef.current = null;
      volRef.current = null;
      markersRef.current = null;
    };
  }, [intraday, height, chartStyle, showVolume]);

  // 2b. the drawings follow the data (their time axis is the bars') and the toolbar
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const secs = (b: Time) => (typeof b === "number" ? b : Date.parse(`${b}T00:00:00Z`) / 1000);
    const times = data.bars.map((b) => secs(b.time));
    if (chartStyle === "line") for (const t of data.ticks) times.push(secs(t.time));
    layer.tm.set(times);
    layer.invalidate();
  }, [data, chartStyle, intraday, height, drawKey]);
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer || !draw) return;
    layer.magnet = draw.magnet;
    layer.setHidden(draw.hidden);
    if (layer.tool !== draw.tool) layer.setTool(draw.tool);
  }, [draw?.magnet, draw?.hidden, draw?.tool, intraday, height, drawKey]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (draw) layerRef.current?.setColor(draw.color);
  }, [draw?.color, intraday, height, drawKey]);  // eslint-disable-line react-hooks/exhaustive-deps

  // 3. data changes: a new range refits the view; a live refresh only touches the newest bars so zoom and position are kept
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    const { bars, ticks } = data;
    byTime.current = new Map(bars.map((b) => [String(b.time), b]));
    const first = String(bars[0]?.time ?? "");
    const last = String(bars[bars.length - 1]?.time ?? "");
    const prev = counts.current;
    const sameWindow = shownKey.current === dataKey && prev.first === first && bars.length >= prev.n && prev.n > 0;
    const put = (b: Bar) => {
      if (chartStyle === "candles") (series as ISeriesApi<"Candlestick">).update({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close });
      else (series as ISeriesApi<"Line">).update({ time: b.time, value: b.close });
      volRef.current?.update({ time: b.time, value: b.volume ?? 0, color: (b.close >= b.open ? css("--gain", "#10b981") : css("--loss", "#ef4444")) + "66" });
    };
    if (sameWindow) {
      for (const b of bars.slice(Math.max(0, prev.n - 1))) put(b);
      if (chartStyle === "line") for (const t of ticks) (series as ISeriesApi<"Line">).update(t);
    } else {
      if (chartStyle === "candles") (series as ISeriesApi<"Candlestick">).setData(bars.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
      else (series as ISeriesApi<"Line">).setData([...bars.map((b) => ({ time: b.time, value: b.close })), ...ticks]);
      volRef.current?.setData(bars.filter((b) => b.volume != null).map((b) => ({ time: b.time, value: b.volume as number, color: (b.close >= b.open ? css("--gain", "#10b981") : css("--loss", "#ef4444")) + "66" })));
      if (shownKey.current !== dataKey || prev.n === 0) chart.timeScale().fitContent();
    }
    if (chartStyle === "line" && bars.length > 1) {
      (series as ISeriesApi<"Line">).applyOptions({ color: bars[bars.length - 1].close < bars[0].close ? css("--loss", "#ef4444") : css("--gain", "#10b981") });
    }
    shownKey.current = dataKey;
    counts.current = { n: bars.length, first, last };
  }, [data, dataKey, chartStyle, showVolume, intraday, height]);

  // 4. overlays: pattern markers, the selected pattern's lines and levels, and the scan's own lines / resistance
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const markers = markersRef.current;
    if (!chart || !series || !markers) return;
    for (const s of extraRef.current.series) {
      try {
        chart.removeSeries(s);
      } catch {
        /* already gone */
      }
    }
    for (const l of extraRef.current.lines) {
      try {
        series.removePriceLine(l);
      } catch {
        /* already gone */
      }
    }
    extraRef.current = { series: [], lines: [] };
    const { bars } = data;
    if (!bars.length) {
      markers.setMarkers([]);
      return;
    }
    const tsOf = (b: Bar) => (typeof b.time === "number" ? b.time - IST : Date.parse(`${b.time}T00:00:00Z`) / 1000 - IST);
    const t0 = tsOf(bars[0]);
    const t1 = tsOf(bars[bars.length - 1]);
    const barAtOrAfter = (ts: number) => {
      let lo = 0;
      let hi = bars.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tsOf(bars[mid]) < ts) lo = mid + 1;
        else hi = mid;
      }
      return lo >= bars.length ? null : bars[lo];
    };
    const addLine = (ts0: number, y0: number, ts1: number, y1: number, color: string, width: 1 | 2 | 3 | 4) => {
      if (ts1 === ts0) return;
      const slope = (y1 - y0) / (ts1 - ts0);
      const a = Math.max(ts0, t0);
      const b = Math.min(ts1, t1);
      if (b <= a) return;
      const ln = chart.addSeries(LineSeries, { color, lineWidth: width, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
      ln.setData([{ time: toTime(a, intraday), value: y0 + slope * (a - ts0) }, { time: toTime(b, intraday), value: y0 + slope * (b - ts0) }]);
      extraRef.current.series.push(ln);
    };
    const level = (p: number, color: string, title: string, style: LineStyle = LineStyle.Dashed) =>
      extraRef.current.lines.push(series.createPriceLine({ price: p, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));

    // pattern markers from the pattern agent (only the occurrences the page chose to show)
    const g = new Map<string, PatternOcc[]>();
    const rank = (o: PatternOcc) => ({ awaiting_breakout: 0, forming: 1, confirmed: 2, invalidated: 3 }[o.status]);
    for (const o of occs) {
      const bar = barAtOrAfter(markerOf(o).ts);
      if (!bar) continue;
      const k = String(bar.time);
      g.set(k, [...(g.get(k) ?? []), o]);
    }
    groups.current = g;
    const list: SeriesMarker<Time>[] = [];
    const idxOf = new Map(bars.map((b, i) => [String(b.time), i]));
    const nice = (id: string) => id.replace(/-and-/g, " & ").replace(/-/g, " ");
    for (const [k, items] of g) {
      items.sort((a, b) => rank(a) - rank(b));
      const lead = items[0];
      const bearish = lead.direction === "bearish";
      const live = lead.status === "forming" || lead.status === "awaiting_breakout";
      const recent = bars.length - 1 - (idxOf.get(k) ?? 0) <= 90;
      const picked = items.some((o) => o.occ_id === selectedId);
      list.push({
        time: bars.find((b) => String(b.time) === k)?.time as Time,
        position: bearish ? "aboveBar" : "belowBar",
        shape: bearish ? "arrowDown" : "arrowUp",
        // a developing pattern or a recent one is drawn big and solid; an old one small and faded, so what matters stands out
        color: KIND_COLOR[markerOf(lead).kind] + (live || recent || picked ? "" : "66"),
        size: live || picked ? 3 : recent ? 2 : 1,
        text: live ? `${nice(lead.pattern)}${lead.status === "forming" ? " (forming)" : " (waiting)"}` : items.length > 1 ? String(items.length) : "",
      });
    }
    // every bar on which the scanner would have matched, shaded full height (as Chartink's chart page does)
    if (scan?.hits?.length) {
      const on = new Set(scan.hits);
      const band = chart.addSeries(HistogramSeries, { priceScaleId: "scan-hits", priceLineVisible: false, lastValueVisible: false, base: 0 });
      chart.priceScale("scan-hits").applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
      band.setData(bars.map((b) => (on.has(tsOf(b)) ? { time: b.time, value: 1, color: "rgba(234,179,8,0.16)" } : { time: b.time })));
      extraRef.current.series.push(band as unknown as ISeriesApi<"Line">);
    }
    list.sort((a, b) => (after(a.time, b.time) ? 1 : -1));
    markers.setMarkers(list);

    const sel = occs.find((o) => o.occ_id === selectedId);
    if (sel) {
      for (const ln of sel.lines) addLine(ln.ts0, ln.y0, ln.ts1, ln.y1, "#a78bfa", 2);
      if (sel.breakout_level != null) level(sel.breakout_level, "#f59e0b", "Breakout");
      if (sel.invalidation_level != null) level(sel.invalidation_level, css("--loss", "#ef4444"), "Invalid");
    }

    if (scan?.occurrence) {
      for (const ln of scan.occurrence.lines) addLine(ln.ts0, ln.y0, ln.ts1, ln.y1, "#a78bfa", 2);
      if (scan.occurrence.breakout != null) level(scan.occurrence.breakout, "#f59e0b", "Breakout");
      if (scan.occurrence.invalidation != null) level(scan.occurrence.invalidation, css("--loss", "#ef4444"), "Invalid");
    }
    if (scan?.resistance) {
      const r = scan.resistance;
      addLine(Math.max(r.first_ts, t0), r.level, t1, r.level, "#ef4444", 3);
      level(r.level, "#ef4444", `Resistance ×${r.touches}`, LineStyle.Solid);
    }
    // patterns that are developing now are drawn without being picked: their outline, the breakout, where they fail, and the measured-move target
    const last = bars[bars.length - 1].close;
    const developing = occs
      .filter((o) => (o.status === "forming" || o.status === "awaiting_breakout") && o.occ_id !== selectedId && o.breakout_level != null)
      .sort((a, b) => Math.abs((a.breakout_level as number) - last) - Math.abs((b.breakout_level as number) - last))
      .slice(0, 2); // the two nearest the price: more would bury the chart
    for (const o of developing) {
      const col = o.direction === "bearish" ? css("--loss", "#ef4444") : o.direction === "bullish" ? css("--gain", "#10b981") : "#f59e0b";
      for (const ln of o.lines) addLine(ln.ts0, ln.y0, ln.ts1, ln.y1, col, 1);
      const nm = o.pattern.replace(/-and-/g, " & ").replace(/-/g, " ");
      level(o.breakout_level as number, "#f59e0b", `${nm}: ${o.direction === "bearish" ? "breakdown" : "breakout"}`);
      if (o.invalidation_level != null) level(o.invalidation_level, css("--loss", "#ef4444"), `${nm}: fails`);
      const tg = measuredTarget(o);
      if (tg != null) level(tg, col, `${nm}: target (rule)`);
    }
    for (const lv of levels ?? []) level(lv.price, lv.color, lv.title, lv.dashed ? LineStyle.Dashed : LineStyle.Solid);
  }, [data, occs, selectedId, scan, levels, chartStyle, showVolume, intraday, height]);

  // 5. the forecast fan: a primitive on the price series, with room on the right of the last bar for it
  const coneOn = Boolean(cone) && !intraday && data.bars.length > 0;
  const lastIndex = data.bars.length - 1 + (chartStyle === "line" ? data.ticks.length : 0);
  const primRef = useRef<ConePrimitive | null>(null);
  const tagsRef = useRef<IPriceLine[]>([]);
  const dropTags = () => {
    const series = seriesRef.current;
    for (const t of tagsRef.current) {
      try {
        series?.removePriceLine(t);
      } catch {
        /* the series was already removed */
      }
    }
    tagsRef.current = [];
  };
  // the primitive lives as long as the price series does
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || !coneOn) return;
    const prim = new ConePrimitive();
    series.attachPrimitive(prim);
    primRef.current = prim;
    return () => {
      dropTags();
      primRef.current = null;
      try {
        series.detachPrimitive(prim);
      } catch {
        /* the series was already removed */
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coneOn, chartStyle, showVolume, intraday, height]);
  // its data (a live bar moves the starting point)
  useEffect(() => {
    const prim = primRef.current;
    if (!prim || !cone) return;
    prim.set(cone, lastIndex, { gain: "16, 185, 129", loss: "239, 68, 68", mid: cone.tone === "down" ? "239, 68, 68" : cone.tone === "up" ? "16, 185, 129" : "148, 163, 184", text: css("--text-secondary", "#94a3b8"), bg: `color-mix(in srgb, ${css("--surface-1", "#ffffff")} 85%, transparent)` });
  }, [cone, lastIndex, coneOn, chartStyle, showVolume, intraday, height]);
  // open or close the fan; the three prices are tagged on the price axis once it is open and taken off as it starts to close
  useEffect(() => {
    const prim = primRef.current;
    const series = seriesRef.current;
    if (!prim || !series || !cone) return;
    dropTags();
    if (!coneShow) {
      prim.setVisible(false);
      return;
    }
    prim.setVisible(true, () => {
      const far = [...cone.points].filter((q) => q.k >= 5).pop();
      if (!far || !seriesRef.current) return;
      const gain = css("--gain", "#10b981");
      const loss = css("--loss", "#ef4444");
      const tag = (label: string, price: number, color: string) => {
        const ch = (price / cone.anchor - 1) * 100;
        tagsRef.current.push(seriesRef.current!.createPriceLine({ price, color, lineVisible: false, axisLabelVisible: true, title: `${label} ${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%` }));
      };
      tag("High", far.high, gain);
      tag("Middle", far.mid, far.mid >= cone.anchor ? gain : loss);
      tag("Low", far.low, loss);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coneShow, cone, coneOn, chartStyle, showVolume, intraday, height]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const room = coneOn && coneShow ? 26 : 0.5;
    chart.timeScale().applyOptions({ rightOffset: room });
    // the chart always starts at its left edge: the first bar sits at the left and the forecast room at the right, never an empty stretch on the left
    // the range buttons only choose how much is in view: the whole history is loaded, so panning back keeps going (as TradingView does)
    let first = 0;
    if (viewBars != null) first = Math.max(0, dataRef.current.bars.length - viewBars);
    else if (viewFrom != null) {
      const bs = dataRef.current.bars;
      const at = bs.findIndex((b) => (typeof b.time === "number" ? b.time - IST : Date.parse(`${b.time}T00:00:00Z`) / 1000 - IST) >= viewFrom);
      first = at > 0 ? at : 0;
    }
    chart.timeScale().setVisibleLogicalRange({ from: first - 0.5, to: lastIndex + room });
    // only when the forecast appears or goes, or the dataset changes: a live tick must not undo the user's panning
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coneOn, coneShow, dataKey, intraday]);

  // 6. moving averages, and where each would go if the price follows the middle of the forecast
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || intraday || !averages?.length || !history?.length || !data.bars.length) return;
    const hist = toBars(history, false).bars;
    const lastShown = String(data.bars[data.bars.length - 1].time);
    const firstShown = String(data.bars[0].time);
    const upto = hist.filter((b) => String(b.time) <= lastShown);
    if (!upto.length) return;
    const closes = upto.map((b) => b.close);
    const made: ISeriesApi<"Line">[] = [];
    const nextDays = (from: string, n: number) => {
      const out: string[] = [];
      const d = new Date(`${from}T00:00:00Z`);
      while (out.length < n) {
        d.setUTCDate(d.getUTCDate() + 1);
        if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
      }
      return out;
    };
    // the price path the projection assumes: a straight line from the last price to the forecast's middle at each horizon
    let path: number[] = [];
    if (projectFrom && projectFrom.points.length) {
      const knots = [{ k: 0, v: projectFrom.anchor }, ...projectFrom.points.map((p) => ({ k: p.k, v: p.mid }))];
      const kMax = knots[knots.length - 1].k;
      for (let k = 1; k <= kMax; k++) {
        const i = knots.findIndex((q) => q.k >= k);
        const a = knots[i - 1];
        const b = knots[i];
        path.push(a.v + ((b.v - a.v) * (k - a.k)) / (b.k - a.k));
      }
    }
    const future = path.length ? nextDays(lastShown, path.length) : [];
    for (const n of averages) {
      if (closes.length < n) continue;
      const color = SMA_COLORS[n] ?? "#94a3b8";
      const pts: { time: Time; value: number }[] = [];
      let sum = 0;
      for (let i = 0; i < closes.length; i++) {
        sum += closes[i];
        if (i >= n) sum -= closes[i - n];
        if (i >= n - 1 && String(upto[i].time) >= firstShown) pts.push({ time: upto[i].time, value: sum / n });
      }
      if (!pts.length) continue;
      const ln = chart.addSeries(LineSeries, { color, lineWidth: 1, title: `SMA ${n}`, priceLineVisible: false, crosshairMarkerVisible: false });
      ln.setData(pts);
      made.push(ln);
      if (path.length) {
        const run = [...closes];
        const proj: { time: Time; value: number }[] = [pts[pts.length - 1]];
        path.forEach((p, k) => {
          run.push(p);
          const tail = run.slice(-n);
          proj.push({ time: future[k] as Time, value: tail.reduce((a, b) => a + b, 0) / n });
        });
        const pl = chart.addSeries(LineSeries, { color, lineWidth: 1, lineStyle: LineStyle.Dashed, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
        pl.setData(proj);
        made.push(pl);
      }
    }
    return () => {
      for (const s of made) {
        try {
          chart.removeSeries(s);
        } catch {
          /* the chart was already torn down */
        }
      }
    };
  }, [averages, history, projectFrom, data, intraday, chartStyle, showVolume, height]);

  const last = defaultLegendBar(data.bars);

  return (
    <div className="relative">
      <Legend key={dataKey} api={legendApi} last={last} candles={chartStyle === "candles"} />
      <div ref={boxRef} style={{ height }} />
      {drawKey && <canvas ref={drawCv} className="absolute left-0 top-0" style={{ pointerEvents: "none", zIndex: 20 }} />}
    </div>
  );
}

function Legend({ api, last, candles }: { api: { current: ((b: Bar | null) => void) | null }; last: Bar | null; candles: boolean }) {
  const [hover, setHover] = useState<Bar | null>(null);
  useEffect(() => {
    api.current = setHover;
    return () => {
      api.current = null;
    };
  }, [api]);
  const shown = hover ?? last;
  if (!shown) return null;
  const tone = shown.close >= shown.open ? "var(--gain)" : "var(--loss)";
  return (
    <div className="pointer-events-none absolute left-1 top-1 z-10 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs" style={{ color: "var(--text-tertiary)" }}>
      <span className="font-medium" style={{ color: "var(--text-secondary)" }}>Price</span>
      {candles ? (
        <>
          <span>O <b className="nv-num" style={{ color: tone }}>{price(shown.open)}</b></span>
          <span>H <b className="nv-num" style={{ color: tone }}>{price(shown.high)}</b></span>
          <span>L <b className="nv-num" style={{ color: tone }}>{price(shown.low)}</b></span>
          <span>C <b className="nv-num" style={{ color: tone }}>{price(shown.close)}</b></span>
        </>
      ) : (
        <b className="nv-num" style={{ color: tone }}>{price(shown.close)}</b>
      )}
      <span className="whitespace-nowrap">
        Vol <b className="nv-num" style={{ color: tone }}>
          {typeof shown.volume === "number" && Number.isFinite(shown.volume) ? volumeFormat.format(shown.volume) : "—"}
        </b>
      </span>
    </div>
  );
}
