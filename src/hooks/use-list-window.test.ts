import { afterEach, describe, expect, it } from "vitest";
import {
  __testing,
  pushWs,
  selectByFilteredIndex,
  selectFirst,
  setSearchQuery,
  toggleErrorsOnly,
  toggleHideNoise,
} from "../store.js";
import { createWindowReader } from "./use-list-window.js";

function socket(id: string, status: "open" | "closed" | "error" = "closed") {
  pushWs({
    id,
    type: "ws",
    protocol: "ws",
    timestamp: 0,
    host: "app.test",
    target: "ws://localhost:3000",
    url: "/api/" + id,
    status,
  });
}

describe("request list window", () => {
  afterEach(() => {
    __testing.reset();
  });

  it("skips off-screen updates and shows their latest state after navigation", () => {
    const read = createWindowReader(2);
    for (const id of ["a", "b", "c", "d"]) socket(id);
    const initial = read();
    expect(initial.scrollOffset).toBe(2);
    expect(initial.visible.map((row) => row.id)).toEqual(["c", "d"]);
    socket("a", "error");
    expect(read()).toBe(initial);
    expect(createWindowReader(4)().visible[0]).toMatchObject({ wsStatus: "error" });

    socket("c", "error");
    expect(read()).not.toBe(initial);
    expect(read().visible[0]).toMatchObject({ id: "c", wsStatus: "error" });
    selectFirst();
    expect(read().scrollOffset).toBe(0);
    expect(read().visible[0]).toMatchObject({ id: "a", wsStatus: "error" });
  });

  it("tracks filters, selection, counts and status independently", () => {
    const list = createWindowReader(3);
    const status = createWindowReader(0);
    for (const id of ["a", "b", "c", "d", "e"]) socket(id);
    selectFirst();
    const start = status();
    expect(start).toMatchObject({ count: 5, visible: [], followMode: false });
    selectByFilteredIndex(2);
    expect(status()).toBe(start);
    expect(list()).toMatchObject({ scrollOffset: 1, selectedIndex: 2 });
    socket("a", "open");
    expect(status().activeWsCount).toBe(1);
    toggleHideNoise();
    expect(list().hideNextStatic).toBe(false);
    setSearchQuery("API");
    expect(status().searchQuery).toBe("API");
    toggleErrorsOnly();
    expect(list()).toMatchObject({ visible: [], count: 0, selectedIndex: -1 });
    expect(status()).toMatchObject({ count: 0, errorsOnly: true });
    socket("e", "error");
    expect(list().visible[0]?.id).toBe("e");
    expect(status().count).toBe(1);
  });
});
