import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Real fs for creating temp test files (separate from mocked fs)
// oxlint-disable-next-line typescript/consistent-type-imports
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

// ── Mocks ───────────────────────────────────────────────────
// Must be set up before importing the module under test.

const fsMock = {
  existsSync: vi.fn<(p: string) => boolean>(),
  readFileSync: vi.fn<(p: string, enc: string) => string>(),
};

vi.mock("node:fs", () => ({
  default: fsMock,
  ...fsMock,
}));

vi.mock("node:url", () => ({
  pathToFileURL: (p: string) => new URL(`file://${p}`),
}));

// Now import after mocks are in place
const mod = await import("./config.js");
const { __testing, CONFIG_DIR, GLOBAL_CONFIG_PATH, PROJECT_CONFIG_NAME, reloadConfig } =
  mod;

const {
  parsePort,
  parseOptionalPort,
  parseTimeout,
  resolveFilePath,
  loadJson,
  loadProjectConfig,
  loadConfig,
  resolveProjectConfigFile,
  loadJsConfig,
} = __testing;

// ── Lifecycle ──────────────────────────────────────────────

beforeEach(() => {
  fsMock.existsSync.mockReset();
  fsMock.readFileSync.mockReset();
});

// ── Tests ──────────────────────────────────────────────────

describe("parsePort", () => {
  it("returns fallback for undefined", () => {
    expect(parsePort("test", undefined, 3000)).toBe(3000);
  });

  it("accepts valid port", () => {
    expect(parsePort("test", 8080, 3000)).toBe(8080);
  });

  it("accepts port 1 (minimum)", () => {
    expect(parsePort("test", 1, 3000)).toBe(1);
  });

  it("accepts port 65535 (maximum)", () => {
    expect(parsePort("test", 65535, 3000)).toBe(65535);
  });

  it("rejects port 0 and returns fallback", () => {
    expect(parsePort("test", 0, 3000)).toBe(3000);
  });

  it("rejects negative port", () => {
    expect(parsePort("test", -1, 3000)).toBe(3000);
  });

  it("rejects port > 65535", () => {
    expect(parsePort("test", 70000, 3000)).toBe(3000);
  });

  it("rejects non-integer", () => {
    expect(parsePort("test", 3.14, 3000)).toBe(3000);
  });

  it("rejects NaN", () => {
    expect(parsePort("test", NaN, 3000)).toBe(3000);
  });

  it("rejects Infinity", () => {
    expect(parsePort("test", Infinity, 3000)).toBe(3000);
  });

  it("logs error with label when rejecting", () => {
    parsePort("httpsPort", 99999, 3443);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("httpsPort"));
  });

  it("rejects non-numbers", () => {
    expect(parsePort("port", "3000", 3000)).toBe(3000);
    expect(parsePort("port", true, 3000)).toBe(3000);
  });
});

describe("parseOptionalPort", () => {
  it("maps false to null (listener off) and otherwise parses like a port", () => {
    expect(parseOptionalPort("port", false, 3000)).toBeNull();
    expect(parseOptionalPort("port", undefined, 3000)).toBe(3000);
    expect(parseOptionalPort("port", 80, 3000)).toBe(80);
    expect(parseOptionalPort("port", "off", 3000)).toBe(3000);
  });
});

describe("parseTimeout", () => {
  it("reads seconds into milliseconds and maps false to no deadline", () => {
    expect(parseTimeout("t", undefined, 10)).toBe(10_000);
    expect(parseTimeout("t", 2.5, 10)).toBe(2500);
    expect(parseTimeout("t", false, 10)).toBeNull();
  });

  it("falls back on anything that is not a positive number of seconds", () => {
    for (const raw of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "30", null, true]) {
      expect(parseTimeout("timeouts.connect", raw, 10), String(raw)).toBe(10_000);
    }
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring timeouts.connect"),
    );
  });
});

describe("resolveFilePath", () => {
  it("returns undefined for undefined input", () => {
    expect(resolveFilePath(undefined, "/base/config.json")).toBeUndefined();
  });

  it("returns undefined for empty string", () => {
    expect(resolveFilePath("", "/base/config.json")).toBeUndefined();
  });

  it("returns absolute path as-is", () => {
    expect(resolveFilePath("/etc/certs/cert.pem", "/base/config.json")).toBe(
      "/etc/certs/cert.pem",
    );
  });

  it("resolves relative path against base directory", () => {
    const result = resolveFilePath("certs/cert.pem", "/home/user/.dev-proxy/config.json");
    expect(result).toBe("/home/user/.dev-proxy/certs/cert.pem");
  });
});

