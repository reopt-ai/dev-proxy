import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
const runtime = vi.hoisted(() => ({
  pid: process.pid,
  stdin: { isTTY: true },
  stdout: { isTTY: true },
  env: {} as NodeJS.ProcessEnv,
}));
vi.mock("node:https", () => ({ get }));
vi.mock("node:process", () => ({ default: runtime }));
vi.mock("node:fs", () => ({ existsSync: () => false }));
const { __testing, watchForUpdates } = await import("./update-check.js");
const { check, noticeFor } = __testing;

describe("update notice", () => {
  it("compares stable versions numerically and suggests an explicit upgrade", () => {
    expect(noticeFor("2.9.8", "2.10.0", false)).toEqual({
      label: "Update available  v2.9.8 → v2.10.0",
      command: "npm install -g @reopt-ai/dev-proxy@latest",
    });
    expect(noticeFor("2.10.0", "2.10.1", true)?.command).toBe(
      "npx @reopt-ai/dev-proxy@latest",
    );
  });

  it.each([
    "2.10.0",
    "2.9.9",
    "1.99.99",
    "3.0.0-rc.1",
    "v3.0.0",
    "03.0.0",
    "3.0.0\n",
    "3.0.0\x1b[2J",
  ])("ignores older, equal or untrusted versions (%j)", (latest) => {
    expect(noticeFor("2.10.0", latest, false)).toBeNull();
  });
});

function reply(body: string, statusCode = 200, complete = true) {
  get.mockImplementationOnce((_url, _options, onResponse: (res: PassThrough) => void) => {
    const req = new EventEmitter();
    const res = Object.assign(new PassThrough(), { statusCode, complete });
    onResponse(res);
    res.end(body);
    return req;
  });
}

describe("npm update check", () => {
  let dir: string;
  let file: string;
  let controller: AbortController;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dev-proxy-update-test-"));
    file = join(dir, "update-check.json");
    controller = new AbortController();
    get.mockReset();
  });

  afterEach(async () => {
    vi.useRealTimers();
    runtime.env = {};
    runtime.stdout.isTTY = true;
    await rm(dir, { recursive: true, force: true });
  });

  it("skips checks for CI, opt-outs and redirected output", async () => {
    const notify = vi.fn();
    const stops = [];
    for (const env of [
      { CI: "1" },
      { DEV_PROXY_NO_UPDATE_CHECK: "1" },
      { NO_UPDATE_NOTIFIER: "1" },
    ]) {
      runtime.env = env;
      stops.push(watchForUpdates(dir, notify));
    }
    runtime.env = {};
    runtime.stdout.isTTY = false;
    stops.push(watchForUpdates(dir, notify));
    await writeFile(file, "{}");
    for (const stop of stops) stop();
    expect(get).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("refreshes a running proxy when the cache expires and stops on exit", async () => {
    vi.useFakeTimers();
    const day = 24 * 60 * 60 * 1000;
    const cached = { checkedAt: Date.now() - day + 5000, latest: "90.0.0" };
    await writeFile(file, JSON.stringify(cached));
    reply('{"latest":"91.0.0"}');
    const notify = vi.fn();
    const stop = watchForUpdates(dir, notify);
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledTimes(1);
    });
    expect(get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledTimes(2);
    });
    expect(notify.mock.calls[1]?.[0].label).toContain("91.0.0");
    stop();
    await vi.advanceTimersByTimeAsync(day);
    expect(get).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels an in-flight check without notifying after shutdown", async () => {
    const notify = vi.fn();
    const request = new EventEmitter();
    get.mockReturnValueOnce(request);
    const stop = watchForUpdates(dir, notify);
    await vi.waitFor(() => {
      expect(get).toHaveBeenCalledOnce();
    });
    stop();
    expect(get.mock.calls[0]?.[1].signal.aborted).toBe(true);
    request.emit("error", new Error("aborted"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(notify).not.toHaveBeenCalled();
  });

  it("checks only latest and shares the cached result for 24 hours", async () => {
    reply('{"latest":"2.1.0","next":"3.0.0","checkedAt":1}');
    const result = await check(dir, controller.signal);
    expect(result?.latest).toBe("2.1.0");
    expect(get).toHaveBeenCalledWith(
      "https://registry.npmjs.org/-/package/@reopt-ai%2fdev-proxy/dist-tags",
      { signal: expect.any(AbortSignal), agent: false },
      expect.any(Function),
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(result);
    expect(await check(dir, controller.signal)).toEqual(result);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each(["invalid", "expired", "future"])("refreshes a %s cache", async (kind) => {
    const day = 24 * 60 * 60 * 1000;
    const checkedAt = Date.now() + (kind === "expired" ? -day : day);
    const cached = JSON.stringify({ checkedAt, latest: "99.0.0" });
    await writeFile(file, kind === "invalid" ? "{" : cached);
    reply('{"latest":"2.0.1"}');
    expect((await check(dir, controller.signal))?.latest).toBe("2.0.1");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["{}", 200, true],
    ['{"latest":42}', 200, true],
    ['{"latest":"2.1.0"}', 503, true],
    ['{"latest":"2.1.0"}', 200, false],
    [" ".repeat(4096) + '{"latest":"2.1.0"}', 200, true],
  ] as const)("ignores invalid responses (case %#)", async (body, status, complete) => {
    reply(body, status, complete);
    expect(await check(dir, controller.signal)).toBeNull();
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not start a request after shutdown", async () => {
    controller.abort();
    expect(await check(dir, controller.signal)).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("fails silently offline", async () => {
    get.mockImplementationOnce(() => {
      const req = new EventEmitter();
      queueMicrotask(() => {
        req.emit("error", new Error("offline"));
      });
      return req;
    });
    expect(await check(dir, controller.signal)).toBeNull();
  });

  it("can show a verified version when the cache directory is unavailable", async () => {
    await writeFile(file, "");
    reply('{"latest":"2.2.0"}');
    expect((await check(file, controller.signal))?.latest).toBe("2.2.0");
  });
});
