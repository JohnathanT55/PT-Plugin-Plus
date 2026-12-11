import type { IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { projectBackupFile } from "./mcpBackupProjection.ts";
import { createMcpMutationGuard } from "./mcpMutationPipeline.ts";
import { createWriteDescriptors } from "./mcpWrite/descriptors.ts";
import {
  boolValue,
  type JsonObject,
  matchesCollectionItemKey,
  record,
  safeSummary,
  stringValue,
} from "./mcpWrite/helpers.ts";
import { registerReseedAndDownloaderHandlers } from "./mcpWrite/reseedAndDownloaders.ts";

type Handler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;

interface Options {
  confirmationStore: McpConfirmationStore;
}

/**
 * Confirmation-bound write commands for page actions. Handlers delegate to
 * existing ProtocolMap commands and keep raw storage links inside the extension.
 */
export function createMcpWriteCapabilities(sendMessage: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const descriptors = createWriteDescriptors();
  const handlers = new Map<TMcpCapabilityName, Handler>();
  const guard = createMcpMutationGuard(options.confirmationStore);

  const guarded = async (
    capability: TMcpCapabilityName,
    input: JsonObject,
    request: IMcpToolRequest | undefined,
    summary: string,
    diff: unknown,
    run: () => Promise<unknown>,
    revision?: string,
  ) =>
    await guard.executeGuarded({
      capability,
      input,
      request,
      summary,
      diff,
      revision:
        revision !== undefined
          ? {
              expectedOnPropose: revision,
              read: () => revision,
              onConflict: (cap) => ({ status: "conflict", capability: cap, reason: "reseed task or download target changed" }),
            }
          : undefined,
      run: async () => await run(),
      formatSuccess: (result, { capability: cap }) => ({ status: "executed", capability: cap, result: safeSummary(result) }),
      formatError: (error, cap) => ({
        status: "failed",
        capability: cap,
        error: revision !== undefined ? "辅种操作未完成，请检查任务状态。" : error instanceof Error ? error.message.slice(0, 240) : "operation failed",
      }),
    });

  handlers.set("ptpp.sites.open", async (raw, request) => {
    const value = record(raw);
    const siteIds = Array.isArray(value.siteIds)
      ? [
          ...new Set(
            value.siteIds
              .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
              .map((item) => item.trim().slice(0, 240)),
          ),
        ]
      : [];
    if (siteIds.length > 100) throw new Error("siteIds must contain at most 100 items");
    const sites = (await sendMessage("getSiteList")) as Array<{ id?: unknown; offline?: unknown }>;
    const available = new Set(sites.filter((site) => site.offline !== true && typeof site.id === "string").map((site) => site.id as string));
    const targets = siteIds.length ? siteIds.filter((siteId) => available.has(siteId)) : [...available];
    const input = { ...(siteIds.length ? { siteIds } : {}) };
    return guarded(
      "ptpp.sites.open",
      input,
      request,
      siteIds.length ? "打开选定站点页面" : "打开全部可用站点页面",
      [{ path: "siteIds", before: siteIds.length ? siteIds : "全部可用站点", after: targets.length }],
      async () => await sendMessage("executePtpCommand", { command: "sites.open", input, source: "mcp" }),
    );
  });

  handlers.set("ptpp.snapshots.rename", async (raw, request) => {
    const snapshotId = stringValue(raw, "snapshotId");
    const name = stringValue(raw, "name", 240);
    const metadata = (await sendMessage("getExtStorage", "metadata")) as JsonObject;
    const snapshots = metadata?.snapshots && typeof metadata.snapshots === "object" ? (metadata.snapshots as JsonObject) : {};
    if (!Object.hasOwn(snapshots, snapshotId)) return { status: "not_found", snapshotId };
    const input = { snapshotId, name };
    return guarded(
      "ptpp.snapshots.rename",
      input,
      request,
      "修改搜索快照名称",
      [{ path: "name", before: (snapshots[snapshotId] as JsonObject)?.name, after: name }],
      async () => {
        await sendMessage("executePtpCommand", { command: "snapshots.rename", input: { snapshotId, name }, source: "mcp" });
        return { snapshotId, name };
      },
    );
  });

  handlers.set("ptpp.snapshots.clear", async (raw, request) => {
    const metadata = (await sendMessage("getExtStorage", "metadata")) as JsonObject;
    const snapshots = metadata?.snapshots && typeof metadata.snapshots === "object" ? (metadata.snapshots as JsonObject) : {};
    const count = Object.keys(snapshots).length;
    if (!count) return { status: "no_change", cleared: 0 };
    return guarded(
      "ptpp.snapshots.clear",
      {},
      request,
      "清空搜索快照",
      [{ path: "snapshots", before: count, after: 0 }],
      async () => {
        await sendMessage("executePtpCommand", { command: "snapshots.clear", input: {}, source: "mcp" });
        return { cleared: count };
      },
    );
  });

  handlers.set("ptpp.collections.remove", async (raw, request) => {
    const value = record(raw);
    const keys = Array.isArray(value.itemKeys) ? value.itemKeys.filter((item): item is string => typeof item === "string").slice(0, 100) : [];
    if (!keys.length) throw new Error("itemKeys is required");
    const state = (await sendMessage("getPtppCollectionState")) as JsonObject;
    const items = Array.isArray(state?.items) ? state.items : [];
    const links = keys
      .map((key) => {
        const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, key));
        const item = index >= 0 ? (items[index] as JsonObject) : undefined;
        return typeof item?.link === "string" ? item.link : undefined;
      })
      .filter((link): link is string => Boolean(link));
    if (!links.length) return { status: "not_found", requested: keys.length };
    return guarded(
      "ptpp.collections.remove",
      { itemKeys: keys },
      request,
      "删除收藏项目",
      [{ path: "itemKeys", before: keys, after: "删除" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.remove", input: { links }, source: "mcp" });
        return { removed: links.length };
      },
    );
  });

  handlers.set("ptpp.collections.update", async (raw, request) => {
    const value = record(raw);
    const itemKey = stringValue(value, "itemKey");
    const rawPatch = value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? (value.patch as JsonObject) : {};
    const patch: JsonObject = {};
    for (const key of ["title", "subTitle", "imdbId"] as const) {
      if (typeof rawPatch[key] === "string") patch[key] = String(rawPatch[key]).slice(0, key === "imdbId" ? 32 : 240);
    }
    if (rawPatch.movieInfo && typeof rawPatch.movieInfo === "object" && !Array.isArray(rawPatch.movieInfo)) {
      patch.movieInfo = safeSummary(rawPatch.movieInfo);
    }
    if (!Object.keys(patch).length) throw new Error("patch must contain a supported collection field");
    const state = (await sendMessage("getPtppCollectionState")) as JsonObject;
    const items = Array.isArray(state?.items) ? state.items : [];
    const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, itemKey));
    const link = index >= 0 && typeof (items[index] as JsonObject).link === "string" ? ((items[index] as JsonObject).link as string) : undefined;
    if (!link) return { status: "not_found", itemKey };
    return guarded(
      "ptpp.collections.update",
      { itemKey, patch },
      request,
      "修改收藏项目",
      [{ path: "itemKey", before: itemKey, after: safeSummary(patch) }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.update", input: { link, patch }, source: "mcp" });
        return { itemKey, changed: Object.keys(patch) };
      },
    );
  });

  handlers.set("ptpp.collections.clear", async (_raw, request) =>
    guarded(
      "ptpp.collections.clear",
      {},
      request,
      "清空收藏项目",
      [{ path: "items", before: "当前收藏", after: "空" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.clear", input: {}, source: "mcp" });
        return { cleared: true };
      },
    ),
  );

  handlers.set("ptpp.collections.group_create", async (raw, request) => {
    const value = record(raw);
    const name = stringValue(value, "name", 120);
    const input = {
      name,
      ...(typeof value.color === "string" ? { color: value.color.slice(0, 32) } : {}),
      ...(typeof value.description === "string" ? { description: value.description.slice(0, 240) } : {}),
    };
    return guarded(
      "ptpp.collections.group_create",
      input,
      request,
      "创建收藏分组",
      [{ path: "group", before: undefined, after: safeSummary(input) }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.group_create", input, source: "mcp" });
        return { name };
      },
    );
  });

  handlers.set("ptpp.collections.group_update", async (raw, request) => {
    const value = record(raw);
    const groupId = stringValue(value, "groupId");
    const patch = value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? (value.patch as JsonObject) : {};
    const input = { groupId, patch: safeSummary(patch) as JsonObject };
    return guarded(
      "ptpp.collections.group_update",
      input,
      request,
      "修改收藏分组",
      [{ path: "group", before: groupId, after: safeSummary(patch) }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.group_update", input: { groupId, patch }, source: "mcp" });
        return { groupId };
      },
    );
  });

  handlers.set("ptpp.collections.group_delete", async (raw, request) => {
    const groupId = stringValue(raw, "groupId");
    return guarded(
      "ptpp.collections.group_delete",
      { groupId },
      request,
      "删除收藏分组",
      [{ path: "groupId", before: groupId, after: "删除" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.group_delete", input: { groupId }, source: "mcp" });
        return { groupId };
      },
    );
  });

  handlers.set("ptpp.collections.group_assign", async (raw, request) => {
    const value = record(raw);
    const itemKey = stringValue(value, "itemKey");
    const groupId = stringValue(value, "groupId");
    const assigned = boolValue(value, "assigned");
    const state = (await sendMessage("getPtppCollectionState")) as JsonObject;
    const items = Array.isArray(state?.items) ? state.items : [];
    const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, itemKey));
    const link = index >= 0 && typeof (items[index] as JsonObject).link === "string" ? ((items[index] as JsonObject).link as string) : undefined;
    if (!link) return { status: "not_found", itemKey };
    return guarded(
      "ptpp.collections.group_assign",
      { itemKey, groupId, assigned },
      request,
      assigned ? "加入收藏分组" : "移出收藏分组",
      [{ path: "itemKey", before: itemKey, after: assigned ? groupId : "移出" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.group_assign", input: { link, groupId, assigned }, source: "mcp" });
        return { itemKey, groupId, assigned };
      },
    );
  });

  handlers.set("ptpp.collections.group_default", async (raw, request) => {
    const groupId = stringValue(raw, "groupId");
    return guarded(
      "ptpp.collections.group_default",
      { groupId },
      request,
      "设置默认收藏分组",
      [{ path: "defaultGroupId", before: "当前默认", after: groupId }],
      async () => {
        await sendMessage("executePtpCommand", { command: "collections.group_default", input: { groupId }, source: "mcp" });
        return { groupId };
      },
    );
  });

  handlers.set("ptpp.download_history.delete", async (raw, request) => {
    const downloadId = stringValue(raw, "downloadId");
    const history = (await sendMessage("getDownloadHistory")) as unknown[];
    if (!history.some((item) => item && typeof item === "object" && String((item as JsonObject).id) === downloadId)) {
      return { status: "not_found", downloadId };
    }
    return guarded(
      "ptpp.download_history.delete",
      { downloadId },
      request,
      "删除下载历史",
      [{ path: "downloadId", before: downloadId, after: "删除" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "download_history.delete", input: { downloadId }, source: "mcp" });
        return { downloadId };
      },
    );
  });

  handlers.set("ptpp.download_history.clear", async (_raw, request) =>
    guarded(
      "ptpp.download_history.clear",
      {},
      request,
      "清空下载历史",
      [{ path: "history", before: "当前历史", after: "空" }],
      async () => {
        await sendMessage("executePtpCommand", { command: "download_history.clear", input: {}, source: "mcp" });
        return { cleared: true };
      },
    ),
  );

  registerReseedAndDownloaderHandlers(handlers, sendMessage, guard, guarded);

  handlers.set("ptpp.backups.run", async (raw, request) => {
    const backupServerId = stringValue(raw, "backupServerId");
    const metadata = (await sendMessage("getExtStorage", "metadata")) as JsonObject;
    const servers = metadata?.backupServers && typeof metadata.backupServers === "object" ? (metadata.backupServers as JsonObject) : {};
    if (!Object.hasOwn(servers, backupServerId)) return { status: "not_found", backupServerId };
    return guarded(
      "ptpp.backups.run",
      { backupServerId },
      request,
      "启动手动备份",
      [{ path: "backupServerId", before: backupServerId, after: "执行手动备份" }],
      async () => {
        const result = await sendMessage("runBackup", { backupServerId, trigger: "manual" });
        return { backupServerId, queued: result === true };
      },
    );
  });

  handlers.set("ptpp.backups.cancel_retry", async (raw, request) => {
    const backupServerId = stringValue(raw, "backupServerId");
    return guarded(
      "ptpp.backups.cancel_retry",
      { backupServerId },
      request,
      "取消备份重试",
      [{ path: "backupServerId", before: backupServerId, after: "取消待重试" }],
      async () => {
        const result = await sendMessage("cancelBackupRetry", backupServerId);
        return { backupServerId, cancelled: result === true };
      },
    );
  });

  handlers.set("ptpp.backups.delete", async (raw, request) => {
    const value = record(raw);
    const backupServerId = stringValue(value, "backupServerId");
    const requestedKeys = Array.isArray(value.fileKeys)
      ? value.fileKeys
          .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
          .map((item) => item.trim().slice(0, 240))
      : value.fileKey !== undefined
        ? [stringValue(value, "fileKey")]
        : [];
    const fileKeys = [...new Set(requestedKeys)];
    if (!fileKeys.length || fileKeys.length > 100) throw new Error("fileKey or fileKeys must contain 1-100 items");
    const files = (await sendMessage("getBackupHistory", backupServerId)) as unknown[];
    const paths: Array<{ fileKey: string; path: string }> = [];
    for (const fileKey of fileKeys) {
      const index = files.findIndex((file, fileIndex) => projectBackupFile(file, fileIndex).fileKey === fileKey);
      const file = index >= 0 && files[index] && typeof files[index] === "object" ? (files[index] as JsonObject) : undefined;
      if (typeof file?.path !== "string") return { status: "not_found", backupServerId, fileKey };
      paths.push({ fileKey, path: file.path });
    }
    return guarded(
      "ptpp.backups.delete",
      { backupServerId, fileKeys },
      request,
      `删除 ${fileKeys.length} 个远程备份文件`,
      [{ path: "fileKeys", before: fileKeys, after: "删除" }],
      async () => {
        const results: Array<{ fileKey: string; status: string }> = [];
        for (const item of paths) {
          try {
            const result = await sendMessage("executePtpCommand", { command: "backups.delete", input: { backupServerId, path: item.path }, source: "mcp" });
            results.push({ fileKey: item.fileKey, status: result?.status === "executed" ? "deleted" : "failed" });
          } catch {
            results.push({ fileKey: item.fileKey, status: "failed" });
          }
        }
        const deletedCount = results.filter((item) => item.status === "deleted").length;
        return {
          status: deletedCount === results.length ? "executed" : deletedCount ? "partial_failure" : "failed",
          backupServerId,
          requestedCount: results.length,
          deletedCount,
          failedCount: results.length - deletedCount,
          results,
        };
      },
    );
  });

  handlers.set("ptpp.backups.cleanup", async (raw, request) => {
    const value = record(raw);
    const backupServerId = stringValue(value, "backupServerId");
    const previewToken = stringValue(value, "previewToken");
    const fileKeys = Array.isArray(value.fileKeys)
      ? [
          ...new Set(
            value.fileKeys
              .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
              .map((item) => item.trim().slice(0, 240)),
          ),
        ]
      : [];
    if (!fileKeys.length || fileKeys.length > 100) throw new Error("fileKeys must contain 1-100 items");
    const files = (await sendMessage("getBackupHistory", backupServerId)) as unknown[];
    const paths: string[] = [];
    for (const fileKey of fileKeys) {
      const index = files.findIndex((file, fileIndex) => projectBackupFile(file, fileIndex).fileKey === fileKey);
      const file = index >= 0 && files[index] && typeof files[index] === "object" ? (files[index] as JsonObject) : undefined;
      if (typeof file?.path !== "string") return { status: "conflict", fileKey };
      paths.push(file.path);
    }
    const input = { backupServerId, previewToken, fileKeys, includeLegacyOnce: value.includeLegacyOnce === true };
    return guarded(
      "ptpp.backups.cleanup",
      input,
      request,
      "执行备份清理",
      [{ path: "fileKeys", before: fileKeys, after: "删除选定备份" }],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "backups.cleanup",
          input: { backupServerId, previewToken, paths, includeLegacyOnce: value.includeLegacyOnce === true },
          source: "mcp",
        }),
    );
  });

  handlers.set("ptpp.backups.cleanup_resume", async (raw, request) => {
    const backupServerId = stringValue(raw, "backupServerId");
    const runId = stringValue(raw, "runId");
    return guarded(
      "ptpp.backups.cleanup_resume",
      { backupServerId, runId },
      request,
      "继续备份清理",
      [{ path: "runId", before: runId, after: "继续执行" }],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "backups.cleanup_resume",
          input: { backupServerId, runId },
          source: "mcp",
        }),
    );
  });

  return { descriptors, handlers };
}
