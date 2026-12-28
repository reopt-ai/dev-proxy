// Run against a fresh build. No user projects, TLS setup or live services.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const loopback = "127.0.0.1";
const host = "app.bench.test";
const mib = 1024 * 1024;

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

// Keep client and origin allocations out of the proxy's CPU and heap samples.
async function runProxy() {
  const { __testing: proxy, destroyAgents } = await import("../dist/proxy/server.js");
  const { createControlHandler } = await import("../dist/proxy/control.js");
  const store = await import("../dist/store.js");
  const emitter = new EventEmitter();
  store.setInspectActive(false);
  for (const name of ["request", "request:complete", "request:error"]) {
    emitter.on(name, store.pushHttp);
  }
  const server = http.createServer(
    proxy.createRequestHandler(emitter, "http", createControlHandler("bench")),
  );
  process.on("disconnect", () => {
    server.close();
    server.closeAllConnections();
    destroyAgents();
  });
  process.on("message", (command) => {
    if (command === "sample") globalThis.gc();
    const { heapUsed, rss } = process.memoryUsage();
    const { user, system } = process.cpuUsage();
    process.send({
      heap: heapUsed / mib,
      rss: rss / mib,
      cpu: (user + system) / 1000,
      events: store.__testing.snapshot().events.length,
      pools: proxy.originPools.size,
    });
  });
  process.send(await listen(server));
}

async function batch(port, count, concurrency) {
  const durations = new Float64Array(count);
  const options = { host: loopback, port, headers: { host } };
  let cursor = 0;
  async function lane() {
    while (cursor < count) {
      const i = cursor++;
      const start = performance.now();
      await new Promise((resolve, reject) => {
        const req = http.get({ ...options, path: "/data?id=" + i }, (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode === 200 && body === req.path) resolve();
            else reject(new Error(`Wrong response: ${res.statusCode} ${body}`));
          });
        });
        req.setTimeout(10000, () => req.destroy(new Error("Request timed out")));
        req.on("error", reject);
      });
      durations[i] = performance.now() - start;
    }
  }
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, lane));
  const elapsed = performance.now() - start;
  const p99 =
    concurrency === 1 ? durations.sort()[Math.ceil(count * 0.99) - 1] : undefined;
  return { elapsed, p99 };
}

async function measure(child, direct, quick, hours) {
  async function sample(command = "sample") {
    const reply = once(child, "message", { signal: AbortSignal.timeout(15000) });
    child.send(command);
    const [point] = await reply;
    assert.equal(point.events, 150);
    assert.equal(point.pools, 0, "Undrained upstream pools");
    return point;
  }
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(15000) });
  await batch(direct, 500, 1);
  await batch(port, 1000, 1);
  const idle = await sample();
  const start = performance.now();
  await sleep(quick ? 250 : 3000);
  const idleCpu =
    (((await sample("idle")).cpu - idle.cpu) * 100) / (performance.now() - start);
  const n = quick ? 1000 : 5000;
  const baseline = await batch(direct, n, 1);
  const proxied = await batch(port, n, 1);
  const overhead = proxied.p99 - baseline.p99;
  process.stdout.write(
    `Idle CPU: ${idleCpu.toFixed(2)}%\nSequential p99 (ms): direct ${baseline.p99.toFixed(3)}, proxy ${proxied.p99.toFixed(3)}, delta ${overhead.toFixed(3)}\n`,
  );
  const count = quick ? 2000 : 20000;
  await batch(port, 1000, 16);
  const initial = await sample();
  let elapsed = 0;
  let point = initial;
  for (let i = 1; i <= 5; i++) {
    elapsed += (await batch(port, count, 16)).elapsed;
    point = await sample();
    process.stdout.write(
      `${count * i} proxied: heap ${point.heap.toFixed(2)} MiB, RSS ${point.rss.toFixed(2)} MiB\n`,
    );
  }
  const growth = point.heap - initial.heap;
  const cpuMicros = ((point.cpu - initial.cpu) * 1000) / (5 * count);
  process.stdout.write(
    `Concurrency 16: ${Math.round((count * 5000) / elapsed)} req/s, proxy CPU ${cpuMicros.toFixed(2)} us/req, post-GC heap delta ${growth.toFixed(2)} MiB\n`,
  );
  // Shared runners are noisy. Catch large regressions, not sub-ms jitter.
  assert.ok(growth < 8, "Post-GC heap grew by at least 8 MiB");
  assert.ok(overhead < 10, "Sequential p99 overhead reached 10 ms");
  const until = Date.now() + hours * 3600000;
  if (hours) process.stdout.write(`Sampling until ${new Date(until).toISOString()}\n`);
  while (Date.now() < until) {
    await sleep(Math.min(60000, until - Date.now()));
    await batch(port, 500, 8);
    point = await sample();
    process.stdout.write(
      `${new Date().toISOString()} heap ${point.heap.toFixed(2)} MiB, RSS ${point.rss.toFixed(2)} MiB\n`,
    );
    assert.ok(point.heap - initial.heap < 8, "Retained heap exceeded budget");
  }
  if (hours) process.stdout.write("Soak completed\n");
}

async function main() {
  const { values } = parseArgs({
    options: { quick: { type: "boolean" }, hours: { type: "string" } },
  });
  const hours = Number(values.hours ?? 0);
  assert.ok(Number.isFinite(hours) && hours >= 0);
  const home = mkdtempSync(join(tmpdir(), "dev-proxy-bench-"));
  const origin = http.createServer((req, res) => {
    // Keep the path check per request without echoing arbitrary URLs.
    const id = /^\/data\?id=(\d{1,8})$/.exec(req.url ?? "")?.[1];
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (id === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.end(`/data?id=${Number(id)}`);
  });
  let child;
  try {
    const port = await listen(origin);
    const dir = join(home, ".dev-proxy");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ domain: "bench.test", projects: [dir] }),
    );
    writeFileSync(
      join(dir, ".dev-proxy.json"),
      JSON.stringify({ routes: { app: `http://${loopback}:${port}` } }),
    );
    child = fork(new URL(import.meta.url), ["--proxy"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, NODE_ENV: "production" },
    });
    await measure(child, port, values.quick, hours);
  } finally {
    if (child?.connected) child.disconnect();
    origin.close();
    origin.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.send && process.argv[2] === "--proxy") await runProxy();
else await main();
