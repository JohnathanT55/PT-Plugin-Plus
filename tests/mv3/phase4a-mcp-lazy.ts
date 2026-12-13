import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";

function readWithSubdir(filePath: string): string {
  const dirPath = filePath.replace(/\.ts$/, "");
  return [
    readFileSync(filePath, "utf8"),
    ...readdirSync(dirPath)
      .filter((f) => f.endsWith(".ts"))
      .sort()
      .map((f) => readFileSync(`${dirPath}/${f}`, "utf8")),
  ].join("\n");
}

const offscreenEntry = readFileSync("app/src/entries/offscreen/offscreen.ts", "utf8");
const commandBusSource = readWithSubdir("app/src/entries/offscreen/utils/commandBus.ts");
const mcpLazyEntrySource = readFileSync("app/src/entries/offscreen/utils/mcpLazyEntry.ts", "utf8");
const mcpBridgeSource = readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8");

assert(offscreenEntry.includes('./utils/commandBus.ts"'), "offscreen imports standalone commandBus");
assert(offscreenEntry.includes('./utils/mcpLazyEntry.ts"'), "offscreen imports lazy MCP entry");
assert(!offscreenEntry.includes('./utils/mcpBridge.ts"'), "offscreen does not statically import mcpBridge");

assert(
  !commandBusSource.includes("./mcpBridge") &&
    !commandBusSource.includes("Capabilities.ts") &&
    !commandBusSource.includes("./mcpSession") &&
    !commandBusSource.includes("./mcpConfirmation"),
  "commandBus remains decoupled from MCP capabilities, sessions, and HTTP bridge",
);
assert(commandBusSource.includes('onMessage("executePtpCommand"'), "commandBus owns executePtpCommand handler");

assert(!/from\s+["']\.\/mcpBridge\.ts["']/.test(mcpLazyEntrySource), "mcpLazyEntry never statically imports mcpBridge");
assert(/import\(["']\.\/mcpBridge\.ts["']\)/.test(mcpLazyEntrySource), "mcpLazyEntry dynamically imports mcpBridge on demand");
assert(
  mcpLazyEntrySource.includes("bufferedPageContexts") && mcpLazyEntrySource.includes("MAX_BUFFERED_PAGE_CONTEXTS"),
  "mcpLazyEntry buffers page context updates while MCP is disabled",
);

const linesAfterSync = mcpBridgeSource.split("export const mcpBridgeRuntime")[1] ?? "";
assert(!linesAfterSync.includes("setInterval("), "mcpBridge no longer starts an unconditional top-level polling timer");
assert(
  mcpBridgeSource.includes("stopRecoveryTimer()") && mcpBridgeSource.includes("ensureRecoveryTimer()"),
  "mcpBridge ties recovery timer lifecycle to MCP enablement",
);

// Run the actual module entry points with a fake clock, storage RPC and lazy import.
const compile = (source: string) =>
  ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const background = compile(readFileSync("app/src/entries/background/utils/offscreen.ts", "utf8"));
const lazy = compile(mcpLazyEntrySource);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function boot(code: string, globals: Record<string, unknown>) {
  const timers: Array<{ resume: () => void; ms: number }> = [];
  const exports: { setupOffscreenDocument?: () => Promise<void> } = {};
  runInNewContext(code, {
    ...globals, exports, __BROWSER__: "chrome", console: { warn() {} },
    setTimeout: (resume: () => void, ms: number) => timers.push({ resume, ms }),
  });
  return {
    exports, timers,
    async tick(ms: number) {
      await flush();
      const timer = timers.shift();
      assert.equal(timer?.ms, ms);
      timer!.resume();
      await flush();
    },
  };
}

{
  let creates = 0;
  let exists = false;
  const app = boot(background, {
    chrome: {
      runtime: { getURL: String, ContextType: {}, getContexts: async () => (exists ? [{}] : []) },
      offscreen: {
        Reason: {},
        async createDocument() {
          if (++creates <= 3) throw new Error("temporarily unavailable");
          exists = true;
        },
      },
    },
  });
  const setup = app.exports.setupOffscreenDocument!;
  const first = setup();
  assert.equal(first, setup(), "concurrent callers share the entire startup");
  const failed = assert.rejects(first, /temporarily unavailable/);
  await app.tick(500);
  await app.tick(1000);
  await failed;
  assert.equal(creates, 3);
  assert.equal(app.timers.length, 0, "permanent failures do not spin");
  await Promise.all([setup(), setup()]);
  await setup();
  assert.equal(creates, 4, "a later alarm can retry without creating a duplicate");
}

{
  let exists = false;
  let creates = 0;
  const app = boot(background, {
    chrome: {
      runtime: { getURL: String, ContextType: {}, getContexts: async () => (exists ? [{}] : []) },
      offscreen: {
        Reason: {},
        async createDocument() {
          creates++;
          exists = true;
          throw new Error("failed after creation");
        },
      },
    },
  });
  const pending = app.exports.setupOffscreenDocument!();
  await app.tick(500);
  assert.equal(creates, 1, "recheck existence before retrying a failed create");
  assert.equal(app.timers.length, 0);
  await pending;
}

function mockBridge(readEnabled: () => Promise<boolean>, importFailures = 0) {
  const handlers = new Map<string, () => Promise<void>>();
  const calls = { imports: 0, syncs: 0 };
  const app = boot(lazy, {
    require(id: string) {
      if (id === "@/messages.ts") return {
        onMessage: (name: string, handler: () => Promise<void>) => handlers.set(name, handler),
        sendMessage: async (name: string) => name === "getExtStorage" ? { mcp: { enabled: await readEnabled() } } : undefined,
      };
      if (id === "@/shared/mcpPageState.ts") return {};
      assert.equal(id, "./mcpBridge.ts");
      if (++calls.imports <= importFailures) throw new Error("import failed");
      return { mcpBridgeRuntime: { async syncSessionConfig() { calls.syncs++; } } };
    },
  });
  return { ...app, calls, sync: handlers.get("syncMcpBridgeConfig")! };
}

{
  const app = mockBridge(async () => false);
  await flush();
  assert.deepEqual(app.calls, { imports: 0, syncs: 0 }, "disabled config does not load the bridge");
  assert.equal(app.timers.length, 0);
}

{
  let reads = 0;
  const app = mockBridge(async () => {
    if (++reads === 1) throw new Error("worker starting");
    return true;
  }, 1);
  await app.tick(500);
  assert.deepEqual(app.calls, { imports: 1, syncs: 0 });
  await app.tick(1000);
  assert.deepEqual(app.calls, { imports: 2, syncs: 1 }, "RPC and import failure both recover");
  await Promise.all([app.sync(), app.sync()]);
  assert.deepEqual(app.calls, { imports: 2, syncs: 2 }, "only the newest config read reaches the cached module");
  assert.equal(app.timers.length, 0);
}

{
  let enabled = true;
  const app = mockBridge(async () => enabled, 1);
  await flush();
  enabled = false;
  await app.sync();
  await app.tick(500);
  assert.deepEqual(app.calls, { imports: 1, syncs: 0 }, "disabling cancels the queued bootstrap");
  assert.equal(app.timers.length, 0);
}

{
  const app = mockBridge(async () => true, 3);
  await app.tick(500);
  await app.tick(1000);
  assert.equal(app.timers.length, 0);
  await app.sync();
  assert.deepEqual(app.calls, { imports: 4, syncs: 1 }, "fresh sync recovers after retry exhaustion");
}

console.log("Phase 4A CommandBus, offscreen startup and MCP lazy-load recovery tests passed.");
