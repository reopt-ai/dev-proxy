import { describe, expect, it } from "vitest";
import { createDetailLayout } from "./detail-layout.js";

describe("detail layout", () => {
  it("keeps empty sections, pending headers, and separators in the scroll range", () => {
    const layout = createDetailLayout({
      requestHeaders: {},
      responseHeaders: {},
      cookies: {},
      query: {},
    });
    expect(layout.totalLines).toBe(11);
    expect(layout.visibleRows(1, 6)).toMatchObject([
      { kind: "note", text: "(empty)" },
      { kind: "blank" },
      { kind: "title", text: "▼ Response Headers", count: "pending" },
      { kind: "note", text: "(awaiting response)" },
      { kind: "blank" },
      { kind: "title", text: "● Cookies" },
    ]);
    expect(layout.visibleRows(10, 10)).toEqual([{ kind: "note", text: "(empty)" }]);
  });

  it("reads only the visible values of a large request", () => {
    const query: Record<string, string> = {};
    const reads: number[] = [];
    for (let i = 0; i < 1500; i++) {
      Object.defineProperty(query, `q${i}`, {
        enumerable: true,
        get() {
          reads.push(i);
          return String(i);
        },
      });
    }
    const layout = createDetailLayout({
      requestHeaders: { accept: ["a", "b"] },
      responseHeaders: { size: "123" },
      cookies: { name: "value" },
      query,
    });
    expect(layout.totalLines).toBe(1510);
    expect(layout.visibleRows(1, 1)).toEqual([
      { kind: "entry", name: "accept", separator: ": ", value: "a, b" },
    ]);
    expect(reads).toEqual([]);
    expect(layout.visibleRows(1508, 2)).toEqual([
      { kind: "entry", name: "q1498", separator: " = ", value: "1498" },
      { kind: "entry", name: "q1499", separator: " = ", value: "1499" },
    ]);
    expect(reads).toEqual([1498, 1499]);
    const all = layout.visibleRows(0, layout.totalLines);
    for (const offset of [0, 2, 6, 8, 10, 500, 1502]) {
      expect(layout.visibleRows(offset, 8)).toEqual(all.slice(offset, offset + 8));
    }
  });
});
