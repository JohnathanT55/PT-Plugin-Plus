import { onMessage, sendMessage } from "@/messages.ts";
import {
  BackupFields,
  type IConfigPiniaStorageSchema,
  type IDownloadTorrentOption,
  type IKeepUploadTask,
  type IMetadataPiniaStorageSchema,
  type IQueueDownloadBatchRequest,
  type IRestoreOptions,
  type ISearchData,
  type TBackupFields,
} from "@/shared/types.ts";
import { getReseedItemsSignature, type IMcpCommandRequest, type TMcpCommandName } from "@/shared/mcpBridge.ts";
import {
  getReseedTargetRevision,
  getReseedTaskRevision,
  getReseedTaskRevisions,
  reseedBaseTarget,
} from "@/shared/reseedRevision.ts";
import { executeBrowserCommand } from "@/shared/mcpBrowserCommands.ts";
import type { IBackupData } from "@ptd/backupServer";
import { entityList, getBackupServer, getBackupServerMetaData } from "@ptd/backupServer";
import type { ITorrent } from "@ptd/site";

import { copyTextToClipboard } from "./clipboardText.ts";
import { createMcpBackupCommandService } from "./mcpBackupService.ts";
import { executeConfigurationCommand } from "./mcpConfigurationService.ts";
import { classifyMcpOperationOutcome, McpOperationService } from "./mcpOperationService.ts";

export const operationService = new McpOperationService({
  load: async () => await sendMessage("getExtStorage", "mcpOperations"),
  save: async (snapshot) => {
    await sendMessage("setExtStorage", { key: "mcpOperations", value: snapshot });
  },
  retentionDays: 30,
  maxRecords: 2_000,
});

export const backupCommandService = createMcpBackupCommandService(
  (type, data) => sendMessage(type as any, data as any),
  {
    getMetadata: (type) => getBackupServerMetaData(type),
    serverTypes: entityList,
    testServer: async (server) => await (await getBackupServer(server)).ping(),
  },
);

export const commandSummaries: Record<TMcpCommandName, string> = {
  "sites.open": "打开站点页面",
  "user_data.refresh": "刷新站点用户数据",
  "user_data.cancel_refresh": "取消用户数据刷新队列",
  "user_data.history_delete": "删除站点用户数据历史",
  "downloads.submit": "提交下载任务",
  "reseed.create": "创建辅种任务",
  "snapshots.create": "创建搜索快照",
  "snapshots.rename": "重命名搜索快照",
  "snapshots.delete": "删除搜索快照",
  "snapshots.clear": "清空搜索快照",
  "collections.remove": "删除收藏项目",
  "collections.toggle": "添加或取消收藏项目",
  "collections.update": "修改收藏项目",
  "collections.clear": "清空收藏项目",
  "collections.group_create": "创建收藏分组",
  "collections.group_update": "修改收藏分组",
  "collections.group_delete": "删除收藏分组",
  "collections.group_assign": "调整收藏分组成员",
  "collections.group_default": "设置默认收藏分组",
  "download_history.delete": "删除下载历史",
  "download_history.clear": "清空下载历史",
  "download_history.retry": "重新排队下载历史",
  "reseed.delete": "删除辅种任务",
  "reseed.clear": "清空辅种任务",
  "reseed.update": "修改辅种任务下载设置",
  "reseed.set_base": "切换辅种任务基准种子",
  "reseed.send": "推送辅种任务种子",
  "reseed.copy_links": "复制辅种任务链接",
  "downloaders.pause": "暂停下载器任务",
  "downloaders.resume": "继续下载器任务",
  "downloaders.delete": "删除下载器任务",
  "backups.run": "启动手动备份",
  "backups.cancel_retry": "取消备份重试",
  "backups.export": "导出备份文件",
  "backups.restore": "恢复备份数据",
  "backups.delete": "删除远程备份文件",
  "backups.cleanup": "执行备份清理",
  "backups.cleanup_resume": "继续备份清理",
  "movies.cache_clear": "清理影片资料缓存",
  "browser.open_options": "打开 PTPP 页面",
  "browser.search": "打开搜索结果页面",
  "downloader_configs.save": "保存下载器配置",
  "downloader_configs.delete": "删除下载器配置并清理绑定",
  "download_defaults.save_local": "保存默认下载目标",
  "site_configs.save": "保存站点配置",
  "site_configs.delete": "删除站点配置并清理关联",
  "site_download_profiles.save_local": "保存站点下载绑定",
  "site_download_profiles.delete_local": "删除站点下载绑定",
  "search_solutions.save": "保存搜索方案",
  "search_solutions.enabled": "调整搜索方案启用状态",
  "search_solutions.default": "设置默认搜索方案",
  "search_solutions.copy": "复制搜索方案",
  "search_solutions.delete": "删除搜索方案",
  "search_solutions.import": "导入搜索方案",
  "search_solutions.export": "导出搜索方案",
  "backup_servers.save": "保存备份服务器配置",
  "backup_servers.test": "测试备份服务器连接",
  "backup_servers.delete": "删除备份服务器配置",
};

