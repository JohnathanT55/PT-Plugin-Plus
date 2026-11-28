import assert from "node:assert/strict";
import { inspectMcpConfirmationOutcome, mcpOperationOutcomeKey } from "../../app/src/entries/shared/mcpOperationPresentation.ts";

assert.equal(mcpOperationOutcomeKey({ status: "done" }), "success");
assert.equal(mcpOperationOutcomeKey({ status: "done", result: { status: "queued" } }), "queued", "acceptance is not final download success");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "cancelled" } }), "cancelled");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "expired" } }), "expired");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "partial_failure" } }), "partial");
assert.equal(mcpOperationOutcomeKey({ status: "unknown" }), "unknown");
assert.equal(mcpOperationOutcomeKey({ status: "failed", result: { status: "executed" }, error: { code: "action_failed" } }), "failed", "journal failure takes precedence over success-looking nested transport state");
assert.equal(mcpOperationOutcomeKey({ status: "unknown", result: { status: "executed" } }), "unknown", "journal uncertainty takes precedence over nested execution acknowledgement");

assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "completed", success: true } } }).succeeded, true);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "partial_failure", failedCount: 1 } } }).succeeded, false, "partial failures must not be treated as success");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "conflict" } } }).succeeded, false, "business conflicts must not be treated as success");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "failed" } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "unknown", result: { status: "executed" } } }).succeeded, false, "unknown outer operation must not be promoted by nested executed status");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "failed", result: { status: "executed" }, error: { code: "action_failed" } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { success: false } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: false, error: "bridge unavailable" }).succeeded, false);

console.log("MCP operation presentation tests passed: shared status mapping and nested business outcome classification.");
