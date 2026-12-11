import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createMcpOperationExport, redactOperationDiff, type IMcpOperationRecord } from "../../app/src/entries/offscreen/utils/mcpOperationService.ts";

const bridgeSource = [
  readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBridge")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBridge/${f}`, "utf8")),
].join("\n");
const listDescriptor = bridgeSource.split('id: "ptpp.operations.list"')[1]?.split('id: "ptpp.operations.get"')[0] ?? "";
assert.match(
  listDescriptor,
  /status: \{ enum: \["pending", "running", "done", "failed", "unknown"\] \}/,
  "operations.list descriptor exposes the supported status filter",
);

const records: IMcpOperationRecord[] = [{
  operationId: "operation-1",
  confirmationId: "confirmation-1",
  capability: "ptpp.settings.apply_patch",
  scope: "session-1",
  source: "mcp",
  summary: "修改 https://example.invalid:19798 token=secret",
  createdAt: 1,
  updatedAt: 2,
  status: "done",
  result: { status: "applied" },
}];

const exported = createMcpOperationExport(records, 3);
assert.deepEqual(exported, {
  version: 1,
  exportedAt: 3,
  total: 1,
  items: [{ operationId: "operation-1", capability: "ptpp.settings.apply_patch", source: "mcp", createdAt: 1, updatedAt: 2, status: "done", result: { status: "applied" } }],
});
assert.equal(JSON.stringify(exported).includes("confirmation-1"), false, "export omits confirmation IDs");
assert.equal(JSON.stringify(exported).includes("example.invalid"), false, "export omits summaries and addresses");
const diff = redactOperationDiff([{ path: "address", after: "http://example.invalid:19798/dav?token=secret" }]);
assert.equal(JSON.stringify(diff).includes("example.invalid"), false, "pending diff redaction hides addresses");
assert.equal(JSON.stringify(diff).includes("secret"), false, "pending diff redaction hides credentials");
assert.deepEqual(redactOperationDiff([{ path: "mcp.bridgeToken", after: "plain-value" }, { path: "expandCookieMinutes", after: 30 }]), [
  { path: "mcp.bridgeToken", after: "[已隐藏]" }, { path: "expandCookieMinutes", after: 30 },
]);
assert.equal(JSON.stringify(redactOperationDiff({ a: { b: { c: { d: { value: "deep-private-value" } } } }, password: "plain-secret" })), '{"a":{"b":{"c":{}}}}');
const uncheckedOutcome = { status: "applied", credentials: "should-not-export" };
const projected = createMcpOperationExport([{ ...records[0], result: uncheckedOutcome, error: { code: "conflict", message: "raw private detail" } }]);
assert.deepEqual(projected.items[0].result, { status: "applied" });
assert.equal(projected.items[0].error?.code, "conflict");
assert.doesNotMatch(JSON.stringify(projected), /raw private detail|should-not-export/);

console.log("MCP operation export tests passed: bounded whitelist, no confirmation IDs/summaries and redacted pending diffs.");
