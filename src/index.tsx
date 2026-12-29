process.title = "dev-proxy";

import { watch } from "node:fs";
import { basename, dirname } from "node:path";
import { render } from "ink";
import { watchForUpdates, type UpdateNotice } from "./cli/update-check.js";
import {
  reloadConfig,
  config,
  CONFIG_DIR,
  GLOBAL_CONFIG_PATH,
  PROJECT_CONFIG_NAME,
} from "./proxy/config.js";
import { rebuildRoutes } from "./proxy/routes.js";
import { loadRegistry, stopRegistry } from "./proxy/worktrees.js";
import { loadPeers, startPeerProbes, stopPeerProbes, PEERS_PATH } from "./proxy/peers.js";
import { loadDevices, PEER_DEVICES_PATH } from "./proxy/pairing.js";
import { createProxyServer, startProxyServer, destroyAgents } from "./proxy/server.js";
import { pushHttp, pushWs } from "./store.js";
import { App } from "./components/app.js";

loadRegistry();
loadPeers();
loadDevices();

const { server, httpsServer, emitter } = createProxyServer();
let shuttingDown = false;

emitter.on("request", (event) => {
  pushHttp(event);
});
emitter.on("request:complete", (event) => {
  pushHttp(event);
});
emitter.on("request:error", (event) => {
  pushHttp(event);
});
emitter.on("ws", (event) => {
  pushWs(event);
});

try {
  await startProxyServer(server, httpsServer);
} catch (err) {
  console.error(`[dev-proxy] Failed to start: ${(err as Error).message}`);
  process.exit(1);
}

// ── Alternate screen buffer (fullscreen) ─────────────────────
process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H");

// ── Synchronized output wrapper ──────────────────────────────
// Buffers all stdout.write calls within the same event-loop tick and
// flushes them as a single atomic frame wrapped in DEC synchronized
// output markers (mode 2026). This prevents the terminal from painting
// intermediate states (cursor moves, partial line rewrites) which the
// user would perceive as flicker.
// Supported: iTerm2, kitty, WezTerm, Alacritty, Windows Terminal, etc.
// Unsupported terminals safely ignore the escape sequences.
const _raw = process.stdout.write.bind(process.stdout);
const MAX_BUF = 100;
let _buf: string[] = [];
let _pending = false;
let altScreenActive = true;

process.stdout.write = ((
  chunk: unknown,
  encodingOrCb?: BufferEncoding | ((err?: Error) => void),
  cb?: (err?: Error) => void,
): boolean => {
  _buf.push(
    typeof chunk === "string"
      ? chunk
      : Buffer.isBuffer(chunk)
        ? chunk.toString(typeof encodingOrCb === "string" ? encodingOrCb : "utf-8")
        : String(chunk),
  );

  // Force early flush if buffer grows too large
  if (_buf.length >= MAX_BUF) {
    flushBufferedFrame();
    return true;
  }

  if (!_pending) {
    _pending = true;
    setImmediate(() => {
      try {
        const frame = _buf.join("");
        _buf = [];
        if (frame) _raw("\x1b[?2026h" + frame + "\x1b[?2026l");
      } catch {
        // stdout closed or broken — drop the frame silently
      } finally {
        _pending = false;
      }
    });
  }

  const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
  if (callback) callback();
  return true;
}) satisfies typeof process.stdout.write;

/** Flush any buffered frame immediately via _raw (bypass setImmediate) */
function flushBufferedFrame() {
  try {
    if (_buf.length > 0) {
      const frame = _buf.join("");
      _buf = [];
      if (frame) _raw(frame);
    }
  } catch {
    /* ignored: stdout may be closed during shutdown */
  }
  _pending = false;
}

const httpsEnabled = httpsServer !== null;
const app = render(<App httpsEnabled={httpsEnabled} />, { patchConsole: false });
let update: UpdateNotice | null = null;
const stopUpdates = watchForUpdates(CONFIG_DIR, (notice) => {
  if (notice?.label === update?.label) return;
  update = notice;
  app.rerender(<App httpsEnabled={httpsEnabled} update={update} />);
});

// ── Config hot-reload ───────────────────────────────────────
const configWatchers: ReturnType<typeof watch>[] = [];
let configDebounce: ReturnType<typeof setTimeout> | null = null;
let reloadGeneration = 0;

