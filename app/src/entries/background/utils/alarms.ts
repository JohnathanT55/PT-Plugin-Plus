import { defineJobScheduler } from "@webext-core/job-scheduler";

import { extStorage } from "@/storage.ts";
import { serializedSetExtStorage } from "./storageQueue.ts";
import { onMessage, sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import type { TDurableTaskPayload } from "@/shared/types.ts";
import {
  createDurableTaskCoordinator,
  createEmptyDurableTaskStore,
  durableTaskIdFromAlarm,
  type IDurableTask,
} from "@foundation/tasks/durable";

import { setupOffscreenDocument } from "./offscreen.ts";
import { createAutoFlushUserInfoJob } from "./alarms/userInfoJob.ts";
import { autoSignInTick, initDailySignInAlarm } from "./alarms/signInJob.ts";
import { createBackupSchedulerCoordinator, serializeBackupServerOperation } from "./alarms/backupJob.ts";
import {
  DOWNLOAD_BATCH_TASK_PREFIX,
  executeDownloadBatch,
  loadDownloadBatchStore,
  projectDownloadBatchPage,
  projectDownloadBatchStatus,
  queueDownloadBatchJob,
  updateDownloadBatchStore,
} from "./alarms/downloadBatchJob.ts";

export enum EJobType {
  FlushUserInfo = "flushUserInfo",
  AutoBackup = "autoBackup",
  AutoSignIn = "autoSignIn",
}

const DOWNLOAD_TASK_PREFIX = "download:";
const jobs = defineJobScheduler();

const durableTasks = createDurableTaskCoordinator<TDurableTaskPayload>({
  async load() {
    return (await extStorage.getItem("pendingOneShotTasks")) ?? createEmptyDurableTaskStore<TDurableTaskPayload>();
  },
  async save(store) {
    await serializedSetExtStorage("pendingOneShotTasks", store);
  },
  async createAlarm(name, when) {
    await chrome.alarms.create(name, { when });
  },
  async clearAlarm(name) {
    await chrome.alarms.clear(name);
  },
  execute: executeDurableTask,
  now: () => Date.now(),
});

const scheduleTask = (task: { id: string; runAt: number; payload: TDurableTaskPayload }): Promise<unknown> =>
  durableTasks.schedule(task);

const backupCoordinator = createBackupSchedulerCoordinator({
  scheduleTask,
  cancelTask: (id) => durableTasks.cancel(id),
  getTask: (id) => durableTasks.getTask(id),
});

const autoFlushUserInfo = createAutoFlushUserInfoJob({
  scheduleTask,
  runBackupWithRetry: backupCoordinator.runBackupWithRetry,
});

async function executeDurableTask(task: IDurableTask<TDurableTaskPayload>): Promise<void> {
  if (task.payload.type === "userInfoRetry") {
    await autoFlushUserInfo(task.payload.retryIndex)();
    return;
  }

  if (task.payload.type === "backupRetry") {
    await backupCoordinator.runBackupWithRetry(task.payload.serverId, task.payload.trigger, task.payload.retryIndex);
    return;
  }

  if (task.payload.type === "backupCleanup") {
    await backupCoordinator.resumeBackupCleanupTask(task.payload.serverId, task.payload.runId);
    return;
  }

  if (task.payload.type === "downloadBatch") {
    await executeDownloadBatch(task.payload.batchId, scheduleTask);
    return;
  }

  await setupOffscreenDocument();
  const { downloadId, downloadOption } = task.payload;
  const history = await sendMessage("getDownloadHistoryById", downloadId).catch(() => undefined);
  if (history?.downloadStatus === "completed" || history?.downloadStatus === "duplicate") {
    return;
  }

  try {
    const result = await sendMessage("downloadTorrent", {
      ...downloadOption,
      downloadId,
      leftInterval: 0,
    });
    if (result.downloadStatus === "failed") {
      throw new Error(result.errorMessage || "Delayed download failed");
    }
  } catch (error) {
    await sendMessage("setDownloadHistoryStatus", { downloadId, status: "failed" }).catch(() => undefined);
    throw error;
  }
}

// noinspection JSIgnoredPromiseFromCall
jobs.scheduleJob({
  id: EJobType.FlushUserInfo,
  type: "interval",
  duration: 1000 * 60 * 10, // check every 10 minutes
  immediate: true,
  execute: autoFlushUserInfo(),
});

initDailySignInAlarm();

jobs.scheduleJob({
  id: EJobType.AutoSignIn,
  type: "interval",
  duration: 1000 * 60 * 10,
  immediate: false,
  execute: autoSignInTick,
});

// noinspection JSIgnoredPromiseFromCall
jobs.scheduleJob({
  id: EJobType.AutoBackup,
  type: "interval",
  duration: 1000 * 60 * 10, // check every 10 minutes
  immediate: true,
  execute: backupCoordinator.autoBackup(),
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!durableTaskIdFromAlarm(alarm.name)) return;
  const handle = () => durableTasks.handleAlarm(alarm.name);
  const handled = navigator.locks ? navigator.locks.request(`ptpp-durable-task:${alarm.name}`, handle) : handle();
  handled.catch(() => {
    sendMessage("logger", { msg: `A durable one-shot task failed; see its download history status.` }).catch();
  });
});

