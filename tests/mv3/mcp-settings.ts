import assert from "node:assert/strict";
import { createMcpSettingsCapabilities } from "../../app/src/entries/offscreen/utils/mcpSettingsCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { TOOLBAR_POSITION_VERSION } from "../../app/src/entries/shared/toolbarPosition.ts";

const config = {
  theme: "dark",
  lang: "zh_CN",
  isNavBarOpen: true,
  saveTableBehavior: true,
  enableTableMultiSort: false,
  tableBehavior: { MyData: { columns: ["siteUserConfig.sortIndex", "name", "uploaded"], itemsPerPage: 25 }, SearchEntity: { itemsPerPage: 50 } },
  contentScript: { enabled: true, dockSide: "right", edgeOffset: 20, verticalRatio: 0.5, applyTheme: true },
  contextMenus: { enabled: true, allowSelectionTextSearch: true, allowSocialLinkSearch: true, allowLinkDownloadPush: true },
  userInfo: { queueConcurrency: 3, alwaysPickLastUserInfo: true, autoReflush: { enabled: true, interval: 6, retry: { max: 2, interval: 5 } } },
  searchEntity: { queueConcurrency: 4, allowSingleSiteSearch: true, treatTTQueryAsImdbSearch: true, movieSuggestionEnabled: true, movieSuggestionCount: 5, movieSuggestionSearchMode: "id", movieInfoCardEnabled: true },
  download: { clientAutoRefreshInterval: 30, saveDownloadHistory: true, needConfirmWhenExceedSize: false, exceedSize: 10, exceedSizeUnit: "GiB" },
  backup: { encryptionEnabled: true, encryptionKey: "secret-key", retry: { max: 3, interval: 5 }, autoUploadUserData: { enabled: true, serverId: "webdav-1" } },
  searchEntifyControl: { hiddenTagNames: ["CAM"] },
  autoExtendCookies: { enabled: false, triggerThreshold: 2, extensionDuration: 3 },
  signIn: { enabled: false, paused: false, intervalHours: 24 },
  mcp: { enabled: true, bridgeUrl: "http://127.0.0.1:19799", bridgeToken: "bridge-secret", timeoutMs: 30000 },
} as any;
const metadata = { defaultDownloader: { id: "transmission" }, downloaders: { transmission: { id: "transmission", name: "Transmission", type: "transmission", enabled: true } }, siteDownloadProfiles: { audiences: { defaultDownloaderId: "transmission", byDownloader: { transmission: { directories: ["/downloads/audiences"], defaultDirectory: "/downloads/audiences", tags: ["audiences"], defaultTag: "audiences", autoStart: true } } } }, defaultSolutionId: "default", solutions: {}, backupServers: { "webdav-1": { id: "webdav-1", lastBackupTrigger: "userDataRefresh", backupRetryAt: 123 }, "webdav-2": { id: "webdav-2" } } } as any;
let stored = structuredClone(config);
const writes: unknown[] = [];
const cancelledRetries: string[] = [];
const confirmationStore = new McpConfirmationStore({ createToken: (() => { let i = 0; return () => `token-${++i}`; })() });
const registry = createMcpSettingsCapabilities(async (type, data) => {
  if (type === "getExtStorage") return data === "config" ? stored : metadata;
  if (type === "setExtStorage") { stored = structuredClone((data as any).value); writes.push(data); return undefined; }
  if (type === "executePtpCommand" && (data as any).command === "backups.cancel_retry") { cancelledRetries.push((data as any).input.backupServerId); return { status: "cancelled" }; }
  throw new Error(`Unexpected message ${type}`);
}, { confirmationStore });
const call = async (name: string, input: unknown = {}) => {
  const handler = registry.handlers.get(name as any);
  assert(handler, `${name} is registered`);
  return handler(input);
};