function commandInput(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function commandString(input: Record<string, unknown>, key: string, max = 500): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, max);
}

function commandStrings(input: Record<string, unknown>, key: string, maxItems = 100): string[] {
  const value = input[key];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  const result = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map((item) => item.trim().slice(0, 500)),
    ),
  ];
  if (!result.length || result.length > maxItems) throw new Error(`${key} must contain 1-${maxItems} items`);
  return result;
}

function commandDownloadItems(input: Record<string, unknown>): IDownloadTorrentOption[] {
  const raw = input.items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw new Error("items must contain 1-100 items");
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`items[${index}] is invalid`);
    const value = item as Record<string, unknown>;
    if (!value.torrent || typeof value.torrent !== "object" || Array.isArray(value.torrent))
      throw new Error(`items[${index}].torrent is invalid`);
    if (typeof value.downloaderId !== "string" || !value.downloaderId.trim())
      throw new Error(`items[${index}].downloaderId is required`);
    const addTorrentOptions =
      value.addTorrentOptions && typeof value.addTorrentOptions === "object" && !Array.isArray(value.addTorrentOptions)
        ? value.addTorrentOptions
        : undefined;
    return {
      torrent: value.torrent as IDownloadTorrentOption["torrent"],
      downloaderId: value.downloaderId.trim(),
      ...(addTorrentOptions
        ? { addTorrentOptions: addTorrentOptions as IDownloadTorrentOption["addTorrentOptions"] }
        : {}),
      ...(typeof value.localDownloadMethod === "string"
        ? { localDownloadMethod: value.localDownloadMethod as IDownloadTorrentOption["localDownloadMethod"] }
        : {}),
    };
  });
}