durableTasks.restore().catch((error) => {
  const errorMessage = error instanceof Error ? error.message : String(error);
  sendMessage("logger", { msg: `Restoring durable one-shot tasks failed: ${errorMessage}` }).catch();
});

backupCoordinator.restorePendingBackupCleanups().catch((error) => {
  sendMessage("logger", {
    level: "error",
    msg: `Restoring pending backup cleanup failed: ${sanitizeDownloadErrorMessage(error)}`,
  }).catch();
});

onMessage("runBackup", async ({ data }) => {
  return await backupCoordinator.runBackupWithRetry(data.backupServerId, data.trigger ?? "manual", 0);
});

onMessage("executeBackupCleanup", async ({ data }) => {
  return await serializeBackupServerOperation(data.backupServerId, async () => {
    return await backupCoordinator.prepareAndRunCleanup(data, "manual");
  });
});

onMessage("cancelBackupRetry", async ({ data: serverId }) => {
  return await backupCoordinator.cancelBackupRetry(serverId);
});

onMessage("reDownloadTorrent", async ({ data }) => {
  const runAt = Date.now() + Math.max(0, data.leftInterval);
  if (data.backgroundBatchId) {
    let shouldSchedule = false;
    await updateDownloadBatchStore((store) => {
      const batch = store.batches[data.backgroundBatchId!];
      if (batch && batch.status === "pending" && batch.items[batch.currentIndex]) {
        batch.items[batch.currentIndex] = { ...data, leftInterval: 0 };
        shouldSchedule = true;
      }
    });
    if (shouldSchedule) {
      await scheduleTask({
        id: `${DOWNLOAD_BATCH_TASK_PREFIX}${data.backgroundBatchId}`,
        runAt,
        payload: { type: "downloadBatch", batchId: data.backgroundBatchId },
      });
    }
    return;
  }
  const taskKey = data.downloadId > 0 ? String(data.downloadId) : crypto.randomUUID();
  try {
    await scheduleTask({
      id: `${DOWNLOAD_TASK_PREFIX}${taskKey}`,
      runAt,
      payload: {
        type: "download",
        downloadId: data.downloadId,
        downloadOption: { ...data, leftInterval: 0 },
      },
    });
  } catch (error) {
    await sendMessage("setDownloadHistoryStatus", { downloadId: data.downloadId, status: "failed" }).catch(
      () => undefined,
    );
    throw error;
  }
});

onMessage("queueDownloadBatch", async ({ data }) => {
  return await queueDownloadBatchJob(data, scheduleTask);
});

onMessage("getDownloadBatchStatus", async ({ data: batchId }) => {
  const normalized = typeof batchId === "string" ? batchId.trim().slice(0, 200) : "";
  if (!normalized) throw new Error("batchId is required");
  const store = await loadDownloadBatchStore();
  const batch = store.batches[normalized];
  return batch ? projectDownloadBatchStatus(batch) : undefined;
});

onMessage("listDownloadBatchStatus", async ({ data }) => {
  const store = await loadDownloadBatchStore();
  return projectDownloadBatchPage(store, data);
});
