import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { get } from "node:https";
import { join } from "node:path";
import process from "node:process";
import { currentVersion } from "./version.js";

const TAGS_URL = "https://registry.npmjs.org/-/package/@reopt-ai%2fdev-proxy/dist-tags";
const DAY = 24 * 60 * 60 * 1000;
const STABLE = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;

export interface UpdateNotice {
  label: string;
  command: string;
}

interface Check {
  checkedAt: number;
  latest: string;
}

function parseTags(text: string): Check | null {
  try {
    const { latest, checkedAt } = JSON.parse(text) as Partial<Check>;
    if (typeof latest !== "string" || !STABLE.test(latest)) return null;
    return { latest, checkedAt: typeof checkedAt === "number" ? checkedAt : 0 };
  } catch {
    return null;
  }
}

// Use the small dist-tags endpoint and the native HTTPS client already in the proxy.
function getLatest(signal: AbortSignal): Promise<Check | null> {
  return new Promise((resolve) => {
    function failed() {
      resolve(null);
    }
    const request = get(TAGS_URL, { signal, agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        resolve(null);
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 4096) res.destroy();
      });
      res.on("error", failed);
      res.on("close", () => {
        const tags = res.complete && body.length <= 4096 ? parseTags(body) : null;
        resolve(tags && { latest: tags.latest, checkedAt: Date.now() });
      });
    });
    request.on("error", failed);
  });
}

async function check(dir: string, signal: AbortSignal): Promise<Check | null> {
  const file = join(dir, "update-check.json");
  const cached = await readFile(file, "utf8").then(parseTags, () => null);
  if (cached) {
    const age = Date.now() - cached.checkedAt;
    if (age >= 0 && age < DAY) return cached;
  }
  if (signal.aborted) return null;
  const result = await getLatest(AbortSignal.any([signal, AbortSignal.timeout(3000)]));
  if (!result) return null;
  try {
    await mkdir(dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    await rename(temp, file).catch(() => unlink(temp));
  } catch {
    // Read-only homes can still show the result of a successful check.
  }
  return result;
}

function noticeFor(current: string, latest: string, npx: boolean): UpdateNotice | null {
  if (!STABLE.test(current) || !STABLE.test(latest)) return null;
  if (latest.localeCompare(current, "en", { numeric: true }) <= 0) return null;
  return {
    label: `Update available  v${current} → v${latest}`,
    command: npx
      ? "npx @reopt-ai/dev-proxy@latest"
      : "npm install -g @reopt-ai/dev-proxy@latest",
  };
}

export function watchForUpdates(
  dir: string,
  notify: (notice: UpdateNotice | null) => void,
): () => void {
  const env = process.env;
  if (
    !process.stdout.isTTY ||
    !process.stdin.isTTY ||
    env.CI ||
    env.NO_UPDATE_NOTIFIER ||
    env.DEV_PROXY_NO_UPDATE_CHECK === "1" ||
    env.npm_config_update_notifier === "false" ||
    existsSync(new URL("../../src/cli.ts", import.meta.url))
  ) {
    return () => undefined;
  }

  const npx = import.meta.url.includes("/_npx/") || env.npm_command === "exec";
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  async function refresh() {
    const result = await check(dir, controller.signal).catch(() => null);
    if (controller.signal.aborted) return;
    if (result) notify(noticeFor(currentVersion, result.latest, npx));
    const next = (result?.checkedAt ?? Date.now()) + DAY;
    timer = setTimeout(() => void refresh(), Math.max(1000, next - Date.now())).unref();
  }
  void refresh();
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

export const __testing = { check, noticeFor };
