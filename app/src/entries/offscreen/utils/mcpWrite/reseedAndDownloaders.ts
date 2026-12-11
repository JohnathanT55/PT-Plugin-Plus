import { resolveSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import { getReseedItemsSignature, type IMcpToolRequest, type TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import {
  getReseedTargetRevision,
  getReseedTaskRevision,
  getReseedTaskRevisions,
  reseedBaseTarget,
} from "@/shared/reseedRevision.ts";
import type {
  IDownloadTorrentOption,
  IKeepUploadTask,
  IKeepUploadTaskDownloadOptions,
  IMetadataPiniaStorageSchema,
} from "@/shared/types.ts";
import type { TMcpMessage } from "../mcpBusinessCapabilities.ts";
import type { McpMutationGuard } from "../mcpMutationPipeline.ts";
import {
  downloaderTorrentInput,
  missingDownloaderTorrentIds,
  record,
  stringValue,
  type JsonObject,
} from "./helpers.ts";

type Handler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;
type GuardedFn = (
  capability: TMcpCapabilityName,
  input: JsonObject,
  request: IMcpToolRequest | undefined,
  summary: string,
  diff: unknown,
  run: () => Promise<unknown>,
  revision?: string,
) => Promise<unknown>;

export function registerReseedAndDownloaderHandlers(
  handlers: Map<TMcpCapabilityName, Handler>,
  sendMessage: TMcpMessage,
  guard: McpMutationGuard,
  guarded: GuardedFn,
) {
  handlers.set("ptpp.download_history.retry", async (raw, request) => {
    const value = record(raw);
    const downloadIds = Array.isArray(value.downloadIds)
      ? [
          ...new Set(
            value.downloadIds
              .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
              .map((item) => item.trim().slice(0, 240)),
          ),
        ]
      : [];
    if (!downloadIds.length || downloadIds.length > 100) {
      throw new Error("downloadIds must contain 1 to 100 items");
    }
    const downloaderId = value.downloaderId === undefined ? undefined : stringValue(value, "downloaderId", 160);
    const savePath = value.savePath === undefined ? undefined : String(value.savePath).slice(0, 500);
    const label = value.label === undefined ? undefined : String(value.label).slice(0, 200);
    const autoStart = value.autoStart === undefined ? undefined : value.autoStart;
    if (autoStart !== undefined && typeof autoStart !== "boolean") throw new Error("autoStart must be boolean");
    const intervalSeconds = value.intervalSeconds === undefined ? 0 : Number(value.intervalSeconds);
    if (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400) {
      throw new Error("Invalid intervalSeconds");
    }
    const input = {
      downloadIds,
      ...(downloaderId ? { downloaderId } : {}),
      ...(savePath !== undefined ? { savePath } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(autoStart !== undefined ? { autoStart } : {}),
      intervalSeconds,
    };
    const history = (await sendMessage("getDownloadHistory")) as unknown[];
    const stored = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const failures: Array<{ downloadId: string; reason: string }> = [];
    const items: IDownloadTorrentOption[] = [];
    const successfulIds = new Set<string>();
    const targetFingerprintParts: string[] = [];
    const targetGroups = new Map<
      string,
      { downloaderId: string; source: string; reason: string; count: number; directoryConfigured: boolean }
    >();
    const sizeOf = (item: JsonObject) =>
      typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0
        ? item.size
        : typeof (item.torrent as JsonObject)?.size === "number"
          ? Number((item.torrent as JsonObject).size)
          : 0;

    for (const downloadId of downloadIds) {
      const historyItem = history.find(
        (item) => item && typeof item === "object" && String((item as JsonObject).id) === downloadId,
      ) as JsonObject | undefined;
      const torrent =
        historyItem?.torrent && typeof historyItem.torrent === "object" && !Array.isArray(historyItem.torrent)
          ? (historyItem.torrent as JsonObject)
          : undefined;
      if (!historyItem || !torrent) {
        failures.push({ downloadId, reason: "not_found" });
        continue;
      }
      const siteId =
        typeof historyItem.siteId === "string"
          ? historyItem.siteId
          : typeof torrent.site === "string"
            ? torrent.site
            : undefined;
      if (!siteId) {
        failures.push({ downloadId, reason: "missing_site" });
        continue;
      }
      const target =
        downloaderId === "local"
          ? {
              downloaderId: "local",
              savePath: "",
              label: "",
              autoStart: true,
              source: "manual",
              reason: "manual-selection",
              requiresSelection: false,
            }
          : resolveSiteDownloadTarget(stored, siteId, downloaderId as any);
      if (!target.downloaderId || target.requiresSelection) {
        failures.push({ downloadId, reason: target.reason || "target_selection_required" });
        continue;
      }
      const addTorrentOptions = {
        addAtPaused: !(autoStart ?? target.autoStart),
        savePath: savePath ?? target.savePath ?? "",
        ...(label !== undefined ? { label } : target.label ? { label: target.label } : {}),
      };
      items.push({ torrent: { ...torrent, site: siteId }, downloaderId: target.downloaderId, addTorrentOptions });
      successfulIds.add(downloadId);
      targetFingerprintParts.push(`${downloadId}|${target.downloaderId}|${target.savePath}|${target.label}|${target.autoStart}`);
      const groupKey = `${target.downloaderId}|${target.source}|${target.reason}|${Boolean(addTorrentOptions.savePath)}`;
      const group = targetGroups.get(groupKey) ?? {
        downloaderId: target.downloaderId,
        source: target.source,
        reason: target.reason,
        count: 0,
        directoryConfigured: Boolean(addTorrentOptions.savePath),
      };
      group.count++;
      targetGroups.set(groupKey, group);
    }

    const plan = {
      count: items.length,
      totalBytes: history
        .filter((item) => item && typeof item === "object" && successfulIds.has(String((item as JsonObject).id)))
        .reduce<number>((sum, item) => sum + sizeOf(item as JsonObject), 0),
      targets: [...targetGroups.values()],
      failures: failures.length,
    };
    const planFingerprint = JSON.stringify(targetFingerprintParts);
    if (failures.length) return { status: "partial", plan, failures };

    return await guard.executeGuarded({
      capability: "ptpp.download_history.retry",
      input,
      request,
      summary: `重新排队 ${items.length} 条下载历史`,
      diff: [
        { path: "count", before: 0, after: items.length },
        { path: "totalBytes", before: 0, after: plan.totalBytes },
        { path: "targets", before: undefined, after: plan.targets },
      ],
      extraProposalFields: { plan },
      revision: {
        expectedOnPropose: planFingerprint,
        read: () => planFingerprint,
        onConflict: () => ({ status: "conflict", message: "下载目标在确认后发生变化，请重新预检并确认。", plan }),
      },
      rethrowErrors: true,
      run: async () => {
        const result = (await sendMessage("executePtpCommand", {
          command: "download_history.retry",
          input: { items, intervalSeconds },
          source: "mcp",
        })) as { batchId?: string; totalCount?: number; status?: string; pendingCount?: number } | undefined;
        return {
          status: result?.status === "partial_failure" ? "partial" : result?.status === "executed" ? "executed" : "queued",
          batchId: result?.batchId,
          queued: result?.totalCount ?? result?.pendingCount ?? items.length,
          targets: plan.targets,
        };
      },
      formatSuccess: (result) => result,
    });
  });

  const readReseedTasks = async () => (await sendMessage("getKeepUploadTasks")) as IKeepUploadTask[];
  const readReseedMetadata = async () => (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const summarizeReseedTarget = (target: IKeepUploadTaskDownloadOptions) => ({
    downloaderId: target.downloaderId,
    directoryConfigured: Boolean(target.savePath),
    tagConfigured: Boolean(target.addTorrentOptions?.label),
    autoStart: target.addTorrentOptions?.addAtPaused === undefined ? undefined : !target.addTorrentOptions.addAtPaused,
  });

  handlers.set("ptpp.reseed.delete", async (raw, request) => {
    const value = record(raw);
    const parseTaskId = (item: unknown) => {
      if (typeof item !== "string" || !item.trim() || item.length > 240) throw new Error("Invalid reseed task ID");
      return item.trim();
    };
    if (value.taskIds !== undefined && !Array.isArray(value.taskIds)) throw new Error("taskIds must be an array");
    if (Array.isArray(value.taskIds) && value.taskIds.length > 100) {
      throw new Error("At most 100 reseed tasks can be deleted per confirmed operation");
    }
    const requested = Array.isArray(value.taskIds) ? value.taskIds.map(parseTaskId) : [];
    const fallback = value.taskId === undefined ? [] : [parseTaskId(value.taskId)];
    const taskIds = [...new Set([...requested, ...fallback])];
    if (!taskIds.length) throw new Error("taskId or taskIds is required");
    if (taskIds.length > 100) throw new Error("At most 100 reseed tasks can be deleted per confirmed operation");
    const tasks = await readReseedTasks();
    const existing = new Set(tasks.map((item) => item.id));
    const missing = taskIds.filter((taskId) => !existing.has(taskId));
    if (missing.length) return { status: "not_found", taskIds: missing };
    const input = { taskIds };
    const expectedRevisions = await getReseedTaskRevisions(tasks.filter((task) => taskIds.includes(task.id)));
    return guarded(
      "ptpp.reseed.delete",
      input,
      request,
      taskIds.length === 1 ? "删除辅种任务" : `删除 ${taskIds.length} 个辅种任务`,
      [{ path: "taskIds", before: taskIds, after: "删除" }],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "reseed.delete",
          input: { ...input, expectedRevisions },
          source: "mcp",
        }),
      JSON.stringify(expectedRevisions),
    );
  });

  handlers.set("ptpp.reseed.clear", async (_raw, request) => {
    const expectedRevisions = await getReseedTaskRevisions(await readReseedTasks());
    if (!expectedRevisions.length) return { status: "no_change", totalCount: 0 };
    return guarded(
      "ptpp.reseed.clear",
      {},
      request,
      "清空辅种任务",
      [{ path: "tasks", before: expectedRevisions.length, after: 0 }],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "reseed.clear",
          input: { expectedRevisions },
          source: "mcp",
        }),
      JSON.stringify(expectedRevisions),
    );
  });

  handlers.set("ptpp.reseed.update", async (raw, request) => {
    const value = record(raw);
    const taskId = stringValue(value, "taskId");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    // Confirmation stores the canonical form `{ taskId, patch }`. Accept that
    // form on replay as well as the public flat input, so approval execution
    // does not silently drop the requested fields.
    const patchInput =
      value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? (value.patch as JsonObject) : value;
    const next = structuredClone(task.downloadOptions);
    const patch: JsonObject = {};
    if (typeof patchInput.downloaderId === "string" && patchInput.downloaderId.trim()) {
      next.downloaderId = patchInput.downloaderId.trim().slice(0, 240) as typeof next.downloaderId;
      patch.downloaderId = next.downloaderId;
    }
    if (typeof patchInput.savePath === "string") {
      next.savePath = patchInput.savePath.slice(0, 500);
      patch.savePath = next.savePath;
    }
    if (typeof patchInput.label === "string" || typeof patchInput.autoStart === "boolean") {
      const addOptions = next.addTorrentOptions ?? {};
      if (typeof patchInput.label === "string") {
        addOptions.label = patchInput.label.slice(0, 200);
        patch.label = addOptions.label;
      }
      if (typeof patchInput.autoStart === "boolean") {
        addOptions.addAtPaused = !patchInput.autoStart;
        patch.autoStart = patchInput.autoStart;
      }
      next.addTorrentOptions = addOptions;
    }
    if (!Object.keys(patch).length) throw new Error("at least one reseed option is required");
    const input = { taskId, patch };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    return guarded(
      "ptpp.reseed.update",
      input,
      request,
      "修改辅种任务下载设置",
      [{ path: "downloadTarget", before: summarizeReseedTarget(task.downloadOptions), after: summarizeReseedTarget(next) }],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "reseed.update",
          input: { taskId, ...patch, expectedTaskRevision },
          source: "mcp",
        }),
      expectedTaskRevision,
    );
  });

  handlers.set("ptpp.reseed.set_base", async (raw, request) => {
    const value = record(raw);
    const taskId = stringValue(value, "taskId");
    const itemIndex = value.itemIndex;
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    const items = task?.items ?? [];
    if (!task || typeof itemIndex !== "number" || !Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= items.length) {
      return { status: "not_found", taskId };
    }
    if (itemIndex === 0) return { status: "no_change", taskId, itemIndex };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const target = reseedBaseTarget(await readReseedMetadata(), task, itemIndex);
    const expectedTargetRevision = await getReseedTargetRevision(target);
    const input = { taskId, itemIndex };
    return guarded(
      "ptpp.reseed.set_base",
      input,
      request,
      "切换辅种任务基准种子",
      [
        { path: "baseItem", before: { index: 0, siteId: items[0].site }, after: { index: itemIndex, siteId: items[itemIndex].site } },
        { path: "downloadTarget", before: summarizeReseedTarget(task.downloadOptions), after: summarizeReseedTarget(target) },
      ],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "reseed.set_base",
          input: { ...input, expectedTaskRevision, expectedTargetRevision },
          source: "mcp",
        }),
      `${expectedTaskRevision}:${expectedTargetRevision}`,
    );
  });

  handlers.set("ptpp.reseed.send", async (raw, request) => {
    const value = record(raw);
    const taskId = stringValue(value, "taskId");
    const mode = value.mode === "base" || value.mode === "others" || value.mode === "all" ? value.mode : undefined;
    if (!mode) throw new Error("mode must be base, others, or all");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    const itemCount = Array.isArray(task.items)
      ? mode === "base"
        ? Math.min(1, task.items.length)
        : mode === "others"
          ? Math.max(0, task.items.length - 1)
          : task.items.length
      : 0;
    if (!itemCount) return { status: "no_change", taskId, mode, totalCount: 0 };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const input = { taskId, mode };
    return guarded(
      "ptpp.reseed.send",
      input,
      request,
      "推送辅种任务种子",
      [
        { path: "items", before: 0, after: itemCount },
        { path: "mode", after: mode },
        { path: "downloadTarget", after: summarizeReseedTarget(task.downloadOptions) },
      ],
      async () =>
        await sendMessage("executePtpCommand", {
          command: "reseed.send",
          input: { ...input, expectedTaskRevision },
          source: "mcp",
        }),
      expectedTaskRevision,
    );
  });

  handlers.set("ptpp.reseed.copy_links", async (raw, request) => {
    const taskId = stringValue(raw, "taskId");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    const items = task.items;
    const urls = items.filter((item) => typeof item.url === "string" && item.url.trim());
    if (!urls.length) return { status: "no_change", taskId, totalCount: 0 };
    const expectedItemsSignature = getReseedItemsSignature(items);
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const input = { taskId };
    return guarded(
      "ptpp.reseed.copy_links",
      input,
      request,
      `复制 ${urls.length} 个辅种链接到本机剪贴板`,
      [{ path: "links", before: "保留在本机", after: `${urls.length} 个链接复制到剪贴板` }],
      async () => {
        const result = (await sendMessage("executePtpCommand", {
          command: "reseed.copy_links",
          input: { ...input, expectedItemsSignature, expectedTaskRevision },
          source: "mcp",
        })) as { status?: string; copiedCount?: number } | undefined;
        if (result?.status !== "executed") return { status: result?.status ?? "failed", copiedCount: 0 };
        return { status: "executed", copiedCount: result.copiedCount ?? urls.length };
      },
      expectedTaskRevision,
    );
  });

  for (const action of ["pause", "resume", "delete"] as const) {
    const capability = `ptpp.downloaders.${action}` as TMcpCapabilityName;
    handlers.set(capability, async (raw, request) => {
      const input = downloaderTorrentInput(raw, action === "delete");
      const missing = await missingDownloaderTorrentIds(sendMessage, input.downloaderId, input.torrentIds);
      if (missing.length) {
        return {
          status: missing.length === input.torrentIds.length ? "not_found" : "partial",
          downloaderId: input.downloaderId,
          requestedCount: input.torrentIds.length,
          foundCount: input.torrentIds.length - missing.length,
          missingTorrentIds: missing,
          skipped: input.torrentIds.length - missing.length,
        };
      }

      const operationInput = {
        downloaderId: input.downloaderId,
        torrentIds: input.torrentIds,
        ...(action === "delete" ? { removeData: input.removeData } : {}),
      };
      const summary =
        action === "pause"
          ? `暂停 ${input.torrentIds.length} 个下载器任务`
          : action === "resume"
            ? `继续 ${input.torrentIds.length} 个下载器任务`
            : input.removeData
              ? `删除 ${input.torrentIds.length} 个下载器任务及文件`
              : `删除 ${input.torrentIds.length} 个下载器任务`;
      const diff = [
        { path: "downloaderId", before: input.downloaderId, after: input.downloaderId },
        {
          path: "torrentIds",
          before: input.torrentIds,
          after: action === "pause" ? "暂停" : action === "resume" ? "继续" : input.removeData ? "删除任务和文件" : "删除任务",
        },
      ];
      return guarded(capability, operationInput, request, summary, diff, async () => {
        const changed = await missingDownloaderTorrentIds(sendMessage, input.downloaderId, input.torrentIds);
        if (changed.length) return { status: "conflict", downloaderId: input.downloaderId, missingTorrentIds: changed };

        return await sendMessage("executePtpCommand", {
          command: `downloaders.${action}` as "downloaders.pause" | "downloaders.resume" | "downloaders.delete",
          input: {
            downloaderId: input.downloaderId,
            torrentIds: input.torrentIds,
            ...(action === "delete" ? { removeData: input.removeData } : {}),
          },
          source: "mcp",
        });
      });
    });
  }
}
