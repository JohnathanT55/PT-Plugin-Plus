import assert from "node:assert/strict";
import { createMcpReadCapabilities } from "../../app/src/entries/offscreen/utils/mcpReadCapabilities.ts";

const calls: Array<{ type: string; data: unknown }> = [];
const state = {
  groups: [{ id: "g1", name: "动画", color: "#123456", description: "收藏", count: 1 }],
  defaultGroupId: "g1",
  items: [{ id: "collection-1", siteId: "audiences", title: "K-On", subTitle: "BD", link: "https://private.example/detail/1", url: "https://private.example/torrent/1", size: 123, groups: ["g1"], time: 10, imdbId: "tt1410218", movieInfo: { title: "K-On!", doubanId: "123456" } }],
};
const sendMessage = async (type: string, data?: unknown): Promise<any> => {
  calls.push({ type, data });
  if (type === "getPtppCollectionState") return state;
  if (type === "getDownloadHistory") return [
    { id: "h1", siteId: "audiences", title: "K-On", downloaderId: "qb", downloadAt: 20, downloadStatus: "completed", torrent: { title: "K-On", size: 456, link: "https://private.example/torrent/2" }, errorMessage: "request failed at https://private.example/api" },
    { id: "h2", siteId: "other", title: "Other Film", downloaderId: "tr", downloadAt: 50, downloadStatus: "failed", torrent: { title: "Other Film", size: 9_999, link: "https://private.example/torrent/3" }, errorMessage: "timeout" },
    ...Array.from({ length: 60 }, (_, index) => ({ id: index === 0 ? 987654 : `history-${index + 3}`, siteId: "audiences", title: `History Film ${index + 3}`, downloaderId: "qb", downloadAt: index + 100, downloadStatus: "completed", torrent: { size: index + 1 } })),
  ];
  if (type === "getKeepUploadTasks") return [
    { id: "task1", title: "K-On", size: 789, time: 30, downloadOptions: { downloaderId: "qb", savePath: "C:\\private" }, items: [{ site: "audiences", title: "K-On", size: 789, url: "magnet:?xt=private" }] },
    { id: "task2", title: "Other Film", size: 900, time: 40, downloadOptions: { downloaderId: "tr", savePath: "C:\\private" }, items: [{ site: "other", title: "Other Film", size: 900, url: "magnet:?xt=private2" }] },
    ...Array.from({ length: 60 }, (_, index) => ({ id: `late-task-${index + 1}`, title: `Late Reseed ${index + 1}`, downloadOptions: { downloaderId: "qb" }, items: [{ site: "audiences", title: `Late Reseed ${index + 1}` }] })),
  ];
  if (type === "getClientTorrents") return { success: true, action: "list", downloaderId: data, data: [
    { id: "hash1", infoHash: "abc", name: "K-On", state: "seeding", progress: 100, totalSize: 100, totalUploaded: 200, totalDownloaded: 50, dateAdded: 123, savePath: "C:\\private" },
    ...Array.from({ length: 60 }, (_, index) => ({ id: `hash-${index + 2}`, name: `Torrent ${index + 2}`, status: "seeding", progress: 1, size: index + 100 })),
  ] };
  if (type === "getDownloadBatchStatus") return data === "batch-1" ? {
    id: "batch-1", createdAt: 100, intervalSeconds: 2, currentIndex: 3, totalCount: 3,
    successCount: 1, failedCount: 1, duplicateCount: 1, status: "completed", results: [
      { index: 0, downloadId: 42, downloadStatus: "completed" },
      { index: 1, downloadId: 43, downloadStatus: "failed", errorMessage: "request https://private.example/api failed for /private/movie-folder token=fixture-secret" },
      { index: 2, downloadId: 44, downloadStatus: "duplicate" },
    ],
  } : undefined;
  if (type === "listDownloadBatchStatus") return { items: [{ id: "batch-1" }], total: 1, offset: 0, limit: 25 };
  if (type === "getExtStorage") return { snap1: { searchResult: [{ site: "audiences", title: "K-On", link: "https://private.example/detail/1", size: 100, seeders: 2 }] } };
  if (type === "getSearchResultSnapshotData") return { searchResult: [{ site: "audiences", title: "K-On", link: "https://private.example/detail/1", size: 100, seeders: 2 }] };
  throw new Error(`unexpected ${type}`);
};

const registry = createMcpReadCapabilities(sendMessage);
assert.deepEqual(registry.descriptors.map((item) => item.id), [
  "ptpp.collections.list",
  "ptpp.download_history.list",
  "ptpp.reseed.list",
  "ptpp.reseed.get",
  "ptpp.downloaders.torrents",
  "ptpp.downloads.status",
  "ptpp.snapshots.list",
  "ptpp.snapshots.get",
]);

