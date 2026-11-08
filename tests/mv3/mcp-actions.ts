import assert from "node:assert/strict";
import { createMcpActionCapabilities } from "../../app/src/entries/offscreen/utils/mcpActionCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const calls: Array<{ type: string; data: unknown }> = [];
let storage: Record<string, unknown> = { snap1: { data: [{ title: "fixture" }] } };
const torrentMessages: Array<{ type: string; data: unknown }> = [];
const sendMessage = async (type: string, data?: unknown): Promise<any> => {
  calls.push({ type, data });
  if (type === "pauseClientTorrent" || type === "resumeClientTorrent") torrentMessages.push({ type, data });
  if (type === "getExtStorage") return storage;
  if (type === "openOptionsPage") return true;
  if (type === "executePtpCommand" && (data as any)?.command === "snapshots.delete") {
    delete storage[String((data as any)?.input?.snapshotId)];
    return { status: "executed" };
  }
  if (type === "removeSearchResultSnapshot" || type === "removeSearchResultSnapshotData") {
    delete storage[String(data)];
    return undefined;
  }
  throw new Error(`unexpected message: ${type}`);
};

let now = 1_000;
let sequence = 0;
const confirmations = new McpConfirmationStore({ now: () => now, ttlMs: 60_000, createToken: () => `token-${++sequence}` });
const registry = createMcpActionCapabilities(sendMessage, { confirmationStore: confirmations });
const id = "ptpp.snapshots.delete";
const openId = "ptpp.snapshots.open";
const deleteDescriptor = registry.descriptors.find((item) => item.id === id)!;
assert.equal(deleteDescriptor.kind, "action");
assert.equal(deleteDescriptor.confirmation, "required");
assert.equal(registry.descriptors.find((item) => item.id === openId)?.confirmation, "none");

const opened: any = await registry.handlers.get(openId)!({ snapshotId: "snap1" }, { requestId: "open-1", capability: openId, input: { snapshotId: "snap1" } });
assert.deepEqual(opened, { status: "opened", snapshotId: "snap1" });

const handler = registry.handlers.get(id)!;
const pending: any = await handler({ snapshotId: "snap1" }, { requestId: "r1", capability: id, input: { snapshotId: "snap1" } });
assert.equal(pending.status, "confirmation_required");
assert.ok(pending.confirmationId);
assert.equal(storage.snap1 !== undefined, true);

const approvalToken = confirmations.approve(pending.confirmationId);
assert.ok(approvalToken);
const deleted: any = await handler(
  { snapshotId: "snap1" },
  { requestId: "r2", capability: id, input: { snapshotId: "snap1" }, confirmationToken: approvalToken },
);
assert.deepEqual(deleted, { status: "deleted", snapshotId: "snap1" });
assert.equal(storage.snap1, undefined);

// Reintroduce the fixture and attempt to reuse the consumed token. The
// resource exists again, so a replay must create a fresh confirmation instead
// of deleting it silently.
storage.snap1 = { data: [{ title: "fixture" }] };
const replay: any = await handler(
  { snapshotId: "snap1" },
  { requestId: "r3", capability: id, input: { snapshotId: "snap1" }, confirmationToken: approvalToken },
);
assert.equal(replay.status, "confirmation_required");
assert.notEqual(replay.confirmationId, pending.confirmationId);
assert.equal(storage.snap1 !== undefined, true);

const notFound: any = await handler({ snapshotId: "missing" }, { requestId: "r4", capability: id, input: { snapshotId: "missing" } });
assert.deepEqual(notFound, { status: "not_found", snapshotId: "missing" });
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "snapshots.delete"));

console.log("MCP action tests passed: snapshot deletion is confirmation-bound and replay-safe.");