// ── loadJson ───────────────────────────────────────────────

describe("loadJson", () => {
  it("returns parsed JSON object for valid file", () => {
    fsMock.existsSync.mockReturnValue(true);
    fsMock.readFileSync.mockReturnValue('{"domain":"example.dev","port":8080}');

    const result = loadJson("/some/config.json");

    expect(result).toEqual({ domain: "example.dev", port: 8080 });
    expect(fsMock.existsSync).toHaveBeenCalledWith("/some/config.json");
    expect(fsMock.readFileSync).toHaveBeenCalledWith("/some/config.json", "utf-8");
  });

  it("returns null when file does not exist", () => {
    fsMock.existsSync.mockReturnValue(false);

    const result = loadJson("/missing/config.json");

    expect(result).toBeNull();
    expect(fsMock.readFileSync).not.toHaveBeenCalled();
  });

  it("returns null and logs error for invalid JSON", () => {
    fsMock.existsSync.mockReturnValue(true);
    fsMock.readFileSync.mockReturnValue("{not valid json}");

    const result = loadJson("/bad/config.json");

    expect(result).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to parse /bad/config.json"),
    );
  });

  it("returns null for empty file", () => {
    fsMock.existsSync.mockReturnValue(true);
    fsMock.readFileSync.mockReturnValue("");

    const result = loadJson("/empty/config.json");

    expect(result).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to parse /empty/config.json"),
    );
  });
});

// ── loadProjectConfig ──────────────────────────────────────

describe("loadProjectConfig", () => {
  it("returns routes and worktrees from valid .dev-proxy.json", async () => {
    const projectDir = "/projects/my-app";
    const configPath = `${projectDir}/${PROJECT_CONFIG_NAME}`;
    const rawConfig = {
      routes: { app: "http://localhost:3000", api: "http://localhost:4000" },
      worktrees: { feature: { ports: { app: 3001, api: 4001 } } },
    };

    fsMock.existsSync.mockImplementation((p: string) => p === configPath);
    fsMock.readFileSync.mockReturnValue(JSON.stringify(rawConfig));

    const result = await loadProjectConfig(projectDir);

    expect(result).toEqual({
      path: projectDir,
      configPath,
      configType: "json",
      routes: rawConfig.routes,
      worktrees: rawConfig.worktrees,
    });
  });

  it("returns null when config file does not exist", async () => {
    fsMock.existsSync.mockReturnValue(false);

    const result = await loadProjectConfig("/projects/missing");

    expect(result).toBeNull();
  });

  it("defaults missing routes to empty object", async () => {
    const projectDir = "/projects/no-routes";
    const configPath = `${projectDir}/${PROJECT_CONFIG_NAME}`;

    fsMock.existsSync.mockImplementation((p: string) => p === configPath);
    fsMock.readFileSync.mockReturnValue(
      JSON.stringify({ worktrees: { feat: { port: 5000 } } }),
    );

    const result = await loadProjectConfig(projectDir);

    expect(result).not.toBeNull();
    expect(result?.routes).toEqual({});
    expect(result?.worktrees).toEqual({ feat: { port: 5000 } });
  });

  it("defaults missing worktrees to empty object", async () => {
    const projectDir = "/projects/no-worktrees";
    const configPath = `${projectDir}/${PROJECT_CONFIG_NAME}`;

    fsMock.existsSync.mockImplementation((p: string) => p === configPath);
    fsMock.readFileSync.mockReturnValue(
      JSON.stringify({ routes: { web: "http://localhost:3000" } }),
    );

    const result = await loadProjectConfig(projectDir);

    expect(result).not.toBeNull();
    expect(result?.routes).toEqual({ web: "http://localhost:3000" });
    expect(result?.worktrees).toEqual({});
  });
});

// ── resolveProjectConfigFile ─────────────────────────────────