const batchStatus: any = await registry.handlers.get("ptpp.downloads.status")!({ batchId: "batch-1" });
assert.equal(batchStatus.status.id, "batch-1");
assert.equal(batchStatus.status.status, "completed", "batch completion is not an all-success claim");
assert.equal(batchStatus.status.successCount, 1);
assert.equal(batchStatus.status.failedCount, 1);
assert.equal(batchStatus.status.duplicateCount, 1);
assert.equal(batchStatus.status.results[2].downloadStatus, "duplicate");
assert.equal(batchStatus.status.results[0].downloadStatus, "completed");
assert.equal(batchStatus.status.results[1].downloadStatus, "failed");
assert.equal(typeof batchStatus.status.results[1].errorMessage, "string");
assert(!/private\.example|movie-folder|fixture-secret/.test(JSON.stringify(batchStatus)), "batch status must not expose URLs, paths or credentials");
assert.deepEqual(await registry.handlers.get("ptpp.downloads.status")!({ batchId: "missing" }), { status: "not_found", batchId: "missing" });
const batchList: any = await registry.handlers.get("ptpp.downloads.status")!({ limit: 10 });
assert.equal(batchList.total, 1);

const collection = await registry.handlers.get("ptpp.collections.list")!({ offset: 0, limit: 1 });
assert.equal(collection.items[0].title, "K-On");
assert.equal("link" in collection.items[0], false);
assert.equal("url" in collection.items[0], false);
const filteredCollection = await registry.handlers.get("ptpp.collections.list")!({ query: "k-on bd", groupId: "g1", siteId: "audiences", imdbId: "tt1410218" });
assert.equal(filteredCollection.total, 1, "collection search filters by text, group, site and IMDb");
assert.equal(filteredCollection.items[0].movieTitle, "K-On!", "collection projection retains safe movie metadata");
const stableCollectionKey = filteredCollection.items[0].itemKey;
state.items[0].title = "K-On (renamed)";
const renamedCollection = await registry.handlers.get("ptpp.collections.list")!({ query: "renamed" });
assert.equal(renamedCollection.items[0].itemKey, stableCollectionKey, "collection identity survives a title edit");
state.items[0].title = "K-On";
const doubanCollection = await registry.handlers.get("ptpp.collections.list")!({ doubanId: "123456" });
assert.equal(doubanCollection.total, 1, "collection search filters by Douban ID");
const emptyGroup = await registry.handlers.get("ptpp.collections.list")!({ groupId: "__no_group__" });
assert.equal(emptyGroup.total, 0, "synthetic no-group filter excludes grouped items");
state.items.push(...Array.from({ length: 60 }, (_, index) => ({ id: `collection-${index + 2}`, siteId: "audiences", title: `Collection Film ${index + 2}`, time: index + 100 })));
const collectionPageOne: any = await registry.handlers.get("ptpp.collections.list")!({});
assert.equal(collectionPageOne.total, 61, "collection projection preserves all records before handler pagination");
assert.equal(collectionPageOne.items.length, 25, "collection default page is 25 items");
assert.equal(collectionPageOne.nextOffset, 25, "collection page exposes nextOffset");
const collectionPageTwo: any = await registry.handlers.get("ptpp.collections.list")!({ offset: 25 });
assert.equal(collectionPageTwo.items.length, 25, "collection offset page returns the next 25 items");
assert.equal(collectionPageTwo.items[0].title, "Collection Film 26", "collection offset page starts at the correct source item");
const lateCollection: any = await registry.handlers.get("ptpp.collections.list")!({ query: "Collection Film 60" });
assert.equal(lateCollection.total, 1, "collection filter can find records beyond the first 25");

const history = await registry.handlers.get("ptpp.download_history.list")!({});
assert.equal(history.items[0].status, "completed");
assert.equal("link" in history.items[0], false);
assert.equal(String(history.items[0].error).includes("http"), false);
const filteredHistory = await registry.handlers.get("ptpp.download_history.list")!({ query: "k-on", siteId: "audiences", downloaderId: "qb", status: "completed", minSize: 400, maxSize: 500, downloadedAfter: 10, downloadedBefore: 30 });
assert.equal(filteredHistory.total, 1, "download history filters by text, site, downloader, status, size and time");
const historyPageOne: any = await registry.handlers.get("ptpp.download_history.list")!({});
assert.equal(historyPageOne.total, 62, "history projection preserves all records before handler pagination");
assert.equal(historyPageOne.items.length, 25, "history default page is 25 items");
assert.equal(historyPageOne.nextOffset, 25, "history page exposes nextOffset");
const historyPageTwo: any = await registry.handlers.get("ptpp.download_history.list")!({ offset: 25 });
assert.equal(historyPageTwo.items.length, 25, "history offset page returns the next 25 items");
assert.equal(historyPageTwo.items[0].id, "history-26", "history offset page begins with source item 26");
const numericHistoryId: any = await registry.handlers.get("ptpp.download_history.list")!({ query: "History Film 3" });
assert.equal(numericHistoryId.items[0].id, "987654", "numeric history IDs remain stable string identifiers");
const lateHistory: any = await registry.handlers.get("ptpp.download_history.list")!({ query: "History Film 62" });
assert.equal(lateHistory.total, 1, "history filter can find records beyond the first 25");
await assert.rejects(registry.handlers.get("ptpp.download_history.list")!({ minSize: 500, maxSize: 10 }), /minSize/);

