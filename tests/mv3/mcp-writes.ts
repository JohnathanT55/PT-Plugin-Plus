import assert from "node:assert/strict";
import { createMcpWriteCapabilities } from "../../app/src/entries/offscreen/utils/mcpWriteCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { projectBackupFile } from "../../app/src/entries/offscreen/utils/mcpBackupProjection.ts";
import { getReseedItemsSignature } from "../../app/src/entries/shared/mcpBridge.ts";
import { getReseedTaskRevision, reseedBaseTarget } from "../../app/src/entries/shared/reseedRevision.ts";

const history = [{ id: "download-1", title: "fixture" }];
const tasks = [{ id: "task-1", title: "fixture", size: 10, downloadOptions: { downloaderId: "qb", savePath: "/downloads" }, items: [{ title: "base", size: 10, site: "site-a", url: "https://tracker.invalid/base" }, { title: "alternate", size: 20, site: "site-a", url: "https://tracker.invalid/alternate" }] }];
const sites = [{ id: "site-a", name: "A", url: "https://a.example/", offline: false }, { id: "site-b", name: "B", url: "https://b.example/", offline: false }, { id: "dead", name: "Dead", url: "https://dead.example/", offline: true }];
const calls: Array<{ type: string; data: unknown }> = [];
const torrentMessages: Array<{ type: string; data: unknown }> = [];
const failedReseedIds = new Set<string>();
const reseedDeleteCalls: string[] = [];
const downloaderTorrents = new Set(["torrent-1", "torrent-2", "torrent-fail", "torrent-throw"]);
const collection = {
  groups: [{ id: "group-1", name: "One" }],
  defaultGroupId: undefined,
  items: [{ siteId: "site-a", title: "fixture", time: 100, link: "https://example.invalid/torrent/1", groups: [] }],
};
const metadata = {
  snapshots: { snap1: { id: "snap1", name: "old" } }, backupServers: { webdav: { id: "webdav", name: "fixture" } },
  downloaders: { qb: { id: "qb", name: "fixture downloader", enabled: true } },
  defaultDownloader: { id: "qb", folder: "/downloads/default", tags: "" },
};
const backupFiles = [{ path: "fixture-backup-1.zip", filename: "fixture-backup-1.zip", time: 100, size: 128, classification: "automatic", disposition: "candidate" }];
let collectionCleared = false;
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getDownloadHistory") return history;
  if (type === "getKeepUploadTasks") return tasks;
  if (type === "getSiteList") return sites;
  if (type === "getPtppCollectionState") return collection;
  if (type === "getExtStorage") return metadata;
  if (type === "getBackupHistory") return backupFiles;
  if (type === "getClientTorrents") return { success: true, data: [...downloaderTorrents].map((id) => ({ id, name: "fixture" })) };
  if (type === "executePtpCommand") {
    const command = (data as any)?.command;
    const input = (data as any)?.input ?? {};
    if (command === "collections.clear") { collectionCleared = true; return collection; }
    if (command === "collections.update") return collection;
    if (command === "collections.remove") return collection;
    if (command === "collections.group_create" || command === "collections.group_update" || command === "collections.group_delete" || command === "collections.group_assign" || command === "collections.group_default") return collection;
    if (command === "snapshots.rename") { metadata.snapshots.snap1.name = String(input.name); return { status: "executed" }; }
    if (command === "download_history.delete") { history.splice(0, 1); return { status: "executed" }; }
    if (command === "reseed.delete") {
      const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map(String) : typeof input.taskId === "string" ? [input.taskId] : [];
      let successCount = 0;
      let failedCount = 0;
      for (const taskId of taskIds) {
        try {
          await sendMessage("deleteKeepUploadTask", taskId);
          successCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      return { status: failedCount ? "partial_failure" : "executed", totalCount: taskIds.length, successCount, failedCount };
    }
    if (command === "sites.open") return { status: "executed", openedCount: input.siteIds?.length ?? 2, requestedCount: input.siteIds?.length ?? 2 };
    if (command === "download_history.clear") { history.splice(0); return { status: "executed" }; }
    if (command === "reseed.clear") { tasks.splice(0); return { status: "executed" }; }
    if (command === "backups.delete") { backupFiles.splice(0); return { status: "executed" }; }
    if (command === "backups.cleanup") return { status: "executed", deletedCount: 1, failedCount: 0, skippedCount: 0 };
    if (command === "backups.cleanup_resume") return { status: "executed", deletedCount: 1, failedCount: 0, skippedCount: 0 };
    if (command === "reseed.update") {
      const task = tasks.find((item) => item.id === input.taskId) as any;
      if (!task) return { status: "not_found", taskId: input.taskId };
      task.downloadOptions = {
        ...task.downloadOptions,
        ...(typeof input.downloaderId === "string" ? { downloaderId: input.downloaderId } : {}),
        ...(typeof input.savePath === "string" ? { savePath: input.savePath } : {}),
        addTorrentOptions: {
          ...(task.downloadOptions.addTorrentOptions ?? {}),
          ...(typeof input.label === "string" ? { label: input.label } : {}),
          ...(typeof input.autoStart === "boolean" ? { addAtPaused: !input.autoStart } : {}),
        },
      };
      return { status: "executed", taskId: input.taskId };
    }
    if (command === "reseed.set_base") {
      const task = tasks.find((item) => item.id === input.taskId) as any;
      const index = Number(input.itemIndex);
      if (!task || !Number.isInteger(index) || index < 0 || index >= task.items.length) return { status: "not_found" };
      const [selected] = task.items.splice(index, 1);
      task.items.unshift(selected);
      task.title = selected.title;
      task.size = selected.size;
      return { status: "executed", taskId: input.taskId, itemIndex: index };
    }
    if (command === "reseed.send") return { status: "queued", taskId: input.taskId, mode: input.mode, totalCount: input.mode === "base" ? 1 : 2 };
    if (command === "reseed.copy_links") return { status: "executed", taskId: input.taskId, copiedCount: 2 };
    if (typeof command === "string" && command.startsWith("downloaders.")) {
      const action = command.slice("downloaders.".length);
      const ids = Array.isArray(input.torrentIds) ? input.torrentIds : [input.torrentId];
      const results = [];
      for (const id of ids) {
        const message = action === "pause" ? "pauseClientTorrent" : action === "resume" ? "resumeClientTorrent" : "deleteClientTorrent";
        try {
          const result = await sendMessage(message, { downloaderId: input.downloaderId, id, ...(action === "delete" ? { removeData: input.removeData === true } : {}) });
          results.push({ torrentId: id, success: result === true || (result as any)?.success === true });
        } catch {
          results.push({ torrentId: id, success: false });
        }
      }
      const successCount = results.filter((item) => item.success).length;
      return { status: successCount === results.length ? "executed" : "partial_failure", totalCount: results.length, successCount, failedCount: results.length - successCount, results };
    }
    return { status: "executed" };
  }
  if (type === "clearPtppCollection") { collectionCleared = true; return collection; }
  if (type === "renameSearchResultSnapshot") { metadata.snapshots.snap1.name = String((data as any).name); return undefined; }
  if (type === "runBackup") return true;
  if (type === "cancelBackupRetry") return true;
  if (type === "updatePtppCollectionItem") return collection;
  if (type === "deleteDownloadHistoryById") { history.splice(0, 1); return undefined; }
  if (type === "deleteKeepUploadTask") {
    const taskId = String(data);
    reseedDeleteCalls.push(taskId);
    if (failedReseedIds.has(taskId)) throw new Error("fixture delete failure");
    const index = tasks.findIndex((item) => item.id === taskId);
    if (index >= 0) tasks.splice(index, 1);
    return undefined;
  }
  if (type === "updateKeepUploadTask") { const next = data as any; const index = tasks.findIndex((item) => item.id === next.id); if (index >= 0) tasks[index] = { ...tasks[index], ...next }; return undefined; }
  if (type === "pauseClientTorrent" || type === "resumeClientTorrent") {
    torrentMessages.push({ type, data });
    if ((data as any)?.id === "torrent-throw") throw new Error("fixture transport failure");
    return (data as any)?.id === "torrent-fail" ? { success: false, error: "fixture failure" } : true;
  }
  if (type === "deleteClientTorrent") {
    torrentMessages.push({ type, data });
    if ((data as any)?.id === "torrent-fail") return { success: false, error: "fixture failure" };
    downloaderTorrents.delete(String((data as any)?.id));
    return true;
  }
  return collection;
};

let sequence = 0;
const confirmations = new McpConfirmationStore({ createToken: () => `token-${++sequence}` });
const registry = createMcpWriteCapabilities(sendMessage, { confirmationStore: confirmations });
const handler = (name: string) => {
  const value = registry.handlers.get(name as any);
  assert(value, `${name} is registered`);
  return value;
};
const request = (capability: string, input: any, token?: string) => ({ requestId: crypto.randomUUID(), capability: capability as any, input, ...(token ? { confirmationToken: token } : {}) });

const clear = handler("ptpp.collections.clear");
const proposal: any = await clear({}, request("ptpp.collections.clear", {}));
assert.equal(proposal.status, "confirmation_required");
assert.equal(collectionCleared, false);
const token = confirmations.approve(proposal.confirmationId);
assert.ok(token);
const executed: any = await clear({}, request("ptpp.collections.clear", {}, token));
assert.equal(executed.status, "executed");
assert.equal(collectionCleared, true);

const renameSnapshot = handler("ptpp.snapshots.rename");
const snapshotInput = { snapshotId: "snap1", name: "new name" };
const snapshotProposal: any = await renameSnapshot(snapshotInput, request("ptpp.snapshots.rename", snapshotInput));
assert.equal(snapshotProposal.status, "confirmation_required");
const snapshotToken = confirmations.approve(snapshotProposal.confirmationId);
const snapshotResult: any = await renameSnapshot(snapshotInput, request("ptpp.snapshots.rename", snapshotInput, snapshotToken));
assert.equal(snapshotResult.status, "executed");
assert.equal(metadata.snapshots.snap1.name, "new name");

const runBackup = handler("ptpp.backups.run");
const backupInput = { backupServerId: "webdav" };
const backupProposal: any = await runBackup(backupInput, request("ptpp.backups.run", backupInput));
assert.equal(backupProposal.status, "confirmation_required");
const backupToken = confirmations.approve(backupProposal.confirmationId);
const backupResult: any = await runBackup(backupInput, request("ptpp.backups.run", backupInput, backupToken));
assert.equal(backupResult.status, "executed");

const backupFileKey = projectBackupFile(backupFiles[0], 0).fileKey as string;
const deleteBackup = handler("ptpp.backups.delete");
const deleteBackupInput = { backupServerId: "webdav", fileKey: backupFileKey };
const deleteBackupProposal: any = await deleteBackup(deleteBackupInput, request("ptpp.backups.delete", deleteBackupInput));
assert.equal(deleteBackupProposal.status, "confirmation_required");
const deleteBackupToken = confirmations.approve(deleteBackupProposal.confirmationId);
const deleteBackupResult: any = await deleteBackup(deleteBackupInput, request("ptpp.backups.delete", deleteBackupInput, deleteBackupToken));
assert.equal(deleteBackupResult.status, "executed");
assert.equal(backupFiles.length, 0);
backupFiles.push({ path: "fixture-backup-2.zip", filename: "fixture-backup-2.zip", time: 200, size: 256, classification: "automatic", disposition: "candidate" });
const backupCleanup = handler("ptpp.backups.cleanup");
const cleanupFileKey = projectBackupFile(backupFiles[0], 0).fileKey as string;
const cleanupInput = { backupServerId: "webdav", previewToken: "preview-token", fileKeys: [cleanupFileKey] };
const cleanupProposal: any = await backupCleanup(cleanupInput, request("ptpp.backups.cleanup", cleanupInput));
assert.equal(cleanupProposal.status, "confirmation_required");
const cleanupToken = confirmations.approve(cleanupProposal.confirmationId);
const cleanupResult: any = await backupCleanup(cleanupInput, request("ptpp.backups.cleanup", cleanupInput, cleanupToken));
assert.equal(cleanupResult.status, "executed");

const collectionItemKey = "item-" + (() => {
  const source = "site-a|fixture|100";
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
})();
const updateCollection = handler("ptpp.collections.update");
const collectionInput = { itemKey: collectionItemKey, patch: { title: "updated" } };
const collectionProposal: any = await updateCollection(collectionInput, request("ptpp.collections.update", collectionInput));
assert.equal(collectionProposal.status, "confirmation_required");
const collectionToken = confirmations.approve(collectionProposal.confirmationId);
const collectionResult: any = await updateCollection(collectionInput, request("ptpp.collections.update", collectionInput, collectionToken));
assert.equal(collectionResult.status, "executed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "collections.update"));

const deleteHistory = handler("ptpp.download_history.delete");
const historyProposal: any = await deleteHistory({ downloadId: "download-1" }, request("ptpp.download_history.delete", { downloadId: "download-1" }));
assert.equal(historyProposal.status, "confirmation_required");
const historyToken = confirmations.approve(historyProposal.confirmationId);
const historyResult: any = await deleteHistory({ downloadId: "download-1" }, request("ptpp.download_history.delete", { downloadId: "download-1" }, historyToken));
assert.equal(historyResult.status, "executed");
assert.equal(history.length, 0);

const deleteTask = handler("ptpp.reseed.delete");
const missing: any = await deleteTask({ taskId: "missing" }, request("ptpp.reseed.delete", { taskId: "missing" }));
assert.equal(missing.status, "not_found");
await assert.rejects(() => deleteTask({ taskIds: [] }, request("ptpp.reseed.delete", { taskIds: [] })), /taskId or taskIds is required/);
await assert.rejects(() => deleteTask({ taskIds: ["task-1", 2] }), /Invalid reseed task ID/);
await assert.rejects(() => deleteTask({ taskIds: Array.from({ length: 101 }, (_, index) => `task-${index}`) }, request("ptpp.reseed.delete", { taskIds: Array.from({ length: 101 }, (_, index) => `task-${index}`) })), /At most 100/);
const batchDeleteProposal: any = await deleteTask({ taskIds: ["task-1"] }, request("ptpp.reseed.delete", { taskIds: ["task-1"] }));
assert.equal(batchDeleteProposal.status, "confirmation_required", "reseed deletion accepts canonical taskIds batches");
assert.match(batchDeleteProposal.summary, /辅种任务/);
confirmations.revoke(batchDeleteProposal.confirmationId);

const updateTask = handler("ptpp.reseed.update");
const taskInput = { taskId: "task-1", savePath: "/downloads/new", autoStart: true };
const taskProposal: any = await updateTask(taskInput, request("ptpp.reseed.update", taskInput));
assert.equal(taskProposal.status, "confirmation_required");
assert.doesNotMatch(JSON.stringify(taskProposal), /\/downloads/, "the download path is never returned in a confirmation diff");
const taskToken = confirmations.approve(taskProposal.confirmationId);
const storedTaskExecution = confirmations.getExecution(taskProposal.confirmationId)!;
assert.deepEqual(storedTaskExecution.input, { taskId: "task-1", patch: { savePath: "/downloads/new", autoStart: true } }, "reseed update stores its canonical patch input");
const taskResult: any = await updateTask(storedTaskExecution.input, request("ptpp.reseed.update", storedTaskExecution.input, taskToken));
assert.equal(taskResult.status, "executed");
assert.equal((tasks[0] as any).downloadOptions.savePath, "/downloads/new");
assert.equal((tasks[0] as any).downloadOptions.addTorrentOptions.addAtPaused, false, "approved reseed update replays nested patch fields");
const staleUpdate: any = await updateTask(taskInput);
const staleUpdateToken = confirmations.approve(staleUpdate.confirmationId);
tasks[0].downloadOptions.savePath = "/fixture/changed-after-preview";
assert.equal((await updateTask(taskInput, request("ptpp.reseed.update", taskInput, staleUpdateToken)) as any).status, "conflict");
assert.equal(tasks[0].downloadOptions.savePath, "/fixture/changed-after-preview");

const setBase = handler("ptpp.reseed.set_base");
const baseInput = { taskId: "task-1", itemIndex: 1 };
assert.equal((await setBase({ ...baseInput, itemIndex: 0 }) as any).status, "no_change");
const baseTarget = reseedBaseTarget({ ...metadata, siteDownloadProfiles: { "site-a": { defaultDownloaderId: "qb", byDownloader: { qb: { directories: ["/fixture/bound"], tags: ["bound"], autoStart: false } } } } } as any, tasks[0] as any, 1);
assert.equal(baseTarget.savePath, "/fixture/bound", "switching basis resolves the basis site's download directory before the global default");
assert.equal(baseTarget.addTorrentOptions?.label, "bound");
assert.equal(baseTarget.addTorrentOptions?.addAtPaused, true);
assert.notEqual(await getReseedTaskRevision(tasks[0] as any), await getReseedTaskRevision({ ...tasks[0], title: "edited" } as any));
const staleBaseProposal: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput));
assert.equal(staleBaseProposal.status, "confirmation_required");
const staleBaseToken = confirmations.approve(staleBaseProposal.confirmationId);
const taskItems = tasks[0].items;
taskItems.reverse();
const staleBaseAttempt: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput, staleBaseToken));
assert.equal(staleBaseAttempt.status, "conflict", "reseed set_base rejects stale approval when task membership/order changes");
taskItems.reverse();
const staleTargetProposal: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput));
const staleTargetToken = confirmations.approve(staleTargetProposal.confirmationId);
metadata.defaultDownloader.folder = "/downloads/changed";
assert.equal((await setBase(baseInput, request("ptpp.reseed.set_base", baseInput, staleTargetToken)) as any).status, "conflict", "base switch also binds the new target");
metadata.defaultDownloader.folder = "/downloads/default";
const baseProposal: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput));
assert.equal(baseProposal.status, "confirmation_required");
const baseToken = confirmations.approve(baseProposal.confirmationId);
const baseResult: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput, baseToken));
assert.equal(baseResult.status, "executed");
assert.equal((tasks[0] as any).items[0].title, "alternate");