describe("resolveProjectConfigFile", () => {
  it("returns js type when dev-proxy.config.mjs exists", () => {
    fsMock.existsSync.mockImplementation(
      (p: string) => p === "/app/dev-proxy.config.mjs",
    );
    const result = resolveProjectConfigFile("/app");
    expect(result).toEqual({ type: "js", path: "/app/dev-proxy.config.mjs" });
  });

  it("returns js type when dev-proxy.config.js exists", () => {
    fsMock.existsSync.mockImplementation((p: string) => p === "/app/dev-proxy.config.js");
    const result = resolveProjectConfigFile("/app");
    expect(result).toEqual({ type: "js", path: "/app/dev-proxy.config.js" });
  });

  it("returns json type when only .dev-proxy.json exists", () => {
    fsMock.existsSync.mockImplementation((p: string) => p === "/app/.dev-proxy.json");
    const result = resolveProjectConfigFile("/app");
    expect(result).toEqual({ type: "json", path: "/app/.dev-proxy.json" });
  });

  it("returns null when no config file exists", () => {
    fsMock.existsSync.mockReturnValue(false);
    expect(resolveProjectConfigFile("/app")).toBeNull();
  });

  it("prefers JS config over JSON", () => {
    fsMock.existsSync.mockReturnValue(true);
    const result = resolveProjectConfigFile("/app");
    expect(result?.type).toBe("js");
  });
});

// ── loadJsConfig ─────────────────────────────────────────────