const reseed = await registry.handlers.get("ptpp.reseed.list")!({});
assert.equal(reseed.items[0].itemCount, 1);
assert.equal("savePath" in reseed.items[0], false);
assert.equal("url" in reseed.items[0].items[0], false);
const filteredReseed = await registry.handlers.get("ptpp.reseed.list")!({ query: "k-on", siteId: "audiences", downloaderId: "qb" });
assert.equal(filteredReseed.total, 1, "reseed filters by text, site and downloader");
const reseedPageOne: any = await registry.handlers.get("ptpp.reseed.list")!({});
assert.equal(reseedPageOne.total, 62, "reseed projection preserves all tasks before handler pagination");
assert.equal(reseedPageOne.items.length, 25, "reseed default page is 25 tasks");
assert.equal(reseedPageOne.nextOffset, 25, "reseed page exposes nextOffset");
const reseedPageTwo: any = await registry.handlers.get("ptpp.reseed.list")!({ offset: 25 });
assert.equal(reseedPageTwo.items.length, 25, "reseed offset page returns the next 25 tasks");
assert.equal(reseedPageTwo.items[0].taskId, "late-task-24", "reseed offset page starts at the correct source task");
const lateReseed: any = await registry.handlers.get("ptpp.reseed.get")!({ taskId: "late-task-60" });
assert.equal(lateReseed.status, "ok", "reseed.get can find a task beyond the first 25");
const reseedDetail: any = await registry.handlers.get("ptpp.reseed.get")!({ taskId: "task1" });
assert.equal(reseedDetail.status, "ok");
assert.equal(reseedDetail.task.taskId, "task1");
assert.equal(reseedDetail.task.directoryConfigured, true);
assert.equal(reseedDetail.task.items[0].isBase, true);
assert.equal(reseedDetail.task.items[0].itemIndex, 0);
assert.equal("savePath" in reseedDetail.task, false);
const missingReseed: any = await registry.handlers.get("ptpp.reseed.get")!({ taskId: "missing" });
assert.equal(missingReseed.status, "not_found");

const torrents = await registry.handlers.get("ptpp.downloaders.torrents")!({ downloaderId: "qb" });
assert.equal(torrents.items[0].status, "seeding");
assert.equal(torrents.items[0].hash, "abc", "normalized CTorrent infoHash is projected");
assert.equal(torrents.items[0].size, 100, "normalized CTorrent totalSize is projected");
assert.equal(torrents.items[0].uploaded, 200, "normalized CTorrent totalUploaded is projected");
assert.equal(torrents.items[0].downloaded, 50, "normalized CTorrent totalDownloaded is projected");
assert.equal(torrents.items[0].addedAt, 123, "normalized CTorrent dateAdded is projected");
assert.equal("savePath" in torrents.items[0], false);
assert.equal(torrents.total, 61, "torrent projection preserves all downloader rows before pagination");
assert.equal(torrents.items.length, 25, "torrent default page is 25 rows");
assert.equal(torrents.nextOffset, 25, "torrent page exposes nextOffset");
const torrentPageTwo: any = await registry.handlers.get("ptpp.downloaders.torrents")!({ downloaderId: "qb", offset: 25 });
assert.equal(torrentPageTwo.items.length, 25, "torrent offset page returns the next 25 rows");
assert.equal(torrentPageTwo.items[0].id, "hash-26", "torrent offset page starts with the real later downloader row");

const snapshots = await registry.handlers.get("ptpp.snapshots.list")!({});
assert.equal(snapshots.items[0].snapshotId, "snap1");
const snapshot = await registry.handlers.get("ptpp.snapshots.get")!({ snapshotId: "snap1" });
assert.equal(snapshot.items[0].title, "K-On");
assert.equal("link" in snapshot.items[0], false);

assert.ok(calls.some((call) => call.type === "getClientTorrents"));
console.log("MCP read capability tests passed: collections, history, reseed, downloader torrents and snapshots are projected without URLs or paths.");
