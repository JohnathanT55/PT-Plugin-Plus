import assert from "node:assert/strict";
import { createMcpBackupCapabilities } from "../../app/src/entries/offscreen/utils/mcpBackupCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { McpLocalReferenceStore, mcpLocalReferences } from "../../app/src/entries/offscreen/utils/mcpLocalReferences.ts";
import { projectBackupFile } from "../../app/src/entries/offscreen/utils/mcpBackupProjection.ts";

const metadata: any = {
  backupServers: {
    webdav: {
      id: "webdav",
      type: "WebDAV",
      name: "Fixture backup",
      enabled: true,
      backupFields: ["config", "metadata", "userInfo", "cookies"],
      backupInterval: 12,
      config: { address: "https://backup.invalid/dav", loginName: "user", loginPwd: "secret", digest: false },
      retentionPolicy: { enabled: true, strategy: "count", keepLatest: 5, minKeep: 1, tiered: { enabled: false } },
    },
  },
};
const files = [{ path: "private-backup.zip", filename: "private-backup.zip", time: 100, size: 42, classification: "automatic", disposition: "keep" }];
const restoreData = {
  manifest: { version: "2.1.0", encryption: false, files: { config: { hash: "a", name: "config" }, userInfo: { hash: "b", name: "userInfo" }, cookies: { hash: "c", name: "cookies" } } },
  config: { theme: "dark" },
  userInfo: { siteA: { level: "User" } },
  cookies: { "site.invalid": [] },
};
const calls: Array<{ type: string; data: unknown }> = [];
const references = new McpLocalReferenceStore(() => Date.now(), 8 * 1024 * 1024, 16);
let remoteDecryptKey = "";
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getExtStorage") return metadata;
  if (type === "setExtStorage") { Object.assign(metadata, (data as any).value); return true; }
  if (type === "getBackupHistory") return files;
  if (type === "getRemoteBackupData") { remoteDecryptKey = String((data as any)?.decryptKey ?? ""); return restoreData; }
  if (type === "executePtpCommand") {
    const command = (data as any)?.command;
    const input = (data as any)?.input ?? {};
    if (command === "backup_servers.save") {
      const server = input.server ?? input.patch ?? {};
      const current = metadata.backupServers.webdav;
      metadata.backupServers.webdav = { ...current, ...server, config: { ...current.config, ...(server.config ?? {}) } };
      return { status: "executed", backupServerId: "webdav" };
    }
    if (command === "backups.restore") return { status: "executed" };
    if (command === "backups.export") return { status: "executed" };
    return { status: "executed" };
  }
  if (type === "downloadFile") return 73;
  throw new Error(`unexpected message: ${type}`);
};
const confirmations = new McpConfirmationStore({ ttlMs: 60_000 });
const registry = createMcpBackupCapabilities(sendMessage, {
  confirmationStore: confirmations,
  serverTypes: ["WebDAV"],
  getMetadata: async () => ({ requiredField: [
    { key: "address", name: "地址", type: "string" },
    { key: "loginName", name: "用户名", type: "string" },
    { key: "digest", name: "Digest", type: "boolean" },
  ] }),
  testServer: async () => true,
  references,
});
const handler = (id: string) => registry.handlers.get(id as any)!;
const request = (capability: string, input: unknown, token?: string) => ({ requestId: crypto.randomUUID(), capability, input, ...(token ? { confirmationToken: token } : {}) }) as any;

const form: any = await handler("ptpp.backup_servers.form")({ backupServerId: "webdav" });
assert.equal(form.status, "ready");
assert.equal(form.credentialsExcluded, true);
assert.ok(form.fields.some((field: any) => field.path === "config.address" && field.sensitive === true && field.inputVia === "configRef"));
assert.ok(!JSON.stringify(form).includes("backup.invalid"));

