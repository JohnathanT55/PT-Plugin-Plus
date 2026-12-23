import type { IMcpCapabilityDescriptor, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";

type JsonObject = Record<string, unknown>;

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const pagination = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

const collectionListSchema = objectSchema({
  ...pagination,
  query: { type: "string", maxLength: 240 },
  groupId: { type: "string", maxLength: 120 },
  siteId: { type: "string", maxLength: 120 },
  imdbId: { type: "string", maxLength: 32 },
  doubanId: { type: "string", maxLength: 32 },
});

const downloadHistoryListSchema = objectSchema({
  ...pagination,
  query: { type: "string", maxLength: 240 },
  siteId: { type: "string", maxLength: 120 },
  downloaderId: { type: "string", maxLength: 120 },
  status: { type: "string", maxLength: 40 },
  minSize: { type: "number", minimum: 0 },
  maxSize: { type: "number", minimum: 0 },
  downloadedAfter: { type: "number", minimum: 0 },
  downloadedBefore: { type: "number", minimum: 0 },
});

const reseedListSchema = objectSchema({
  ...pagination,
  query: { type: "string", maxLength: 240 },
  siteId: { type: "string", maxLength: 120 },
  downloaderId: { type: "string", maxLength: 120 },
});
const reseedGetSchema = objectSchema({ taskId: { type: "string", minLength: 1, maxLength: 160 } }, ["taskId"]);

function page(input: unknown, defaultLimit = 25) {
  const value = input && typeof input === "object" ? input as JsonObject : {};
  const offset = Number(value.offset);
  const limit = Number(value.limit);
  return {
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : defaultLimit,
  };
}

function paginate<T>(items: T[], input: unknown) {
  const { offset, limit } = page(input);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    limit,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

function text(value: unknown, max = 240): string | undefined {
  return typeof value === "string" && value.trim() ? redactMcpText(value.trim(), max) : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeItemKey(item: JsonObject, index: number): string {
  // Prefer a stored item id or detail link as the local identity. The raw
  // value is hashed in the extension and never crosses the MCP boundary, so
  // changing a display title does not invalidate a previously returned key.
  const explicit = typeof item.id === "string" && item.id.trim()
    ? item.id.trim()
    : typeof item.link === "string" && item.link.trim()
      ? item.link.trim()
      : undefined;
  const source = explicit ?? `${text(item.siteId) ?? "site"}|${text(item.title, 180) ?? "item"}|${number(item.time) ?? index}`;
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `item-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function projectCollection(input: unknown) {
  const state = input && typeof input === "object" ? input as JsonObject : {};
  const groups = Array.isArray(state.groups)
    ? state.groups.map((group, index) => {
        const value = group && typeof group === "object" ? group as JsonObject : {};
        return {
          id: text(value.id) ?? `group-${index}`,
          name: text(value.name, 120) ?? "未命名分组",
          color: text(value.color, 32),
          description: text(value.description, 240),
          count: number(value.count),
        };
      })
    : [];
  const items = Array.isArray(state.items)
    ? state.items.map((item, index) => {
        const value = item && typeof item === "object" ? item as JsonObject : {};
        const movieInfo = value.movieInfo && typeof value.movieInfo === "object" && !Array.isArray(value.movieInfo) ? value.movieInfo as JsonObject : {};
        return {
          itemKey: safeItemKey(value, index),
          siteId: text(value.siteId),
          title: text(value.title, 240),
          subTitle: text(value.subTitle, 240),
          size: number(value.size),
          savedAt: number(value.time),
          groupIds: Array.isArray(value.groups) ? value.groups.filter((id): id is string => typeof id === "string").slice(0, 20) : [],
          imdbId: text(value.imdbId, 32),
          doubanId: text(movieInfo.doubanId, 32),
          movieTitle: text(movieInfo.title, 240),
          movieAltTitle: text(movieInfo.alt_title, 240),
        };
      })
    : [];
  return { groups, defaultGroupId: text(state.defaultGroupId, 120), items };
}

function projectDownloadHistory(input: unknown) {
  const values = Array.isArray(input) ? input : [];
  const items = values.map((entry, index) => {
    const value = entry && typeof entry === "object" ? entry as JsonObject : {};
    const torrent = value.torrent && typeof value.torrent === "object" ? value.torrent as JsonObject : {};
    return {
      id: (typeof value.id === "string" && value.id.trim() ? text(value.id, 160) : typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id >= 0 ? String(value.id) : undefined) ?? `history-${index}`,
      siteId: text(value.siteId),
      title: text(value.title) ?? text(torrent.title),
      subTitle: text(value.subTitle) ?? text(torrent.subTitle),
      size: number(torrent.size) ?? number(value.size),
      downloaderId: text(value.downloaderId, 120),
      status: text(value.downloadStatus, 40),
      downloadedAt: number(value.downloadAt),
      error: text(value.errorMessage, 240),
    };
  });
  return { items };
}

function projectKeepUploadTasks(input: unknown) {
  const values = Array.isArray(input) ? input : [];
  const items = values.map((entry, index) => {
    const value = entry && typeof entry === "object" ? entry as JsonObject : {};
    const options = value.downloadOptions && typeof value.downloadOptions === "object" ? value.downloadOptions as JsonObject : {};
    const addOptions = options.addTorrentOptions && typeof options.addTorrentOptions === "object" ? options.addTorrentOptions as JsonObject : {};
    const taskItems = Array.isArray(value.items) ? value.items : [];
    return {
      taskId: text(value.id, 160) ?? `task-${index}`,
      title: text(value.title, 240),
      size: number(value.size),
      createdAt: number(value.time),
      downloaderId: text(options.downloaderId, 120),
      itemCount: taskItems.length,
      directoryConfigured: typeof options.savePath === "string" && Boolean(options.savePath.trim()),
      tagConfigured: typeof addOptions.label === "string" && Boolean(addOptions.label.trim()),
      ...(typeof addOptions.addAtPaused === "boolean" ? { autoStart: !addOptions.addAtPaused } : {}),
      sites: [...new Set(taskItems.map((item) => item && typeof item === "object" ? text((item as JsonObject).site) : undefined).filter((id): id is string => Boolean(id)))],
      items: taskItems.slice(0, 20).map((item, itemIndex) => {
        const child = item && typeof item === "object" ? item as JsonObject : {};
        return { itemIndex, isBase: itemIndex === 0, siteId: text(child.site), title: text(child.title, 240), size: number(child.size) };
      }),
    };
  });
  return { items };
}

function projectTorrentList(input: unknown, downloaderId: string) {
  const raw = input && typeof input === "object" ? input as JsonObject : {};
  const values = Array.isArray(raw.data) ? raw.data : [];
  const items = values.map((entry, index) => {
    const value = entry && typeof entry === "object" ? entry as JsonObject : {};
    return {
      id: (typeof value.id === "string" && value.id.trim() ? text(value.id, 200) : typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id >= 0 ? String(value.id) : undefined) ?? `torrent-${index}`,
      name: text(value.name, 300),
      // getClientTorrents returns the normalized CTorrent shape. Keep the
      // legacy aliases for older downloader adapters and test fixtures.
      hash: text(value.infoHash, 160) ?? text(value.hash, 160),
      status: text(value.state, 80) ?? text(value.status, 80),
      progress: number(value.progress),
      size: number(value.totalSize) ?? number(value.size),
      uploaded: number(value.totalUploaded) ?? number(value.uploaded),
      downloaded: number(value.totalDownloaded) ?? number(value.downloaded),
      uploadSpeed: number(value.uploadSpeed),
      downloadSpeed: number(value.downloadSpeed),
      addedAt: number(value.dateAdded) ?? number(value.addedAt),
      downloaderId,
    };
  });
  return { items, sourceStatus: text(raw.success === true ? "ok" : "error"), error: text(raw.error, 240) };
}

function projectDownloadBatchStatus(input: unknown) {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
  const results = Array.isArray(value.results)
    ? value.results.slice(0, 1_000).map((entry) => {
        const result = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as JsonObject : {};
        // Downloader messages can echo arbitrary paths or credentials that
        // are not identifiable by key. Keep those details within PTPP.
        const errorMessage = result.downloadStatus === "failed" ? "下载失败，请在 PTPP 下载历史中查看详情。" : undefined;
        return {
          ...(typeof result.index === "number" && Number.isSafeInteger(result.index) && result.index >= 0 ? { index: result.index } : {}),
          ...(typeof result.downloadId === "number" && Number.isSafeInteger(result.downloadId) && result.downloadId >= 0 ? { downloadId: result.downloadId } : {}),
          ...(typeof result.downloadStatus === "string" ? { downloadStatus: result.downloadStatus.slice(0, 40) } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        };
      })
    : [];
  return {
    ...(typeof value.id === "string" ? { id: value.id.slice(0, 200) } : {}),
    ...(typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
    ...(typeof value.completedAt === "number" && Number.isFinite(value.completedAt) ? { completedAt: value.completedAt } : {}),
    ...(typeof value.intervalSeconds === "number" && Number.isFinite(value.intervalSeconds) ? { intervalSeconds: value.intervalSeconds } : {}),
    ...(typeof value.currentIndex === "number" && Number.isSafeInteger(value.currentIndex) ? { currentIndex: value.currentIndex } : {}),
    ...(typeof value.totalCount === "number" && Number.isSafeInteger(value.totalCount) ? { totalCount: value.totalCount } : {}),
    ...(typeof value.successCount === "number" && Number.isSafeInteger(value.successCount) ? { successCount: value.successCount } : {}),
    ...(typeof value.duplicateCount === "number" && Number.isSafeInteger(value.duplicateCount) ? { duplicateCount: value.duplicateCount } : {}),
    ...(typeof value.failedCount === "number" && Number.isSafeInteger(value.failedCount) ? { failedCount: value.failedCount } : {}),
    ...(typeof value.status === "string" ? { status: value.status.slice(0, 40) } : {}),
    results,
  };
}

function projectSnapshot(input: unknown, id: string) {
  const value = input && typeof input === "object" ? input as JsonObject : {};
  // Persisted ISearchData stores the torrent list under `searchResult`.
  // Keep the older fixture aliases for migrated snapshots, but never pass
  // through the complete raw snapshot object.
  const results = Array.isArray(value.searchResult)
    ? value.searchResult
    : Array.isArray(value.data)
      ? value.data
      : Array.isArray(value.result)
        ? value.result
        : [];
  return {
    snapshotId: id,
    resultCount: results.length,
    items: results.slice(0, 50).map((entry, index) => {
      const item = entry && typeof entry === "object" ? entry as JsonObject : {};
      return { itemKey: safeItemKey(item, index), siteId: text(item.site), title: text(item.title, 300), subTitle: text(item.subTitle, 240), size: number(item.size), seeders: number(item.seeders), leechers: number(item.leechers) };
    }),
  };
}

export function createMcpReadCapabilities(sendMessage: TMcpMessage): IMcpBusinessRegistry {
  const descriptors: IMcpCapabilityDescriptor[] = ([
    ["ptpp.collections.list", "读取收藏项目与分组摘要，不返回详情链接；支持按文字、站点、IMDb 或分组过滤。", collectionListSchema],
    ["ptpp.download_history.list", "读取下载历史摘要并按文字、站点、下载器、状态、大小或时间过滤，不返回下载链接、请求头或保存路径。", downloadHistoryListSchema],
    ["ptpp.reseed.list", "读取辅种任务摘要并按文字、站点或下载器过滤，不返回磁链、下载链接或保存路径。", reseedListSchema],
    ["ptpp.reseed.get", "读取一个辅种任务及其成员摘要，不返回磁链、下载链接或保存路径。", reseedGetSchema],
    ["ptpp.downloaders.torrents", "读取指定下载器的任务摘要，不返回地址、凭据或完整保存路径。", objectSchema({ downloaderId: { type: "string", minLength: 1 }, ...pagination }, ["downloaderId"])],
    ["ptpp.downloads.status", "读取批量下载任务的排队进度和逐项结果，不返回种子链接或保存路径。", objectSchema({ batchId: { type: "string", minLength: 1, maxLength: 200 }, ...pagination })],
    ["ptpp.snapshots.list", "读取搜索快照的摘要和有限结果，不返回详情链接。", objectSchema(pagination)],
    ["ptpp.snapshots.get", "读取单个搜索快照的有限结果，不返回详情链接。", objectSchema({ snapshotId: { type: "string", minLength: 1 } }, ["snapshotId"])],
  ] as const).map(([id, description, inputSchema]) => ({
    id: id as TMcpCapabilityName,
    version: 1 as const,
    kind: "query" as const,
    sensitivity: "account" as const,
    description,
    confirmation: "none" as const,
    inputSchema,
    outputSchema: { type: "object" },
    maxResultBytes: 262_144,
  }));

  const handlers = new Map<TMcpCapabilityName, (input: unknown) => Promise<unknown>>();
  handlers.set("ptpp.collections.list", async (input) => {
    const state = await sendMessage("getPtppCollectionState");
    const projected = projectCollection(state);
    const value = input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
    const query = typeof value.query === "string" ? value.query.trim().toLocaleLowerCase() : "";
    const groupId = typeof value.groupId === "string" ? value.groupId.trim() : "";
    const siteId = typeof value.siteId === "string" ? value.siteId.trim().toLocaleLowerCase() : "";
    const imdbId = typeof value.imdbId === "string" ? value.imdbId.trim().toLocaleLowerCase() : "";
    const doubanId = typeof value.doubanId === "string" ? value.doubanId.trim().toLocaleLowerCase() : "";
    const terms = query ? query.split(/\s+/).filter(Boolean) : [];
    const filtered = projected.items.filter((item) => {
      if (groupId === "__no_group__" && item.groupIds.length) return false;
      if (groupId && groupId !== "__all__" && groupId !== "__no_group__" && !item.groupIds.includes(groupId)) return false;
      if (siteId && (item.siteId ?? "").toLocaleLowerCase() !== siteId) return false;
      if (imdbId && (item.imdbId ?? "").toLocaleLowerCase() !== imdbId) return false;
      if (doubanId && (item.doubanId ?? "").toLocaleLowerCase() !== doubanId) return false;
      if (!terms.length) return true;
      const haystack = [item.title, item.subTitle, item.siteId, item.imdbId, item.doubanId, item.movieTitle, item.movieAltTitle].filter(Boolean).join(" ").toLocaleLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    const pageResult = paginate(filtered, input);
    return { groups: projected.groups, defaultGroupId: projected.defaultGroupId, ...pageResult };
  });
  handlers.set("ptpp.download_history.list", async (input) => {
    const history = await sendMessage("getDownloadHistory");
    const projected = projectDownloadHistory(history);
    const value = input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
    const query = typeof value.query === "string" ? value.query.trim().toLocaleLowerCase() : "";
    const siteId = typeof value.siteId === "string" ? value.siteId.trim().toLocaleLowerCase() : "";
    const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim().toLocaleLowerCase() : "";
    const status = typeof value.status === "string" ? value.status.trim().toLocaleLowerCase() : "";
    const minSize = value.minSize === undefined ? undefined : Number(value.minSize);
    const maxSize = value.maxSize === undefined ? undefined : Number(value.maxSize);
    const downloadedAfter = value.downloadedAfter === undefined ? undefined : Number(value.downloadedAfter);
    const downloadedBefore = value.downloadedBefore === undefined ? undefined : Number(value.downloadedBefore);
    for (const [name, bound] of [["minSize", minSize], ["maxSize", maxSize], ["downloadedAfter", downloadedAfter], ["downloadedBefore", downloadedBefore]] as const) {
      if (bound !== undefined && (!Number.isFinite(bound) || bound < 0)) throw new Error(`${name} must be a non-negative number`);
    }
    if (minSize !== undefined && maxSize !== undefined && minSize > maxSize) throw new Error("minSize must not exceed maxSize");
    if (downloadedAfter !== undefined && downloadedBefore !== undefined && downloadedAfter > downloadedBefore) throw new Error("downloadedAfter must not exceed downloadedBefore");
    const filtered = projected.items.filter((item) => {
      if (siteId && (item.siteId ?? "").toLocaleLowerCase() !== siteId) return false;
      if (downloaderId && (item.downloaderId ?? "").toLocaleLowerCase() !== downloaderId) return false;
      if (status && (item.status ?? "").toLocaleLowerCase() !== status) return false;
      if (minSize !== undefined && (item.size === undefined || item.size < minSize)) return false;
      if (maxSize !== undefined && (item.size === undefined || item.size > maxSize)) return false;
      if (downloadedAfter !== undefined && (item.downloadedAt === undefined || item.downloadedAt < downloadedAfter)) return false;
      if (downloadedBefore !== undefined && (item.downloadedAt === undefined || item.downloadedAt > downloadedBefore)) return false;
      if (!query) return true;
      return [item.id, item.siteId, item.title, item.subTitle, item.downloaderId, item.status, item.error].filter(Boolean).join(" ").toLocaleLowerCase().includes(query);
    });
    return paginate(filtered, input);
  });
  handlers.set("ptpp.reseed.list", async (input) => {
    const tasks = await sendMessage("getKeepUploadTasks");
    const projected = projectKeepUploadTasks(tasks);
    const value = input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
    const query = typeof value.query === "string" ? value.query.trim().toLocaleLowerCase() : "";
    const siteId = typeof value.siteId === "string" ? value.siteId.trim().toLocaleLowerCase() : "";
    const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim().toLocaleLowerCase() : "";
    const filtered = projected.items.filter((item) => {
      if (downloaderId && (item.downloaderId ?? "").toLocaleLowerCase() !== downloaderId) return false;
      if (siteId && !item.sites.some((site) => site.toLocaleLowerCase() === siteId)) return false;
      if (!query) return true;
      return [item.taskId, item.title, item.downloaderId, ...item.sites, ...item.items.map((child) => child.title)].filter(Boolean).join(" ").toLocaleLowerCase().includes(query);
    });
    return paginate(filtered, input);
  });
  handlers.set("ptpp.reseed.get", async (input) => {
    const value = input && typeof input === "object" ? input as JsonObject : {};
    const taskId = text(value.taskId, 160);
    if (!taskId) throw new Error("taskId is required");
    const tasks = await sendMessage("getKeepUploadTasks");
    const projected = projectKeepUploadTasks(tasks).items.find((item) => item.taskId === taskId);
    return projected ? { status: "ok", task: projected } : { status: "not_found", taskId };
  });
  handlers.set("ptpp.downloaders.torrents", async (input) => {
    const value = input && typeof input === "object" ? input as JsonObject : {};
    const downloaderId = text(value.downloaderId, 160);
    if (!downloaderId) throw new Error("downloaderId is required");
    const result = await sendMessage("getClientTorrents", downloaderId);
    const projected = projectTorrentList(result, downloaderId);
    return { ...paginate(projected.items, input), sourceStatus: projected.sourceStatus, error: projected.error };
  });
  handlers.set("ptpp.downloads.status", async (input) => {
    const value = input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
    if (value.batchId !== undefined && (typeof value.batchId !== "string" || !value.batchId.trim())) throw new Error("batchId must be a non-empty string");
    if (typeof value.batchId === "string") {
      const batchId = value.batchId.trim().slice(0, 200);
      const status = await sendMessage("getDownloadBatchStatus", batchId);
      return status ? { status: projectDownloadBatchStatus(status) } : { status: "not_found", batchId };
    }
    const page = await sendMessage("listDownloadBatchStatus", {
      offset: Number.isFinite(Number(value.offset)) ? Number(value.offset) : undefined,
      limit: Number.isFinite(Number(value.limit)) ? Number(value.limit) : undefined,
    });
    const projected = page && typeof page === "object" && !Array.isArray(page) ? page as JsonObject : {};
    return {
      items: Array.isArray(projected.items) ? projected.items.slice(0, 100).map(projectDownloadBatchStatus) : [],
      total: typeof projected.total === "number" ? projected.total : 0,
      offset: typeof projected.offset === "number" ? projected.offset : 0,
      limit: typeof projected.limit === "number" ? projected.limit : 25,
      ...(typeof projected.nextOffset === "number" ? { nextOffset: projected.nextOffset } : {}),
    };
  });
  handlers.set("ptpp.snapshots.list", async (input) => {
    const storage = await sendMessage("getExtStorage", "searchResultSnapshot") as Record<string, unknown> | undefined;
    const entries = Object.entries(storage ?? {}).map(([id, value]) => {
      const projected = projectSnapshot(value, id);
      return { snapshotId: id, resultCount: projected.resultCount, firstTitles: projected.items.slice(0, 5).map((item) => item.title).filter((title): title is string => Boolean(title)) };
    });
    return paginate(entries, input);
  });
  handlers.set("ptpp.snapshots.get", async (input) => {
    const value = input && typeof input === "object" ? input as JsonObject : {};
    const id = text(value.snapshotId, 200);
    if (!id) throw new Error("snapshotId is required");
    return projectSnapshot(await sendMessage("getSearchResultSnapshotData", id), id);
  });
  return { descriptors, handlers };
}
