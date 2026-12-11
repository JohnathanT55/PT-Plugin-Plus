import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { createMcpMutationGuard, normalizeMutationError } from "../../app/src/entries/offscreen/utils/mcpMutationPipeline.ts";
import { classifyMcpOperationOutcome } from "../../app/src/entries/offscreen/utils/mcpOperationService.ts";
import { mcpOperationOutcomeKey } from "../../app/src/entries/shared/mcpOperationPresentation.ts";

let currentNow = 1_000;
let seq = 0;
const store = new McpConfirmationStore({
  now: () => currentNow,
  ttlMs: 15_000,
  createToken: () => `gov-token-${++seq}`,
});
const guard = createMcpMutationGuard(store, { maxPendingRevisions: 12 });

// 1. Happy path with optimistic revision check & approval consumption
let rev = "rev-1";
const proposal: any = await guard.executeGuarded({
  capability: "ptpp.downloader_configs.enabled",
  input: { downloaderId: "dl-1", enabled: false },
  summary: "停用下载器",
  diff: [{ path: "enabled", before: true, after: false }],
  revision: {
    read: () => rev,
    appendDiffEntry: true,
    onConflict: (capability) => ({ status: "conflict", capability }),
  },
  run: async ({ approvedRevision }) => ({ updated: true, approvedRevision }),
});
assert.equal(proposal.status, "confirmation_required");
assert.equal(proposal.requiresConfirmation, true);
assert.ok(proposal.confirmationId);
assert.equal(proposal.diff.at(-1)?.path, "revision");
assert.equal(proposal.diff.at(-1)?.before, "rev-1");
assert.equal(guard.pendingRevisionCount, 1);

const token1 = store.approve(proposal.confirmationId);
assert.ok(token1);
const executed: any = await guard.executeGuarded({
  capability: "ptpp.downloader_configs.enabled",
  input: { downloaderId: "dl-1", enabled: false },
  request: { requestId: "req-1", capability: "ptpp.downloader_configs.enabled", input: {}, confirmationToken: token1 },
  summary: "停用下载器",
  diff: [],
  revision: {
    read: () => rev,
    onConflict: (capability) => ({ status: "conflict", capability }),
  },
  run: async ({ approvedRevision }) => ({ updated: true, approvedRevision }),
});
assert.deepEqual(executed, {
  status: "executed",
  capability: "ptpp.downloader_configs.enabled",
  result: { updated: true, approvedRevision: "rev-1" },
});
assert.equal(guard.pendingRevisionCount, 0);

// 2. Replay rejection: re-submitting the consumed token creates a fresh proposal
const replay: any = await guard.executeGuarded({
  capability: "ptpp.downloader_configs.enabled",
  input: { downloaderId: "dl-1", enabled: false },
  request: { requestId: "req-2", capability: "ptpp.downloader_configs.enabled", input: {}, confirmationToken: token1 },
  summary: "停用下载器",
  diff: [],
  run: async () => ({ shouldNotRun: true }),
});
assert.equal(replay.status, "confirmation_required");
assert.notEqual(replay.confirmationId, proposal.confirmationId);

// 3. Revision conflict stops execution cleanly even after valid approval
const proposal2: any = await guard.executeGuarded({
  capability: "ptpp.site_configs.save",
  input: { siteId: "s1" },
  summary: "保存站点",
  diff: [{ path: "enabled", after: false }],
  revision: {
    read: () => rev,
    onConflict: (capability, current, expected) => ({ status: "conflict", capability, current, expected }),
  },
  run: async () => {
    throw new Error("must not run on conflict");
  },
});
const token2 = store.approve(proposal2.confirmationId);
rev = "rev-2";
const conflict: any = await guard.executeGuarded({
  capability: "ptpp.site_configs.save",
  input: { siteId: "s1" },
  request: { requestId: "req-3", capability: "ptpp.site_configs.save", input: {}, confirmationToken: token2 },
  summary: "保存站点",
  diff: [],
  revision: {
    read: () => rev,
    onConflict: (capability, current, expected) => ({ status: "conflict", capability, current, expected }),
  },
  run: async () => ({ ok: true }),
});
assert.deepEqual(conflict, {
  status: "conflict",
  capability: "ptpp.site_configs.save",
  current: "rev-2",
  expected: "rev-1",
});

// 4. Invalid token hook + tampered input rejection
const invalidTokenResp: any = await guard.executeGuarded({
  capability: "ptpp.backups.delete",
  input: { backupServerId: "b1", fileKey: "k1" },
  request: { requestId: "req-4", capability: "ptpp.backups.delete", input: {}, confirmationToken: "bad-token" },
  summary: "删除备份",
  diff: [],
  onInvalidToken: () => ({ status: "invalid" }),
  run: async () => ({ ok: true }),
});
assert.deepEqual(invalidTokenResp, { status: "invalid" });

// 5. Expired proposals automatically prune stale revision metadata
const expiringProposal: any = await guard.executeGuarded({
  capability: "ptpp.collections.clear",
  input: {},
  summary: "清空收藏",
  diff: [],
  revision: { read: () => "rev-exp", onConflict: () => ({ status: "conflict" }) },
  run: async () => ({ ok: true }),
});
assert.ok(expiringProposal.confirmationId);
assert.equal(guard.pendingRevisionCount, 1);
currentNow += 20_000;
assert.equal(guard.pendingRevisionCount, 0);