const sendReseed = handler("ptpp.reseed.send");
const sendInput = { taskId: "task-1", mode: "base" };
const staleSendProposal: any = await sendReseed(sendInput, request("ptpp.reseed.send", sendInput));
const staleSendToken = confirmations.approve(staleSendProposal.confirmationId);
const originalPath = tasks[0].downloadOptions.savePath;
tasks[0].downloadOptions.savePath = "/somewhere-else";
assert.equal((await sendReseed(sendInput, request("ptpp.reseed.send", sendInput, staleSendToken)) as any).status, "conflict", "send approval covers the destination");
tasks[0].downloadOptions.savePath = originalPath;
const sendProposal: any = await sendReseed(sendInput, request("ptpp.reseed.send", sendInput));
assert.equal(sendProposal.status, "confirmation_required");
const sendToken = confirmations.approve(sendProposal.confirmationId);
const sendResult: any = await sendReseed(sendInput, request("ptpp.reseed.send", sendInput, sendToken));
assert.equal(sendResult.status, "executed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "reseed.send"));
const copyLinks = handler("ptpp.reseed.copy_links");
const copyInput = { taskId: "task-1" };
const copyProposal: any = await copyLinks(copyInput, request("ptpp.reseed.copy_links", copyInput));
assert.equal(copyProposal.status, "confirmation_required");
assert.match(copyProposal.summary, /辅种链接/);
assert.equal(JSON.stringify(copyProposal).includes("https://"), false, "confirmation proposal must not return private task links");
const copyToken = confirmations.approve(copyProposal.confirmationId);
const copyResult: any = await copyLinks(copyInput, request("ptpp.reseed.copy_links", copyInput, copyToken));
assert.equal(copyResult.status, "executed");
assert.equal(copyResult.result.copiedCount, 2);
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "reseed.copy_links" && (call.data as any).input.expectedItemsSignature === getReseedItemsSignature(tasks[0].items)));