function onConfigChange(): void {
  if (configDebounce) clearTimeout(configDebounce);
  configDebounce = setTimeout(() => {
    const generation = ++reloadGeneration;
    void reloadConfig()
      .then(() => {
        if (generation === reloadGeneration && !shuttingDown) rebuildRoutes();
      })
      .catch(() => {
        /* config reload failure is non-fatal */
      });
  }, 150);
}

let peersDebounce: ReturnType<typeof setTimeout> | null = null;
function watchPeersFile(): void {
  try {
    const w = watch(dirname(PEERS_PATH), (_event, filename) => {
      if (filename !== basename(PEERS_PATH) && filename !== basename(PEER_DEVICES_PATH))
        return;
      if (peersDebounce) clearTimeout(peersDebounce);
      peersDebounce = setTimeout(() => {
        loadPeers();
        loadDevices();
      }, 150);
    });
    w.on("error", () => {
      /* intentional: watcher errors are non-fatal */
    });
    configWatchers.push(w);
  } catch {
    /* directory doesn't exist — skip */
  }
}

function watchFile(dir: string, base: string): void {
  try {
    const w = watch(dir, (_event, filename) => {
      if (filename === base) onConfigChange();
    });
    w.on("error", () => {
      /* intentional: watcher errors are non-fatal */
    });
    configWatchers.push(w);
  } catch {
    /* directory doesn't exist — skip */
  }
}

// Watch global config
watchFile(dirname(GLOBAL_CONFIG_PATH), basename(GLOBAL_CONFIG_PATH));

// Peer claims and paired machines: the control API updates the in-memory
// state directly, but the files are also edited by hand, by another root
// process, or by `peer revoke`.
watchPeersFile();
startPeerProbes();

// Worktree state has its own registry watcher; changing ports does not require
// evaluating every project's JS config again.
for (const project of config.projects) {
  // Watch the primary config file (JS or legacy JSON)
  watchFile(dirname(project.configPath), basename(project.configPath));
  // Keep watching legacy settings while projects are migrating.
  if (project.configType === "js") {
    watchFile(project.path, PROJECT_CONFIG_NAME);
  }
}

// ── Graceful shutdown ────────────────────────────────────────
function restoreTerminal() {
  if (!altScreenActive) return;
  altScreenActive = false;
  _raw("\x1b[?1049l");
}

function shutdown(code = 0, reason?: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopUpdates();

  for (const w of configWatchers) w.close();
  if (configDebounce) clearTimeout(configDebounce);
  if (peersDebounce) clearTimeout(peersDebounce);
  stopRegistry();
  stopPeerProbes();
  try {
    app.unmount();
  } catch {
    /* ignored: best-effort cleanup */
  }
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
  destroyAgents();
  // Drain any buffered frame before leaving alternate screen
  flushBufferedFrame();
  restoreTerminal();
  if (update && code === 0 && process.stderr.isTTY) {
    // Leave the command available for copying after the alternate screen closes.
    process.stderr.write(`\n${update.label}\n${update.command}\n`);
  }
  if (reason) {
    console.error(`[dev-proxy] Shutdown: ${reason} (exit ${code})`);
  }
  process.exit(code);
}

// In raw mode Ink handles Ctrl+C itself, without sending the process SIGINT.
void app.waitUntilExit().then(
  () => {
    shutdown();
  },
  (error: unknown) => {
    shutdown(1, error instanceof Error ? error.message : String(error));
  },
);

process.on("SIGINT", () => {
  shutdown(0, "SIGINT");
});
process.on("SIGTERM", () => {
  shutdown(0, "SIGTERM");
});
process.on("SIGHUP", () => {
  shutdown(0, "SIGHUP");
});
process.on("uncaughtException", (err, origin) => {
  flushBufferedFrame();
  restoreTerminal();
  console.error(
    `[dev-proxy] Uncaught exception (${origin}): ${err.stack ?? err.message}`,
  );
  shutdown(1, "uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  const message =
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  flushBufferedFrame();
  restoreTerminal();
  console.error(`[dev-proxy] Unhandled rejection: ${message}`);
  shutdown(1, "unhandledRejection");
});
