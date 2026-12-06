import assert from "node:assert/strict";
import { inspectMcpConfirmationOutcome, mcpOperationLabel, mcpOperationOutcomeKey, mcpOperationSourceLabel, visibleMcpConfirmationDiff } from "../../app/src/entries/shared/mcpOperationPresentation.ts";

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

assert.equal(
  mcpOperationLabel("ptpp.settings.apply_patch", "在用户明确确认后应用已校验的设置修改。用 changes 数组（每项含 path 和 value）或 patch 映射；必须先取得用户确认令牌。"),
  "应用设置修改",
  "stored model-facing capability descriptions are replaced by user-facing labels",
);
assert.equal(mcpOperationLabel("ptpp.backups.delete", "删除一个或多个已列出的远程备份文件；必须明确确认。"), "删除远程备份文件");
assert.equal(mcpOperationLabel("ptpp.command.backups.restore", "恢复备份数据"), "恢复备份数据", "local command summaries are already user-facing and kept");
assert.equal(mcpOperationLabel("ptpp.future.action", "未来操作"), "未来操作", "unknown capabilities fall back to the stored summary");
assert.equal(mcpOperationSourceLabel("ui"), "页面操作");
assert.equal(mcpOperationSourceLabel("ai"), "AI 助手");
assert.deepEqual(
  visibleMcpConfirmationDiff([{ path: "fields", after: ["config"] }, { path: "revision", before: "abc", after: "执行前不得变化" }, { path: "searchEntity.queueConcurrency", before: 8, after: 2 }, null]),
  [{ path: "数据范围", after: ["config"] }, { path: "searchEntity.queueConcurrency", before: 8, after: 2 }],
  "confirmation cards hide internal revision guards and translate known field names",
);
console.log("MCP operation presentation tests passed: shared status mapping and nested business outcome classification, user-facing labels.");
