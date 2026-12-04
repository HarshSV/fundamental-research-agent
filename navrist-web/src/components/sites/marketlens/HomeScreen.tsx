"use client";

import { AlertHost } from "./AlertHost";
import { isAnalyticsFamily } from "./AnalyticsTabs";
import { isGapId } from "./GapTabs";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CompanyHit } from "@/lib/api";
import { OPEN_SCREENER_EVENT, OPEN_SEARCH_EVENT, isPlainKey, openSearch } from "./searchEvents";
import { LIST_SCANNERS, MULTI_ID, OPEN_NAV_EVENT, isListScanner, type FeedName, type NavTarget } from "./scanners";
import { MarketAnalytics, type AnalyticsTab } from "./MarketAnalytics";
import { FeedPage } from "./FeedPage";
import { MultiScanModal } from "./MultiScanModal";
import { WatchlistPage } from "./WatchlistPage";
import { JournalPage } from "./JournalPage";
import { SearchOverlay } from "./SearchOverlay";
import { Hero } from "./Hero";
import { PatternFilterModal } from "./PatternFilterModal";
import { PatternScanPage } from "./PatternScanPage";
import { fetchCatalogue, type CatalogueEntry } from "./patterns";
import { RESISTANCE_ID, SCREENER_ID, emptyFilters, fetchScanOptions, loadSaved, withDefaults, type ScanContext, type ScanFilters, type ScanOptions } from "./patternScan";
import {
  fetchScreen, fetchSector, fetchSectors, type ScreenResult, type SectorInfo, type SectorResult,
} from "./screens";
import { StockList } from "./StockList";
import { StockView } from "./StockView";

export const SEARCH_INPUT_ID = "navrist-search";

type View =
  | { kind: "home" }
  | { kind: "stock"; stock: CompanyHit; scan?: ScanContext }
  | { kind: "patternScan"; pattern: string; filters: ScanFilters }
  | { kind: "sector"; name: string }
  | { kind: "analytics"; tab: AnalyticsTab }
  | { kind: "watchlist" }
  | { kind: "feed"; name: FeedName; deal?: "bulk" | "block" }
  | { kind: "journal" }
  | { kind: "screen"; id: string };

/** A sector page: every company NSE classifies in that sector. */
function SectorPage({ name, onBack, onSelect }: { name: string; onBack: () => void; onSelect: (s: CompanyHit) => void }) {
  const [res, setRes] = useState<SectorResult | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    fetchSector(name).then((r) => alive && setRes(r)).catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [name]);
  return (
    <StockList
      title={name}
      description={res ? `${res.count} companies in this sector (NSE classification).` : undefined}
      stocks={res?.stocks ?? null}
      universe={res?.universe}
      loading={!res && !error}
      error={error}
      extraMetrics={["eps", "ret_1y"]}
      onBack={onBack}
      onSelect={onSelect}
    />
  );
}

/** A screen page: the companies matching one Popular Screen's criteria. */
function ScreenPage({ id, onBack, onSelect }: { id: string; onBack: () => void; onSelect: (s: CompanyHit) => void }) {
  const [res, setRes] = useState<ScreenResult | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchScreen(id)
        .then((r) => {
          if (!alive) return;
          setRes(r);
          if (r.universe.building) timer = setTimeout(load, 8000); // results fill in while the data builds
        })
        .catch((e: Error) => alive && setError(e.message));
    let timer: ReturnType<typeof setTimeout> | null = null;
    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [id]);
  const metrics = res?.stocks[0]?.matched ? Object.keys(res.stocks[0].matched) : [];
  return (
    <StockList
      title={res?.title ?? "Screen"}
      description={res?.description}
      criteria={res?.criteria}
      stocks={res?.stocks ?? null}
      universe={res?.universe}
      loading={!res && !error}
      error={error}
      extraMetrics={metrics}
      onBack={onBack}
      onSelect={onSelect}
    />
  );
}

