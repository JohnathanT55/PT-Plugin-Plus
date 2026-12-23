import { extStorage } from "@/storage.ts";
import { serializedSetExtStorage, updateExtStorage } from "../storageQueue.ts";
import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import type {
  IDownloadBatchRecord,
  IDownloadBatchStatus,
  IDownloadBatchStatusPage,
  IDownloadBatchStorageSchema,
  IDownloadTorrentOption,
  IDownloadTorrentResult,
  IQueueDownloadBatchRequest,
  IQueueDownloadBatchResult,
  TDurableTaskPayload,
} from "@/shared/types.ts";
import type { IDurableTask } from "@foundation/tasks/durable";

import { setupOffscreenDocument } from "../offscreen.ts";

export const DOWNLOAD_BATCH_TASK_PREFIX = "download-batch:";
const DOWNLOAD_BATCH_STORAGE_VERSION = 1 as const;
const MAX_RETAINED_DOWNLOAD_BATCHES = 20;

export function createEmptyDownloadBatchStore(): IDownloadBatchStorageSchema {
  return { version: DOWNLOAD_BATCH_STORAGE_VERSION, batches: {} };
}

export async function loadDownloadBatchStore(): Promise<IDownloadBatchStorageSchema> {
  const stored = await extStorage.getItem("downloadBatchResults");
  if (stored?.version !== DOWNLOAD_BATCH_STORAGE_VERSION || !stored.batches) {
    return createEmptyDownloadBatchStore();
  }
  return stored;
}

export async function saveDownloadBatchStore(store: IDownloadBatchStorageSchema): Promise<void> {
  await serializedSetExtStorage("downloadBatchResults", store);
}

export async function updateDownloadBatchStore(
  updater: (store: IDownloadBatchStorageSchema) => void | Promise<void>,
): Promise<IDownloadBatchStorageSchema> {
  return await updateExtStorage("downloadBatchResults", async (stored) => {
    const current =
      stored?.version === DOWNLOAD_BATCH_STORAGE_VERSION && stored.batches
        ? structuredClone(stored)
        : createEmptyDownloadBatchStore();
    await updater(current);
    return current;
  });
}

export function projectDownloadBatchStatus(batch: IDownloadBatchRecord): IDownloadBatchStatus {
  return {
    id: batch.id,
    createdAt: batch.createdAt,
    ...(batch.completedAt !== undefined ? { completedAt: batch.completedAt } : {}),
    intervalSeconds: batch.intervalSeconds,
    currentIndex: batch.currentIndex,
    totalCount: batch.totalCount,
    successCount: batch.successCount,
    duplicateCount: batch.duplicateCount ?? 0,
    failedCount: batch.failedCount,
    status: batch.status,
    results: Object.values(batch.results)
      .sort((a, b) => a.index - b.index)
      .map((result) => ({
        index: result.index,
        ...(result.downloadId !== undefined ? { downloadId: result.downloadId } : {}),
        downloadStatus: result.downloadStatus,
        ...(result.errorMessage ? { errorMessage: sanitizeDownloadErrorMessage(result.errorMessage) } : {}),
      })),
  };
}

export function projectDownloadBatchPage(
  store: IDownloadBatchStorageSchema,
  input?: { offset?: number; limit?: number },
): IDownloadBatchStatusPage {
  const rawOffset = Number(input?.offset);
  const rawLimit = Number(input?.limit);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 25;
  const items = Object.values(store.batches)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(projectDownloadBatchStatus);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    limit,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

export function pruneCompletedDownloadBatches(store: IDownloadBatchStorageSchema): void {
  const completed = Object.values(store.batches)
    .filter((batch) => batch.status === "completed")
    .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt));
  for (const batch of completed.slice(MAX_RETAINED_DOWNLOAD_BATCHES)) delete store.batches[batch.id];
}

