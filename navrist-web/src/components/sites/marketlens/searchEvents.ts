export const OPEN_SEARCH_EVENT = "navrist-open-search";
export const OPEN_SCREENER_EVENT = "navrist-open-screener"; // the header's Create Screener button
export const OPEN_RESISTANCE_EVENT = "navrist-open-resistance"; // the header's Horizontal Resistance button

/** Ask the page to open the full-screen search; `from` is the element it springs out of. */
export function openSearch(from: Element | null, initial = "") {
  window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT, { detail: { rect: from ? from.getBoundingClientRect() : null, initial } }));
}

/** True when a key press is plain typing aimed at the page itself (not an input, not a shortcut chord). */
export function isPlainKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.key.length !== 1) return false;
  const t = e.target as HTMLElement | null;
  if (!t) return true;
  const tag = t.tagName;
  return !(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable);
}
