import assert from "node:assert/strict";
import { classifyMcpOperationOutcome, McpOperationService, type IMcpOperationSnapshot } from "../../app/src/entries/offscreen/utils/mcpOperationService.ts";

assert.equal(classifyMcpOperationOutcome({ status: "failed" }).status, "failed");
assert.equal(classifyMcpOperationOutcome({ status: "conflict" }).error?.code, "conflict");
assert.equal(classifyMcpOperationOutcome({ status: "not_found" }).error?.code, "not_found");
assert.equal(classifyMcpOperationOutcome({ status: "queued", totalCount: 2 }).status, "done");
assert.equal(classifyMcpOperationOutcome(undefined).status, "unknown");

let clock = 1_000_000;
let snapshot: IMcpOperationSnapshot = { version: 1, records: [] };
let sequence = 0;
const service = () => new McpOperationService({
  now: () => clock,
  createId: () => `operation-${++sequence}`,
  load: async () => structuredClone(snapshot),
  save: async (next) => { snapshot = structuredClone(next); },
  retentionDays: 1,
  maxRecords: 20,
});

const first = service();
let invoked = 0;
const request = { confirmationId: "confirmation-1", capability: "ptpp.settings.apply_patch", scope: "session-1", source: "mcp" as const, summary: "设置 http://127.0.0.1:19799 token=secret" };
const proposal = await first.recordProposal({ ...request, confirmationId: "confirmation-proposal", summary: "修改 http://127.0.0.1:19799 token=secret" });
assert.equal(proposal?.status, "pending", "a confirmation proposal is persisted before approval");
assert.equal(proposal?.summary.includes("secret"), false, "proposal summaries are redacted before persistence");
const defaultPendingPage = await first.list({ status: "pending", offset: Number(undefined), limit: Number(undefined) });
assert.equal(defaultPendingPage.offset, 0, "omitted bridge pagination cannot become NaN");
assert.equal(defaultPendingPage.limit, 30);
assert.equal(defaultPendingPage.items.length, 1, "default pending queries must return their confirmations");
// The UI can recover the exact local approval input, while MCP operation
// listings continue to expose only the safe journal projection.
const duplicateProposal = await first.recordProposal({ ...request, confirmationId: "confirmation-proposal", summary: "different summary" });
assert.equal(duplicateProposal?.operationId, proposal?.operationId, "duplicate proposals reuse one audit record");
assert.equal(await first.decide("confirmation-proposal", "cancelled", "session-1"), true, "cancellation closes a pending proposal");
assert.equal((await first.get(proposal!.operationId, "session-1"))?.error?.code, "cancelled");
const approvedProposal = await first.recordProposal({ ...request, confirmationId: "confirmation-approved", summary: "修改设置" });
assert.equal(approvedProposal?.status, "pending");
const approvedResult = await first.execute({ ...request, confirmationId: "confirmation-approved" }, async () => ({ status: "applied" }));
assert.equal(approvedResult.status, "done", "a pending proposal executes once after approval");
const noChangeResult = await first.execute({ ...request, confirmationId: "confirmation-no-change" }, async () => ({ status: "no_change" }));
assert.equal(noChangeResult.status, "done", "an idempotent no-change result is a successful completed operation");
assert.equal(noChangeResult.result?.status, "no_change");
const expiringProposal = await first.recordProposal({ ...request, confirmationId: "confirmation-expiring", expiresAt: clock + 100 });
assert.equal(expiringProposal?.status, "pending");
clock += 101;
const expiredRecord = await first.get(expiringProposal!.operationId, "session-1");
assert.equal(expiredRecord?.status, "failed", "expired pending confirmations become terminal audit records");
assert.equal(expiredRecord?.error?.code, "expired");
clock = 1_000_000;
const [a, b] = await Promise.all([
  first.execute(request, async () => { invoked++; return { status: "applied", changes: [{ path: "theme", after: "dark" }], secret: "must-not-persist" }; }),
  first.execute(request, async () => { invoked++; return { status: "applied" }; }),
]);
assert.equal(invoked, 1, "concurrent duplicate confirmation is executed once");
assert.equal(a.status, "done");
assert.deepEqual(b, a, "duplicate callers receive the same operation result");
assert.equal(snapshot.records[0].summary.includes("secret"), false, "credential text is removed from audit summary");
assert.equal(JSON.stringify(snapshot).includes("must-not-persist"), false, "raw business output is not persisted");
assert.equal(JSON.stringify(snapshot).includes("19799"), false, "local addresses are not persisted");

const replay = await service().execute(request, async () => { invoked++; return { status: "deleted" }; });
assert.deepEqual(replay, a, "replay after restart is deduplicated by confirmation id");
assert.equal(invoked, 1);