export function HomeScreen() {
  // A small history so Back from a stock returns to the list it was opened from.
  const [stack, setStack] = useState<View[]>([{ kind: "home" }]);
  const view = stack[stack.length - 1];
  const push = useCallback((v: View) => {
    setStack((s) => [...s, v]);
    window.scrollTo({ top: 0 });
  }, []);
  const pop = useCallback(() => {
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
    window.scrollTo({ top: 0 });
  }, []);
  // `scan` is set when the stock is opened from a scanner row: its chart then shows that scan's pattern and resistance
  const openStock = useCallback((stock: CompanyHit, scan?: ScanContext) => push({ kind: "stock", stock, scan }), [push]);

  // One full-screen search for the whole page: opened from the hero box or the header search bar.
  const [sectors, setSectors] = useState<SectorInfo[]>([]);
  const [search, setSearch] = useState<{ open: boolean; origin: DOMRect | null; initial?: string }>({ open: false, origin: null });
  useEffect(() => {
    let alive = true;
    fetchSectors().then((x) => alive && setSectors(x)).catch(() => {});
    const open = (e: Event) => {
      const d = (e as CustomEvent<{ rect: DOMRect | null; initial?: string }>).detail;
      setSearch({ open: true, origin: d?.rect ?? null, initial: d?.initial ?? "" });
    };
    window.addEventListener(OPEN_SEARCH_EVENT, open);
    return () => {
      alive = false;
      window.removeEventListener(OPEN_SEARCH_EVENT, open);
    };
  }, []);
  // Patterns: the catalogue feeds the "Browse by pattern" chips; picking one opens the filter popup, Apply opens the results.
  const [catalogue, setCatalogue] = useState<CatalogueEntry[]>([]);
  // scanners that are not one chart pattern: the plain screener and the horizontal-resistance scan
  const scanners = useMemo<CatalogueEntry[]>(() => [
    { id: SCREENER_ID, name: "Create Screener", category: "screener", maturity: "standard", definition: "Filter every scanned stock by technicals, fundamentals and more, then see the list or the charts." },
    { id: RESISTANCE_ID, name: "Horizontal Resistance", category: "scanner", maturity: "standard", definition: "Stocks pressing on a price level that at least three separate highs have touched, with the price just under it or just through it." },
    { id: MULTI_ID, name: "Multiple Scans", category: "scanner", maturity: "standard", definition: "Stocks that appear in every one of the scanners you choose." },
    ...LIST_SCANNERS.map((s) => ({ id: s.id, name: s.name, category: s.group, maturity: "standard", definition: s.definition })),
  ], []);
  const entries = useMemo(() => [...scanners, ...catalogue], [scanners, catalogue]);
  const [patternsError, setPatternsError] = useState("");
  const [scanOptions, setScanOptions] = useState<ScanOptions | null>(null);
  const [modal, setModal] = useState<{ pattern: string; initial: ScanFilters; edit: boolean } | null>(null);
  const [multi, setMulti] = useState<{ initial: string[]; edit: boolean } | null>(null);
  // typing a letter anywhere on the page (no input focused) opens the search with that letter already typed, as TradingView does
  const searchOpen = search.open;
  useEffect(() => {
    if (searchOpen || modal || multi) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isPlainKey(e) || !/^[a-zA-Z]$/.test(e.key) || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      openSearch(null, e.key);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchOpen, modal, multi]);
  useEffect(() => {
    let alive = true;
    fetchCatalogue()
      .then((c) => alive && setCatalogue(Object.values(c)))
      .catch((e: Error) => alive && setPatternsError(e.message));
    fetchScanOptions().then((o) => alive && setScanOptions(o)).catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const openPattern = useCallback((id: string) => {
    setSearch({ open: false, origin: null });
    // a filter saved as the default for this scanner opens pre-filled
    const def = loadSaved().find((s) => s.isDefault && s.pattern === id);
    setModal({ pattern: id, initial: def ? withDefaults(def.filters) : emptyFilters(), edit: false });
  }, []);
  const applyFilters = (f: ScanFilters) => {
    if (!modal) return;
    const next: View = { kind: "patternScan", pattern: modal.pattern, filters: f };
    if (modal.edit) setStack((st) => [...st.slice(0, -1), next]); // editing the filters replaces the page, it does not stack another
    else push(next);
    window.scrollTo({ top: 0 });
    setModal(null);
  };
  // the header search bar is hidden on the home view (the hero already has the big box)
  useEffect(() => {
    document.documentElement.dataset.view = view.kind;
  }, [view.kind]);

  // "Create Screener" (header button): the screener's filter popup, from any page
  useEffect(() => {
    const start = () => openPattern(SCREENER_ID);
    window.addEventListener(OPEN_SCREENER_EVENT, start);
    return () => window.removeEventListener(OPEN_SCREENER_EVENT, start);
  }, [openPattern]);

  // The top menu: every scanner and analytics page is reached through one navigation event
  const openList = useCallback((id: string) => {
    const def = loadSaved().find((s) => s.isDefault && s.pattern === id);
    const next: View = { kind: "patternScan", pattern: id, filters: def ? withDefaults(def.filters) : emptyFilters() };
    setSearch({ open: false, origin: null });
    setStack((st) => (st[st.length - 1].kind === "home" ? [...st, next] : [...st, next]));
    window.scrollTo({ top: 0 });
  }, []);
  useEffect(() => {
    const go = (e: Event) => {
      const t = (e as CustomEvent<NavTarget>).detail;
      if (!t) return;
      setModal(null);
      setMulti(null);
      // moving between the Sector Analytics toggles replaces the page instead of stacking another one on Back
      const toFamily = t.type === "analytics" || (t.type === "feed" && t.name === "sector-indices") || (t.type === "scanner" && (t.id === "top-gainers" || t.id === "top-losers"));
      if (toFamily) setStack((st) => (st.length > 1 && isAnalyticsFamily(st[st.length - 1] as { kind: string; name?: string; pattern?: string }) ? st.slice(0, -1) : st));
      // moving between the four Gaps toggles replaces the page too
      const toGap = t.type === "scanner" && isGapId(t.id);
      if (toGap) setStack((st) => { const top = st[st.length - 1] as { kind: string; pattern?: string }; return st.length > 1 && top.kind === "patternScan" && top.pattern != null && isGapId(top.pattern) ? st.slice(0, -1) : st; });
      if (t.type === "scanner") {
        if (isListScanner(t.id)) openList(t.id);
        else openPattern(t.id);
      } else if (t.type === "multi") setMulti({ initial: [], edit: false });
      else if (t.type === "analytics") push({ kind: "analytics", tab: t.tab });
      else if (t.type === "sector") push({ kind: "sector", name: t.name });
      else if (t.type === "watchlist") push({ kind: "watchlist" });
      else if (t.type === "feed") push({ kind: "feed", name: t.name, deal: t.kind });
      else if (t.type === "journal") push({ kind: "journal" });
      else if (t.type === "home") {
        setStack([{ kind: "home" }]);
        if (t.scroll === "patterns") setTimeout(() => document.getElementById("navrist-patterns")?.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
        else window.scrollTo({ top: 0 });
      }
    };
    window.addEventListener(OPEN_NAV_EVENT, go);
    return () => window.removeEventListener(OPEN_NAV_EVENT, go);
  }, [openList, openPattern, push]);
  const applyMulti = (ids: string[]) => {
    const next: View = { kind: "patternScan", pattern: MULTI_ID, filters: { ...emptyFilters(), scans: { values: ids } } };
    if (multi?.edit) setStack((st) => [...st.slice(0, -1), next]);
    else push(next);
    window.scrollTo({ top: 0 });
    setMulti(null);
  };

  const page =
    view.kind === "stock" ? <StockView key={view.stock.symbol} stock={view.stock} onBack={pop} onOpenStock={openStock} scan={view.scan} />
    : view.kind === "sector" ? <SectorPage name={view.name} onBack={pop} onSelect={openStock} />
    : view.kind === "screen" ? <ScreenPage id={view.id} onBack={pop} onSelect={openStock} />
    : view.kind === "watchlist" ? (
      <WatchlistPage
        onBack={pop}
        onOpenStock={openStock}
        onScan={(symbols) => push({ kind: "patternScan", pattern: SCREENER_ID, filters: { ...emptyFilters(), symbols: { values: symbols } } })}
      />
    )
    : view.kind === "feed" ? <FeedPage key={`${view.name}-${view.deal ?? ""}`} name={view.name} kind={view.deal} onBack={pop} onOpenStock={openStock} />
    : view.kind === "journal" ? <JournalPage onBack={pop} onOpenStock={openStock} />
    : view.kind === "analytics" ? <MarketAnalytics key="analytics" tab={view.tab} onTab={(tab) => setStack((st) => [...st.slice(0, -1), { kind: "analytics", tab }])} onBack={pop} />
    : view.kind === "patternScan" && entries.find((c) => c.id === view.pattern) ? (
      <PatternScanPage
        key={view.pattern}
        pattern={entries.find((c) => c.id === view.pattern) as CatalogueEntry}
        filters={view.filters}
        options={scanOptions}
        onBack={pop}
        onEdit={() => (view.pattern === MULTI_ID ? setMulti({ initial: view.filters.scans.values, edit: true }) : setModal({ pattern: view.pattern, initial: view.filters, edit: true }))}
        onOpenStock={openStock}
      />
    )
    : (
      <>
        <Hero patterns={catalogue} patternsError={patternsError} onPattern={openPattern} />
      </>
    );
  return (
    <>
      {page}
      <AlertHost />
      {search.open && (
        <SearchOverlay
          sectors={sectors}
          patterns={catalogue}
          onSelectPattern={openPattern}
          origin={search.origin}
          initialQuery={search.initial}
          onClose={() => setSearch({ open: false, origin: null })}
          onSelectStock={(h) => {
            setSearch({ open: false, origin: null });
            openStock(h);
          }}
          onSelectSector={(name) => {
            setSearch({ open: false, origin: null });
            push({ kind: "sector", name });
          }}
        />
      )}
      {multi && <MultiScanModal catalogue={catalogue} initial={multi.initial} onApply={applyMulti} onClose={() => setMulti(null)} />}
      {modal && entries.find((c) => c.id === modal.pattern) && (
        <PatternFilterModal
          key={`${modal.pattern}-${modal.edit}`}
          pattern={entries.find((c) => c.id === modal.pattern) as CatalogueEntry}
          options={scanOptions}
          catalogue={catalogue}
          initial={modal.initial}
          onApply={applyFilters}
          onClose={() => setModal(null)}
        />
      )}
    </>
  );
}