const patchInput = { backupServerId: "webdav", patch: { name: "Fixture updated", backupInterval: 24, retentionPolicy: { enabled: false } } };
const proposal: any = await handler("ptpp.backup_servers.save")(patchInput, request("ptpp.backup_servers.save", patchInput));
assert.equal(proposal.status, "confirmation_required");
const saved: any = await handler("ptpp.backup_servers.save")(patchInput, request("ptpp.backup_servers.save", patchInput, confirmations.approve(proposal.confirmationId)));
assert.equal(saved.status, "executed");
assert.equal(metadata.backupServers.webdav.name, "Fixture updated");
assert.equal(metadata.backupServers.webdav.backupInterval, 24);
assert.equal(metadata.backupServers.webdav.config.loginPwd, "secret", "MCP patching must preserve page-local credentials");
assert.ok(!JSON.stringify(saved).includes("secret"), "MCP save result must not expose credentials");

const testResult: any = await handler("ptpp.backup_servers.test")({ backupServerId: "webdav" });
assert.equal(testResult.status, "executed");

const fileKey = projectBackupFile(files[0], 0).fileKey as string;
const prepared: any = await handler("ptpp.backups.restore_prepare")({ backupServerId: "webdav", fileKey });
assert.equal(prepared.status, "ready");
assert.deepEqual(prepared.availableFields, ["cookies", "config", "userInfo"]);
assert.ok(!JSON.stringify(prepared).includes("private-backup.zip"));

