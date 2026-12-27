import { useSyncExternalStore } from "react";
import type {
  ProxyRequestEvent,
  SlimWsEvent,
  SlimEvent,
  RequestDetail,
  ProxyWsEvent,
} from "./proxy/types.js";

export type { SlimEvent };

const MAX_EVENTS = 150;
const MAX_DETAIL = 50;
const DETAIL_IDLE_MS = 30_000; // 30s idle → stop collecting request detail

type Listener = () => void;

let events: SlimEvent[] = [];
const activeWsIds = new Set<string>();
const detailMap = new Map<string, RequestDetail>();
// Logical positions do not change when the oldest request leaves the buffer.
const positionById = new Map<string, number>();
let headPosition = 0;

function indexOfId(id: string): number {
  const position = positionById.get(id);
  return position === undefined ? -1 : position - headPosition;
}

let selectedIndex = -1;
let followMode = true;
let hideNextStatic = true;
let errorsOnly = false;
let searchQuery = "";
let version = 0;
let normalizedSearch = "";
let inspectActive = true;

// ── Detail idle management ───────────────────────────────
let detailActive = true;
let detailIdleTimer: ReturnType<typeof setTimeout> | null = null;

function resetDetailIdle() {
  if (!inspectActive) return;
  detailActive = true;
  if (detailIdleTimer) clearTimeout(detailIdleTimer);
  detailIdleTimer = setTimeout(() => {
    detailActive = false;
    detailIdleTimer = null;
  }, DETAIL_IDLE_MS);
}

export function isDetailActive(): boolean {
  return detailActive;
}

// ── Noise filter ────────────────────────────────────────────
// A request keeps its URL from start to completion. Set order gives us the
// oldest noise ID without reclassifying every URL on each insertion.
const noiseIds = new Set<string>();
const NOISE_RE = /^\/favicon[\w-]*\.\w+$/;

function isNoise(e: SlimEvent): boolean {
  if (e.type === "ws") return false;
  if (e.url.startsWith("/_next/") || e.url.startsWith("/__nextjs")) return true;
  if (!e.url.startsWith("/favicon")) return false;
  const query = e.url.indexOf("?");
  return NOISE_RE.test(query === -1 ? e.url : e.url.slice(0, query));
}

function isError(e: SlimEvent): boolean {
  if (e.type === "ws") return e.wsStatus === "error";
  return !!e.error || (e.statusCode !== undefined && e.statusCode >= 400);
}

function matchesFilters(e: SlimEvent): boolean {
  if (hideNextStatic && noiseIds.has(e.id)) return false;
  if (errorsOnly && !isError(e)) return false;
  return (
    !normalizedSearch ||
    e.url.toLowerCase().includes(normalizedSearch) ||
    e.method.toLowerCase().includes(normalizedSearch)
  );
}

let cachedFiltered: SlimEvent[] | null = null;

function filteredEvents(): SlimEvent[] {
  // Snapshots must never expose the mutable backing array, even with no filters.
  cachedFiltered ??= events.filter(matchesFilters);
  return cachedFiltered;
}

const listeners = new Set<Listener>();
const selectedListeners = new Set<Listener>();
let selectedDirty = false;

// ── Throttled notify ─────────────────────────────────────────
const RENDER_INTERVAL = 100; // ms (~10fps, sufficient for terminal UI)
let timer: ReturnType<typeof setTimeout> | null = null;

function notify() {
  version++;
  if (!inspectActive) return;
  timer ??= setTimeout(flush, RENDER_INTERVAL);
}

function notifySelected() {
  for (const listener of selectedListeners) {
    listener();
  }
}

function flush() {
  timer = null;
  for (const listener of listeners) {
    listener();
  }
  if (selectedDirty) {
    selectedDirty = false;
    notifySelected();
  }
}