const overview: any = await call("ptpp.settings.get");
assert.equal(overview.groups.interface.settings.theme, "dark");
assert.equal(overview.groups.backup.settings["backup.encryptionKey"], undefined, "raw encryption key is never returned");
assert.equal(overview.settings["mcp.bridgeToken"], undefined, "bridge token is never exposed");
assert.equal(overview.semantics.defaultDownloaderConfigured, true);
assert.equal(overview.relations.defaultDownloader.name, "Transmission");
assert.equal(overview.relations.siteDownloadProfiles[0].defaultDownloaderId, "transmission");
assert.deepEqual(overview.relations.siteDownloadProfiles[0].byDownloader.transmission, { directories: ["/downloads/audiences"], defaultDirectory: "/downloads/audiences", tags: ["audiences"], defaultTag: "audiences", autoStart: true });
assert.ok(overview.fields.some((field: any) => field.path === "searchEntity.queueConcurrency" && field.schema.minimum === 1));

const toolbarForm: any = await call("ptpp.settings.form", { group: "toolbar" });
assert.equal(toolbarForm.status, "ready");
assert.equal(toolbarForm.group.id, "toolbar");
assert.equal(toolbarForm.values["contentScript.dockSide"], "right");
assert.ok(toolbarForm.fields.some((field: any) => field.path === "contentScript.dockSide" && field.schema.enum.includes("left")));
assert.equal(toolbarForm.sensitiveExcluded, true);
assert.equal(toolbarForm.save.executionCapability, "ptpp.settings.apply_patch");

const searchForm: any = await call("ptpp.settings.form", { group: "search" });
assert.equal(searchForm.status, "ready");
assert.equal(searchForm.values["searchEntity.queueConcurrency"], 4);
assert.ok(searchForm.fields.some((field: any) => field.path === "searchEntity.movieSuggestionCount" && field.schema.maximum === 10));

const downloadForm: any = await call("ptpp.settings.form", { group: "download" });
assert.equal(downloadForm.status, "ready");
assert.ok(downloadForm.fields.some((field: any) => field.path === "download.localDownloadMethod" && field.schema.enum.includes("browser")));

const moviesForm: any = await call("ptpp.settings.form", { group: "movies" });
assert.equal(moviesForm.status, "ready");
assert.ok(moviesForm.fields.some((field: any) => field.path === "socialSiteInformation.movieEntityCache.maxEntries"));

const userDataForm: any = await call("ptpp.settings.form", { group: "userData" });
assert.equal(userDataForm.status, "ready");
assert.ok(userDataForm.fields.some((field: any) => field.path === "myDataTableControl.showNextLevelInTable"));
const columnPath = "tableBehavior.MyData.columns";
assert.deepEqual(userDataForm.values[columnPath], config.tableBehavior.MyData.columns);
assert.ok(userDataForm.fields.find((field: any) => field.path === columnPath).schema.items.enum.includes("joinTime"));
assert.equal((await call("ptpp.settings.validate", { patch: { [columnPath]: ["notAColumn"] } }) as any).valid, false);

const mcpForm: any = await call("ptpp.settings.form", { group: "mcp" });
assert.equal(mcpForm.status, "ready");
assert.equal(mcpForm.values["mcp.enabled"], true);
assert.equal(mcpForm.values["mcp.timeoutMs"], 30000);
assert.equal(mcpForm.values["mcp.bridgeUrl"], undefined, "MCP endpoint stays page-local");
assert.equal(mcpForm.values["mcp.bridgeToken"], undefined, "MCP token is never exposed");
assert.ok(!mcpForm.fields.some((field: any) => /bridgeUrl|bridgeToken/.test(field.path)));

const backupForm: any = await call("ptpp.settings.form", { group: "backup" });
assert.equal(backupForm.values["backup.autoUploadUserData.serverId"], "webdav-1");
assert.equal(backupForm.values["backup.encryptionKey"], undefined, "encryption key is not exposed");
const searchTagForm: any = await call("ptpp.settings.form", { group: "search" });
assert.deepEqual(searchTagForm.values["searchEntifyControl.hiddenTagNames"], ["CAM"]);
assert.equal(searchTagForm.fields.find((field: any) => field.path === "searchEntifyControl.hiddenTagNames").schema.maxItems, 100);