async function executeLocalCommand(command: TMcpCommandName, input: unknown): Promise<unknown> {
  const value = commandInput(input);
  switch (command) {
    case "sites.open": {
      const requestedIds = Array.isArray(value.siteIds)
        ? [
            ...new Set(
              value.siteIds
                .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                .map((item) => item.trim().slice(0, 240)),
            ),
          ]
        : [];
      if (requestedIds.length > 100) throw new Error("siteIds must contain at most 100 items");
      const sites = (await sendMessage("getSiteList", undefined)) as Array<{
        id?: unknown;
        url?: unknown;
        offline?: unknown;
      }>;
      const requested = requestedIds.length ? new Set(requestedIds) : undefined;
      const selected = sites.filter((site) => {
        if (site.offline === true) return false;
        if (requested && !requested.has(typeof site.id === "string" ? site.id : "")) return false;
        return true;
      });
      const urls = selected
        .map((site) => (typeof site.url === "string" ? site.url.trim() : ""))
        .filter((url) => /^https?:\/\//i.test(url));
      const openedCount = urls.length ? await sendMessage("openSiteTabs", urls) : 0;
      return { status: "executed", requestedCount: selected.length, openableCount: urls.length, openedCount };
    }
    case "user_data.refresh": {
      const siteId = commandString(value, "siteId", 240);
      const userInfo = await sendMessage("getSiteUserInfoResult", siteId);
      return { status: "executed", siteId, userInfo };
    }
    case "user_data.cancel_refresh":
      await sendMessage("cancelUserInfoQueue", undefined);
      return { status: "executed" };
    case "user_data.history_delete": {
      const siteId = commandString(value, "siteId", 240);
      const dates = commandStrings(value, "dates", 100);
      const now = new Date();
      const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const deletableDates = dates.filter((date) => date !== currentDate);
      if (!deletableDates.length) return { status: "no_change", siteId, removedCount: 0 };
      await sendMessage("removeSiteUserInfo", { siteId, date: deletableDates });
      return { status: "executed", siteId, removedCount: deletableDates.length };
    }
    case "downloads.submit": {
      const items = commandDownloadItems(value);
      const intervalSeconds = value.intervalSeconds === undefined ? undefined : Number(value.intervalSeconds);
      if (intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400))
        throw new Error("intervalSeconds must be an integer from 0 to 86400");
      const config = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
      const interval = intervalSeconds ?? Math.max(0, Number(config?.download?.batchDownloadInterval ?? 0));
      if (value.background === true || config?.download?.enableBackgroundDownload === true) {
        const queued = (await sendMessage("queueDownloadBatch", {
          items,
          intervalSeconds: interval,
        } satisfies IQueueDownloadBatchRequest)) as { batchId?: string; totalCount?: number } | undefined;
        if (!queued?.batchId) throw new Error("Download batch was not queued");
        return {
          status: "queued",
          batchId: queued.batchId,
          totalCount: queued.totalCount ?? items.length,
          pendingCount: items.length,
        };
      }
      let successCount = 0;
      let pendingCount = 0;
      let failedCount = 0;
      for (const [index, item] of items.entries()) {
        if (index > 0 && interval > 0) await new Promise((resolve) => setTimeout(resolve, interval * 1_000));
        try {
          const result = (await sendMessage("downloadTorrent", item)) as { downloadStatus?: string } | undefined;
          if (result?.downloadStatus === "failed") failedCount += 1;
          else if (result?.downloadStatus === "pending") pendingCount += 1;
          else successCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      return {
        status: failedCount ? "partial_failure" : "executed",
        totalCount: items.length,
        successCount,
        pendingCount,
        failedCount,
      };
    }
    case "reseed.create": {
      const task = value.task as IKeepUploadTask | undefined;
      if (!task || typeof task.id !== "string" || !Array.isArray(task.items) || !task.items.length)
        throw new Error("task is required");
      if (typeof value.expectedTargetRevision === "string") {
        const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
        const emptyTarget = { ...task, downloadOptions: { downloaderId: "" } as IKeepUploadTask["downloadOptions"] };
        const target = reseedBaseTarget(metadata, emptyTarget, 0);
        if (!target.downloaderId || value.expectedTargetRevision !== (await getReseedTargetRevision(target)))
          return { status: "conflict" };
      }
      if (await sendMessage("getKeepUploadTaskById", task.id)) return { status: "conflict" };
      await sendMessage("createKeepUploadTask", task);
      return { status: "executed", taskId: task.id };
    }
    case "snapshots.create": {
      const snapshotId = commandString(value, "snapshotId", 200);
      const name = commandString(value, "name", 240);
      const data =
        value.data && typeof value.data === "object" && !Array.isArray(value.data)
          ? (value.data as Partial<ISearchData>)
          : undefined;
      if (!data || !Array.isArray(data.searchResult)) throw new Error("snapshot data is invalid");
      const snapshotData = { ...data };
      delete snapshotData.mcpSource;
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema | undefined;
      if (!metadata) throw new Error("snapshot metadata is unavailable");
      if (Object.hasOwn(metadata.snapshots ?? {}, snapshotId)) throw new Error("Search snapshot already exists");
      const snapshot = { id: snapshotId, name, createdAt: Date.now(), recordCount: data.searchResult.length };
      await sendMessage("saveSearchResultSnapshotData", { snapshotId, data: snapshotData as ISearchData });
      try {
        metadata.snapshots ??= {};
        metadata.snapshots[snapshotId] = snapshot;
        await sendMessage("setExtStorage", { key: "metadata", value: metadata });
      } catch (error) {
        await sendMessage("removeSearchResultSnapshotData", snapshotId).catch(() => undefined);
        throw error;
      }
      return { status: "executed", snapshotId, name, createdAt: snapshot.createdAt, recordCount: snapshot.recordCount };
    }
    case "snapshots.rename":
      await sendMessage("renameSearchResultSnapshot", {
        snapshotId: commandString(value, "snapshotId", 200),
        name: commandString(value, "name", 240),
      });
      return { status: "executed" };
    case "snapshots.delete":
      await sendMessage("removeSearchResultSnapshot", commandString(value, "snapshotId", 200));
      return { status: "executed" };
    case "snapshots.clear":
      await sendMessage("clearSearchResultSnapshotData", undefined);
      return { status: "executed" };
    case "collections.remove":
      return await sendMessage("removePtppCollectionItems", { links: commandStrings(value, "links") });
    case "collections.toggle": {
      const torrent =
        value.torrent && typeof value.torrent === "object" && !Array.isArray(value.torrent)
          ? (value.torrent as ITorrent)
          : undefined;
      if (!torrent || typeof torrent.site !== "string" || typeof torrent.id !== "string" || typeof torrent.title !== "string")
        throw new Error("torrent is invalid");
      const detailUrl = typeof value.detailUrl === "string" ? value.detailUrl.trim().slice(0, 2_000) : undefined;
      const groupId = typeof value.groupId === "string" ? value.groupId.trim().slice(0, 200) : undefined;
      return await sendMessage("togglePtppCollection", {
        torrent,
        ...(detailUrl ? { detailUrl } : {}),
        ...(groupId ? { groupId } : {}),
      });
    }
    case "collections.update":
      return await sendMessage("updatePtppCollectionItem", {
        link: commandString(value, "link"),
        patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
      });
    case "collections.clear":
      return await sendMessage("clearPtppCollection", undefined);
    case "collections.group_create":
      return await sendMessage("createPtppCollectionGroup", {
        name: commandString(value, "name", 120),
        ...(typeof value.color === "string" ? { color: value.color.slice(0, 32) } : {}),
        ...(typeof value.description === "string" ? { description: value.description.slice(0, 240) } : {}),
      });
    case "collections.group_update":
      return await sendMessage("updatePtppCollectionGroup", {
        groupId: commandString(value, "groupId", 200),
        patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
      });
    case "collections.group_delete":
      return await sendMessage("deletePtppCollectionGroup", { groupId: commandString(value, "groupId", 200) });
    case "collections.group_assign":
      return await sendMessage("setPtppCollectionItemGroup", {
        link: commandString(value, "link"),
        groupId: commandString(value, "groupId", 200),
        assigned: value.assigned === true,
      });
    case "collections.group_default":
      return await sendMessage("setPtppDefaultCollectionGroup", {
        groupId: typeof value.groupId === "string" ? value.groupId : undefined,
      });
    case "download_history.delete": {
      const downloadId = Number(commandString(value, "downloadId", 240));
      if (!Number.isSafeInteger(downloadId) || downloadId < 0)
        throw new Error("downloadId must be a valid numeric id");
      await sendMessage("deleteDownloadHistoryById", downloadId);
      return { status: "executed" };
    }
    case "download_history.clear":
      await sendMessage("clearDownloadHistory", undefined);
      return { status: "executed" };
    case "download_history.retry": {
      const items = commandDownloadItems(value);
      const intervalSeconds = value.intervalSeconds === undefined ? undefined : Number(value.intervalSeconds);
      if (intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400)) {
        throw new Error("intervalSeconds must be an integer from 0 to 86400");
      }
      const config = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
      const interval = intervalSeconds ?? Math.max(0, Number(config?.download?.batchDownloadInterval ?? 0));
      if (config?.download?.enableBackgroundDownload === true) {
        const queued = (await sendMessage("queueDownloadBatch", {
          items,
          intervalSeconds: interval,
        } satisfies IQueueDownloadBatchRequest)) as { batchId?: string; totalCount?: number } | undefined;
        return {
          status: "queued",
          batchId: queued?.batchId,
          totalCount: queued?.totalCount ?? items.length,
          pendingCount: items.length,
        };
      }
      let successCount = 0;
      let pendingCount = 0;
      let failedCount = 0;
      for (const [index, item] of items.entries()) {
        if (index > 0 && interval > 0) await new Promise((resolve) => setTimeout(resolve, interval * 1_000));
        try {
          const result = (await sendMessage("downloadTorrent", item)) as { downloadStatus?: string } | undefined;
          if (result?.downloadStatus === "failed") failedCount += 1;
          else if (result?.downloadStatus === "pending") pendingCount += 1;
          else successCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      return {
        status: failedCount ? "partial_failure" : "executed",
        totalCount: items.length,
        successCount,
        pendingCount,
        failedCount,
      };
    }
    case "reseed.delete": {
      const requested = Array.isArray(value.taskIds)
        ? value.taskIds
            .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
            .map((item) => item.trim().slice(0, 240))
        : [];
      const fallback =
        typeof value.taskId === "string" && value.taskId.trim() ? [value.taskId.trim().slice(0, 240)] : [];
      const taskIds = [...new Set([...requested, ...fallback])];
      if (!taskIds.length) throw new Error("taskId or taskIds is required");
      if (taskIds.length > 100) throw new Error("At most 100 reseed tasks can be deleted per operation");
      const tasks = await sendMessage("getKeepUploadTasks", undefined);
      const targets = tasks.filter((task) => taskIds.includes(task.id));
      if (
        typeof value.expectedTaskRevision === "string" &&
        (taskIds.length !== 1 ||
          targets.length !== 1 ||
          value.expectedTaskRevision !== (await getReseedTaskRevision(targets[0])))
      ) {
        return { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length };
      }
      if (
        value.expectedRevisions !== undefined &&
        (targets.length !== taskIds.length ||
          JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(targets)))
      ) {
        return { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length };
      }
      const existing = new Set(targets.map((task) => task.id));
      let successCount = 0;
      let failedCount = 0;
      for (const taskId of taskIds) {
        if (!existing.has(taskId)) {
          failedCount += 1;
          continue;
        }
        try {
          await sendMessage("deleteKeepUploadTask", taskId);
          successCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      return {
        status: failedCount ? "partial_failure" : "executed",
        totalCount: taskIds.length,
        successCount,
        failedCount,
      };
    }
    case "reseed.clear": {
      if (value.expectedRevisions !== undefined) {
        const tasks = await sendMessage("getKeepUploadTasks", undefined);
        if (JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(tasks)))
          return { status: "conflict" };
      }
      await sendMessage("clearKeepUploadTasks", undefined);
      return { status: "executed" };
    }
    case "reseed.update": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      )
        return { status: "conflict", taskId };
      const next = structuredClone(task);
      const changed: string[] = [];
      const options = { ...next.downloadOptions };
      if (typeof value.downloaderId === "string" && value.downloaderId.trim()) {
        const downloaderId = value.downloaderId.trim().slice(0, 240);
        const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
        const downloader = metadata?.downloaders?.[downloaderId];
        if (!downloader) return { status: "not_found", taskId, downloaderId };
        options.downloaderId = downloaderId;
        options.clientName = downloader.name;
        changed.push("downloaderId");
      }
      if (typeof value.savePath === "string") {
        options.savePath = value.savePath.slice(0, 500) || undefined;
        changed.push("savePath");
      }
      const addTorrentOptions = { ...(options.addTorrentOptions ?? {}) };
      if (typeof value.label === "string") {
        addTorrentOptions.label = value.label.slice(0, 200) || undefined;
        changed.push("label");
      }
      if (typeof value.autoStart === "boolean") {
        addTorrentOptions.addAtPaused = !value.autoStart;
        changed.push("autoStart");
      }
      if (!changed.length) throw new Error("at least one reseed option is required");
      options.addTorrentOptions = addTorrentOptions;
      next.downloadOptions = options;
      await sendMessage("updateKeepUploadTask", next);
      return { status: "executed", taskId, changed };
    }
    case "reseed.set_base": {
      const taskId = commandString(value, "taskId", 240);
      const itemIndex = Number(value.itemIndex);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task || !Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= task.items.length) {
        return { status: "not_found", taskId, itemIndex };
      }
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      )
        return { status: "conflict", taskId };
      if (itemIndex === 0) return { status: "no_change", taskId, itemIndex };
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
      const target = reseedBaseTarget(metadata, task, itemIndex);
      if (
        typeof value.expectedTargetRevision === "string" &&
        value.expectedTargetRevision !== (await getReseedTargetRevision(target))
      )
        return { status: "conflict", taskId };
      const next = structuredClone(task);
      const selected = next.items[itemIndex];
      next.items.splice(itemIndex, 1);
      next.items.unshift(selected);
      next.title = selected.title;
      next.size = selected.size;
      next.downloadOptions = target;
      await sendMessage("updateKeepUploadTask", next);
      return { status: "executed", taskId, itemIndex };
    }
    case "reseed.send": {
      const taskId = commandString(value, "taskId", 240);
      const mode = value.mode === "base" || value.mode === "others" || value.mode === "all" ? value.mode : undefined;
      if (!mode) throw new Error("mode must be base, others, or all");
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      )
        return { status: "conflict", taskId };
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      const selectedItems =
        mode === "base" ? task.items.slice(0, 1) : mode === "others" ? task.items.slice(1) : task.items.slice();
      if (!selectedItems.length) return { status: "no_change", taskId, mode, totalCount: 0 };
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
      const downloaderId = task.downloadOptions.downloaderId;
      const downloader = metadata?.downloaders?.[downloaderId];
      if (!downloader) return { status: "not_found", taskId, downloaderId };
      const siteNameMap = metadata?.siteNameMap ?? {};
      const now = new Date();
      const items: IDownloadTorrentOption[] = selectedItems.map((item) => {
        const addTorrentOptions = {
          localDownload: true,
          addAtPaused: !(downloader.feature?.DefaultAutoStart ?? true),
          savePath: task.downloadOptions.savePath || "",
          ...task.downloadOptions.addTorrentOptions,
        };
        const replacements: Record<string, string> = {
          "torrent.title": item.title,
          "torrent.subTitle": item.subTitle ?? "",
          "torrent.category": String(item.category ?? ""),
          "torrent.site": item.site,
          "torrent.siteName": siteNameMap[item.site] ?? item.site,
          "date:YYYY": String(now.getFullYear()),
          "date:MM": String(now.getMonth() + 1).padStart(2, "0"),
          "date:DD": String(now.getDate()).padStart(2, "0"),
        };
        for (const key of ["savePath", "label"] as const) {
          if (!addTorrentOptions[key]) continue;
          for (const [placeholder, replacement] of Object.entries(replacements)) {
            addTorrentOptions[key] = addTorrentOptions[key]!.replaceAll(`$${placeholder}$`, replacement);
          }
        }
        return {
          torrent: {
            site: item.site,
            title: item.title,
            subTitle: item.subTitle,
            link: item.url,
            url: item.link,
            size: item.size,
          },
          downloaderId,
          addTorrentOptions,
        };
      });
      const result = await executeLocalCommand("download_history.retry", { items });
      return { ...(result && typeof result === "object" ? result : {}), taskId, mode };
    }
    case "reseed.copy_links": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      )
        return { status: "conflict", taskId };
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      const urls = task.items
        .map((item) => item.url)
        .filter((url): url is string => typeof url === "string" && Boolean(url.trim()));
      if (!urls.length) return { status: "no_change", taskId, totalCount: 0 };
      const copied = copyTextToClipboard(urls.join("\n"));
      return copied
        ? { status: "executed", taskId, copiedCount: urls.length }
        : { status: "failed", taskId, copiedCount: 0 };
    }
    case "downloaders.pause":
    case "downloaders.resume":
    case "downloaders.delete": {
      const downloaderId = commandString(value, "downloaderId", 160);
      const torrentIds = Array.isArray(value.torrentIds)
        ? commandStrings(value, "torrentIds")
        : [commandString(value, "torrentId", 240)];
      const removeData = command === "downloaders.delete" && value.removeData === true;
      let successCount = 0;
      const errors: string[] = [];
      for (const id of torrentIds) {
        const message =
          command === "downloaders.pause"
            ? "pauseClientTorrent"
            : command === "downloaders.resume"
              ? "resumeClientTorrent"
              : "deleteClientTorrent";
        try {
          const result = await sendMessage(message, {
            downloaderId,
            id,
            ...(command === "downloaders.delete" ? { removeData } : {}),
          });
          if (result && typeof result === "object" && (result as { success?: unknown }).success === true)
            successCount += 1;
          else errors.push(`${id}: operation failed`);
        } catch (error) {
          errors.push(`${id}: ${error instanceof Error ? error.message.slice(0, 160) : "operation failed"}`);
        }
      }
      return {
        status: successCount === torrentIds.length ? "executed" : "partial_failure",
        totalCount: torrentIds.length,
        successCount,
        failedCount: torrentIds.length - successCount,
        ...(errors.length ? { errors: errors.slice(0, 20) } : {}),
      };
    }
    case "backups.run": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("runBackup", { backupServerId, trigger: "manual" });
      return { status: "queued", backupServerId, queued: result === true };
    }
    case "backups.cancel_retry": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("cancelBackupRetry", backupServerId);
      return { status: result === true ? "executed" : "no_change", backupServerId, cancelled: result === true };
    }
    case "backups.export": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const fields = Array.isArray(value.backupFields)
        ? value.backupFields
            .filter(
              (field): field is TBackupFields =>
                typeof field === "string" && (BackupFields as readonly string[]).includes(field),
            )
            .slice(0, BackupFields.length)
        : [];
      const trigger = value.trigger === "interval" || value.trigger === "userDataRefresh" ? value.trigger : "manual";
      const result = await sendMessage("exportBackupData", { backupServerId, backupFields: fields, trigger });
      const exported = result && typeof result === "object" ? (result as unknown as Record<string, unknown>) : {};
      return {
        status: exported.ok === true ? "executed" : "failed",
        local: exported.local === true,
        verifiedRemote: exported.verifiedRemote === true,
      };
    }
    case "backups.restore": {
      const restoreData = value.restoreData;
      if (!restoreData || typeof restoreData !== "object" || Array.isArray(restoreData))
        throw new Error("restoreData is required");
      const rawOptions =
        value.restoreOptions && typeof value.restoreOptions === "object" && !Array.isArray(value.restoreOptions)
          ? (value.restoreOptions as Record<string, unknown>)
          : {};
      const restoreOptions: IRestoreOptions = {
        fields: Array.isArray(rawOptions.fields)
          ? rawOptions.fields.filter(
              (field): field is TBackupFields =>
                typeof field === "string" && (BackupFields as readonly string[]).includes(field),
            )
          : undefined,
        expandCookieMinutes:
          typeof rawOptions.expandCookieMinutes === "number" && Number.isFinite(rawOptions.expandCookieMinutes)
            ? Math.max(-1, Math.min(525_600, rawOptions.expandCookieMinutes))
            : undefined,
        keepExistUserInfo:
          typeof rawOptions.keepExistUserInfo === "boolean" ? rawOptions.keepExistUserInfo : undefined,
      };
      await sendMessage("restoreBackupData", { restoreData: restoreData as IBackupData, restoreOptions });
      return { status: "executed", fields: restoreOptions.fields ?? [] };
    }
    case "backups.delete": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const path = commandString(value, "path", 2_000);
      const deleted = await sendMessage("deleteBackupHistory", { backupServerId, path });
      return { status: deleted === true ? "executed" : "not_found", backupServerId };
    }
    case "backups.cleanup": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const previewToken = commandString(value, "previewToken", 240);
      const paths = commandStrings(value, "paths", 100);
      const result = await sendMessage("executeBackupCleanup", {
        backupServerId,
        previewToken,
        paths,
        includeLegacyOnce: value.includeLegacyOnce === true,
      });
      return {
        status:
          result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed",
        ...(result && typeof result === "object"
          ? {
              deletedCount: result.deletedCount,
              failedCount: result.failedCount,
              skippedCount: result.skippedCount,
            }
          : {}),
      };
    }
    case "backups.cleanup_resume": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const runId = commandString(value, "runId", 240);
      const result = await sendMessage("resumeBackupCleanup", { backupServerId, runId });
      return {
        status:
          result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed",
        ...(result && typeof result === "object"
          ? {
              deletedCount: result.deletedCount,
              failedCount: result.failedCount,
              skippedCount: result.skippedCount,
            }
          : {}),
      };
    }
    case "movies.cache_clear":
      await Promise.all([
        sendMessage("clearMovieEntityCache", undefined),
        sendMessage("clearSocialInformationCache", undefined),
      ]);
      return { status: "executed" };
    case "browser.open_options":
    case "browser.search":
      return await executeBrowserCommand((type, data) => sendMessage(type as any, data as any), command, commandInput(value));
    case "downloader_configs.save":
    case "downloader_configs.delete":
    case "download_defaults.save_local":
    case "site_configs.save":
    case "site_configs.delete":
    case "site_download_profiles.save_local":
    case "site_download_profiles.delete_local":
    case "search_solutions.save":
    case "search_solutions.enabled":
    case "search_solutions.default":
    case "search_solutions.copy":
    case "search_solutions.delete":
    case "search_solutions.import":
    case "search_solutions.export":
      return await executeConfigurationCommand(command, value, (type, data) => sendMessage(type as any, data as any));
    case "backup_servers.save":
    case "backup_servers.test":
    case "backup_servers.delete":
      return await backupCommandService.execute(command, value);
  }
  throw new Error("Unsupported PTPP command");
}

