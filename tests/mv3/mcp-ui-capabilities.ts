import assert from "node:assert/strict";
import { createMcpUiCapabilities } from "../../app/src/entries/offscreen/utils/mcpUiCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const calls: Array<{ type: string; data: unknown }> = [];
const config: any = { theme: "light" };
const logs = [
  { id: "safe-1", time: 1, level: "error", module: "test", msg: "request https://tracker.invalid/x token=secret", data: { password: "do-not-return" } },
  { id: "safe-2", time: 2, level: "info", msg: "ready" },
];
const send = async (type: string, data?: unknown) => {
  calls.push({ type, data });
  if (type === "getLogger") return logs;
  if (type === "getExtStorage") return config;
  if (type === "setExtStorage") { config.theme = (data as any).value.theme; return undefined; }
  return undefined;
};
const confirmations = new McpConfirmationStore({ createToken: (() => { let n = 0; return () => `token-${++n}`; })() });
const ui = createMcpUiCapabilities(send, { confirmationStore: confirmations, extensionVersion: "2.1.0+fixture" });
const call = (name: string, input: unknown, request?: any) => ui.handlers.get(name as any)!(input, request);

const listed: any = await call("ptpp.logs.list", { limit: 10 });
assert.equal(listed.total, 2);
assert.ok(!JSON.stringify(listed).includes("do-not-return"));
assert.ok(!JSON.stringify(listed).includes("tracker.invalid"));
assert.equal((await call("ptpp.logs.get", { id: "missing" }) as any).status, "not_found");
assert.equal((await call("ptpp.logs.get", { id: "safe-1" }) as any).item.level, "error");

const about: any = await call("ptpp.about.info", {});
assert.equal(about.version, "2.1.0+fixture");
assert.equal(about.manifestVersion, 3);
const help: any = await call("ptpp.help.open", { topic: "wiki" });
assert.equal(help.status, "opened");
assert.ok(calls.some((item) => item.type === "openSiteTabs" && JSON.stringify(item.data).includes("/wiki")));
await assert.rejects(() => call("ptpp.help.open", { topic: "https://evil.invalid" }));
await assert.rejects(() => call("ptpp.ui.navigation", { path: "https://evil.invalid" }));

const proposal: any = await call("ptpp.ui.theme.set", { theme: "dark" });
assert.equal(proposal.status, "confirmation_required");
const token = confirmations.approve(proposal.confirmationId);
const applied: any = await call("ptpp.ui.theme.set", { theme: "dark" }, { capability: "ptpp.ui.theme.set", input: { theme: "dark" }, confirmationToken: token });
assert.equal(applied.status, "applied");
assert.equal(config.theme, "dark");
assert.equal((await call("ptpp.ui.theme", {})).theme, "dark");
console.log("MCP UI capability tests passed: safe logs/about/help/navigation and confirmed theme changes.");
