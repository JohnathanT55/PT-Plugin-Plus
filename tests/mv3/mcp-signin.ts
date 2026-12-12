import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { projectSignInState } from "../../app/src/entries/offscreen/utils/mcpBusiness/signInProjection.ts";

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

const now = new Date(2026, 11, 12, 12).getTime();
const projected = projectSignInState(
  "example",
  {
    status: "failed", error: "HTTP 503 token=private-example", lastAttemptAt: now, dailyAutomaticFailures: 2,
    nextRunAt: now + 60_000,
    history: [
      { date: "2026-12-12", status: "success", verified: true, evidence: "confirmed https://private.example.test/ " + "x".repeat(220) },
      { date: "2026-12-11", status: "needsManual", error: "HTTP 403 Cookie: private-example" },
      { date: "2026-11-12", status: "success" },
    ],
  },
  { signInEnabled: true }, { signIn: { enabled: true } }, undefined, { automaticSupported: true }, now,
);
assert.equal(projected.todayStatus, "success");
assert.equal(projected.status, "failed");
assert.equal(projected.failureCategory, "server");
assert.equal(projected.dailyAutomaticFailures, 2);
assert.equal(projected.canRun, false);
assert.equal(projected.history.length, 2);
assert.equal(projected.history[0].verified, true);
assert.equal(projected.history[0].evidence?.length, 120);
assert.equal(projected.history[1].failureCategory, "forbidden");
assert(!JSON.stringify(projected).includes("private"));
const old = projectSignInState("old", { status: "failed", lastAttemptAt: now - 86_400_000 }, {}, {}, undefined, {}, now);
assert.equal(old.dailyAutomaticFailures, 0);
assert.equal(old.todayStatus, "idle");
assert.equal(old.history.length, 1);
assert.equal(old.history[0].verified, undefined);
console.log("MCP sign-in status, calendar, evidence and redaction tests passed.");