let reseedMutationTail: Promise<unknown> = Promise.resolve();

export function executeCommand(command: TMcpCommandName, input: unknown) {
  if (
    command !== "reseed.create" &&
    command !== "reseed.update" &&
    command !== "reseed.set_base" &&
    command !== "reseed.delete" &&
    command !== "reseed.clear"
  ) {
    return executeLocalCommand(command, input);
  }
  // All UI/MCP mutations read and replace the same storage object.
  const execution = reseedMutationTail.then(() => executeLocalCommand(command, input));
  reseedMutationTail = execution.catch(() => undefined);
  return execution;
}

export async function handleExecutePtpCommand(data: IMcpCommandRequest): Promise<unknown> {
  const requestedCommand = data?.command;
  if (typeof requestedCommand !== "string" || !Object.hasOwn(commandSummaries, requestedCommand))
    throw new Error("Unknown PTPP command");
  const command = requestedCommand as TMcpCommandName;
  const source = data.source ?? "ui";
  const input = data.input;
  const capability = `ptpp.command.${command}`;
  // MCP action handlers already have the durable proposal/execute wrapper.
  // UI and scheduler calls enter here after their own visible confirmation.
  if (source === "mcp" || source === "ai") return await executeCommand(command, input);
  try {
    const result = await executeCommand(command, input);
    const classified = classifyMcpOperationOutcome(result);
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: classified.status,
      ...(classified.result ? { result: classified.result } : {}),
      ...(classified.error ? { error: classified.error } : {}),
    });
    return result;
  } catch (error) {
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: "failed",
      error: { code: "action_failed", message: "操作未成功，请在对应页面核对业务状态。" },
    });
    throw error;
  }
}

onMessage("executePtpCommand", async ({ data }) => await handleExecutePtpCommand(data));