export async function showDownloadBatchNotification(batch: IDownloadBatchRecord): Promise<void> {
  const duplicates = batch.duplicateCount ? `，已存在 ${batch.duplicateCount}` : "";
  await chrome.notifications.create(`ptpp-download-batch:${batch.id}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/logo/128.png"),
    title: "PT-Plugin-Plus",
    message: `批量下载完成，成功 ${batch.successCount}${duplicates}，失败 ${batch.failedCount}，共 ${batch.totalCount} 项。`,
    requireInteraction: true,
  });
}

export async function executeDownloadBatch(
  batchId: string,
  scheduleTask: (task: { id: string; runAt: number; payload: TDurableTaskPayload }) => Promise<unknown>,
): Promise<void> {
  await setupOffscreenDocument();
  let store = await loadDownloadBatchStore();
  let batch = store.batches[batchId];
  if (!batch || batch.status === "completed") return;

  const index = batch.currentIndex;
  const queuedOption = batch.items[index];
  if (!queuedOption) {
    batch.status = "completed";
    batch.completedAt = Date.now();
    batch.items = [];
    pruneCompletedDownloadBatches(store);
    await saveDownloadBatchStore(store);
    await showDownloadBatchNotification(batch);
    return;
  }

  let result: IDownloadTorrentResult;
  try {
    const existingHistory = queuedOption.downloadId
      ? await sendMessage("getDownloadHistoryById", queuedOption.downloadId).catch(() => undefined)
      : undefined;
    result =
      existingHistory?.downloadStatus === "completed" || existingHistory?.downloadStatus === "duplicate"
        ? { downloadId: queuedOption.downloadId!, downloadStatus: existingHistory.downloadStatus }
        : await sendMessage("downloadTorrent", {
            ...queuedOption,
            backgroundBatchId: batchId,
            leftInterval: 0,
          });
  } catch (error) {
    result = {
      downloadId: queuedOption.downloadId ?? 0,
      downloadStatus: "failed",
      errorMessage: sanitizeDownloadErrorMessage(error),
    };
  }

  // A site interval or a configured retry has already rescheduled this same
  // durable batch task through reDownloadTorrent. Keep the cursor in place.
  if (result.downloadStatus === "pending") {
    await updateDownloadBatchStore((latestStore) => {
      const latestBatch = latestStore.batches[batchId];
      if (latestBatch?.items[index]) {
        latestBatch.items[index] = { ...latestBatch.items[index], downloadId: result.downloadId, backgroundBatchId: batchId };
      }
    });
    return;
  }

  let finishedBatch: IDownloadBatchRecord | undefined;
  let scheduledNext = false;
  await updateDownloadBatchStore((latestStore) => {
    const latestBatch = latestStore.batches[batchId];
    if (!latestBatch || latestBatch.status === "completed" || latestBatch.currentIndex !== index) return;
    latestBatch.results[index] = {
      index,
      downloadId: result.downloadId,
      downloadStatus: result.downloadStatus,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
    if (result.downloadStatus === "completed") latestBatch.successCount += 1;
    else if (result.downloadStatus === "duplicate") latestBatch.duplicateCount = (latestBatch.duplicateCount ?? 0) + 1;
    else latestBatch.failedCount += 1;
    latestBatch.currentIndex += 1;

    if (latestBatch.currentIndex >= latestBatch.totalCount) {
      latestBatch.status = "completed";
      latestBatch.completedAt = Date.now();
      latestBatch.items = [];
      pruneCompletedDownloadBatches(latestStore);
      finishedBatch = latestBatch;
      return;
    }

    batch = latestBatch;
    scheduledNext = true;
  });

  if (finishedBatch) {
    await showDownloadBatchNotification(finishedBatch);
    return;
  }
  if (!scheduledNext) return;
  await scheduleTask({
    id: `${DOWNLOAD_BATCH_TASK_PREFIX}${batchId}`,
    runAt: Date.now() + Math.max(0, batch.intervalSeconds) * 1000,
    payload: { type: "downloadBatch", batchId },
  });
}

export async function queueDownloadBatchJob(
  data: IQueueDownloadBatchRequest,
  scheduleTask: (task: { id: string; runAt: number; payload: TDurableTaskPayload }) => Promise<unknown>,
): Promise<IQueueDownloadBatchResult> {
  if (!data || !Array.isArray(data.items) || data.items.length === 0) {
    throw new Error("download batch must contain at least one item");
  }
  const batchId = crypto.randomUUID();
  const intervalSeconds = Number.isFinite(data.intervalSeconds) ? Math.max(0, data.intervalSeconds) : 0;
  await setupOffscreenDocument();
  const items = [] as IDownloadTorrentOption[];
  for (const item of data.items) {
    const downloadId = item.downloadId ?? (await sendMessage("createDownloadHistory", item));
    items.push({ ...item, downloadId, retryIndex: 0, backgroundBatchId: batchId });
  }
  await updateDownloadBatchStore((store) => {
    store.batches[batchId] = {
      id: batchId,
      createdAt: Date.now(),
      intervalSeconds,
      currentIndex: 0,
      items,
      results: {},
      totalCount: data.items.length,
      successCount: 0,
      duplicateCount: 0,
      failedCount: 0,
      status: "pending",
    };
    pruneCompletedDownloadBatches(store);
  });

  if (data.items.length > 0) {
    try {
      await scheduleTask({
        id: `${DOWNLOAD_BATCH_TASK_PREFIX}${batchId}`,
        runAt: Date.now(),
        payload: { type: "downloadBatch", batchId },
      });
    } catch (error) {
      await updateDownloadBatchStore((rollbackStore) => {
        delete rollbackStore.batches[batchId];
      });
      throw error;
    }
  }

  return { batchId, totalCount: data.items.length };
}