function evictOldest() {
  const id =
    (noiseIds.size ? noiseIds.values().next().value : undefined) ?? events[0]?.id;
  if (id === undefined) return;
  const index = indexOfId(id);
  if (index < 0) return;
  noiseIds.delete(id);
  detailMap.delete(id);
  activeWsIds.delete(id);
  positionById.delete(id);
  if (index === 0) {
    events.shift();
    headPosition++;
  } else {
    // Only removing noise from the middle changes the positions after it.
    events.splice(index, 1);
    for (let i = index; i < events.length; i++) {
      positionById.set((events[i] as SlimEvent).id, headPosition + i);
    }
  }

  // Keep a paused selection on the same request. A removed selection must
  // never silently point replay or curl at a different request.
  if (selectedIndex === index) selectedIndex = -1;
  else if (selectedIndex > index) selectedIndex--;
}

function upsertEvent(event: SlimEvent): boolean {
  const previous = events[selectedIndex];
  let index = indexOfId(event.id);
  if (index === -1) {
    const noise = isNoise(event);
    if (events.length === MAX_EVENTS) {
      // The incoming event would itself be the oldest noise. Do not let
      // its detail displace a retained request in the smaller detail map.
      if (noise && noiseIds.size === 0) return false;
      evictOldest();
    }
    index = events.length;
    positionById.set(event.id, headPosition + index);
    if (noise) noiseIds.add(event.id);
  }
  events[index] = event;
  cachedFiltered = null;

  // Completions can enter or leave the error filter out of arrival order.
  // Only a lost selection requires looking back through the entire buffer.
  if (index === selectedIndex && !matchesFilters(event)) selectedIndex = -1;
  if (followMode) {
    if (index > selectedIndex && matchesFilters(event)) selectedIndex = index;
    else if (selectedIndex === -1 && previous) {
      selectedIndex = events.findLastIndex(matchesFilters);
    }
  }
  if (previous !== events[selectedIndex]) selectedDirty = true;
  return true;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function pushHttp(event: ProxyRequestEvent) {
  const { cookies, query, requestHeaders, responseHeaders, ...slim } = event;
  if (!upsertEvent(slim)) return;

  // A request started while active still needs its response headers if it
  // finishes after the idle timeout.
  if (detailActive || detailMap.has(event.id)) {
    detailMap.delete(event.id);
    detailMap.set(event.id, { cookies, query, requestHeaders, responseHeaders });
    if (detailMap.size > MAX_DETAIL) {
      const oldest = detailMap.keys().next().value;
      if (oldest !== undefined) {
        detailMap.delete(oldest);
        if (oldest === events[selectedIndex]?.id) selectedDirty = true;
      }
    }
  }
  notify();
}

export function pushWs(event: ProxyWsEvent) {
  const slimWs: SlimWsEvent = {
    id: event.id,
    type: "ws",
    protocol: event.protocol,
    timestamp: event.timestamp,
    method: "WS",
    url: event.url,
    host: event.host,
    target: event.target,
    wsStatus: event.status,
    duration: event.duration,
    error: event.error,
  };
  upsertEvent(slimWs);
  if (event.status === "open") {
    activeWsIds.add(event.id);
  } else {
    activeWsIds.delete(event.id);
  }

  notify();
}

// Navigate within the filtered view, mapping back to raw index
function rawIndexOf(filtered: SlimEvent[], filteredIdx: number): number {
  const event = filtered[filteredIdx];
  if (!event) return -1;
  return indexOfId(event.id);
}

// Synchronous flush for user interactions — no deferred rendering for keystrokes.
// Always notifies both main and selected listeners in one pass.
function notifySync() {
  version++;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  for (const listener of listeners) {
    listener();
  }
  selectedDirty = false;
  for (const listener of selectedListeners) {
    listener();
  }
}

export function setInspectActive(active: boolean) {
  if (inspectActive === active) return;
  inspectActive = active;

  if (!active) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (detailIdleTimer) {
      clearTimeout(detailIdleTimer);
      detailIdleTimer = null;
    }
    detailActive = false;
    selectedDirty = false;
    return;
  }

  resetDetailIdle();
  notifySync();
}