// 6. Redacted error normalization never leaks URLs, passkeys or cookies
const rawError = new Error("Request to https://secret.tracker.invalid/api.php?passkey=abcdef123456 failed with cookie: uid=1");
const redactedResult: any = await guard.executeGuarded({
  capability: "ptpp.sites.open",
  input: { siteIds: ["s1"] },
  summary: "打开站点",
  diff: [],
  run: async () => ({ ok: true }),
});
const errToken = store.approve(redactedResult.confirmationId);
const failed: any = await guard.executeGuarded({
  capability: "ptpp.sites.open",
  input: { siteIds: ["s1"] },
  request: { requestId: "req-5", capability: "ptpp.sites.open", input: {}, confirmationToken: errToken },
  summary: "打开站点",
  diff: [],
  run: async () => {
    throw rawError;
  },
});
assert.equal(failed.status, "failed");
assert.ok(!failed.error.includes("secret.tracker.invalid"));
assert.ok(!failed.error.includes("abcdef123456"));
assert.equal(normalizeMutationError(rawError), failed.error);

// 7. Structural check: all 11 mutation-guarded capability modules delegate to createMcpMutationGuard
const guardedCapabilityFiles = [
  "mcpWriteCapabilities.ts",
  "mcpDownloaderCapabilities.ts",
  "mcpSiteCapabilities.ts",
  "mcpSearchSolutionCapabilities.ts",
  "mcpBackupCapabilities.ts",
  "mcpUserDataHistoryCapabilities.ts",
  "mcpContentCapabilities.ts",
  "mcpActionCapabilities.ts",
  "mcpFileCapabilities.ts",
  "mcpUiCapabilities.ts",
  "mcpSearchCapabilities.ts",
];
for (const file of guardedCapabilityFiles) {
  const source = readFileSync(`app/src/entries/offscreen/utils/${file}`, "utf8");
  const dirPath = `app/src/entries/offscreen/utils/${file.replace(/\.ts$/, "")}`;
  let combined = source;
  try {
    for (const sub of readdirSync(dirPath).filter((name) => name.endsWith(".ts"))) {
      combined += "\n" + readFileSync(`${dirPath}/${sub}`, "utf8");
    }
  } catch {
    // Module has no subdirectory split
  }
  assert.ok(combined.includes("createMcpMutationGuard"), `${file} must use createMcpMutationGuard`);
  assert.ok(!combined.includes(".consume("), `${file} must not hand-roll confirmationStore.consume()`);
}

// 8. Sign-in outcomes classify accurately across commandBus audit and UI presentation
assert.equal(classifyMcpOperationOutcome({ status: "success" }).status, "done");
assert.equal(classifyMcpOperationOutcome({ status: "alreadySigned" }).status, "done");
assert.equal(classifyMcpOperationOutcome({ status: "failed", error: "x" }).status, "failed");
assert.equal(classifyMcpOperationOutcome({ status: "notLoggedIn" }).status, "failed");
assert.equal(classifyMcpOperationOutcome({ status: "needsManual" }).status, "failed");
assert.equal(mcpOperationOutcomeKey({ status: "done", result: { status: "alreadySigned" } }), "success");
assert.equal(mcpOperationOutcomeKey({ status: "failed", result: { status: "notLoggedIn" } }), "failed");
assert.equal(mcpOperationOutcomeKey({ status: "failed", result: { status: "needsManual" } }), "failed");

// 9. UI mutations and modular split governance checks
const signInDialog = readFileSync("app/src/entries/options/views/Overview/MyData/SiteSignInDialog.vue", "utf8");
assert.ok(signInDialog.includes('command: "signin.run"'), "SiteSignInDialog routes manual sign-in through CommandBus");
assert.ok(!signInDialog.includes('sendMessage("runSiteSignIn"'), "SiteSignInDialog no longer bypasses CommandBus");

const addDownloaderDialog = readFileSync("app/src/entries/options/views/Settings/SetDownloader/AddDialog.vue", "utf8");
assert.ok(
  addDownloaderDialog.includes("setDefaultDownloaderConfig("),
  "SetDownloader/AddDialog assigns first default downloader via metadataStore CommandBus action",
);
assert.ok(
  !addDownloaderDialog.includes("metadataStore.defaultDownloader ="),
  "SetDownloader/AddDialog does not mutate defaultDownloader directly",
);

const bridgeFacade = readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8");
assert.ok(!bridgeFacade.includes("replacedCapabilities"), "obsolete replacedCapabilities override removed");
for (const [facade, expectedDir, maxLines] of [
  ["mcpBridge.ts", "mcpBridge", 490],
  ["mcpBusinessCapabilities.ts", "mcpBusiness", 60],
  ["mcpSearchCapabilities.ts", "mcpSearch", 700],
  ["mcpWriteCapabilities.ts", "mcpWrite", 480],
  ["commandBus.ts", "commandBus", 130],
] as const) {
  const lines = readFileSync(`app/src/entries/offscreen/utils/${facade}`, "utf8").split(/\r?\n/).length;
  assert.ok(lines <= maxLines, `${facade} facade should stay <= ${maxLines} lines (got ${lines})`);
  const subs = readdirSync(`app/src/entries/offscreen/utils/${expectedDir}`).filter((f) => f.endsWith(".ts"));
  assert.ok(subs.length >= 3, `${expectedDir}/ must contain focused submodules`);
}

console.log("Phase 4B MCP governance tests passed: unified confirmation, revision conflict, pruning, sign-in command and redaction.");
