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
  ];
  if (type === "getKeepUploadTasks") return [
    { id: "task1", title: "K-On", size: 789, time: 30, downloadOptions: { downloaderId: "qb", savePath: "C:\\private" }, items: [{ site: "audiences", title: "K-On", size: 789, url: "magnet:?xt=private" }] },
    { id: "task2", title: "Other Film", size: 900, time: 40, downloadOptions: { downloaderId: "tr", savePath: "C:\\private" }, items: [{ site: "other", title: "Other Film", size: 900, url: "magnet:?xt=private2" }] },
  ];
  if (type === "getClientTorrents") return { success: true, action: "list", downloaderId: data, data: [{ id: "hash1", name: "K-On", hash: "abc", status: "seeding", progress: 1, size: 100, savePath: "C:\\private" }] };
  if (type === "getDownloadBatchStatus") return data === "batch-1" ? {
    id: "batch-1", createdAt: 100, intervalSeconds: 2, currentIndex: 1, totalCount: 2,
    successCount: 1, failedCount: 0, status: "pending", results: [{ index: 0, downloadId: 42, downloadStatus: "completed", errorMessage: "request failed at https://private.example/api" }],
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
  "ptpp.downloaders.torrents",
  "ptpp.downloads.status",
  "ptpp.snapshots.list",
  "ptpp.snapshots.get",
]);

const batchStatus: any = await registry.handlers.get("ptpp.downloads.status")!({ batchId: "batch-1" });
assert.equal(batchStatus.status.id, "batch-1");
assert.equal(batchStatus.status.results[0].downloadStatus, "completed");
assert(!JSON.stringify(batchStatus).includes("private.example"), "batch status must not expose URLs");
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

const history = await registry.handlers.get("ptpp.download_history.list")!({});
assert.equal(history.items[0].status, "completed");
assert.equal("link" in history.items[0], false);
assert.equal(String(history.items[0].error).includes("http"), false);
const filteredHistory = await registry.handlers.get("ptpp.download_history.list")!({ query: "k-on", siteId: "audiences", downloaderId: "qb", status: "completed", minSize: 400, maxSize: 500, downloadedAfter: 10, downloadedBefore: 30 });
assert.equal(filteredHistory.total, 1, "download history filters by text, site, downloader, status, size and time");
await assert.rejects(registry.handlers.get("ptpp.download_history.list")!({ minSize: 500, maxSize: 10 }), /minSize/);

const reseed = await registry.handlers.get("ptpp.reseed.list")!({});
assert.equal(reseed.items[0].itemCount, 1);
assert.equal("savePath" in reseed.items[0], false);
assert.equal("url" in reseed.items[0].items[0], false);
const filteredReseed = await registry.handlers.get("ptpp.reseed.list")!({ query: "k-on", siteId: "audiences", downloaderId: "qb" });
assert.equal(filteredReseed.total, 1, "reseed filters by text, site and downloader");

const torrents = await registry.handlers.get("ptpp.downloaders.torrents")!({ downloaderId: "qb" });
assert.equal(torrents.items[0].status, "seeding");
assert.equal("savePath" in torrents.items[0], false);

const snapshots = await registry.handlers.get("ptpp.snapshots.list")!({});
assert.equal(snapshots.items[0].snapshotId, "snap1");
const snapshot = await registry.handlers.get("ptpp.snapshots.get")!({ snapshotId: "snap1" });
assert.equal(snapshot.items[0].title, "K-On");
assert.equal("link" in snapshot.items[0], false);

assert.ok(calls.some((call) => call.type === "getClientTorrents"));
console.log("MCP read capability tests passed: collections, history, reseed, downloader torrents and snapshots are projected without URLs or paths.");