export function selectNext() {
  resetDetailIdle();
  const filtered = filteredEvents();
  if (filtered.length === 0) return;
  const current = events[selectedIndex];
  const curFiltered = current ? filtered.findIndex((e) => e.id === current.id) : -1;
  const nextFiltered = Math.min(curFiltered + 1, filtered.length - 1);
  selectedIndex = rawIndexOf(filtered, nextFiltered);
  followMode = false;
  notifySync();
}

export function selectPrev() {
  resetDetailIdle();
  const filtered = filteredEvents();
  if (filtered.length === 0) return;
  const current = events[selectedIndex];
  const curFiltered = current ? filtered.findIndex((e) => e.id === current.id) : 0;
  const prevFiltered = Math.max(curFiltered - 1, 0);
  selectedIndex = rawIndexOf(filtered, prevFiltered);
  followMode = false;
  notifySync();
}

export function selectFirst() {
  resetDetailIdle();
  const filtered = filteredEvents();
  if (filtered.length === 0) return;
  selectedIndex = rawIndexOf(filtered, 0);
  followMode = false;
  notifySync();
}

export function selectLast() {
  resetDetailIdle();
  const filtered = filteredEvents();
  if (filtered.length === 0) return;
  selectedIndex = rawIndexOf(filtered, filtered.length - 1);
  followMode = true;
  notifySync();
}

export function selectByFilteredIndex(filteredIdx: number) {
  resetDetailIdle();
  const filtered = filteredEvents();
  if (filtered.length === 0) return;
  if (filteredIdx < 0 || filteredIdx >= filtered.length) return;
  selectedIndex = rawIndexOf(filtered, filteredIdx);
  followMode = false;
  notifySync();
}

export function pauseFollow() {
  if (!followMode) return;
  followMode = false;
  notifySync();
}

export function toggleFollow() {
  followMode = !followMode;
  if (followMode) {
    const filtered = filteredEvents();
    if (filtered.length > 0) {
      selectedIndex = rawIndexOf(filtered, filtered.length - 1);
    } else {
      selectedIndex = -1;
    }
  }
  notifySync();
}

export function toggleHideNoise() {
  hideNextStatic = !hideNextStatic;
  cachedFiltered = null;
  // Reset selection to avoid pointing at a now-invisible item
  const filtered = filteredEvents();
  if (filtered.length > 0) {
    selectedIndex = rawIndexOf(filtered, filtered.length - 1);
  } else {
    selectedIndex = -1;
  }
  notifySync();
}

export function toggleErrorsOnly() {
  errorsOnly = !errorsOnly;
  cachedFiltered = null;
  const filtered = filteredEvents();
  if (filtered.length > 0) {
    selectedIndex = rawIndexOf(filtered, filtered.length - 1);
  } else {
    selectedIndex = -1;
  }
  notifySync();
}

export function setSearchQuery(q: string) {
  searchQuery = q;
  normalizedSearch = q.toLowerCase();
  cachedFiltered = null;
  const filtered = filteredEvents();
  if (filtered.length > 0) {
    selectedIndex = rawIndexOf(filtered, filtered.length - 1);
  } else {
    selectedIndex = -1;
  }
  notifySync();
}

export function getSearchQuery(): string {
  return searchQuery;
}

export function clearAll() {
  events = [];
  activeWsIds.clear();
  detailMap.clear();
  positionById.clear();
  headPosition = 0;
  cachedFiltered = null;
  noiseIds.clear();
  normalizedSearch = "";
  selectedIndex = -1;
  followMode = true;
  hideNextStatic = true;
  errorsOnly = false;
  searchQuery = "";
  resetDetailIdle();
  notifySync();
}

// --- Snapshots (immutable references for useSyncExternalStore) ---

interface StoreSnapshot {
  events: SlimEvent[];
  selectedIndex: number;
  followMode: boolean;
  hideNextStatic: boolean;
  errorsOnly: boolean;
  searchQuery: string;
  activeWsCount: number;
  version: number;
}

let cachedSnapshot: StoreSnapshot | null = null;
let cachedVersion = -1;

