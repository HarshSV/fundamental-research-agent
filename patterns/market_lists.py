"""Market-wide list scanners (top gainers, volume, gaps, inside bars, tight setups, momentum, RS high before price high ...).

Each scanner reads only what the market scan already stores per stock (patterns/scan.py: the last ~160 daily candles
[time, open, high, low, close, volume], ~520 closes, moving averages, RS rating, distance from highs), so a search is instant and
needs no new data. `evaluate(kind, row)` returns {"value": number, "text": str, "note": str} for a stock that matches, or None.

Nothing is guessed: a measure that cannot be computed (too few bars, no volume, no benchmark) gives None and the stock simply
does not match; it is never treated as zero. These are open, documented definitions (shown in the app), not any vendor's formula."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

IST = 19800
DAY = 86400

GAP_MIN = 0.02            # gap filling: a gap is an open at least 2% away from the previous close
GAP_UPDOWN = 0.01         # Gap Up / Gap Down (as Chartink's scan): an open at least 1% above or below the previous close
GAP_LOOKBACK = 15         # gap-filling looks for a gap in the last 15 sessions
VOLUME_SURGE = 2.0        # volume gainers (NSE's way): latest volume at least 2x the average of the 5 sessions before it (NSE's 1-week average)
WEEK_SESSIONS, TWO_WEEK_SESSIONS = 5, 10      # NSE compares with the 1-week and the 2-week average volume
TIGHT_DAYS, TIGHT_RANGE = 5, 0.025          # tight setup (daily): last 5 closes within 2.5% of each other
TIGHT_WEEKS, TIGHT_WEEK_STEP = 3, 0.015     # tight setup (weekly): 3 finished weekly closes, each within 1.5% of the week before (O'Neil / IBD)
RS_LINE_BARS = 252        # RS line at a 52-week high
WEEKLY_SCANNERS = {"inside-bar-weekly", "inside-bar-weekly-filtered", "tight-setup-weekly"}      # their charts draw one candle per week


def _num(v) -> bool:
    return isinstance(v, (int, float)) and v == v


def _clean_bars(candles: list) -> list:
    """Only bars that can be real: numbers throughout, prices above zero, high at or above low, open and close inside the high-low range
    (a little slack for rounding), one bar per date, oldest first. A bar that fails is dropped, not repaired."""
    out, seen = [], set()
    for c in sorted((c for c in candles if len(c) >= 6 and all(_num(x) for x in c[:6])), key=lambda c: c[0]):
        t, o, h, l, cl, v = c[:6]
        if min(o, h, l, cl) <= 0 or h < l or v < 0 or t in seen:
            continue
        tol = h * 1e-6 + 0.005
        if not (l - tol <= o <= h + tol and l - tol <= cl <= h + tol):
            continue
        seen.add(t)
        out.append(c)
    return out


def _bars(r: dict) -> list:
    """The row's valid daily bars. Kept on the row object: every scanner and measure asks for them (several times per stock, for about
    3,000 stocks, on every search), and rows are shared between refreshes, so this is worked out once per stock and not per search."""
    b = r.get("_bars")
    if b is None:
        b = r["_bars"] = _clean_bars(r.get("candles") or [])
    return b


def _pct(a: float, b: float):
    return (a / b - 1.0) * 100.0 if b else None


def _week_groups(bars: list) -> list:
    """Daily bars grouped into IST weeks (Monday to Sunday), oldest first. The last group may be an unfinished week."""
    out, key = [], None
    for b in bars:
        k = ((b[0] + IST) // DAY + 3) // 7
        if k != key:
            out.append([b])
            key = k
        else:
            out[-1].append(b)
    return out


def _weeks(bars: list) -> list:
    """Daily bars folded into IST weeks: [open, high, low, close] per week, oldest first (the last week may be incomplete)."""
    return [[g[0][1], max(b[2] for b in g), min(b[3] for b in g), g[-1][4]] for g in _week_groups(bars)]


def sma_points(times: list, values: list, n: int, only_times: set | None = None) -> list:
    """[[time, simple moving average of the last n values]] wherever n values exist, oldest first; only for `only_times` when given."""
    out, run = [], 0.0
    for i, v in enumerate(values):
        run += v
        if i >= n:
            run -= values[i - n]
        if i >= n - 1 and (only_times is None or times[i] in only_times):
            out.append([times[i], round(run / n, 2)])
    return out


def chart_lines(row: dict, candles: list, weekly: bool) -> dict:
    """The lines drawn on a setup chart, as on MarketSmith: daily 50-day and 200-day averages, weekly 10-week and 40-week averages, and the
    volume's own average (50 days / 10 weeks). Each average is worked out over all the stored history, then cut to the bars shown, so the line
    is real from the first bar. A line the history cannot support is left out (never drawn from too few bars)."""
    vis = {c[0] for c in candles}
    if weekly:
        full = row.get("wcandles") or candles
        t, cl, vol = [c[0] for c in full], [c[4] for c in full], [c[5] for c in full]
        fast, slow, vn = (10, "10-week"), (40, "40-week"), (10, "10-week average volume")
    else:
        cs = [c for c in (row.get("closes") or []) if len(c) == 2 and _num(c[1])]
        t, cl = [c[0] for c in cs], [c[1] for c in cs]
        vol = None
        fast, slow, vn = (50, "50-day"), (200, "200-day"), (50, "50-day average volume")
    out: dict = {}
    for key, (n, label) in (("fast", fast), ("slow", slow)):
        pts = sma_points(t, cl, n, vis) if len(cl) >= n else []
        if pts:
            out[key] = {"label": label, "pts": pts}
    vt, vv = (t, vol) if weekly else ([c[0] for c in candles], [c[5] for c in candles])
    vp = sma_points(vt, vv, vn[0], vis) if len(vv) >= vn[0] and all(_num(x) for x in vv) else []
    if vp:
        out["vol"] = {"label": vn[1], "pts": vp}
    return out


def weekly_candles(bars: list) -> list:
    """Daily candles folded into one candle per week: [time of the week's first session, open, high, low, close, volume]. The last candle
    is the current week so far."""
    return [[g[0][0], g[0][1], max(b[2] for b in g), min(b[3] for b in g), g[-1][4], sum(b[5] for b in g)] for g in _week_groups(bars)]


def _week_key(t: float) -> int:
    return int(((t + IST) // DAY + 3) // 7)


def _weekday(t: float) -> int:
    """0 = Monday ... 6 = Sunday, in IST."""
    return int(((t + IST) // DAY + 3) % 7)


def _finished_weeks(bars: list, now: float | None = None) -> list:
    """The daily bars with an unfinished trailing week removed. A weekly setup is judged on completed weeks: on a Tuesday the "current week" is
    one session, and a one-day range is almost always inside last week's range (which made hundreds of stocks look like weekly inside bars).
    The last week counts as finished when the last bar is a Friday, when a later week has begun, or when it is the weekend."""
    if not bars:
        return bars
    import time as _time
    now = _time.time() if now is None else now
    last_t = bars[-1][0]
    last_key = _week_key(last_t)
    if last_key < _week_key(now) or _weekday(now) >= 5 or _weekday(last_t) == 4:
        return bars
    return [b for b in bars if _week_key(b[0]) != last_key]


def _week_traded(bars: list) -> bool:
    """True when the latest (IST) week has at least one session with volume. Unknown volume counts as not traded."""
    if not bars:
        return False
    key = ((bars[-1][0] + IST) // DAY + 3) // 7
    return any(isinstance(b[5], (int, float)) and b[5] > 0 for b in bars if ((b[0] + IST) // DAY + 3) // 7 == key)


def _change_1d(r):
    b = _bars(r)
    return _pct(b[-1][4], b[-2][4]) if len(b) >= 2 else None


def _gainers(r, sign):
    ch = _change_1d(r)
    if ch is None or ch * sign <= 0:
        return None
    return {"value": ch, "text": f"{ch:+.2f}%", "note": "change in the latest session"}


def _volume_ratio(r):
    b = _bars(r)
    if len(b) < 22:
        return None
    base = [x[5] for x in b[-21:-1]]
    avg = sum(base) / len(base)
    return (b[-1][5] / avg, avg) if avg > 0 and b[-1][5] >= 0 else None


def _volume_times(r):
    """How many times the latest session's volume is of the average daily volume of the 5 sessions before it (1 week) and of the 10 before it
    (2 weeks): the two columns NSE's Volume Gainers page shows ("change, no. of times"). None for a measure that cannot be worked out (too few
    sessions, an unknown volume, an average of zero), never zero."""
    b = _bars(r)
    if len(b) < TWO_WEEK_SESSIONS + 1 or not _num(b[-1][5]) or b[-1][5] < 0:
        return None
    out = []
    for n in (WEEK_SESSIONS, TWO_WEEK_SESSIONS):
        base = [x[5] for x in b[-n - 1:-1]]
        avg = sum(base) / len(base)
        out.append((b[-1][5] / avg, avg) if avg > 0 else None)
    return out


def _volume_gainers(r):
    """NSE's Volume Gainers: the latest session's volume at least 2x the average of the 5 sessions before it (the 1-week measure NSE ranks by).
    The 2-week measure (10 sessions) is reported beside it."""
    if r.get("exchange") not in (None, "NSE"):      # NSE-listed stocks only, as on NSE's own page (many BSE-only stocks trade a few shares a day, so their ratios are meaningless)
        return None
    vt = _volume_times(r)
    if not vt or not vt[0] or vt[0][0] < VOLUME_SURGE:
        return None
    ch = _change_1d(r)
    two = f"; {vt[1][0]:.1f}x the 2-week average" if vt[1] else ""
    return {"value": vt[0][0], "text": f"{vt[0][0]:.1f}x 1-week volume", "note": f"latest volume vs the average of the 5 sessions before it (NSE's 1-week measure){two}"
            + (f"; price {ch:+.2f}%" if ch is not None else "")}


def _high_volume(r):
    """As NSE's Most Active Equities sorted by value: the value traded in the latest session (volume x the session's price, in crores), for
    NSE-listed stocks. NSE adds up each trade at its own price; the stored candle only holds the close, so volume x close is used (within about 1%
    of NSE's figure on a quiet day). The shares traded (in lakhs) are shown beside it."""
    if r.get("exchange") not in (None, "NSE"):
        return None
    b = _bars(r)
    if not b or b[-1][5] <= 0:
        return None
    val = b[-1][4] * b[-1][5] / 1e7
    return {"value": val, "text": f"₹{val:,.1f} Cr traded", "note": f"latest session's value traded (volume x price); {b[-1][5] / 1e5:,.2f} lakh shares"}


def _gap_marks(b, i, prev_close, open_):
    """What the chart shows for a gap formed on bar i: the previous bar and the gap bar shaded, and the two edges of the gap (the previous close and
    the gap bar's open) drawn from the gap bar on."""
    lo, hi = min(prev_close, open_), max(prev_close, open_)
    return {"mark": [{"t": b[i - 1][0], "label": ""}, {"t": b[i][0], "label": ""}],
            "levels": [{"label": "Gap high", "price": hi, "t0": b[i - 1][0], "t1": None}, {"label": "Gap low", "price": lo, "t0": b[i - 1][0], "t1": None}]}


def _gap(r, sign):
    """Gap Up (sign 1) / Gap Down (sign -1), as Chartink's scan: the latest session opened at least 1% above (up) or at least 1% below (down) the
    previous session's close. The latest stored daily candle is used, so it is as fresh as the scan's last refresh of that stock (during the
    session a refreshed stock shows today's open, one not yet refreshed shows the last finished session). `value` is the size of the gap."""
    b = _bars(r)
    if len(b) < 2:
        return None
    g = _pct(b[-1][1], b[-2][4])
    if g is None or g * sign < GAP_UPDOWN * 100 or not _prev_session_ok(b[-2][0], b[-1][0]) or not (b[-1][5] > 0 and b[-2][5] > 0):
        return None                                    # a bar with no traded volume is a filled-in day (its price is an older close), not a session
    filled = b[-1][3] <= b[-2][4] if sign > 0 else b[-1][2] >= b[-2][4]
    return {"value": abs(g), "text": f"Gap {g:+.2f}%", "note": ("opened above" if sign > 0 else "opened below") + " the previous close" + ("; gap already filled in the session" if filled else ""),
            **_gap_marks(b, len(b) - 1, b[-2][4], b[-1][1])}


def _gap_filling(r, min_gap: float = GAP_MIN * 100, lookback: int = GAP_LOOKBACK - 1, sign: int = 1):
    """A gap of at least `min_gap` % within the `lookback` sessions before today (14 = what the scanner has always used, though its menu says
    15) that price has since come back into, without closing it completely. sign 1: a gap up (price has fallen back down into it); sign -1: a
    gap down (price has bounced back up into it). The gap is the space between the previous close and the gap day's open. The most recent
    qualifying gap is the one judged."""
    b = _bars(r)
    n = len(b)
    if lookback < 1 or n < lookback + 3:
        return None
    last = b[-1]
    for i in range(n - 2, n - 2 - lookback, -1):
        g = _pct(b[i][1], b[i - 1][4])
        if g is None or g * sign < min_gap or not _prev_session_ok(b[i - 1][0], b[i][0]) or not (b[i][5] > 0 and b[i - 1][5] > 0):
            continue
        prev_close, open_ = b[i - 1][4], b[i][1]
        if sign > 0:
            floor, top = prev_close, open_                 # the gap zone of a gap up: previous close .. gap-day open
            low_since = min(x[3] for x in b[i + 1:])
            if low_since <= floor:
                return None                                # fully closed: not "filling" any more
            if low_since < top and last[4] > floor:
                filled = (top - max(low_since, floor)) / (top - floor) * 100.0
                filled = min(filled, 99.0)                     # a gap not fully closed never reads "100%"
                return {"value": filled, "text": f"{filled:.0f}% of gap filled", "note": f"gap of {g:+.1f}% on session {n - i} sessions ago", **_gap_marks(b, i, prev_close, open_)}
            return None
        floor, top = open_, prev_close                     # the gap zone of a gap down: gap-day open .. previous close
        high_since = max(x[2] for x in b[i + 1:])
        if high_since >= top:
            return None                                    # fully closed
        if high_since > floor and last[4] < top:
            filled = min((min(high_since, top) - floor) / (top - floor) * 100.0, 99.0)
            return {"value": filled, "text": f"{filled:.0f}% of gap filled", "note": f"gap of {g:+.1f}% on session {n - i} sessions ago", **_gap_marks(b, i, prev_close, open_)}
        return None
    return None


def _inside_bar(r, weekly=False, filtered=False):
    if weekly:
        bars = _finished_weeks(_bars(r))
        groups = _week_groups(bars)
        w = _weeks(bars)
        if len(w) < 2:
            return None
        (_, ph, pl, _), (_, h, l, _) = w[-2], w[-1]
        mark = [{"t": groups[-2][0][0], "label": "Mother"}, {"t": groups[-1][0][0], "label": "Inside"}]
        if not _week_traded(bars):         # nothing traded that week (an illiquid stock's flat, filled-in bars): not an inside bar
            return None
    else:
        b = _bars(r)
        if len(b) < 2:
            return None
        ph, pl, h, l = b[-2][2], b[-2][3], b[-1][2], b[-1][3]
        mark = [{"t": b[-2][0], "label": "Mother"}, {"t": b[-1][0], "label": "Inside"}]
        if not (b[-1][5] > 0):             # nothing traded in the latest session (an illiquid stock's flat, filled-in bar): not an inside bar
            return None
    if not (h <= ph and l >= pl) or ph <= pl or h <= l:       # h <= l: a bar with no range at all is not "inside" anything
        return None
    ratio = (h - l) / (ph - pl) * 100.0
    if filtered:                     # the "filtered" variant: only a clearly narrower bar, in an uptrend
        sma50, price = (r.get("sma") or {}).get("50"), r.get("price")
        if ratio > 60 or not _num(sma50) or not _num(price) or price <= sma50:
            return None
    return {"value": ratio, "text": f"Range {ratio:.0f}% of prior", "note": ("the last finished week" if weekly else "the latest session") + " traded inside the prior " + ("week" if weekly else "session") + "'s high and low", "mark": mark,
            "levels": [{"label": "Mother high", "price": ph, "t0": mark[0]["t"], "t1": None}, {"label": "Mother low", "price": pl, "t0": mark[0]["t"], "t1": None}]}


def _tight_setup(r, weekly=False):
    sma50 = (r.get("sma") or {}).get("50")
    price = r.get("price")
    if not _num(sma50) or not _num(price) or price <= sma50:
        return None                                   # only consolidations above the 50-day average
    if weekly:
        # "Three weeks tight" (O'Neil / IBD): three finished weekly closes, each within 1.5% of the week before it
        groups = _week_groups(_finished_weeks(_bars(r)))
        w = _weeks([b for g in groups for b in g])
        closes = [x[3] for x in w[-TIGHT_WEEKS:]]
        if len(w) < TIGHT_WEEKS or any(c <= 0 for c in closes):
            return None
        step = max(abs(b / a - 1.0) for a, b in zip(closes, closes[1:]))
        if step > TIGHT_WEEK_STEP:
            return None
        last3 = groups[-TIGHT_WEEKS:]
        return {"mark": [{"t": g[0][0], "label": ""} for g in last3], "levels": [{"label": "Tight high", "price": max(closes), "t0": last3[0][0][0], "t1": None}, {"label": "Tight low", "price": min(closes), "t0": last3[0][0][0], "t1": None}], "value": step * 100.0, "text": f"{step * 100:.1f}% week to week", "note": f"last {TIGHT_WEEKS} finished weekly closes, each within {TIGHT_WEEK_STEP * 100:.1f}% of the week before, price above the 50-day average"}
    else:
        closes = [x[4] for x in _bars(r)[-TIGHT_DAYS:]]
        limit, label = TIGHT_RANGE, f"last {TIGHT_DAYS} closes"
        if len(closes) < TIGHT_DAYS:
            return None
    rng = (max(closes) - min(closes)) / (sum(closes) / len(closes))
    if rng > limit:
        return None
    return {"value": rng * 100.0, "text": f"{rng * 100:.1f}% range", "note": f"{label} within {limit * 100:.1f}%, price above the 50-day average",
            "mark": [{"t": x[0], "label": ""} for x in _bars(r)[-TIGHT_DAYS:]],
            "levels": [{"label": "Tight high", "price": max(closes), "t0": _bars(r)[-TIGHT_DAYS][0], "t1": None}, {"label": "Tight low", "price": min(closes), "t0": _bars(r)[-TIGHT_DAYS][0], "t1": None}]}


def _momentum(r):
    """Momentum, as Chartink's "Momentum Stocks" scan: price 30 or more; price above its 50-day and 200-day exponential averages with the 50 over
    the 200; price at least 2x its 52-week low; within 25% of its 52-week high; market cap Rs 1,000 to 20,000 Cr; and the latest session's volume at
    least 1.3x the average volume of the last 50 sessions (that average includes the latest session, as Chartink's SMA does). Anything that
    cannot be worked out (no market cap, too few sessions, no volume) means no match, never a zero."""
    ema, price = r.get("ema") or {}, r.get("price")
    above_low, off_high, mc = r.get("pct_from_52w_low"), r.get("pct_from_52w_high"), r.get("market_cap_cr")
    b = _bars(r)
    if len(b) < 50 or not all(_num(x) for x in (ema.get("50"), ema.get("200"), price, above_low, off_high, mc)):
        return None
    vols = [x[5] for x in b[-50:]]
    avg_vol = sum(vols) / 50
    if avg_vol <= 0 or not (b[-1][5] >= 1.3 * avg_vol):
        return None
    if not (price >= 30 and price > ema["50"] and price > ema["200"] and ema["50"] > ema["200"] and above_low >= 100 and off_high <= 25 and 1000 <= mc <= 20000):
        return None
    mult = 1.0 + above_low / 100.0
    return {"value": mult, "text": f"{mult:.1f}x the 52-week low", "note": f"{off_high:.0f}% below the 52-week high, volume {b[-1][5] / avg_vol:.1f}x its 50-day average, market cap Rs {mc:,.0f} Cr"}


def _shorting(r):
    sma, rs = r.get("sma") or {}, r.get("rs")
    price, low = r.get("price"), r.get("pct_from_52w_low")
    if not all(_num(x) for x in (sma.get("50"), sma.get("200"), rs, price, low)):
        return None
    if not (price < sma["50"] < sma["200"] and rs <= 30 and low <= 15):
        return None
    return {"value": rs, "text": f"RS {rs}", "note": f"below 50 and 200-day averages, only {low:.0f}% above the 52-week low"}


_bench_days: dict = {}


def _benchmark_by_day(bench):
    key = (len(bench), bench[-1][0]) if bench else None
    if key not in _bench_days:
        _bench_days.clear()
        _bench_days[key] = {(t + IST) // DAY: c for t, c in bench}
    return _bench_days[key]


def rs_high_before_price_high(r, bench):
    """The stock's relative-strength line (close / Nifty 500) is at a 52-week high while the price is still short of its own."""
    cl = r.get("closes") or []
    if not bench or len(cl) < RS_LINE_BARS + 5:
        return None
    bd = _benchmark_by_day(bench)
    line = [c / bd[(t + IST) // DAY] for t, c in cl if c and bd.get((t + IST) // DAY)]
    if len(line) < RS_LINE_BARS:
        return None
    window = line[-RS_LINE_BARS:]
    off = r.get("pct_from_52w_high")
    if not _num(off) or off < 2 or line[-1] < max(window) * 0.999:
        return None
    return {"value": off, "text": f"{off:.1f}% below high", "note": "relative strength line at a 52-week high while the price is below its 52-week high"}


def _rsi(values: list, n: int = 14):
    """Wilder's RSI of the last value in `values` (None when there are not n + 1 values)."""
    if len(values) < n + 1:
        return None
    gains = losses = 0.0
    for i in range(1, n + 1):
        d = values[i] - values[i - 1]
        gains, losses = gains + max(d, 0.0), losses + max(-d, 0.0)
    ag, al = gains / n, losses / n
    for i in range(n + 1, len(values)):
        d = values[i] - values[i - 1]
        ag, al = (ag * (n - 1) + max(d, 0.0)) / n, (al * (n - 1) + max(-d, 0.0)) / n
    return 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)


def _supertrend_up(bars: list, period: int = 1, mult: float = 1.8):
    """True when the latest close is above the Supertrend line (an up-trend), False below it, None with too few bars. Bars are [t, o, h, l, c, v].
    Chartink's Supertrend(1, 1.8): the band is half the bar's high plus low, give or take 1.8 average true ranges over 1 bar (the true range itself)."""
    if len(bars) < period + 2:
        return None
    tr = [bars[0][2] - bars[0][3]] + [max(bars[i][2] - bars[i][3], abs(bars[i][2] - bars[i - 1][4]), abs(bars[i][3] - bars[i - 1][4])) for i in range(1, len(bars))]
    atr = [None] * len(bars)
    for i in range(period - 1, len(bars)):
        atr[i] = sum(tr[i - period + 1:i + 1]) / period
    fu = fl = st = None
    for i in range(period - 1, len(bars)):
        hl2 = (bars[i][2] + bars[i][3]) / 2.0
        bu, bl = hl2 + mult * atr[i], hl2 - mult * atr[i]
        if fu is None:
            fu, fl, st = bu, bl, bl if bars[i][4] >= bl else bu
            continue
        pc = bars[i - 1][4]
        fu_new = bu if (bu < fu or pc > fu) else fu
        fl_new = bl if (bl > fl or pc < fl) else fl
        if st == fu:
            st = fu_new if bars[i][4] <= fu_new else fl_new
        else:
            st = fl_new if bars[i][4] >= fl_new else fu_new
        fu, fl = fu_new, fl_new
    return bars[-1][4] > st


def _high_low_rs(r, bench=None):
    """High Low RS, as Chartink's "High Low RS Scan", with our own rules where Chartink's scan is unclear:
    price above its 50-day and 200-day exponential averages, the 50 over the 200 (our trend rule; Chartink's Supertrend(1, 1.8) has settings
    that cannot be read with certainty); daily RSI(14) above 60; market cap above Rs 2,000 Cr; weekly and monthly RSI(14) both above 50 (worked
    out from the stored closes, the current week and month counting as they stand); and the stock ahead of the Nifty 500 over Chartink's stretch:
    (close 104 sessions ago / close 161 sessions ago) divided by the same ratio for the index is above 1 (Chartink's own clause says "above 0",
    which any price passes). Anything that cannot be worked out means no match, never a zero."""
    ema, price, mc = r.get("ema") or {}, r.get("price"), r.get("market_cap_cr")
    cl = [(t, c) for t, c in (r.get("closes") or []) if _num(c) and c > 0]
    if not all(_num(x) for x in (ema.get("50"), ema.get("200"), price, mc)) or len(cl) < 162 or not bench:
        return None
    if not (mc > 2000 and price > ema["50"] > ema["200"]):
        return None
    d_rsi = _rsi([c for _, c in cl])
    if d_rsi is None or d_rsi <= 60:
        return None
    bd = _benchmark_by_day(bench)
    (t1, s1), (t2, s2) = cl[-1 - 104], cl[-1 - 161]
    b1, b2 = bd.get((t1 + IST) // DAY), bd.get((t2 + IST) // DAY)
    if not b1 or not b2 or (s1 / s2) / (b1 / b2) <= 1.0:
        return None
    weeks: dict = {}
    months: dict = {}
    for t, c in cl:
        weeks[_week_key(t)] = c
        dt = datetime.fromtimestamp(t + IST, timezone.utc)
        months[(dt.year, dt.month)] = c
    w_rsi, m_rsi = _rsi(list(weeks.values())), _rsi(list(months.values()))
    if w_rsi is None or m_rsi is None or w_rsi <= 50 or m_rsi <= 50:
        return None
    return {"value": d_rsi, "text": f"RSI {d_rsi:.0f}", "note": f"daily RSI {d_rsi:.0f}, weekly {w_rsi:.0f}, monthly {m_rsi:.0f}; above the 50 and 200-day averages; ahead of the Nifty 500; market cap Rs {mc:,.0f} Cr"}


# ------------------------------------------------------------------ derived per-stock measures used as screener filters
RANGE_DAYS = 20


def _sma_series(closes: list, n: int):
    """Simple moving average of `closes` ending at every index >= n-1 (list aligned to the END of closes)."""
    if len(closes) < n:
        return []
    out, run = [], sum(closes[:n])
    out.append(run / n)
    for i in range(n, len(closes)):
        run += closes[i] - closes[i - n]
        out.append(run / n)
    return out


def ma200_turnaround(r: dict):
    """True when the 200-day average was falling over the 60 sessions before last week and has been rising since, with the price above it.
    None when there are too few closes to say (never False for 'unknown')."""
    cl = [c for _, c in (r.get("closes") or []) if _num(c)]
    if len(cl) < 200 + 70:
        return None
    s = _sma_series(cl, 200)
    if len(s) < 66:
        return None
    return bool(s[-1] > s[-6] and s[-6] < s[-66] and cl[-1] > s[-1])


def _fvg(bars: list, lookback: int, min_pct: float) -> bool:
    """An unfilled bullish fair value gap in the last `lookback` bars: a bar whose low is at least `min_pct`% above the high of the bar two
    before it, with no later bar having traded back down to that earlier high. bars are [open, high, low, close]."""
    n = len(bars)
    for i in range(max(2, n - lookback), n):
        top_of_first, low_of_third = bars[i - 2][1], bars[i][2]
        if low_of_third > top_of_first * (1 + min_pct / 100.0) and all(b[2] > top_of_first for b in bars[i + 1:]):
            return True
    return False


def annotate(rows: dict) -> None:
    """Adds the measures the screener's extra filters read to every stock row (idempotent, cheap): rvol (latest volume over the
    average of the 20 sessions before it), gap_pct (open vs previous close), range_20d (high-low range of the last 20 sessions,
    % of the low), vs_ema10 (% the price is above its 10-day EMA), rs_1m / rs_3m (1-99 percentile of the 1 / 3-month return among
    the scanned stocks) and ma200_turn. A measure that cannot be computed is None and never matches a filter."""
    import bisect
    for key, src in (("rs_1m", "ret_1m"), ("rs_3m", "ret_3m")):
        vals = sorted(r[src] for r in rows.values() if _num(r.get(src)))
        n = len(vals)
        for r in rows.values():
            v = r.get(src)
            r[key] = None if not _num(v) or n < 2 else int(round(1 + 98 * bisect.bisect_left(vals, v) / (n - 1)))
    for r in rows.values():
        if r.get("_ann"):                    # this row object was annotated already (rows are shared between refreshes): skip the heavy part
            continue
        r["_ann"] = True
        b = _bars(r)
        vr = _volume_ratio(r)
        r["rvol"] = round(vr[0], 2) if vr else None
        r["gap_pct"] = _pct(b[-1][1], b[-2][4]) if len(b) >= 2 else None
        w = b[-RANGE_DAYS:]
        low = min((x[3] for x in w), default=None)
        r["range_20d"] = ((max(x[2] for x in w) / low - 1.0) * 100.0 if len(w) >= RANGE_DAYS and low else None)
        e10 = (r.get("ema") or {}).get("10")
        r["vs_ema10"] = _pct(r["price"], e10) if _num(r.get("price")) and _num(e10) else None
        r["ma200_turn"] = ma200_turnaround(r)
        vols = [x[5] for x in b[-20:]]
        r["traded_value_cr"] = (b[-1][4] * b[-1][5] / 1e7) if b and b[-1][5] > 0 else None     # latest close x latest session volume; None when nothing traded
        r["turnover_20d_cr"] = (r["price"] * (sum(vols) / 20) / 1e7) if len(vols) == 20 and _num(r.get("price")) else None
        r["fvg_d"] = _fvg([[x[1], x[2], x[3], x[4]] for x in b], 10, 2.0) if len(b) >= 12 else None
        w = _weeks(b)
        r["fvg_w"] = _fvg(w, 6, 3.0) if len(w) >= 8 else None
    annotate_exchange(rows)
    annotate_quarterly(rows)


# ------------------------------------------------------------------ exchange-derived measures (patterns/exchange_data.py)
RESULT_SESSIONS_AFTER = 5


def _quarter_ends(results: dict) -> tuple[str | None, str | None]:
    """The two newest quarter-ends that at least 200 companies have filed results for (latest, previous)."""
    from collections import Counter
    c = Counter(q for per in results.values() for q in per)
    ends = sorted((q for q, n in c.items() if n >= 200), reverse=True)
    return (ends[0] if ends else None, ends[1] if len(ends) > 1 else None)


def _reaction(r: dict, ts: str | None):
    """(gap %, best close within 5 sessions % , latest close %) against the close before the results reaction session, all relative to
    the pre-results close. Results filed after 15:30 IST react on the next session; earlier ones on that day."""
    if not ts:
        return None
    try:
        when = datetime.fromisoformat(ts)
    except ValueError:
        return None
    b = _bars(r)
    day = when.date()
    after_close = (when.hour, when.minute) >= (15, 30)
    idx = None
    for i, x in enumerate(b):
        d = datetime.fromtimestamp(x[0] + IST, timezone.utc).date()
        if d > day or (d == day and not after_close):
            idx = i
            break
    if idx is None or idx < 1:
        return None
    pre = b[idx - 1][4]
    if not pre:
        return None
    window = b[idx: idx + RESULT_SESSIONS_AFTER + 1]
    return {"gap": (b[idx][1] / pre - 1.0) * 100.0, "best": (max(x[4] for x in window) / pre - 1.0) * 100.0, "hold": (b[-1][4] / pre - 1.0) * 100.0,
            "date": str(day), "_i": idx, "_pre": pre}      # _i / _pre: where the reaction session is and the close before it (for check_earnings)


def annotate_exchange(rows: dict) -> None:
    """Adds listing date, F&O, price band, ASM, block-deal, results-due and earnings-reaction fields. A feed that has not been read yet
    leaves its fields None (never False)."""
    from . import exchange_data as ex
    listings, fno, bands, asm = ex.load("listings"), ex.load("fno"), ex.load("bands"), ex.load("asm")
    deals, cal, results = ex.load("deals"), ex.load("calendar"), ex.load("results")
    fno_set = set(fno) if fno is not None else None
    block_recent = set()
    if deals:
        cutoff = (date.today() - timedelta(days=30)).isoformat()
        block_recent = {x["symbol"] for x in deals.get("block", []) if x["date"] >= cutoff}
    soon = set()
    if cal:
        today, limit = date.today().isoformat(), (date.today() + timedelta(days=7)).isoformat()
        soon = {x["symbol"] for x in cal if "result" in (x.get("purpose") or "").lower() and today <= x["date"] <= limit}
    q_latest, q_prev = _quarter_ends(results) if results else (None, None)
    for r in rows.values():
        sym = r["symbol"]
        li = (listings or {}).get(sym)
        r["listed"] = li["listed"] if li else None
        r["fno"] = (sym in fno_set) if fno_set is not None else None
        band = ((bands or {}).get("band") or {}).get(sym)
        r["band"] = band
        r["asm"] = (asm[sym]["kind"] if sym in asm else False) if asm is not None else None
        r["asm_info"] = asm.get(sym) if asm else None
        r["block_recent"] = (sym in block_recent) if deals is not None else None
        r["results_soon"] = (sym in soon) if cal is not None else None
        mc, px, ff = r.get("market_cap_cr"), r.get("price"), r.get("free_float")
        r["float_cr"] = (mc / px * ff / 100.0) if _num(mc) and _num(px) and px > 0 and _num(ff) else None
        per = (results or {}).get(sym) or {}
        for tag, q in (("er", q_latest), ("er2", q_prev)):
            rx = _reaction(r, per.get(q)) if q else None
            r[tag] = rx
            r[tag + "_q"] = q


def _earnings_gap(tag):
    def fn(r, b):
        x = r.get(tag)
        if not x or x["gap"] < 3.0:
            return None
        return {"value": x["gap"], "text": f"Gap {x['gap']:+.1f}% on results", "note": f"opened {x['gap']:.1f}% above the pre-results close after the {r.get(tag + '_q')} quarter's results ({x['date']})"}
    return fn


def _earnings_reaction(tag):
    def fn(r, b):
        x = r.get(tag)
        if not x or x["best"] < 5.0 or x["hold"] <= 0:
            return None
        return {"value": x["best"], "text": f"+{x['best']:.1f}% after results", "note": f"closed up to {x['best']:.1f}% above the pre-results close within 5 sessions of the {r.get(tag + '_q')} results ({x['date']}); still {x['hold']:+.1f}% now"}
    return fn


def _recent_ipo(r, b):
    li = r.get("listed")
    if not li:
        return None
    days = (date.today() - date.fromisoformat(li)).days
    if days < 0 or days > 365:
        return None
    return {"value": days, "text": f"Listed {li}", "note": f"{days} days since listing"}


def _ipo_setup(r, b):
    """Listed since 2023 and showing a horizontal resistance or a tight setup."""
    li = r.get("listed")
    if not li or li < "2023-01-01":
        return None
    res = r.get("resistance")
    tight = _tight_setup(r)
    if not res and not tight:
        return None
    what = "Horizontal resistance" if res else "Tight setup"
    return {"value": (date.today() - date.fromisoformat(li)).days, "text": what, "note": f"listed {li}; " + ("price near a resistance level" if res else tight["note"])}


# ------------------------------------------------------------------ quarterly (Screener) measures
def annotate_quarterly(rows: dict) -> None:
    from screens import quarterly as qt
    data = qt.load()
    latest = qt.latest_quarter(data) if data else None
    cache = _Q.get("derived")
    for r in rows.values():
        d = qt.derive(data.get(r["symbol"]), latest, r.get("pe"), r.get("eps_growth")) if data else qt.derive(None)
        r.update(d)
    _industry_ranks(rows)


_Q: dict = {}


def _industry_ranks(rows: dict) -> None:
    """Rank of each stock's industry (equal-weighted average return over 1 week / 1 / 3 months; 1 = best)."""
    groups: dict = {}
    for r in rows.values():
        ind = r.get("industry")
        if not ind:
            continue
        cl = [c for _, c in (r.get("closes") or []) if _num(c)]
        w1 = _pct(cl[-1], cl[-6]) if len(cl) > 6 else None
        g = groups.setdefault(ind, {"w1": [], "m1": [], "m3": []})
        for k, v in (("w1", w1), ("m1", r.get("ret_1m")), ("m3", r.get("ret_3m"))):
            if _num(v):
                g[k].append(v)
    avg = {ind: {k: (sum(v) / len(v) if v else None) for k, v in g.items()} for ind, g in groups.items()}
    for k, field in (("w1", "ind_rank_1w"), ("m1", "ind_rank_1m"), ("m3", "ind_rank_3m")):
        order = sorted((i for i in avg if avg[i][k] is not None), key=lambda i: -avg[i][k])
        rank = {ind: n + 1 for n, ind in enumerate(order)}
        for r in rows.values():
            r[field] = rank.get(r.get("industry"))


# ------------------------------------------------------------------ Create Screener controls that reproduce the preset scanners
# Each check_* takes the stock row and the control's settings and answers True / False. A stock whose measure cannot be worked out
# (too few bars, no volume, no benchmark, no results date) answers False: an unknown value never passes a filter and is never zero.
# A control with no usable settings is ignored (True).
def _num_or(v, default=None):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return x if x == x else default


def check_tight(r: dict, spec: dict) -> bool:
    """The last `bars` closes (daily or weekly; the current, possibly unfinished, week counts) sit within `max_spread` % of each other:
    (highest close - lowest close) / average close x 100."""
    n, limit = _num_or((spec or {}).get("bars")), _num_or((spec or {}).get("max_spread"))
    step = _num_or((spec or {}).get("step"))          # optional: each close within `step` % of the one before it (the "three weeks tight" form)
    if n is None or n < 2 or (limit is None and step is None):
        return True
    n = int(n)
    closes = [w[3] for w in _weeks(_finished_weeks(_bars(r)))[-n:]] if (spec or {}).get("timeframe") == "weekly" else [x[4] for x in _bars(r)[-n:]]
    if len(closes) < n:
        return False
    if step is not None:
        return all(a > 0 and abs(b / a - 1.0) * 100.0 <= step for a, b in zip(closes, closes[1:]))
    mean = sum(closes) / n
    return mean > 0 and (max(closes) - min(closes)) / mean * 100.0 <= limit


def check_inside(r: dict, spec: dict) -> bool:
    """The latest bar (daily or weekly) traded inside the one before it: high at or under the prior high, low at or over the prior low, both
    bars with a real range (and, daily, the latest bar with volume). `max_ratio` also caps its range as a % of the prior bar's range."""
    if (spec or {}).get("timeframe") == "weekly":
        w = _weeks(_finished_weeks(_bars(r)))
        if len(w) < 2:
            return False
        ph, pl, h, l = w[-2][1], w[-2][2], w[-1][1], w[-1][2]
    else:
        b = _bars(r)
        if len(b) < 2 or not (b[-1][5] > 0):
            return False
        ph, pl, h, l = b[-2][2], b[-2][3], b[-1][2], b[-1][3]
    if not (h <= ph and l >= pl) or ph <= pl or h <= l:
        return False
    cap = _num_or((spec or {}).get("max_ratio"))
    return cap is None or (h - l) / (ph - pl) * 100.0 <= cap


def check_rs_near_high(r: dict, benches: dict | None, spec: dict) -> bool:
    """The stock's relative-strength line (close / benchmark close, matched by day) is within `tolerance` % of its highest value over the
    last `lookback` matched sessions."""
    spec = spec or {}
    bench = (benches or {}).get(spec.get("benchmark") or "nifty500")
    n, tol = _num_or(spec.get("lookback"), RS_LINE_BARS), _num_or(spec.get("tolerance"), 0.1)
    cl = r.get("closes") or []
    if not bench or n < 2 or len(cl) < n + 5:
        return False
    n = int(n)
    bd = _benchmark_by_day(bench)
    line = [c / bd[(t + IST) // DAY] for t, c in cl if c and bd.get((t + IST) // DAY)]
    return len(line) >= n and line[-1] >= max(line[-n:]) * (1.0 - tol / 100.0)


def check_gap_fill(r: dict, spec: dict) -> bool:
    """An opening gap of at least `min_gap` % within the last `lookback` sessions (not today's) that price has partly filled and not closed."""
    mg, lb = _num_or((spec or {}).get("min_gap")), _num_or((spec or {}).get("lookback"))
    if mg is None or lb is None:
        return True
    return _gap_filling(r, mg, int(lb)) is not None


def check_earnings(r: dict, spec: dict) -> bool:
    """The price reaction to the latest (or previous) quarter's results: the reaction session's opening gap (`gap`, %), the best close within
    `sessions` sessions after it (`best_gain`, % over the pre-results close) and, if `holds`, the latest close still above that pre-results close."""
    spec = spec or {}
    x = r.get("er2" if spec.get("quarter") == "previous" else "er")
    if not x:
        return False
    gap, best = _num_or(spec.get("gap")), _num_or(spec.get("best_gain"))
    if gap is not None and x["gap"] < gap:
        return False
    if best is not None:
        n = int(max(0, _num_or(spec.get("sessions"), RESULT_SESSIONS_AFTER)))
        window = _bars(r)[x["_i"]: x["_i"] + n + 1]
        if not window or (max(c[4] for c in window) / x["_pre"] - 1.0) * 100.0 < best:
            return False
    return not spec.get("holds") or x["hold"] > 0


# id -> (name, group, definition, sort direction: -1 largest first, 1 smallest first)
SCANNERS = {
    "top-gainers": ("Top Gainers", "Market lists", "Stocks that rose in the latest session, biggest gain first.", -1),
    "top-losers": ("Top Losers", "Market lists", "Stocks that fell in the latest session, biggest fall first.", 1),
    "volume-gainers": ("Volume Gainers", "Volume", "As NSE (NSE-listed stocks): the latest session's volume at least 2x the average of the 5 sessions before it (the 1-week measure); the 2-week measure (10 sessions) is shown too. Biggest first.", -1),
    "high-volume": ("High Volume Stocks", "Volume", "As NSE's Most Active Equities (by value): NSE-listed stocks ranked by the value traded in the latest session (volume x price, in crores); the shares traded are shown beside it.", -1),
    "gap-up": ("Gap Up", "Gaps", "As Chartink: the latest session opened at least 1% above the previous close. Biggest gap first.", -1),
    "gap-down": ("Gap Down", "Gaps", "As Chartink: the latest session opened at least 1% below the previous close. Biggest gap first.", -1),
    "gap-filling": ("Gap Filling (Up)", "Gaps", "Gapped up at least 2% in the last 15 sessions and has since come back down into the gap without closing it completely.", -1),
    "gap-filling-down": ("Gap Filling (Down)", "Gaps", "Gapped down at least 2% in the last 15 sessions and has since bounced back up into the gap without closing it completely.", -1),
    "inside-bar": ("Inside Bar (daily)", "Setups", "The latest session traded inside the previous session's high and low.", 1),
    "inside-bar-weekly": ("Inside Bar (weekly)", "Setups", "The last finished week traded inside the high and low of the week before it.", 1),
    "inside-bar-filtered": ("Filtered Inside Bar (daily)", "Setups", "An inside bar whose range is at most 60% of the previous session's, with the price above its 50-day average.", 1),
    "inside-bar-weekly-filtered": ("Filtered Inside Bar (weekly)", "Setups", "A finished weekly inside bar at most 60% of the prior week's range, with the price above its 50-day average.", 1),
    "tight-setup": ("Tight Setup (daily)", "Setups", "The last 5 closes are within 2.5% of each other and the price is above its 50-day average.", 1),
    "tight-setup-weekly": ("Tight Setup (weekly)", "Setups", "The last 3 finished weekly closes are each within 1.5% of the week before (the \"three weeks tight\" rule) and the price is above its 50-day average.", 1),
    "momentum": ("Momentum", "Strength", "As Chartink's Momentum Stocks: price 30 or more, above its 50-day and 200-day averages (50 over 200), at least 2x its 52-week low, within 25% of its 52-week high, market cap Rs 1,000 to 20,000 Cr, and the latest volume at least 1.3x its 50-day average.", -1),
    "rs-high-before-price-high": ("High Low RS Scan", "Strength", "As Chartink's High Low RS Scan, with our own rules where its scan is unclear: price above its 50-day and 200-day averages with the 50 over the 200, daily RSI(14) above 60, market cap above Rs 2,000 Cr, weekly and monthly RSI(14) both above 50, and the stock ahead of the Nifty 500 over the same stretch (its close 104 sessions ago against 161 sessions ago, better than the index's).", -1),
    "earnings-gap-up": ("Earnings Gap Up (latest quarter)", "Earnings", "Opened at least 3% above the pre-results close on the first session after the latest quarter's results.", -1),
    "earnings-gap-up-prev": ("Earnings Gap Up (previous quarter)", "Earnings", "The same, for the quarter before the latest.", -1),
    "positive-earnings-reaction": ("Positive Earnings Reaction (latest quarter)", "Earnings", "Closed at least 5% above the pre-results close within 5 sessions of the latest quarter's results, and is still above it.", -1),
    "positive-earnings-reaction-prev": ("Positive Earnings Reaction (previous quarter)", "Earnings", "The same, for the quarter before the latest.", -1),
    "recent-ipos": ("Recent IPOs", "IPO", "Stocks listed in the last 365 days.", 1),
    "ipo-setups": ("IPO Setups", "IPO", "Listed since 2023 and showing a horizontal resistance or a tight setup.", 1),
    "shorting": ("Shorting Scanner", "Weakness", "Below the 50 and 200-day averages (50 under 200), RS rating 30 or less and within 15% of the 52-week low.", 1),
}

_EVAL = {
    "top-gainers": lambda r, b: _gainers(r, 1),
    "top-losers": lambda r, b: _gainers(r, -1),
    "volume-gainers": lambda r, b: _volume_gainers(r),
    "high-volume": lambda r, b: _high_volume(r),
    "gap-up": lambda r, b: _gap(r, 1),
    "gap-down": lambda r, b: _gap(r, -1),
    "gap-filling": lambda r, b: _gap_filling(r),
    "gap-filling-down": lambda r, b: _gap_filling(r, sign=-1),
    "inside-bar": lambda r, b: _inside_bar(r),
    "inside-bar-weekly": lambda r, b: _inside_bar(r, True),
    "inside-bar-filtered": lambda r, b: _inside_bar(r, False, True),
    "inside-bar-weekly-filtered": lambda r, b: _inside_bar(r, True, True),
    "tight-setup": lambda r, b: _tight_setup(r),
    "tight-setup-weekly": lambda r, b: _tight_setup(r, True),
    "momentum": lambda r, b: _momentum(r),
    "rs-high-before-price-high": lambda r, b: _high_low_rs(r, b),
    "shorting": lambda r, b: _shorting(r),
    "earnings-gap-up": _earnings_gap("er"),
    "earnings-gap-up-prev": _earnings_gap("er2"),
    "positive-earnings-reaction": _earnings_reaction("er"),
    "positive-earnings-reaction-prev": _earnings_reaction("er2"),
    "recent-ipos": _recent_ipo,
    "ipo-setups": _ipo_setup,
}


_HISTORY_KINDS = {"gap-up", "gap-down", "gap-filling", "gap-filling-down", "tight-setup", "tight-setup-weekly", "inside-bar", "inside-bar-weekly",
                  "inside-bar-filtered", "inside-bar-weekly-filtered"}
_ref = {"at": 0.0, "date": None, "sessions": []}


def _prev_session_ok(t_prev, t_cur) -> bool:
    """True when the bar at t_prev is the market session right before the bar at t_cur. A stock that did not trade on some days has no bar for them,
    so its previous stored bar can be weeks old; a gap measured against that is not a session-to-session gap. When the market sessions are not
    known the plain calendar rule (at most 5 days apart) applies."""
    dp, dc = _bar_date(t_prev), _bar_date(t_cur)
    ss = _ref.get("sessions") or []
    if ss and dc > ss[0]:
        before = [d for d in ss if d < dc]
        return bool(before) and before[-1] == dp
    return 0 < dc - dp <= 5
MAX_ONE_DAY_MOVE = 0.5            # a close more than 50% away from the one before is not trusted (an unadjusted split or bad print): unknown


def _bar_date(t):
    return int((t + IST) // DAY)


def _reference_session():
    """The session most stocks' newest bar is on. During the trading day only some stocks have been refreshed to today's partial bar; the rest
    still hold the last finished session, so the common session is the last finished one until most stocks have today's."""
    import time
    if time.monotonic() - _ref["at"] < 120 and _ref["date"] is not None:
        return _ref["date"]
    from . import scan
    count: dict = {}
    seen: dict = {}
    for row in scan._load_all().values():
        b = _bars(row)
        if b:
            d = _bar_date(b[-1][0])
            count[d] = count.get(d, 0) + 1
            for x in b:
                seen[_bar_date(x[0])] = seen.get(_bar_date(x[0]), 0) + 1
    # a market session is a date on which a real share of the stocks have a bar (an illiquid stock's missing days are not market holidays)
    top = max(seen.values(), default=0)
    _ref["sessions"] = sorted(d for d, n in seen.items() if n >= 0.3 * top)
    _ref["date"] = max(count, key=count.get) if count else None
    _ref["at"] = time.monotonic()
    return _ref["date"]


def _as_of_reference(r: dict):
    """The row as of the common session: a stock with a newer partial bar is read on its last finished session; a stock whose newest bar is older
    than the common session is left out (unknown, not guessed); a stock whose latest close jumped by more than 50% is left out as unverified."""
    b = _bars(r)
    if len(b) < 2:
        return r
    ref = _reference_session()
    if ref is None:
        return r
    d = _bar_date(b[-1][0])
    if d > ref:
        r = dict(r)
        r["_bars"] = b = b[:-1]
        r["price"] = b[-1][4]
        d = _bar_date(b[-1][0])
        if len(b) < 2:
            return None
    if d < ref:
        return None
    if b[-2][4] > 0 and abs(b[-1][4] / b[-2][4] - 1.0) > MAX_ONE_DAY_MOVE:
        return None
    return r


def _sma_at(b: list, i: int, n: int = 50):
    """The simple average of the n closes ending at bar i (None before there are n bars)."""
    return sum(x[4] for x in b[i - n + 1:i + 1]) / n if i >= n - 1 else None


def _runs(flags: list) -> list:
    """[(first, last)] index runs of consecutive True flags."""
    out, start = [], None
    for i, f in enumerate(flags + [False]):
        if f and start is None:
            start = i
        elif not f and start is not None:
            out.append((start, i - 1))
            start = None
    return out


_HITS_CACHE: dict = {}


def _hits(kind: str, r: dict) -> list:
    """The times of every bar in the stock's stored chart on which this scanner would have matched, as Chartink's chart page shows a scan: its rule
    is run at each earlier bar with only the data up to that bar (the price and 50-day average as they were then). The latest hit is the one that
    put the stock on the list. Weekly scanners are judged at the end of each finished week and a hit is that week's candle. Cached per stock and
    latest bar, so a list opened again costs nothing."""
    b = _bars(r)
    n = len(b)
    if n < 2:
        return []
    key = (kind, r.get("symbol"), b[-1][0], n)
    got = _HITS_CACHE.get(key)
    if got is not None:
        return got
    fn = _EVAL[kind]
    weekly = kind in WEEKLY_SCANNERS
    wk = [((x[0] + IST) // DAY + 3) // 7 for x in b]
    first_of: dict = {}
    for k, w in enumerate(wk):
        first_of.setdefault(w, b[k][0])
    out: list = []
    for k in range(1, n):
        if weekly and k != n - 1 and wk[k] == wk[k + 1]:
            continue                                   # a weekly scanner is judged where a week ends
        r2 = dict(r)
        r2["_bars"] = b[:k + 1]
        r2["price"] = b[k][4]
        r2["sma"] = {"50": _sma_at(b, k)}
        try:
            hit = fn(r2, None) is not None
        except (TypeError, ValueError, ZeroDivisionError, KeyError, IndexError):
            hit = False
        if hit:
            out.append(first_of[wk[k]] if weekly else b[k][0])
    if len(_HITS_CACHE) > 20000:
        _HITS_CACHE.clear()
    _HITS_CACHE[key] = out
    return out


def evaluate(kind: str, r: dict, bench=None):
    """The scanner's reading for this stock, or None when it does not match or cannot be computed."""
    fn = _EVAL.get(kind)
    if fn is None:
        return None
    try:
        r = _as_of_reference(r)
        if r is None:
            return None
        sig = fn(r, bench)
        if sig is not None and kind in _HISTORY_KINDS:
            sig["hits"] = _hits(kind, r)
        return sig
    except (TypeError, ValueError, ZeroDivisionError, KeyError, IndexError):
        return None


def catalogue() -> list:
    return [{"id": k, "name": v[0], "group": v[1], "definition": v[2]} for k, v in SCANNERS.items()]
