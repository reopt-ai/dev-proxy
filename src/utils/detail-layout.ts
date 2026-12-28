import type { RequestDetail } from "../proxy/types.js";
import { palette } from "./format.js";

export type DetailRow =
  | { kind: "title"; text: string; color: string; count: string }
  | { kind: "entry"; name: string; separator: string; value: string }
  | { kind: "note"; text: string }
  | { kind: "blank" };

export function createDetailLayout(detail: RequestDetail) {
  let totalLines = 0;
  function section(
    text: string,
    color: string,
    values: Record<string, string | string[]>,
    separator: string,
    response = false,
  ) {
    const names = Object.keys(values);
    const start = totalLines;
    const pending = response && !names.length;
    // Each section has a title, at least one content row and a spacer.
    totalLines += 2 + Math.max(1, names.length);
    return { start, text, color, values, names, separator, pending };
  }
  const sections = [
    section("▲ Request Headers", palette.success, detail.requestHeaders, ": "),
    section("▼ Response Headers", palette.accent, detail.responseHeaders, ": ", true),
    section("● Cookies", palette.warning, detail.cookies, " = "),
    section("● Query", palette.info, detail.query, " = "),
  ];
  totalLines--; // No spacer after the final section.

  function visibleRows(offset: number, limit: number): DetailRow[] {
    const end = Math.min(totalLines, offset + limit);
    const rows: DetailRow[] = [];
    for (const { start, text, color, values, names, separator, pending } of sections) {
      if (start >= end) break;
      if (start >= offset) {
        rows.push({
          kind: "title",
          text,
          color,
          count: pending ? "pending" : String(names.length),
        });
      }
      const first = start + 1;
      const spacer = first + Math.max(1, names.length);
      for (let line = Math.max(first, offset); line < Math.min(spacer, end); line++) {
        const name = names[line - first];
        if (name === undefined) {
          rows.push({ kind: "note", text: pending ? "(awaiting response)" : "(empty)" });
        } else {
          const value = values[name] ?? "";
          rows.push({
            kind: "entry",
            name,
            separator,
            value: Array.isArray(value) ? value.join(", ") : value,
          });
        }
      }
      if (spacer >= offset && spacer < end) rows.push({ kind: "blank" });
    }
    return rows;
  }

  return { totalLines, visibleRows };
}