const invalidForm: any = await call("ptpp.settings.form", { group: "not-a-group" });
assert.equal(invalidForm.status, "invalid");
assert.ok(invalidForm.availableGroups.some((item: any) => item.id === "interface"));

const before = JSON.stringify(stored);
const valid: any = await call("ptpp.settings.validate", { changes: [{ path: "theme", value: "light" }, { path: "searchEntity.queueConcurrency", value: 2 }] });
assert.equal(valid.valid, true);
assert.equal(valid.changes.length, 2);
assert.equal(JSON.stringify(stored), before, "validate never writes settings");

const proposal: any = await call("ptpp.settings.propose_patch", { patch: { theme: "light", "contentScript.dockSide": "left" } });
assert.equal(proposal.status, "proposal");
assert.equal(proposal.requiresConfirmation, true);
assert.equal(proposal.next.theme, "light");
assert.equal(proposal.executionCapability, "ptpp.settings.apply_patch");
assert.deepEqual(proposal.executionInput.changes, [{ path: "theme", value: "light" }, { path: "contentScript.dockSide", value: "left" }]);

const invalid: any = await call("ptpp.settings.validate", { changes: [{ path: "mcp.bridgeToken", value: "new-secret" }, { path: "searchEntity.queueConcurrency", value: 99 }] });
assert.equal(invalid.valid, false);
assert.equal(invalid.errors.length, 2);
assert.equal(writes.length, 0, "invalid proposal never writes settings");
const invalidArray: any = await call("ptpp.settings.validate", { changes: [{ path: "searchEntifyControl.hiddenTagNames", value: ["duplicate", "duplicate"] }] });
assert.equal(invalidArray.valid, false, "duplicate tag names are rejected");
const invalidClock: any = await call("ptpp.settings.validate", { changes: [{ path: "userInfo.autoReflush.afterTime", value: "25:88" }] });
assert.equal(invalidClock.valid, false, "invalid HH:mm values are rejected");
const unknownBackupTarget: any = await call("ptpp.settings.validate", { changes: [{ path: "backup.autoUploadUserData.serverId", value: "missing-server" }] });
assert.equal(unknownBackupTarget.valid, false, "backup references are validated against configured servers");

const proposal2: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "theme", value: "light" }] });
const pending: any = await call("ptpp.settings.apply_patch", { changes: [{ path: "theme", value: "light" }] });
assert.equal(pending.status, "confirmation_required");
assert.equal(writes.length, 0);
stored.lang = "en_US"; // An unrelated edit made while approval is pending must survive.
const token = confirmationStore.approve(proposal2.confirmationId)!;
const applied: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: [{ path: "theme", value: "light" }] }, { requestId: "test-request", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: token });
assert.equal(applied.status, "applied");
assert.equal(stored.theme, "light");
assert.equal(stored.lang, "en_US");
assert.equal(writes.length, 1);

const proposal3: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "theme", value: "dark" }] });
stored.theme = "auto"; // The approved field itself changed: do not overwrite it.
const token3 = confirmationStore.approve(proposal3.confirmationId)!;
const conflict: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: [{ path: "theme", value: "dark" }] }, { requestId: "test-conflict", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: token3 });
assert.equal(conflict.status, "conflict");
assert.equal(stored.theme, "auto");
assert.equal(writes.length, 1);

const mcpProposal: any = await call("ptpp.settings.propose_patch", {
  changes: [{ path: "mcp.enabled", value: false }, { path: "mcp.timeoutMs", value: 12000 }],
});
assert.equal(mcpProposal.status, "proposal");
assert.deepEqual(mcpProposal.changes.map((change: any) => change.path), ["mcp.enabled", "mcp.timeoutMs"]);
assert.ok(!JSON.stringify(mcpProposal).includes("bridge-secret"));
const mcpToken = confirmationStore.approve(mcpProposal.confirmationId)!;
const mcpApplied: any = await registry.handlers.get("ptpp.settings.apply_patch")!({
  changes: [{ path: "mcp.enabled", value: false }, { path: "mcp.timeoutMs", value: 12000 }],
}, { requestId: "test-mcp-settings", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: mcpToken });
assert.equal(mcpApplied.status, "applied");
assert.equal(stored.mcp.enabled, false);
assert.equal(stored.mcp.timeoutMs, 12000);
assert.equal(stored.mcp.bridgeUrl, "http://127.0.0.1:19799", "page-local endpoint is preserved");
assert.equal(stored.mcp.bridgeToken, "bridge-secret", "page-local token is preserved");
assert.ok(!JSON.stringify(mcpApplied).includes("bridge-secret"));
assert.equal(writes.length, 2);

