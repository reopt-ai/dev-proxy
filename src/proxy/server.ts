import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import {
  getTarget,
  PROXY_PORT,
  HTTPS_PORT,
  CERT_PATH,
  KEY_PATH,
  UPSTREAM_TIMEOUTS,
} from "./routes.js";
import { resolveCerts } from "./certs.js";
import { createControlHandler } from "./control.js";
import { ensurePeerToken } from "./peers.js";
import type { ProxyEvents, ProxyRequestEvent, ProxyWsEvent } from "./types.js";
import type { UpstreamTimeouts } from "./config.js";
import { isDetailActive } from "../store.js";

// Keep-Alive agent — reuses TCP connections to target servers
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
// Dev targets frequently use self-signed certs; keep the proxy permissive.
// This only affects outbound connections to LOCAL dev servers, never public internet.
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  rejectUnauthorized: false,
});

// Node keeps destroyed ClientRequests in Agent.requests until a socket frees
// up. An SSE stream may never free one. Wait here before creating the request
// so a timeout or disconnect can remove it immediately, even with no deadline.
const MAX_WAITING_PER_ORIGIN = 256;
type StartRequest = () => http.ClientRequest;
type FailRequest = (error: Error, status?: number) => void;
interface WaitingRequest {
  start: StartRequest;
  fail: FailRequest;
}
const originPools = new Map<string, OriginPool>();

class OriginPool {
  active = 0;
  waiting?: Set<WaitingRequest>;

  constructor(private readonly key: string) {}

  schedule(
    limit: number,
    start: StartRequest,
    fail: FailRequest,
  ): (() => void) | undefined {
    if (this.active < limit) {
      this.run(start, fail);
      return;
    }
    const waiting = (this.waiting ??= new Set());
    if (waiting.size >= MAX_WAITING_PER_ORIGIN) {
      fail(new Error("upstream queue full"), 503);
      return;
    }
    const entry = { start, fail };
    waiting.add(entry);
    return () => {
      waiting.delete(entry);
    };
  }

