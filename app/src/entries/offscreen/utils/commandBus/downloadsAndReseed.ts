import { sendMessage } from "@/messages.ts";
import { getReseedItemsSignature, type TMcpCommandName } from "@/shared/mcpBridge.ts";
import {
  getReseedTargetRevision,
  getReseedTaskRevision,
  getReseedTaskRevisions,
  reseedBaseTarget,
} from "@/shared/reseedRevision.ts";
import type {
  IConfigPiniaStorageSchema,
  IDownloadTorrentOption,
  IKeepUploadTask,
  IMetadataPiniaStorageSchema,
  IQueueDownloadBatchRequest,
} from "@/shared/types.ts";
import { copyTextToClipboard } from "../clipboardText.ts";
import { commandDownloadItems, commandString, commandStrings } from "./helpers.ts";

async function retryDownloadItems(value: Record<string, unknown>) {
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

export async function executeDownloadsAndReseedCommand(
  command: TMcpCommandName,
  value: Record<string, unknown>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (command) {
    case "downloads.submit": {
      const items = commandDownloadItems(value);
      const intervalSeconds = value.intervalSeconds === undefined ? undefined : Number(value.intervalSeconds);
      if (intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400)) {
        throw new Error("intervalSeconds must be an integer from 0 to 86400");
      }
      const config = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
      const interval = intervalSeconds ?? Math.max(0, Number(config?.download?.batchDownloadInterval ?? 0));
      if (value.background === true || config?.download?.enableBackgroundDownload === true) {
        const queued = (await sendMessage("queueDownloadBatch", {
          items,
          intervalSeconds: interval,
        } satisfies IQueueDownloadBatchRequest)) as { batchId?: string; totalCount?: number } | undefined;
        if (!queued?.batchId) throw new Error("Download batch was not queued");
        return {
          handled: true,
          result: {
            status: "queued",
            batchId: queued.batchId,
            totalCount: queued.totalCount ?? items.length,
            pendingCount: items.length,
          },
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
        handled: true,
        result: {
          status: failedCount ? "partial_failure" : "executed",
          totalCount: items.length,
          successCount,
          pendingCount,
          failedCount,
        },
      };
    }
    case "download_history.delete": {
      const downloadId = Number(commandString(value, "downloadId", 240));
      if (!Number.isSafeInteger(downloadId) || downloadId < 0) {
        throw new Error("downloadId must be a valid numeric id");
      }
      await sendMessage("deleteDownloadHistoryById", downloadId);
      return { handled: true, result: { status: "executed" } };
    }
    case "download_history.clear":
      await sendMessage("clearDownloadHistory", undefined);
      return { handled: true, result: { status: "executed" } };
    case "download_history.retry":
      return { handled: true, result: await retryDownloadItems(value) };
    case "reseed.create": {
      const task = value.task as IKeepUploadTask | undefined;
      if (!task || typeof task.id !== "string" || !Array.isArray(task.items) || !task.items.length) {
        throw new Error("task is required");
      }
      if (typeof value.expectedTargetRevision === "string") {
        const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
        const emptyTarget = { ...task, downloadOptions: { downloaderId: "" } as IKeepUploadTask["downloadOptions"] };
        const target = reseedBaseTarget(metadata, emptyTarget, 0);
        if (!target.downloaderId || value.expectedTargetRevision !== (await getReseedTargetRevision(target))) {
          return { handled: true, result: { status: "conflict" } };
        }
      }
      if (await sendMessage("getKeepUploadTaskById", task.id)) return { handled: true, result: { status: "conflict" } };
      await sendMessage("createKeepUploadTask", task);
      return { handled: true, result: { status: "executed", taskId: task.id } };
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
        return { handled: true, result: { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length } };
      }
      if (
        value.expectedRevisions !== undefined &&
        (targets.length !== taskIds.length ||
          JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(targets)))
      ) {
        return { handled: true, result: { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length } };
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
        handled: true,
        result: {
          status: failedCount ? "partial_failure" : "executed",
          totalCount: taskIds.length,
          successCount,
          failedCount,
        },
      };
    }
    case "reseed.clear": {
      if (value.expectedRevisions !== undefined) {
        const tasks = await sendMessage("getKeepUploadTasks", undefined);
        if (JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(tasks))) {
          return { handled: true, result: { status: "conflict" } };
        }
      }
      await sendMessage("clearKeepUploadTasks", undefined);
      return { handled: true, result: { status: "executed" } };
    }
    case "reseed.update": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { handled: true, result: { status: "not_found", taskId } };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      ) {
        return { handled: true, result: { status: "conflict", taskId } };
      }
      const next = structuredClone(task);
      const changed: string[] = [];
      const options = { ...next.downloadOptions };
      if (typeof value.downloaderId === "string" && value.downloaderId.trim()) {
        const downloaderId = value.downloaderId.trim().slice(0, 240);
        const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
        const downloader = metadata?.downloaders?.[downloaderId];
        if (!downloader) return { handled: true, result: { status: "not_found", taskId, downloaderId } };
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
      return { handled: true, result: { status: "executed", taskId, changed } };
    }
    case "reseed.set_base": {
      const taskId = commandString(value, "taskId", 240);
      const itemIndex = Number(value.itemIndex);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task || !Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= task.items.length) {
        return { handled: true, result: { status: "not_found", taskId, itemIndex } };
      }
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { handled: true, result: { status: "conflict", taskId, reason: "reseed task members changed" } };
      }
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      ) {
        return { handled: true, result: { status: "conflict", taskId } };
      }
      if (itemIndex === 0) return { handled: true, result: { status: "no_change", taskId, itemIndex } };
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
      const target = reseedBaseTarget(metadata, task, itemIndex);
      if (
        typeof value.expectedTargetRevision === "string" &&
        value.expectedTargetRevision !== (await getReseedTargetRevision(target))
      ) {
        return { handled: true, result: { status: "conflict", taskId } };
      }
      const next = structuredClone(task);
      const selected = next.items[itemIndex];
      next.items.splice(itemIndex, 1);
      next.items.unshift(selected);
      next.title = selected.title;
      next.size = selected.size;
      next.downloadOptions = target;
      await sendMessage("updateKeepUploadTask", next);
      return { handled: true, result: { status: "executed", taskId, itemIndex } };
    }
    case "reseed.send": {
      const taskId = commandString(value, "taskId", 240);
      const mode = value.mode === "base" || value.mode === "others" || value.mode === "all" ? value.mode : undefined;
      if (!mode) throw new Error("mode must be base, others, or all");
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { handled: true, result: { status: "not_found", taskId } };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      ) {
        return { handled: true, result: { status: "conflict", taskId } };
      }
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { handled: true, result: { status: "conflict", taskId, reason: "reseed task members changed" } };
      }
      const selectedItems =
        mode === "base" ? task.items.slice(0, 1) : mode === "others" ? task.items.slice(1) : task.items.slice();
      if (!selectedItems.length) return { handled: true, result: { status: "no_change", taskId, mode, totalCount: 0 } };
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
      const downloaderId = task.downloadOptions.downloaderId;
      const downloader = metadata?.downloaders?.[downloaderId];
      if (!downloader) return { handled: true, result: { status: "not_found", taskId, downloaderId } };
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
      const result = await retryDownloadItems({ items });
      return { handled: true, result: { ...(result && typeof result === "object" ? result : {}), taskId, mode } };
    }
    case "reseed.copy_links": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = (await sendMessage("getKeepUploadTasks", undefined)) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { handled: true, result: { status: "not_found", taskId } };
      if (
        typeof value.expectedTaskRevision === "string" &&
        value.expectedTaskRevision !== (await getReseedTaskRevision(task))
      ) {
        return { handled: true, result: { status: "conflict", taskId } };
      }
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { handled: true, result: { status: "conflict", taskId, reason: "reseed task members changed" } };
      }
      const urls = task.items
        .map((item) => item.url)
        .filter((url): url is string => typeof url === "string" && Boolean(url.trim()));
      if (!urls.length) return { handled: true, result: { status: "no_change", taskId, totalCount: 0 } };
      const copied = copyTextToClipboard(urls.join("\n"));
      return {
        handled: true,
        result: copied ? { status: "executed", taskId, copiedCount: urls.length } : { status: "failed", taskId, copiedCount: 0 },
      };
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
          if (result && typeof result === "object" && (result as { success?: unknown }).success === true) successCount += 1;
          else errors.push(`${id}: operation failed`);
        } catch (error) {
          errors.push(`${id}: ${error instanceof Error ? error.message.slice(0, 160) : "operation failed"}`);
        }
      }
      return {
        handled: true,
        result: {
          status: successCount === torrentIds.length ? "executed" : "partial_failure",
          totalCount: torrentIds.length,
          successCount,
          failedCount: torrentIds.length - successCount,
          ...(errors.length ? { errors: errors.slice(0, 20) } : {}),
        },
      };
    }
    default:
      return { handled: false };
  }
}