const restoreInput = { restoreToken: prepared.restoreToken, fields: ["config", "userInfo"], expandCookieMinutes: 60, keepExistUserInfo: true };
const restoreProposal: any = await handler("ptpp.backups.restore")(restoreInput, request("ptpp.backups.restore", restoreInput));
assert.equal(restoreProposal.status, "confirmation_required");
const restoreResult: any = await handler("ptpp.backups.restore")(restoreInput, request("ptpp.backups.restore", restoreInput, confirmations.approve(restoreProposal.confirmationId)));
assert.equal(restoreResult.status, "queued");
assert.ok(restoreResult.result.restoreJobId);
let status: any;
for (let attempt = 0; attempt < 10; attempt += 1) {
  status = await handler("ptpp.backups.restore_status")({ restoreJobId: restoreResult.result.restoreJobId });
  if (status.status !== "running") break;
  await new Promise((resolve) => setTimeout(resolve, 1));
}
assert.equal(status.status, "completed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "backups.restore"));

// Page-local credentials are accepted through an opaque reference and never
// echoed in the confirmation or result.  The service itself consumes the ref
// only after a confirmed save.
const stagedConfig = references.put("backup-server", {
  id: "webdav", type: "WebDAV", name: "Fixture updated", config: {
    address: "https://backup.invalid/dav", loginName: "user", loginPwd: "secret-ref", digest: false,
  },
}, { targetId: "webdav" });
const configSaveInput = { backupServerId: "webdav", configRef: stagedConfig.ref, patch: { name: "Fixture with ref" } };
const configProposal: any = await handler("ptpp.backup_servers.save")(configSaveInput, request("ptpp.backup_servers.save", configSaveInput));
assert.equal(configProposal.status, "confirmation_required");
const configApproval = confirmations.approve(configProposal.confirmationId);
assert.ok(configApproval);
const configSaved: any = await handler("ptpp.backup_servers.save")(configSaveInput, request("ptpp.backup_servers.save", configSaveInput, configApproval));
assert.equal(configSaved.status, "executed");
assert.equal(references.list("backup-server").length, 0, "confirmed saves consume page-local config refs");
assert.ok(!JSON.stringify(configProposal).includes("secret-ref"));
assert.ok(!JSON.stringify(configSaved).includes("secret-ref"));

// A secret ref is consumed by a remote restore preview and its value is only
// passed to the backup reader inside the extension.
const stagedSecret = references.put("secret", "fixture-decryption-key", { targetId: "webdav" });
const secretPreview: any = await handler("ptpp.backups.restore_prepare")({ backupServerId: "webdav", fileKey, secretRef: stagedSecret.ref });
assert.equal(secretPreview.status, "ready");
assert.equal(remoteDecryptKey, "fixture-decryption-key");
assert.equal(references.list("secret").length, 0);

// Local MV3 and legacy files are represented by opaque file refs.
const localMv3 = references.put("backup", restoreData);
const localMv3Preview: any = await handler("ptpp.backups.restore_prepare")({ fileRef: localMv3.ref });
assert.equal(localMv3Preview.status, "ready");
assert.equal(localMv3Preview.format, "mv3");
const localLegacy = references.put("legacy-backup", {
  manifest: { version: "1.0.0" }, payload: { legacy: {}, cookies: [], sourceRevision: "fixture" },
  availableFields: ["config"], hasCollections: false,
});
const localLegacyPreview: any = await handler("ptpp.backups.restore_prepare")({ fileRef: localLegacy.ref });
assert.equal(localLegacyPreview.status, "ready");
assert.equal(localLegacyPreview.format, "legacy");

// A reference of the wrong kind must not be accepted as a local backup file.
const wrongKind = references.put("secret", "not-a-backup");
const wrongKindPreview: any = await handler("ptpp.backups.restore_prepare")({ fileRef: wrongKind.ref });
assert.equal(wrongKindPreview.status, "expired", "wrong reference kind must be rejected as unavailable");
references.remove(wrongKind.ref);

// Expired local file references are rejected before attempting to parse their
// payload.  This uses a controllable clock so the test does not rely on sleeps.
let referenceNow = 1_000;
const expiringReferences = new McpLocalReferenceStore(() => referenceNow, 8 * 1024 * 1024, 16);
const expiringRegistry = createMcpBackupCapabilities(sendMessage, {
  confirmationStore: new McpConfirmationStore({ ttlMs: 60_000 }),
  serverTypes: ["WebDAV"],
  getMetadata: async () => ({ requiredField: [] }),
  references: expiringReferences,
  now: () => referenceNow,
});
const expiringRef = expiringReferences.put("backup", restoreData, { ttlMs: 1_000 });
referenceNow += 1_001;
const expiredPreview: any = await expiringRegistry.handlers.get("ptpp.backups.restore_prepare" as any)!({ fileRef: expiringRef.ref });
assert.equal(expiredPreview.status, "expired", "expired fileRef must be rejected");

// `backups.export` stages a bounded receipt as outputRef.  The receipt can be
// listed and then passed through the same confirmation-protected files.export
// capability used by other B0 outputs; the ZIP itself remains browser-local.
const exportInput = { fields: ["config", "userInfo"] };
// Production uses the shared default store for both backup and file
// capabilities. Recreate that wiring here so the outputRef can cross the
// capability boundary exactly as it does in the extension.
mcpLocalReferences.clear();
const exportRegistry = createMcpBackupCapabilities(sendMessage, {
  confirmationStore: confirmations,
  serverTypes: ["WebDAV"],
  getMetadata: async () => ({ requiredField: [] }),
  references: mcpLocalReferences,
});
const exportHandler = (id: string) => exportRegistry.handlers.get(id as any)!;
const exportProposal: any = await exportHandler("ptpp.backups.export")(exportInput, request("ptpp.backups.export", exportInput));
assert.equal(exportProposal.status, "confirmation_required");
const exportResult: any = await exportHandler("ptpp.backups.export")(exportInput, request("ptpp.backups.export", exportInput, confirmations.approve(exportProposal.confirmationId)));
assert.equal(exportResult.status, "executed");
assert.equal(exportResult.result.receiptOnly, true);
assert.equal(typeof exportResult.result.outputRef, "string");
const outputRef = exportResult.result.outputRef as string;
assert.ok(mcpLocalReferences.list("output").some((item) => item.ref === outputRef));

const fileRegistry = (await import("../../app/src/entries/offscreen/utils/mcpFileCapabilities.ts")).createMcpFileCapabilities(sendMessage, confirmations);
const fileHandler = (id: string) => fileRegistry.handlers.get(id as any)!;
const fileProposal: any = await fileHandler("ptpp.files.export")({ outputRef }, request("ptpp.files.export", { outputRef }));
assert.equal(fileProposal.status, "confirmation_required");
const fileResult: any = await fileHandler("ptpp.files.export")({ outputRef }, request("ptpp.files.export", { outputRef }, confirmations.approve(fileProposal.confirmationId)));
assert.equal(fileResult.status, "queued");
assert.equal(fileResult.downloadId, 73);
assert.ok(calls.some((call) => call.type === "downloadFile"));

console.log("MCP backup form, opaque restore prepare, fileRef expiry, export outputRef/files.export, confirmation, and progress tests passed.");