  private run(start: StartRequest, fail: FailRequest): void {
    this.active++;
    try {
      start().once("close", this.onClose);
    } catch (err) {
      queueMicrotask(this.release);
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private readonly onClose = () => {
    // Node emits request close just before marking the keep-alive socket free.
    if (this.waiting?.size) queueMicrotask(this.release);
    else this.release();
  };

  private readonly release = () => {
    this.active--;
    const next = this.waiting?.values().next().value;
    if (next) {
      this.waiting?.delete(next);
      this.run(next.start, next.fail);
    } else if (this.active === 0) {
      originPools.delete(this.key);
    }
  };
}

function poolFor(origin: string): OriginPool {
  // ws/http and wss/https routes share their respective HTTP agents.
  const key = origin.startsWith("ws") ? "http" + origin.slice(2) : origin;
  let pool = originPools.get(key);
  if (!pool) {
    pool = new OriginPool(key);
    originPools.set(key, pool);
  }
  return pool;
}

// Monotonic counter — cheaper than crypto.randomUUID() for a dev tool
let _nextId = 0;
function nextId(): string {
  return String(++_nextId);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Skip hop-by-hop headers (RFC 7230 §6.1) and replace client forwarding headers.
const OMITTED_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

function forwardHeaders(raw: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  // Copy only forwarded fields. Repeated deletes force V8 into dictionary
  // mode on the common path and would change the inspector's input.
  const headers: http.OutgoingHttpHeaders = {};
  for (const key of Object.keys(raw)) {
    if (!OMITTED_HEADERS.has(key)) headers[key] = raw[key];
  }
  const connection = raw.connection;
  if (connection && connection !== "keep-alive") {
    for (const name of connection.split(",")) {
      const key = name.trim().toLowerCase();
      if (key) Reflect.deleteProperty(headers, key);
    }
  }
  return headers;
}

// Idle and unrouted requests still carry all detail fields on the emitter.
const EMPTY_DETAIL = Object.freeze({});

function worktreeErrorPage(worktree: string, target: URL, error: string): string {
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>Worktree Offline</title>
<style>
  body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#e5e5e5}
  .card{max-width:480px;padding:2.5rem;border:1px solid #333;border-radius:12px;text-align:center}
  h1{font-size:1.25rem;color:#f97316;margin:0 0 1rem}
  code{background:#1a1a2e;padding:0.6rem 1rem;border-radius:6px;display:block;margin:1rem 0;color:#60a5fa;font-size:0.9rem;text-align:left}
  .dim{color:#888;font-size:0.85rem}
</style></head>
<body><div class="card">
  <h1>Worktree &ldquo;${escapeHtml(worktree)}&rdquo; is offline</h1>
  <p>Target <strong>${escapeHtml(target.origin)}</strong> is not responding.</p>
  <code>cd worktree-${escapeHtml(worktree)} && pnpm dev</code>
  <p class="dim">${escapeHtml(error)}</p>
</div></body></html>`;
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const pair of header.split(";")) {
    const equals = pair.indexOf("=");
    const name = equals === -1 ? pair : pair.slice(0, equals);
    if (name) cookies[name.trim()] = equals === -1 ? "" : pair.slice(equals + 1).trim();
  }
  return cookies;
}

function parseQuery(url: string | undefined): Record<string, string> {
  if (!url) return {};
  const idx = url.indexOf("?");
  if (idx === -1) return {};
  const params: Record<string, string> = {};
  const search = new URLSearchParams(url.slice(idx + 1));
  for (const [key, value] of search) {
    params[key] = value;
  }
  return params;
}

function headersToRecord(
  raw: http.IncomingHttpHeaders | http.OutgoingHttpHeaders,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value !== undefined) {
      result[key] = value as string | string[];
    }
  }
  return result;
}

export type ProxyEmitter = EventEmitter<ProxyEvents>;

function formatListenError(err: Error, port: number): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") {
    return new Error(
      `port ${port} is already in use (another dev-proxy instance may already be running)`,
    );
  }
  if (code === "EACCES" || code === "EPERM") {
    return new Error(`port ${port} cannot be opened (${err.message})`);
  }
  return err;
}

function normalizeTargetProtocol(protocol: string): "http:" | "https:" {
  return protocol === "https:" || protocol === "wss:" ? "https:" : "http:";
}

function targetPort(target: URL): number {
  const port = target.port;
  if (port) return Number(port);
  return normalizeTargetProtocol(target.protocol) === "https:" ? 443 : 80;
}

function requestTransport(target: URL): {
  request: typeof http.request | typeof https.request;
  agent: http.Agent | https.Agent;
} {
  return normalizeTargetProtocol(target.protocol) === "https:"
    ? { request: https.request, agent: httpsAgent }
    : { request: http.request, agent: httpAgent };
}

function connectToTarget(target: URL, onConnect: () => void): net.Socket | tls.TLSSocket {
  const port = targetPort(target);
  // URL retains IPv6 brackets, but socket APIs expect the bare address.
  const host = target.hostname.startsWith("[")
    ? target.hostname.slice(1, -1)
    : target.hostname;
  if (normalizeTargetProtocol(target.protocol) === "https:") {
    return tls.connect(
      {
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
      },
      onConnect,
    );
  }
  return net.connect(port, host, onConnect);
}

/** Same budget as the HTTP path: TCP connect and the TLS handshake together. */
function connectWithDeadline(
  target: URL,
  connectMs: number | null,
  onConnect: () => void,
): net.Socket | tls.TLSSocket {
  const socket = connectToTarget(target, onConnect);
  if (connectMs === null) return socket;
  const deadline = setTimeout(() => {
    socket.destroy(new Error("upstream connection timed out"));
  }, connectMs);
  deadline.unref();
  const clear = () => {
    clearTimeout(deadline);
  };
  socket.once(socket instanceof tls.TLSSocket ? "secureConnect" : "connect", clear);
  socket.once("close", clear);
  return socket;
}

function createRequestHandler(
  emitter: ProxyEmitter,
  proto: "http" | "https",
  handleControl: (req: http.IncomingMessage, res: http.ServerResponse) => boolean,
  timeouts: UpstreamTimeouts = UPSTREAM_TIMEOUTS,
): (clientReq: http.IncomingMessage, clientRes: http.ServerResponse) => void {
  return (clientReq, clientRes) => {
    // Control API (peer claims) is answered here and never proxied.
    if (handleControl(clientReq, clientRes)) return;

    const raw = clientReq.headers;
    const host = raw.host ?? "";
    const { url: target, worktree } = getTarget(host);
    const start = performance.now();
    const id = nextId();

    // No target resolved — either unregistered worktree or unknown subdomain
    if (!target) {
      const errorMsg = worktree ? "worktree not registered" : "no route configured";
      const event: ProxyRequestEvent = {
        id,
        type: "http",
        protocol: proto,
        timestamp: Date.now(),
        method: clientReq.method ?? "GET",
        url: clientReq.url ?? "/",
        host,
        target: "",
        worktree: worktree ?? undefined,
        error: errorMsg,
        cookies: EMPTY_DETAIL,
        query: EMPTY_DETAIL,
        requestHeaders: EMPTY_DETAIL,
        responseHeaders: EMPTY_DETAIL,
      };
      emitter.emit("request", event);
      emitter.emit("request:error", event);
      if (worktree) {
        clientRes.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
        clientRes.end(worktreeErrorPage(worktree, new URL("http://unknown"), errorMsg));
      } else {
        clientRes.writeHead(502, { "Content-Type": "text/plain" });
        clientRes.end(`Dev proxy: ${errorMsg} for ${host}`);
      }
      return;
    }

    const collectDetail = isDetailActive();
    const event: ProxyRequestEvent = {
      id,
      type: "http",
      protocol: proto,
      timestamp: Date.now(),
      method: clientReq.method ?? "GET",
      url: clientReq.url ?? "/",
      host,
      target: target.origin,
      worktree: worktree ?? undefined,
      cookies: collectDetail ? parseCookies(raw.cookie) : EMPTY_DETAIL,
      query: collectDetail ? parseQuery(clientReq.url) : EMPTY_DETAIL,
      requestHeaders: collectDetail ? headersToRecord(raw) : EMPTY_DETAIL,
      responseHeaders: EMPTY_DETAIL,
    };

    emitter.emit("request", event);

    const headers = forwardHeaders(raw);
    headers["x-forwarded-for"] = clientReq.socket.remoteAddress ?? "127.0.0.1";
    headers["x-forwarded-host"] = host;
    headers["x-forwarded-proto"] = proto;
    // Rewrite Host so Next.js proxy.ts middleware sees the original subdomain
    if (worktree) {
      headers.host = host.replace(`${worktree}--`, "");
    }

    // A single request can surface a terminal event from multiple sources
    // (proxyRes error, proxyReq error, normal completion). Guard so only the
    // first one emits and touches clientRes — otherwise a late error fires a
    // second writeHead/end and throws ERR_HTTP_HEADERS_SENT.
    let settled = false;
    let proxyReq: http.ClientRequest | undefined;
    let cancelWait: (() => void) | undefined;
    let upstreamResponse: http.IncomingMessage | null = null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let timeoutPhase: "connection" | "response headers" | null = null;

    const clearDeadline = () => {
      if (deadline) clearTimeout(deadline);
      deadline = null;
      timeoutPhase = null;
    };
    const failUpstream = (err: Error, status = 502) => {
      clearDeadline();
      if (settled) return;
      settled = true;
      event.error = err.message;
      event.duration = Math.round(performance.now() - start);
      emitter.emit("request:error", event);

      if (clientRes.destroyed) return;
      if (!clientRes.headersSent) {
        if (worktree) {
          clientRes.writeHead(status, {
            "Content-Type": "text/html; charset=utf-8",
          });
          clientRes.end(worktreeErrorPage(worktree, target, err.message));
        } else {
          clientRes.writeHead(status, { "Content-Type": "text/plain" });
          clientRes.end(`Dev proxy: target not ready (${err.message})`);
        }
      } else if (!clientRes.writableEnded) {
        // end() would frame a truncated body as complete (final chunk, or a
        // client left waiting on Content-Length). Resetting signals the abort.
        clientRes.destroy();
      }
    };
    const abortUpstream = (err: Error, status = 502) => {
      cancelWait?.();
      failUpstream(err, status);
      upstreamResponse?.destroy();
      proxyReq?.destroy(err);
    };
    const armDeadline = (ms: number, phase: "connection" | "response headers") => {
      clearDeadline();
      timeoutPhase = phase;
      deadline = setTimeout(() => {
        abortUpstream(new Error(`upstream ${phase} timed out`), 504);
      }, ms);
      deadline.unref();
    };

    const transport = requestTransport(target);
    // Register before headers arrive. A cancelled browser request must not
    // occupy an agent slot while an upstream is still compiling or stalled.
    const cancelUpstream = () => {
      if (settled || clientRes.writableFinished) return;
      abortUpstream(new Error("client disconnected"));
    };
    clientRes.once("close", cancelUpstream);
    // Not once(): each write after end() emits its own error, and a second one
    // without a listener would crash the proxy.
    clientRes.on("error", cancelUpstream);

    const startRequest = () => {
      cancelWait = undefined;
      proxyReq = transport.request(
        {
          hostname: target.hostname,
          port: targetPort(target),
          path: clientReq.url,
          method: clientReq.method,
          headers,
          agent: transport.agent,
        },
        (proxyRes) => {
          clearDeadline();
          upstreamResponse = proxyRes;
          if (settled || clientRes.destroyed) {
            proxyRes.destroy();
            return;
          }
          // Track response body size, emit once on end
          let responseSize = 0;
          proxyRes.on("data", (chunk: Buffer) => {
            responseSize += chunk.length;
          });
          proxyRes.on("end", () => {
            if (settled) return;
            settled = true;
            event.statusCode = proxyRes.statusCode;
            event.duration = Math.round(performance.now() - start);
            if (collectDetail) event.responseHeaders = headersToRecord(proxyRes.headers);
            event.responseSize = responseSize;
            emitter.emit("request:complete", event);
          });
          proxyRes.on("error", failUpstream);

          clientRes.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(clientRes);
        },
      );

      // A reused socket is already connected. For new sockets keep any
      // existing queue deadline so waiting and connecting share one budget.
      if (proxyReq.reusedSocket) {
        clearDeadline();
      } else if (timeouts.connectMs !== null) {
        if (!deadline) armDeadline(timeouts.connectMs, "connection");
        proxyReq.once("socket", (socket) => {
          const connected = () => {
            if (timeoutPhase === "connection") clearDeadline();
          };
          if (socket.connecting) {
            socket.once(
              socket instanceof tls.TLSSocket ? "secureConnect" : "connect",
              connected,
            );
          } else {
            connected();
          }
        });
      }
      // Upload time and response streaming (including SSE) have no deadline.
      proxyReq.once("finish", () => {
        if (!settled && !upstreamResponse && timeouts.responseHeadersMs !== null)
          armDeadline(timeouts.responseHeadersMs, "response headers");
      });

      proxyReq.on("error", failUpstream);

      clientReq.pipe(proxyReq);
      return proxyReq;
    };
    cancelWait = poolFor(event.target).schedule(
      transport.agent.maxSockets,
      startRequest,
      failUpstream,
    );
    if (cancelWait && timeouts.connectMs !== null) {
      armDeadline(timeouts.connectMs, "connection");
    }
  };
}

function createUpgradeHandler(
  emitter: ProxyEmitter,
  proto: "http" | "https",
  timeouts: UpstreamTimeouts = UPSTREAM_TIMEOUTS,
): (clientReq: http.IncomingMessage, clientSocket: net.Socket, head: Buffer) => void {
  return (clientReq, clientSocket, head) => {
    const { url: target, worktree } = getTarget(clientReq.headers.host ?? "");
    const host = clientReq.headers.host ?? "";

    // No target resolved — close socket immediately
    if (!target) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const id = nextId();
    const wsStart = performance.now();

    const wsEvent: ProxyWsEvent = {
      id,
      type: "ws",
      protocol: proto === "https" ? "wss" : "ws",
      timestamp: Date.now(),
      url: clientReq.url ?? "/",
      host,
      target: target.origin,
      worktree: worktree ?? undefined,
      status: "open",
    };

    emitter.emit("ws", wsEvent);

    // Rewrite Host header for worktree routing
    if (worktree) {
      clientReq.headers.host = host.replace(`${worktree}--`, "");
    }

    let closed = false;
    const emitClose = (error?: string) => {
      if (closed) return;
      closed = true;
      const closeEvent: ProxyWsEvent = {
        ...wsEvent,
        status: error ? "error" : "closed",
        error,
        duration: Math.round(performance.now() - wsStart),
      };
      emitter.emit("ws", closeEvent);
    };

    // Guard: bail out if the client already disconnected during routing
    if (clientSocket.destroyed) {
      emitClose("client disconnected before upgrade");
      return;
    }

    const proxySocket = connectWithDeadline(target, timeouts.connectMs, () => {
      const reqHeaders = [`${clientReq.method} ${clientReq.url} HTTP/1.1`];
      for (const [key, value] of Object.entries(clientReq.headers)) {
        if (
          value &&
          key !== "x-forwarded-for" &&
          key !== "x-forwarded-host" &&
          key !== "x-forwarded-proto"
        ) {
          reqHeaders.push(`${key}: ${Array.isArray(value) ? value.join(", ") : value}`);
        }
      }
      reqHeaders.push(
        `x-forwarded-for: ${clientReq.socket.remoteAddress ?? "127.0.0.1"}`,
      );
      reqHeaders.push(`x-forwarded-host: ${clientReq.headers.host ?? ""}`);
      reqHeaders.push(`x-forwarded-proto: ${proto}`);
      proxySocket.write(reqHeaders.join("\r\n") + "\r\n\r\n");
      if (head.length) proxySocket.write(head);

      proxySocket.pipe(clientSocket);
      clientSocket.pipe(proxySocket);
    });

    // Register error handler immediately to prevent unhandled errors
    // between socket creation and the onConnect callback
    proxySocket.on("error", (err: Error) => {
      emitClose(err.message);
      clientSocket.destroy();
    });

    proxySocket.on("close", () => {
      emitClose();
    });
    clientSocket.on("close", () => {
      emitClose();
      proxySocket.destroy();
    });
    clientSocket.on("error", (err) => {
      emitClose(err.message);
      proxySocket.destroy();
    });
  };
}

export function createProxyServer(): {
  /** `null` when the HTTP listener is turned off (`port: false`). */
  server: http.Server | null;
  httpsServer: https.Server | null;
  emitter: ProxyEmitter;
} {
  const emitter: ProxyEmitter = new EventEmitter();
  const handleControl = createControlHandler(ensurePeerToken());

  let server: http.Server | null = null;
  if (PROXY_PORT !== null) {
    server = http.createServer(createRequestHandler(emitter, "http", handleControl));
    server.on("upgrade", createUpgradeHandler(emitter, "http"));
    server.on("error", (err) => {
      console.error(`[dev-proxy] HTTP server error: ${err.message}`);
    });
  }

  let httpsServer: https.Server | null = null;
  const certs = resolveCerts(CERT_PATH, KEY_PATH);
  if (certs) {
    try {
      const cert = fs.readFileSync(certs.certPath);
      const key = fs.readFileSync(certs.keyPath);
      httpsServer = https.createServer(
        { cert, key },
        createRequestHandler(emitter, "https", handleControl),
      );
      httpsServer.on("upgrade", createUpgradeHandler(emitter, "https"));
      httpsServer.on("error", (err) => {
        console.error(`[dev-proxy] HTTPS server error: ${err.message}`);
      });
      watchCerts(httpsServer, certs);
    } catch (err) {
      console.error(
        `[dev-proxy] HTTPS disabled — failed to read certificates: ${(err as Error).message}`,
      );
    }
  }

  return { server, httpsServer, emitter };
}

/** How often to stat the certificate for changes (renewals are rare; keep it cheap). */
const CERT_WATCH_INTERVAL_MS = 60_000;

/**
 * Re-read the cert/key pair and swap it into the running HTTPS server.
 * Existing connections keep their context; new handshakes get the new one.
 * On any failure the server keeps serving the previous certificate.
 */
function reloadCerts(
  httpsServer: Pick<https.Server, "setSecureContext">,
  certs: { certPath: string; keyPath: string },
): boolean {
  try {
    const cert = fs.readFileSync(certs.certPath);
    const key = fs.readFileSync(certs.keyPath);
    httpsServer.setSecureContext({ cert, key });
    console.warn("[dev-proxy] TLS certificate reloaded");
    return true;
  } catch (err) {
    console.error(
      `[dev-proxy] TLS certificate reload failed — keeping the previous one: ${(err as Error).message}`,
    );
    return false;
  }
}

/**
 * Pick up renewed certificates without a restart (e.g. certbot replacing the
 * files behind `live/*.pem`). `fs.watchFile` stats the path on an interval and
 * follows symlinks, which `fs.watch` does not reliably do across platforms.
 */
function watchCerts(
  httpsServer: https.Server,
  certs: { certPath: string; keyPath: string },
): void {
  const onChange = (curr: fs.Stats, prev: fs.Stats) => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.ino !== prev.ino) {
      reloadCerts(httpsServer, certs);
    }
  };
  fs.watchFile(
    certs.certPath,
    { interval: CERT_WATCH_INTERVAL_MS, persistent: false },
    onChange,
  );
  httpsServer.once("close", () => {
    fs.unwatchFile(certs.certPath, onChange);
  });
}

/** Destroy keep-alive agents to close lingering sockets on shutdown. */
export function destroyAgents(): void {
  for (const pool of originPools.values()) {
    if (!pool.waiting) continue;
    for (const request of pool.waiting)
      request.fail(new Error("proxy shutting down"), 503);
    pool.waiting.clear();
  }
  httpAgent.destroy();
  httpsAgent.destroy();
}

export function startProxyServer(
  server: http.Server | null,
  httpsServer: https.Server | null,
): Promise<void> {
  if (!server && !httpsServer) {
    return Promise.reject(
      new Error(
        "nothing to listen on — port is off and no certificate was found for HTTPS",
      ),
    );
  }
  return new Promise((resolve, reject) => {
    const fail = (err: Error, port: number) => {
      try {
        server?.close();
      } catch {
        /* ignored: best-effort cleanup */
      }
      try {
        httpsServer?.close();
      } catch {
        /* ignored: best-effort cleanup */
      }
      reject(formatListenError(err, port));
    };

    const failHttps = (err: Error) => {
      fail(err, HTTPS_PORT);
    };
    const listenHttps = () => {
      if (!httpsServer) {
        resolve();
        return;
      }
      httpsServer.once("error", failHttps);
      httpsServer.listen(HTTPS_PORT, () => {
        httpsServer.off("error", failHttps);
        resolve();
      });
    };

    if (!server) {
      listenHttps();
      return;
    }
    const failHttp = (err: Error) => {
      fail(err, PROXY_PORT ?? 0);
    };
    server.once("error", failHttp);
    server.listen(PROXY_PORT ?? 0, () => {
      server.off("error", failHttp);
      listenHttps();
    });
  });
}

function resetNextId(): void {
  _nextId = 0;
}

export const __testing = {
  reloadCerts,
  escapeHtml,
  forwardHeaders,
  parseCookies,
  parseQuery,
  headersToRecord,
  formatListenError,
  normalizeTargetProtocol,
  targetPort,
  worktreeErrorPage,
  requestTransport,
  poolFor,
  originPools,
  MAX_WAITING_PER_ORIGIN,
  connectToTarget,
  createRequestHandler,
  createUpgradeHandler,
  nextId,
  resetNextId,
};
