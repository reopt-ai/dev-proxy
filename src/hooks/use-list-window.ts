import { useMemo, useSyncExternalStore } from "react";
import { getSnapshot, subscribe, type SlimEvent } from "../store.js";
import { getScrollOffset } from "../utils/list-layout.js";

interface ListWindow {
  visible: SlimEvent[];
  scrollOffset: number;
  count: number;
  selectedIndex: number;
  followMode: boolean;
  errorsOnly: boolean;
  hideNextStatic: boolean;
  searchQuery: string;
  activeWsCount: number;
}

// Keep snapshot identity stable if only off-screen requests changed.
// The status bar requests zero rows because it needs only counts and filters.
export function createWindowReader(visibleRows: number) {
  let last: ListWindow | undefined;
  let source: ReturnType<typeof getSnapshot> | undefined;
  return () => {
    const next = getSnapshot();
    if (last && source === next) return last;
    source = next;
    const { events, followMode, errorsOnly, hideNextStatic, searchQuery, activeWsCount } =
      next;
    const count = events.length;
    const selectedIndex = visibleRows ? next.selectedIndex : -1;
    const scrollOffset = getScrollOffset(count, selectedIndex, visibleRows);
    if (
      last?.count === count &&
      last.selectedIndex === selectedIndex &&
      last.followMode === followMode &&
      last.errorsOnly === errorsOnly &&
      last.hideNextStatic === hideNextStatic &&
      last.searchQuery === searchQuery &&
      last.activeWsCount === activeWsCount &&
      last.visible.every((e, i) => e === events[scrollOffset + i])
    ) {
      return last;
    }
    last = {
      visible: events.slice(scrollOffset, scrollOffset + visibleRows),
      scrollOffset,
      count,
      selectedIndex,
      followMode,
      errorsOnly,
      hideNextStatic,
      searchQuery,
      activeWsCount,
    };
    return last;
  };
}

export function useListWindow(visibleRows: number) {
  const read = useMemo(() => createWindowReader(visibleRows), [visibleRows]);
  return useSyncExternalStore(subscribe, read, read);
}