export function getSnapshot(): StoreSnapshot {
  if (cachedVersion !== version) {
    const filtered = filteredEvents();
    // Map raw selectedIndex to filtered index (same object refs → indexOf works)
    const selectedEvent = events[selectedIndex];
    const filteredIdx = selectedEvent ? filtered.indexOf(selectedEvent) : -1;

    cachedSnapshot = {
      events: filtered,
      selectedIndex: filteredIdx,
      followMode,
      hideNextStatic,
      errorsOnly,
      searchQuery,
      activeWsCount: activeWsIds.size,
      version,
    };
    cachedVersion = version;
  }
  return cachedSnapshot as StoreSnapshot;
}

/** @internal Used by useSyncExternalStore and tests — not part of the public API. */
export function subscribe(callback: Listener): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function subscribeSelected(callback: Listener): () => void {
  selectedListeners.add(callback);
  return () => {
    selectedListeners.delete(callback);
  };
}

export function useStore(): StoreSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSelected(): SlimEvent | undefined {
  const getSelected = () => events[selectedIndex];
  return useSyncExternalStore(subscribeSelected, getSelected, getSelected);
}

export function useSelectedDetail(): RequestDetail | null {
  const getDetail = () => {
    const event = events[selectedIndex];
    if (!event) return null;
    return detailMap.get(event.id) ?? null;
  };
  return useSyncExternalStore(subscribeSelected, getDetail, getDetail);
}

export function useActiveWsCount(): number {
  const snap = useStore();
  return snap.activeWsCount;
}

/** Current follow mode state. */
export function getFollowMode(): boolean {
  return followMode;
}

/** Currently selected event (if any). */
export function getSelected(): SlimEvent | undefined {
  return events[selectedIndex];
}

/** Detail data for currently selected event. */
export function getSelectedDetail(): RequestDetail | null {
  const sel = events[selectedIndex];
  if (!sel) return null;
  return detailMap.get(sel.id) ?? null;
}

// ── Replay ───────────────────────────────────────────────────
export function getSelectedReplayInfo(): {
  method: string;
  protocol: "http" | "https";
  url: string;
  host: string;
  requestHeaders: Record<string, string | string[]>;
} | null {
  const event = events[selectedIndex];
  if (!event || event.type === "ws") return null;
  const detail = detailMap.get(event.id);
  return {
    method: event.method,
    protocol: event.protocol,
    url: event.url,
    host: event.host,
    requestHeaders: detail?.requestHeaders ?? {},
  };
}

// ── Curl export ──────────────────────────────────────────────
export function getSelectedCurl(): string | null {
  const event = events[selectedIndex];
  if (!event || event.type === "ws") return null;
  const detail = detailMap.get(event.id);

  const parts = ["curl"];
  if (event.method !== "GET") parts.push(`-X ${event.method}`);
  parts.push(shellQuote(`${event.protocol}://${event.host}${event.url}`));

  if (detail) {
    for (const [key, val] of Object.entries(detail.requestHeaders)) {
      if (key === "host") continue;
      const v = Array.isArray(val) ? val.join(", ") : val;
      parts.push(`-H ${shellQuote(`${key}: ${v}`)}`);
    }
  }

  return parts.join(" \\\n  ");
}

export const __testing = {
  reset() {
    events = [];
    activeWsIds.clear();
    detailMap.clear();
    positionById.clear();
    headPosition = 0;
    selectedIndex = -1;
    followMode = true;
    hideNextStatic = true;
    errorsOnly = false;
    searchQuery = "";
    version = 0;
    noiseIds.clear();
    normalizedSearch = "";
    inspectActive = true;
    cachedFiltered = null;
    cachedSnapshot = null;
    cachedVersion = -1;
    selectedDirty = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (detailIdleTimer) {
      clearTimeout(detailIdleTimer);
      detailIdleTimer = null;
    }
    detailActive = true;
    listeners.clear();
    selectedListeners.clear();
  },
  snapshot: getSnapshot,
  selected() {
    return events[selectedIndex];
  },
  selectedDetail() {
    const event = events[selectedIndex];
    if (!event) return null;
    return detailMap.get(event.id) ?? null;
  },
  subscribeSelected,
};