tasks.push(
  { ...tasks[0], id: "task-2", title: "fixture 2" },
  { ...tasks[0], id: "task-fail", title: "fixture failing delete" },
);
failedReseedIds.add("task-fail");
const batchInput = { taskIds: ["task-1", "task-2", "task-fail"] };
const staleDeleteProposal: any = await deleteTask(batchInput, request("ptpp.reseed.delete", batchInput));
const staleDeleteToken = confirmations.approve(staleDeleteProposal.confirmationId);
tasks[1].title = "changed after approval";
assert.equal((await deleteTask(batchInput, request("ptpp.reseed.delete", batchInput, staleDeleteToken)) as any).status, "conflict");
assert.equal(reseedDeleteCalls.length, 0, "a changed task prevents the whole approved batch from starting");
const batchProposal: any = await deleteTask(batchInput, request("ptpp.reseed.delete", batchInput));
assert.equal(batchProposal.status, "confirmation_required");
assert.equal(reseedDeleteCalls.length, 0, "batch delete must not execute before explicit approval");
const batchToken = confirmations.approve(batchProposal.confirmationId);
const batchResult: any = await deleteTask(batchInput, request("ptpp.reseed.delete", batchInput, batchToken));
assert.equal(batchResult.status, "executed");
assert.equal(batchResult.result.status, "partial_failure");
assert.equal(batchResult.result.totalCount, 3);
assert.equal(batchResult.result.successCount, 2);
assert.equal(batchResult.result.failedCount, 1);
assert.deepEqual(reseedDeleteCalls, ["task-1", "task-2", "task-fail"]);
assert.equal(tasks.some((task) => task.id === "task-fail"), true, "failed task remains available for retry");

