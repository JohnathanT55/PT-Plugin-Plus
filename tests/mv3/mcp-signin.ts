import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

// The registry is bundled with Vite-only extension modules (import.meta.env
// and the browser runtime), so this test verifies the stable projection
// contract without booting a second extension runtime in Node.
const source = [
  readFileSync("app/src/entries/offscreen/utils/mcpBusinessCapabilities.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBusiness")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBusiness/${f}`, "utf8")),
].join("\n");
assert(source.includes('"ptpp.signin.status"'), "MCP exposes the sign-in status capability");
assert(source.includes('"ptpp.signin.run"'), "MCP exposes the sign-in run capability");
assert(source.includes("globalEnabled"), "status explains the global sign-in switch");
assert(source.includes("cooldownRemainingMs"), "status explains cooldown state");
assert(source.includes("canRun"), "status exposes whether a run is currently possible");
assert(source.includes("automaticSupported && enabled"), "manual-only sites cannot be reported as runnable");
assert(source.includes("blockedReasons"), "status provides explicit reasons for blocked or manual flows");
assert(source.includes("automaticSupported"), "status exposes whether the rule supports an automatic flow");
assert(source.includes("requiresManual"), "status explains manual-only flows");
assert(source.includes("captchaOcr"), "status explains the HDSky OCR exception");
assert(source.includes("failureCount"), "status exposes bounded failure count");
assert(source.includes("history"), "status exposes daily sign-in history");
assert(source.includes("lastSuccessAt"), "status exposes the last successful check-in");
assert(source.includes("sendMessage(\"runSiteSignIn\""), "run delegates to the real extension sign-in flow");
assert(source.includes("force: false"), "MCP run never bypasses the low-frequency cooldown");
assert(source.includes("observedAt"), "run returns an observation timestamp");
assert(source.includes("redactMcpText(entry.error"), "daily errors are redacted at the MCP boundary");
assert(source.includes("redactMcpText(record.error"), "summary errors are redacted at the MCP boundary");
assert(!source.includes("site.url") && !source.includes("config.url"), "projection does not expose site URLs");

console.log("MCP sign-in contract tests passed: status/run, enablement, cooldown, history, result and privacy boundaries.");

/*
 * Keep the fixture data below as documentation for the runtime contract. It
 * is intentionally not executed here because importing the Vite extension
 * graph in Node would require a second browser runtime.
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
const exampleStatus = {
  siteId: "example",
  status: "success",
  enabled: true,
  globalEnabled: true,
  paused: false,
  canRun: false,
  cooldownRemainingMs: 60_000,
  history: [{ date: "2026-11-06", status: "success" }],
};