stored.backup.autoUploadUserData.serverId = "legacy-invalid";
const fallbackProposal: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "backup.autoUploadUserData.enabled", value: true }] });
assert.equal(fallbackProposal.status, "proposal");
assert.ok(fallbackProposal.normalizedChanges.some((change: any) => change.path === "backup.autoUploadUserData.serverId" && change.value === "webdav-1"), "implicit UI fallback is explicit in the proposal");

const toolbarProposal: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "contentScript.dockSide", value: "left" }] });
const toolbarToken = confirmationStore.approve(toolbarProposal.confirmationId)!;
const toolbarApplied: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: toolbarProposal.executionInput?.changes ?? toolbarProposal.normalizedChanges }, { requestId: "test-toolbar", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: toolbarToken });
assert.equal(toolbarApplied.status, "applied");
assert.equal(stored.contentScript.dockSide, "left");
assert.equal(stored.contentScript.toolbarPositionVersion, TOOLBAR_POSITION_VERSION, "MCP shares the toolbar save normalization");

const retryTargetProposal: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "backup.autoUploadUserData.serverId", value: "webdav-2" }] });
const retryTargetToken = confirmationStore.approve(retryTargetProposal.confirmationId)!;
const retryTargetApplied: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: retryTargetProposal.executionInput.changes }, { requestId: "test-retry-target", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: retryTargetToken });
assert.equal(retryTargetApplied.status, "applied");
assert.deepEqual(cancelledRetries, ["webdav-1"], "MCP setting changes cancel retry jobs that no longer match the selected target");

const columnsProposal: any = await call("ptpp.settings.propose_patch", { patch: { [columnPath]: ["uploaded", "joinTime"] } });
const columnsToken = confirmationStore.approve(columnsProposal.confirmationId)!;
stored = structuredClone(stored); // Real chrome.storage reads also return fresh arrays.
stored.tableBehavior.MyData.itemsPerPage = 10;
const columnsApplied: any = await registry.handlers.get("ptpp.settings.apply_patch")!(columnsProposal.executionInput, {
  requestId: "test-my-data-columns", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: columnsToken,
});
assert.equal(columnsApplied.status, "applied");
assert.deepEqual((await call("ptpp.settings.form", { group: "userData" }) as any).values[columnPath], ["uploaded", "joinTime"]);
assert.equal(stored.tableBehavior.MyData.itemsPerPage, 10, "updating columns preserves another table preference");
assert.deepEqual(stored.tableBehavior.SearchEntity, config.tableBehavior.SearchEntity);
const changedColumnsProposal: any = await call("ptpp.settings.propose_patch", { patch: { [columnPath]: ["name"] } });
const changedColumnsToken = confirmationStore.approve(changedColumnsProposal.confirmationId)!;
stored.tableBehavior.MyData.columns = ["bonus"];
const changedColumns: any = await registry.handlers.get("ptpp.settings.apply_patch")!(changedColumnsProposal.executionInput, {
  requestId: "test-my-data-columns-conflict", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: changedColumnsToken,
});
assert.equal(changedColumns.status, "conflict");
assert.deepEqual(stored.tableBehavior.MyData.columns, ["bonus"], "confirmation must not overwrite newer column choices");

console.log("MCP settings assistant tests passed: grouped read, semantic redaction, validation, diff preview, confirmation, apply and local MCP credential preservation.");