const failed = await first.execute({ ...request, confirmationId: "confirmation-2", summary: "delete item" }, async () => ({ status: "conflict" }));
assert.equal(failed.status, "failed");
assert.equal(failed.error?.code, "conflict");

const nestedFailed = await first.execute({ ...request, confirmationId: "confirmation-nested", summary: "remote action" }, async () => ({ status: "executed", result: { success: false } }));
assert.equal(nestedFailed.status, "failed", "nested remote failure must not be audited as executed");

const queued = await first.execute({ ...request, confirmationId: "confirmation-queued", summary: "durable download" }, async () => ({
  status: "executed",
  result: { status: "queued", batchId: "22d8fdc6-81c0-4bcc-89a6-f016e002860e", savePath: "C:\\example-private-folder" },
}));
assert.equal(queued.status, "done", "accepting a durable batch should be a successful operation");
assert.equal(queued.result?.status, "queued", "the queued state remains visible in the audit result");
assert.equal(queued.result?.batchId, "22d8fdc6-81c0-4bcc-89a6-f016e002860e", "confirmed operations retain the exact download polling handle");
assert.deepEqual((await service().get(queued.operationId))?.result, queued.result, "safe batch ID is durable across worker restart");
assert.equal(classifyMcpOperationOutcome({ status: "queued", batchId: "https://private.invalid/123" }).result?.batchId, undefined);
assert(!JSON.stringify(queued).includes("example-private-folder"), "queued operations do not expose path options");

const uiRecord = await first.recordCompleted({
  capability: "ptpp.command.collections.clear",
  source: "ui",
  scope: "local-command",
  summary: "清空收藏 http://127.0.0.1:19799 token=secret",
  result: { status: "executed", success: true },
});
assert.equal(uiRecord?.status, "done", "UI commands can record an already-confirmed terminal operation");
assert.equal(uiRecord?.source, "ui");
assert.equal(uiRecord?.error, undefined);
assert.equal(JSON.stringify(uiRecord).includes("19799"), false, "UI operation summaries are redacted too");
const unsafeError = await first.recordCompleted({
  capability: "ptpp.settings.apply_patch",
  source: "scheduler",
  summary: "计划保存设置",
  status: "pending",
  error: { code: "action_failed", message: "secret http://127.0.0.1:19799" },
});
assert.equal(unsafeError?.status, "failed", "completed audit records cannot remain pending");
assert.equal(unsafeError?.error?.message.includes("secret"), false, "audit errors use fixed safe messages");
assert.equal((await first.list({ status: "pending" })).items.some((item) => item.operationId === unsafeError?.operationId), false, "terminal audit records do not appear as pending");

// A non-terminal record loaded after process shutdown is unknown and must not
// cause a caller to execute the side effect again.
snapshot = { version: 1, records: [{
  operationId: "operation-running", confirmationId: "confirmation-running", capability: "ptpp.downloaders.pause",
  scope: "session-1", source: "mcp", summary: "暂停任务", createdAt: clock, updatedAt: clock, status: "running",
}] };
const recovered = service();
const listed = await recovered.list({ scope: "session-1" });
assert.equal(listed.items[0].status, "unknown");
assert.equal(listed.items[0].error?.code, "interrupted");
const afterRestart = await recovered.execute({ confirmationId: "confirmation-running", capability: "ptpp.downloaders.pause", scope: "session-1" }, async () => {
  throw new Error("must not retry unknown operation");
});
assert.equal(afterRestart.status, "unknown");
assert.equal(afterRestart.error?.code, "interrupted");

// A proposal still pending at shutdown never ran: it expires instead of
// being reported as an uncertain interrupted execution.
snapshot = { version: 1, records: [{
  operationId: "operation-proposal", confirmationId: "confirmation-proposal", capability: "ptpp.settings.apply_patch",
  scope: "session-2", source: "mcp", summary: "应用设置修改", createdAt: clock, updatedAt: clock, status: "pending", expiresAt: clock + 120_000,
}] };
const reloadedProposal = (await service().list({ scope: "session-2" })).items[0];
assert.equal(reloadedProposal.status, "failed");
assert.equal(reloadedProposal.error?.code, "expired", "a proposal pending at shutdown is shown as expired, not interrupted");

clock += 2 * 86_400_000;
assert.equal((await recovered.list({ scope: "session-1" })).items.length, 0, "terminal unknown records follow the configured retention policy");

console.log("MCP operation service tests passed: proposal audit, decisions, durable outcomes, dedupe, privacy and interrupted-operation handling.");
