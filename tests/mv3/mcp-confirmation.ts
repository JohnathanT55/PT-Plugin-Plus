import assert from "node:assert/strict";
import { executeStoredMcpConfirmation, McpConfirmationStore, confirmationFingerprint } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

let clock = 1_000;
let token = 0;
const store = new McpConfirmationStore({ now: () => clock, ttlMs: 10_000, maxPending: 2, createToken: () => `token-${++token}` });
const input = { patch: { searchEntity: { queueConcurrency: 3 } }, nested: { b: 2, a: 1 } };

assert.equal(confirmationFingerprint({ a: 1, b: 2 }), confirmationFingerprint({ b: 2, a: 1 }), "object key order is stable");
const pending = store.create("ptpp.settings.apply_patch", input, "调整搜索并发数", { before: 1, after: 3 });
assert.equal(pending.code, "confirmation_required");
assert.equal(store.list().length, 1);
assert.equal("confirmationToken" in pending, false, "pending tool response never grants approval");
assert.equal(store.consume(pending.confirmationId, "ptpp.settings.apply_patch", input), undefined, "knowing the pending id is not consent");
const uiPending = store.listForUi();
assert.equal(uiPending.length, 1, "the PTPP UI can recover pending confirmations");
assert.deepEqual(uiPending[0]?.input, input, "local UI recovery retains the exact approval input");
assert.equal("input" in (store.list()[0] ?? {}), false, "bridge-safe list never includes approval input");
const approvedToken = store.approve(pending.confirmationId)!;
assert(approvedToken);
assert.equal(store.approve(pending.confirmationId), undefined, "cannot mint a second approval");
assert.equal(JSON.stringify(store.list()).includes(approvedToken), false, "public list hides bearer tokens");
assert.equal(store.consume(approvedToken, "ptpp.settings.apply_patch", { nested: { a: 1, b: 2 }, patch: { searchEntity: { queueConcurrency: 3 } } })?.summary, "调整搜索并发数");
assert.equal(store.consume(approvedToken, "ptpp.settings.apply_patch", input), undefined, "token is one-time");

const wrong = store.create("ptpp.settings.apply_patch", input, "same", {});
const wrongToken = store.approve(wrong.confirmationId)!;
assert.equal(store.consume(wrongToken, "ptpp.settings.get", input), undefined, "capability is bound");
assert.equal(store.consume(wrongToken, "ptpp.settings.apply_patch", { patch: { searchEntity: { queueConcurrency: 4 } } }), undefined, "input is bound");
clock += 10_001;
assert.equal(store.consume(wrongToken, "ptpp.settings.apply_patch", input), undefined, "expired tokens are rejected");

clock = 2_000;
const first = store.create("one", {}, "one", {});
store.create("two", {}, "two", {});
store.create("three", {}, "three", {});
assert.equal(store.list().length, 2, "oldest pending records are bounded");
assert.equal(store.list().some((item) => item.confirmationId === first.confirmationId), false);
store.clear();
assert.equal(store.list().length, 0);

const scoped = store.create("ptpp.settings.apply_patch", input, "scoped", {}, "session-1");
assert.equal(store.approve(scoped.confirmationId, "session-2"), undefined);
const scopedToken = store.approve(scoped.confirmationId, "session-1")!;
assert.equal(store.consume(scopedToken, "ptpp.settings.apply_patch", input, "session-2"), undefined);
assert.equal(store.consume(scopedToken, "ptpp.settings.apply_patch", input, "session-1")?.summary, "scoped");
assert.throws(() => confirmationFingerprint({ invalid: undefined }), /JSON/);

const cancelled = store.create("ptpp.settings.apply_patch", { field: "theme", value: "dark" }, "修改界面设置", [{ path: "theme", after: "dark" }]);
assert.equal(store.revoke(cancelled.confirmationId), true);
assert.equal(store.listForUi().some((item) => item.confirmationId === cancelled.confirmationId), false, "cancelled confirmation disappears from UI recovery");

await (async () => {
  const bridgeStore = new McpConfirmationStore({ createToken: (() => { let n = 0; return () => `bridge-token-${++n}`; })() });
  const originalInput = { setting: "queueConcurrency", value: 4 };
  const proposal = bridgeStore.create("ptpp.settings.apply_patch", originalInput, "Update queue setting", []);
  let approved = false;
  const unavailable = await executeStoredMcpConfirmation(proposal.confirmationId, {
    getExecution: (id) => bridgeStore.getExecution(id),
    getSession: async () => undefined,
    approve: (id, scope) => { approved = true; return bridgeStore.approve(id, scope); },
    request: async () => { throw new Error("must not request without session"); },
  });
  assert.equal(unavailable.status, "session_unavailable");
  assert.equal(approved, false, "session failure must happen before approval is minted");
  assert.equal(bridgeStore.listForUi().some((item) => item.confirmationId === proposal.confirmationId), true, "session failure leaves the proposal pending for retry");

  let submitted: unknown;
  const completed = await executeStoredMcpConfirmation(proposal.confirmationId, {
    getExecution: (id) => bridgeStore.getExecution(id),
    getSession: async () => ({ sessionId: "available" }),
    approve: (id, scope) => bridgeStore.approve(id, scope),
    request: async (_session, payload) => { submitted = payload; return { ok: true }; },
  });
  assert.equal(completed.status, "executed");
  assert.deepEqual(submitted, {
    confirmationId: proposal.confirmationId,
    capability: "ptpp.settings.apply_patch",
    input: originalInput,
    token: "bridge-token-2",
  }, "the bridge receives the stored immutable capability/input, not caller-supplied replacements");
  assert.equal(bridgeStore.listForUi().some((item) => item.confirmationId === proposal.confirmationId), false, "executed approval no longer appears as pending");
})();

console.log("MCP confirmation tests passed: stable binding, expiry, replay protection, bounded storage, scope isolation and local UI recovery.");
