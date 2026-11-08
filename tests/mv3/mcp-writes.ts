import assert from "node:assert/strict";
import { createMcpWriteCapabilities } from "../../app/src/entries/offscreen/utils/mcpWriteCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const history = [{ id: "download-1", title: "fixture" }];
const tasks = [{ id: "task-1", title: "fixture", size: 10, downloadOptions: { downloaderId: "qb", savePath: "/downloads" }, items: [{ title: "base", size: 10 }, { title: "alternate", size: 20 }] }];
const calls: Array<{ type: string; data: unknown }> = [];
const torrentMessages: Array<{ type: string; data: unknown }> = [];
const downloaderTorrents = new Set(["torrent-1", "torrent-2", "torrent-fail"]);
const collection = {
  groups: [{ id: "group-1", name: "One" }],
  defaultGroupId: undefined,
  items: [{ siteId: "site-a", title: "fixture", time: 100, link: "https://example.invalid/torrent/1", groups: [] }],
};
const metadata = { snapshots: { snap1: { id: "snap1", name: "old" } }, backupServers: { webdav: { id: "webdav", name: "fixture" } } };
let collectionCleared = false;
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getDownloadHistory") return history;
  if (type === "getKeepUploadTasks") return tasks;
  if (type === "getPtppCollectionState") return collection;
  if (type === "getExtStorage") return metadata;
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
    if (command === "reseed.delete") { tasks.splice(0, 1); return { status: "executed" }; }
    if (command === "download_history.clear") { history.splice(0); return { status: "executed" }; }
    if (command === "reseed.clear") { tasks.splice(0); return { status: "executed" }; }
    if (typeof command === "string" && command.startsWith("downloaders.")) {
      const action = command.slice("downloaders.".length);
      const ids = Array.isArray(input.torrentIds) ? input.torrentIds : [input.torrentId];
      const results = [];
      for (const id of ids) {
        const message = action === "pause" ? "pauseClientTorrent" : action === "resume" ? "resumeClientTorrent" : "deleteClientTorrent";
        const result = await sendMessage(message, { downloaderId: input.downloaderId, id, ...(action === "delete" ? { removeData: input.removeData === true } : {}) });
        results.push({ torrentId: id, success: result === true || (result as any)?.success === true });
      }
      const successCount = results.filter((item) => item.success).length;
      return { status: successCount === results.length ? "executed" : "partial", totalCount: results.length, successCount, failedCount: results.length - successCount, results };
    }
    return { status: "executed" };
  }
  if (type === "clearPtppCollection") { collectionCleared = true; return collection; }
  if (type === "renameSearchResultSnapshot") { metadata.snapshots.snap1.name = String((data as any).name); return undefined; }
  if (type === "runBackup") return true;
  if (type === "cancelBackupRetry") return true;
  if (type === "updatePtppCollectionItem") return collection;
  if (type === "deleteDownloadHistoryById") { history.splice(0, 1); return undefined; }
  if (type === "deleteKeepUploadTask") { tasks.splice(0, 1); return undefined; }
  if (type === "updateKeepUploadTask") { const next = data as any; const index = tasks.findIndex((item) => item.id === next.id); if (index >= 0) tasks[index] = { ...tasks[index], ...next }; return undefined; }
  if (type === "pauseClientTorrent" || type === "resumeClientTorrent") {
    torrentMessages.push({ type, data });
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

const updateTask = handler("ptpp.reseed.update");
const taskInput = { taskId: "task-1", savePath: "/downloads/new", autoStart: true };
const taskProposal: any = await updateTask(taskInput, request("ptpp.reseed.update", taskInput));
assert.equal(taskProposal.status, "confirmation_required");
const taskToken = confirmations.approve(taskProposal.confirmationId);
const taskResult: any = await updateTask(taskInput, request("ptpp.reseed.update", taskInput, taskToken));
assert.equal(taskResult.status, "executed");
assert.equal((tasks[0] as any).downloadOptions.savePath, "/downloads/new");

const setBase = handler("ptpp.reseed.set_base");
const baseInput = { taskId: "task-1", itemIndex: 1 };
const baseProposal: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput));
assert.equal(baseProposal.status, "confirmation_required");
const baseToken = confirmations.approve(baseProposal.confirmationId);
const baseResult: any = await setBase(baseInput, request("ptpp.reseed.set_base", baseInput, baseToken));
assert.equal(baseResult.status, "executed");
assert.equal((tasks[0] as any).items[0].title, "alternate");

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
  const actionResult: any = await actionHandler(input, request(capability, input, actionToken));
  assert.equal(actionResult.status, "executed");
  assert.equal(actionResult.result.status, action === "resume" ? "partial" : "executed");
  assert.equal(actionResult.result.totalCount, action === "resume" ? 2 : 1);
  assert.equal(actionResult.result.failedCount, action === "resume" ? 1 : 0);
}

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