const clearReseed = handler("ptpp.reseed.clear");
const clearProposal: any = await clearReseed({});
const clearToken = confirmations.approve(clearProposal.confirmationId);
tasks.push({ ...tasks[0], id: "new-after-clear-proposal" });
assert.equal((await clearReseed({}, request("ptpp.reseed.clear", {}, clearToken)) as any).status, "conflict");
assert.equal(tasks.length, 2, "confirmation for clear-all may not cover a newly added task");

const openSites = handler("ptpp.sites.open");
const openInput = { siteIds: ["site-a"] };
const openProposal: any = await openSites(openInput, request("ptpp.sites.open", openInput));
assert.equal(openProposal.status, "confirmation_required");
const openToken = confirmations.approve(openProposal.confirmationId);
const openResult: any = await openSites(openInput, request("ptpp.sites.open", openInput, openToken));
assert.equal(openResult.status, "executed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && (call.data as any)?.command === "sites.open"));

// Downloader controls accept the legacy single-task input and the canonical
// batch form. Every requested task is checked before confirmation; partial
// execution is reported per task and never hidden by an HTTP-success wrapper.
for (const action of ["pause", "resume"] as const) {
  const capability = `ptpp.downloaders.${action}`;
  const actionHandler = handler(capability);
  const input = action === "pause"
    ? { downloaderId: "qb", torrentId: "torrent-1" }
    : { downloaderId: "qb", torrentIds: ["torrent-2", "torrent-fail"] };
  const before = torrentMessages.length;
  const pendingAction: any = await actionHandler(input, request(capability, input));
  assert.equal(pendingAction.status, "confirmation_required");
  assert.equal(torrentMessages.length, before, "missing approval must not mutate downloader tasks");
  const actionToken = confirmations.approve(pendingAction.confirmationId);
  assert.ok(actionToken);
  const storedActionExecution = confirmations.getExecution(pendingAction.confirmationId)!;
  const actionResult: any = await actionHandler(storedActionExecution.input, request(capability, storedActionExecution.input, actionToken));
  assert.equal(actionResult.status, "executed");
  assert.equal(actionResult.result.status, action === "resume" ? "partial_failure" : "executed");
  assert.equal(actionResult.result.totalCount, action === "resume" ? 2 : 1);
  assert.equal(actionResult.result.failedCount, action === "resume" ? 1 : 0);
}

const throwBatchInput = { downloaderId: "qb", torrentIds: ["torrent-fail", "torrent-throw"] };
const throwBatchHandler: any = handler("ptpp.downloaders.pause");
const throwProposal: any = await throwBatchHandler(throwBatchInput, request("ptpp.downloaders.pause", throwBatchInput));
assert.equal(throwProposal.status, "confirmation_required");
const throwToken = confirmations.approve(throwProposal.confirmationId);
const throwResult: any = await throwBatchHandler(throwBatchInput, request("ptpp.downloaders.pause", throwBatchInput, throwToken));
assert.equal(throwResult.status, "executed");
assert.equal(throwResult.result.status, "partial_failure");
assert.equal(throwResult.result.totalCount, 2);
assert.equal(throwResult.result.successCount, 0);
assert.equal(throwResult.result.failedCount, 2, "one failed response and one thrown transport error are both reported");

const missingDownloaderTask: any = await handler("ptpp.downloaders.pause")(
  { downloaderId: "qb", torrentIds: ["missing"] },
  request("ptpp.downloaders.pause", { downloaderId: "qb", torrentIds: ["missing"] }),
);
assert.equal(missingDownloaderTask.status, "not_found");
assert.equal(torrentMessages.some((item) => (item.data as any)?.id === "missing"), false);

const deleteDownloader = handler("ptpp.downloaders.delete");
const downloaderInput = { downloaderId: "qb", torrentId: "torrent-1", removeData: true };
const downloaderProposal: any = await deleteDownloader(downloaderInput, request("ptpp.downloaders.delete", downloaderInput));
assert.equal(downloaderProposal.status, "confirmation_required");
const downloaderToken = confirmations.approve(downloaderProposal.confirmationId);
const downloaderResult: any = await deleteDownloader(downloaderInput, request("ptpp.downloaders.delete", downloaderInput, downloaderToken));
assert.equal(downloaderResult.status, "executed");
assert.ok(calls.some((call) => call.type === "deleteClientTorrent" && (call.data as any).removeData === true));

console.log("MCP write capability tests passed: confirmation-bound collection/history/reseed/downloader actions and not-found checks.");
