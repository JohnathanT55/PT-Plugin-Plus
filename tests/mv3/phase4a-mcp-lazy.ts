import assert from "node:assert/strict";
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

console.log("Phase 4A CommandBus & MCP lazy-load structural tests passed.");