describe("loadJsConfig", () => {
  it("discards module state after each load instead of retaining import revisions", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    realFs.writeFileSync(
      configPath,
      `
      globalThis.__devProxyConfigLoads = (globalThis.__devProxyConfigLoads ?? 0) + 1;
      export default { routes: { api: "http://localhost:" + (4000 + globalThis.__devProxyConfigLoads) } };
    `,
    );
    try {
      for (let i = 0; i < 5; i++) {
        expect(await loadJsConfig(configPath)).toMatchObject({
          routes: { api: "http://localhost:4001" },
        });
        await delay(2);
      }
    } finally {
      Reflect.deleteProperty(globalThis, "__devProxyConfigLoads");
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("reloads relative imports along with the project config", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    const dependency = join(tmpDir, "routes.mjs");
    realFs.writeFileSync(
      configPath,
      'import routes from "./routes.mjs"; export default { routes };',
    );
    try {
      realFs.writeFileSync(
        dependency,
        'export default { api: "http://localhost:4000" };',
      );
      expect(await loadJsConfig(configPath)).toMatchObject({
        routes: { api: "http://localhost:4000" },
      });
      realFs.writeFileSync(
        dependency,
        'export default { api: "http://localhost:4001" };',
      );
      await delay(2);
      expect(await loadJsConfig(configPath)).toMatchObject({
        routes: { api: "http://localhost:4001" },
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("bounds configuration evaluation time", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    realFs.writeFileSync(
      configPath,
      "await new Promise(r => setTimeout(r, 300)); export default { routes: {} };",
    );
    try {
      expect(await loadJsConfig(configPath, 50)).toBeNull();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("timed out"));
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("returns null and logs error for non-existent file", async () => {
    const result = await loadJsConfig("/nonexistent/dev-proxy.config.js");
    expect(result).toBeNull();
  });

  it("loads named config exports without trying to transfer unrelated functions", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    realFs.writeFileSync(
      configPath,
      'export const routes = { api: "http://localhost:4000" }; export const helper = () => 1;',
    );
    try {
      expect(await loadJsConfig(configPath)).toEqual({
        routes: { api: "http://localhost:4000" },
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("reports a config that exits without returning instead of waiting for the deadline", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    realFs.writeFileSync(configPath, "process.exit(0);");
    try {
      expect(await loadJsConfig(configPath)).toBeNull();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("exited before returning"),
      );
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("stops background work created by a config after loading it", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    const activityPath = join(tmpDir, "activity.txt");
    realFs.writeFileSync(activityPath, "");
    realFs.writeFileSync(
      configPath,
      `
      import { appendFileSync } from "node:fs";
      setInterval(() => appendFileSync(${JSON.stringify(activityPath)}, "."), 20);
      export default { routes: {} };
    `,
    );
    try {
      expect(await loadJsConfig(configPath)).toEqual({ routes: {} });
      const activity = realFs.readFileSync(activityPath, "utf-8");
      await delay(80);
      expect(realFs.readFileSync(activityPath, "utf-8")).toBe(activity);
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("accepts URL objects and drops functions instead of failing to clone them", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    realFs.writeFileSync(
      configPath,
      `export default {
        routes: { web: new URL("http://localhost:3000") },
        worktreeConfig: { directory: "../wt", portRange: [4000, 4100], describe() {} },
      };`,
    );
    try {
      expect(await loadJsConfig(configPath)).toEqual({
        routes: { web: "http://localhost:3000/" },
        worktreeConfig: { directory: "../wt", portRange: [4000, 4100] },
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("loads routes from a real JS config file", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.js");
    realFs.writeFileSync(
      configPath,
      'export default { routes: { api: "http://localhost:4000" } };\n',
    );

    try {
      const result = await loadJsConfig(configPath);
      expect(result).toEqual({ routes: { api: "http://localhost:4000" } });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });
});

// ── loadProjectConfig with JS config ─────────────────────────

describe("loadProjectConfig (JS config path)", () => {
  it("loads routes from JS config and worktrees from legacy .dev-proxy.json", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    const jsonPath = join(tmpDir, ".dev-proxy.json");
    realFs.writeFileSync(
      jsPath,
      'export default { routes: { web: "http://localhost:3000" } };\n',
    );
    realFs.writeFileSync(
      jsonPath,
      JSON.stringify({ worktrees: { feat: { port: 5000 } } }),
    );

    // Mock existsSync to return true for both config files in tmpDir
    fsMock.existsSync.mockImplementation((p: string) => p === jsPath || p === jsonPath);
    fsMock.readFileSync.mockImplementation((p: string) => {
      if (p === jsonPath) return JSON.stringify({ worktrees: { feat: { port: 5000 } } });
      return "";
    });

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result).not.toBeNull();
      expect(result?.configType).toBe("js");
      expect(result?.routes).toEqual({ web: "http://localhost:3000" });
      expect(result?.worktrees).toEqual({ feat: { port: 5000 } });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("prefers .dev-proxy.worktrees.json over legacy .dev-proxy.json", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    const worktreesPath = join(tmpDir, ".dev-proxy.worktrees.json");
    const legacyPath = join(tmpDir, ".dev-proxy.json");
    realFs.writeFileSync(jsPath, "export default { routes: {} };\n");

    fsMock.existsSync.mockImplementation(
      (p: string) => p === jsPath || p === worktreesPath || p === legacyPath,
    );
    fsMock.readFileSync.mockImplementation((p: string) => {
      if (p === worktreesPath) {
        return JSON.stringify({ worktrees: { winner: { port: 4000 } } });
      }
      if (p === legacyPath) {
        return JSON.stringify({ worktrees: { loser: { port: 9999 } } });
      }
      return "";
    });

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result?.worktrees).toEqual({ winner: { port: 4000 } });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("returns null when JS config fails to load", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    realFs.writeFileSync(jsPath, "this is not valid javascript }{{{");

    fsMock.existsSync.mockImplementation((p: string) => p === jsPath);

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result).toBeNull();
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("loads worktreeConfig from JS config when present", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    realFs.writeFileSync(
      jsPath,
      `export default {
        routes: { app: "http://localhost:3000" },
        worktreeConfig: { portRange: [4001, 5000], directory: "../app-{branch}" },
      };\n`,
    );

    fsMock.existsSync.mockImplementation((p: string) => p === jsPath);

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result?.worktreeConfig).toEqual({
        portRange: [4001, 5000],
        directory: "../app-{branch}",
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("falls back to legacy .dev-proxy.json worktreeConfig when JS config has none", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    const legacyPath = join(tmpDir, ".dev-proxy.json");
    realFs.writeFileSync(jsPath, "export default { routes: {} };\n");

    fsMock.existsSync.mockImplementation((p: string) => p === jsPath || p === legacyPath);
    fsMock.readFileSync.mockImplementation((p: string) => {
      if (p === legacyPath) {
        return JSON.stringify({
          worktreeConfig: { portRange: [4001, 5000], directory: "../legacy-{branch}" },
        });
      }
      return "";
    });

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result?.worktreeConfig).toEqual({
        portRange: [4001, 5000],
        directory: "../legacy-{branch}",
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("prefers JS config worktreeConfig over legacy .dev-proxy.json", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const jsPath = join(tmpDir, "dev-proxy.config.js");
    const legacyPath = join(tmpDir, ".dev-proxy.json");
    realFs.writeFileSync(
      jsPath,
      `export default {
        routes: {},
        worktreeConfig: { portRange: [6000, 7000], directory: "../mjs-{branch}" },
      };\n`,
    );

    fsMock.existsSync.mockImplementation((p: string) => p === jsPath || p === legacyPath);
    fsMock.readFileSync.mockImplementation((p: string) => {
      if (p === legacyPath) {
        return JSON.stringify({
          worktreeConfig: { portRange: [1000, 2000], directory: "../legacy-{branch}" },
        });
      }
      return "";
    });

    try {
      const result = await loadProjectConfig(tmpDir);
      expect(result?.worktreeConfig).toEqual({
        portRange: [6000, 7000],
        directory: "../mjs-{branch}",
      });
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });
});

// ── loadConfig ─────────────────────────────────────────────

describe("loadConfig", () => {
  it("returns default values when no global config exists", async () => {
    fsMock.existsSync.mockReturnValue(false);

    const result = await loadConfig();

    expect(result).toEqual({
      domain: "localhost",
      port: 3000,
      httpsPort: 3443,
      certPath: undefined,
      keyPath: undefined,
      timeouts: { connectMs: 10_000, responseHeadersMs: 60_000 },
      projects: [],
    });
  });

  it("reads upstream timeouts in seconds, with false disabling one", async () => {
    fsMock.existsSync.mockImplementation((p: string) => p === GLOBAL_CONFIG_PATH);
    fsMock.readFileSync.mockReturnValue(
      JSON.stringify({ timeouts: { connect: 2.5, responseHeaders: false } }),
    );

    expect((await loadConfig()).timeouts).toEqual({
      connectMs: 2500,
      responseHeadersMs: null,
    });
  });

  it("evaluates JS project configs concurrently and keeps registration order", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const first = join(tmpDir, "first");
    const second = join(tmpDir, "second");
    const marker = join(tmpDir, "second-started");
    realFs.mkdirSync(first);
    realFs.mkdirSync(second);
    // The first config only finishes once the second has started, so loading
    // them one after another would time it out.
    realFs.writeFileSync(
      join(first, "dev-proxy.config.mjs"),
      `import { existsSync } from "node:fs";
      const deadline = Date.now() + 2000;
      while (!existsSync(${JSON.stringify(marker)})) {
        if (Date.now() > deadline) throw new Error("evaluated alone");
        await new Promise((r) => setTimeout(r, 10));
      }
      export default { routes: { api: "http://localhost:4001" } };`,
    );
    realFs.writeFileSync(
      join(second, "dev-proxy.config.mjs"),
      `import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "");
      export default { routes: { api: "http://localhost:4002" } };`,
    );
    const configs = new Set([
      join(first, "dev-proxy.config.mjs"),
      join(second, "dev-proxy.config.mjs"),
    ]);
    fsMock.existsSync.mockImplementation(
      (p: string) => p === GLOBAL_CONFIG_PATH || configs.has(p),
    );
    fsMock.readFileSync.mockImplementation((p: string) =>
      p === GLOBAL_CONFIG_PATH ? JSON.stringify({ projects: [first, second] }) : "",
    );

    try {
      const result = await loadConfig();
      expect(result.projects.map((p) => [p.path, p.routes])).toEqual([
        [first, { api: "http://localhost:4001" }],
        [second, { api: "http://localhost:4002" }],
      ]);
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("reads domain, port, httpsPort from global config", async () => {
    const globalConfig = { domain: "myapp.test", port: 9000, httpsPort: 9443 };

    fsMock.existsSync.mockImplementation((p: string) => p === GLOBAL_CONFIG_PATH);
    fsMock.readFileSync.mockReturnValue(JSON.stringify(globalConfig));

    const result = await loadConfig();

    expect(result.domain).toBe("myapp.test");
    expect(result.port).toBe(9000);
    expect(result.httpsPort).toBe(9443);
    expect(result.projects).toEqual([]);
  });

  it("starts at most four config evaluations and drains the queue in project order", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const projects = Array.from({ length: 7 }, (_, i) => join(tmpDir, String(i)));
    for (const path of projects) {
      realFs.mkdirSync(path);
      realFs.writeFileSync(join(path, "dev-proxy.config.mjs"), "export default {};");
    }
    fsMock.existsSync.mockImplementation(
      (p) => p === GLOBAL_CONFIG_PATH || p.endsWith("dev-proxy.config.mjs"),
    );
    fsMock.readFileSync.mockReturnValue(JSON.stringify({ projects }));

    try {
      const pending = loadConfig();
      const started = fsMock.existsSync.mock.calls.filter(([p]) => p.endsWith(".mjs"));
      expect((await pending).projects.map((p) => p.path)).toEqual(projects);
      expect(started).toHaveLength(4);
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves relative cert/key paths against config dir", async () => {
    const globalConfig = {
      certPath: "certs/dev.pem",
      keyPath: "certs/dev-key.pem",
    };

    fsMock.existsSync.mockImplementation((p: string) => p === GLOBAL_CONFIG_PATH);
    fsMock.readFileSync.mockReturnValue(JSON.stringify(globalConfig));

    const result = await loadConfig();

    expect(result.certPath).toBe(`${CONFIG_DIR}/certs/dev.pem`);
    expect(result.keyPath).toBe(`${CONFIG_DIR}/certs/dev-key.pem`);
  });

  it("loads project configs for all registered projects", async () => {
    const projectDir = "/projects/my-app";
    const projectConfigPath = `${projectDir}/${PROJECT_CONFIG_NAME}`;
    const projectConfig = {
      routes: { app: "http://localhost:3000" },
      worktrees: {},
    };
    const globalConfig = { projects: [projectDir] };

    fsMock.existsSync.mockImplementation(
      (p: string) => p === GLOBAL_CONFIG_PATH || p === projectConfigPath,
    );
    fsMock.readFileSync.mockImplementation((p: string) => {
      if (p === GLOBAL_CONFIG_PATH) return JSON.stringify(globalConfig);
      if (p === projectConfigPath) return JSON.stringify(projectConfig);
      return "";
    });

    const result = await loadConfig();

    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toEqual({
      path: projectDir,
      configPath: projectConfigPath,
      configType: "json",
      routes: projectConfig.routes,
      worktrees: {},
    });
  });
});

// ── reloadConfig ──────────────────────────────────────────────

describe("reloadConfig", () => {
  it("updates the live config singleton", async () => {
    const globalConfig = { domain: "reloaded.test", port: 7777, httpsPort: 7443 };

    fsMock.existsSync.mockImplementation((p: string) => p === GLOBAL_CONFIG_PATH);
    fsMock.readFileSync.mockReturnValue(JSON.stringify(globalConfig));

    const result = await reloadConfig();

    expect(result.domain).toBe("reloaded.test");
    expect(result.port).toBe(7777);
    // Verify the live singleton is updated
    expect(mod.config.domain).toBe("reloaded.test");
    expect(mod.config.port).toBe(7777);
  });

  it("stops active workers and skips queued projects when newer reloads arrive", async () => {
    const tmpDir = realFs.mkdtempSync(join(tmpdir(), "dev-proxy-test-"));
    const configPath = join(tmpDir, "dev-proxy.config.mjs");
    const marker = join(tmpDir, "status");
    realFs.writeFileSync(
      configPath,
      `import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(marker)}, "started");
      await new Promise(r => setTimeout(r, 1500));
      appendFileSync(${JSON.stringify(marker)}, "finished");
      export default { routes: {} };`,
    );
    const projects = [tmpDir, tmpDir, tmpDir, tmpDir, "/queued"];
    const files = new Map([
      [GLOBAL_CONFIG_PATH, JSON.stringify({ domain: "stale.test", projects })],
    ]);
    fsMock.existsSync.mockImplementation((p: string) => files.has(p) || p === configPath);
    fsMock.readFileSync.mockImplementation((p: string) => files.get(p) ?? "");

    try {
      const stale = reloadConfig();
      await vi.waitFor(() => {
        expect(realFs.existsSync(marker)).toBe(true);
      });
      files.set(GLOBAL_CONFIG_PATH, JSON.stringify({ projects: ["/intermediate"] }));
      const intermediate = reloadConfig();
      files.set(GLOBAL_CONFIG_PATH, JSON.stringify({ domain: "fresh.test" }));
      await reloadConfig();
      expect(mod.config.domain).toBe("fresh.test");
      await Promise.all([stale, intermediate]);
      expect(mod.config.domain).toBe("fresh.test");
      expect(realFs.readFileSync(marker, "utf-8")).not.toContain("finished");
      expect(fsMock.existsSync).not.toHaveBeenCalledWith("/queued/dev-proxy.config.mjs");
      expect(console.error).not.toHaveBeenCalled();
    } finally {
      realFs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("returns default values after reload with missing config", async () => {
    fsMock.existsSync.mockReturnValue(false);

    const result = await reloadConfig();

    expect(result.domain).toBe("localhost");
    expect(result.port).toBe(3000);
    expect(mod.config).toBe(result);
  });
});
