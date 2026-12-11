import { extStorage } from "@/storage.ts";
import { updateExtStorage } from "../storageQueue.ts";
import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import { patchBackupServerRecord, type TBackupServerRecord } from "@/shared/backupServerStorage.ts";
import {
  BackupFields,
  type IBackupCleanupSummary,
  type IConfigPiniaStorageSchema,
  type IMetadataPiniaStorageSchema,
  type TBackupFields,
  type TBackupTrigger,
  type TDurableTaskPayload,
} from "@/shared/types.ts";
import type { IDurableTask } from "@foundation/tasks/durable";
import {
  createBackupRetryPlan,
  DEFAULT_BACKUP_RETRY_INTERVAL_MINUTES,
  DEFAULT_BACKUP_RETRY_MAX,
  getBackupIntervalMs,
  getNextIntervalBackupAt,
  normalizeBackupFields,
} from "@foundation/backup/policy";
import { prependLimitedHistory } from "@foundation/backup/restore";
import {
  normalizeBackupRetentionPolicy,
  type IBackupCleanupRequest,
  type IBackupCleanupResult,
  type IBackupExportResult,
} from "@foundation/backup/retention";

import { setupOffscreenDocument } from "../offscreen.ts";

export const BACKUP_RETRY_TASK_PREFIX = "backup-retry:";
export const BACKUP_CLEANUP_TASK_PREFIX = "backup-cleanup:";

const activeBackupRuns = new Map<string, Promise<unknown>>();

export function backupRetryTaskId(serverId: string): string {
  return `${BACKUP_RETRY_TASK_PREFIX}${serverId}`;
}

export function backupCleanupTaskId(serverId: string): string {
  return `${BACKUP_CLEANUP_TASK_PREFIX}${serverId}`;
}

export async function serializeBackupServerOperation<T>(serverId: string, operation: () => Promise<T>): Promise<T> {
  while (activeBackupRuns.has(serverId)) {
    try {
      await activeBackupRuns.get(serverId);
    } catch {
      // The queued operation revalidates all remote state after acquiring the slot.
    }
  }
  const run = operation();
  activeBackupRuns.set(serverId, run);
  try {
    return await run;
  } finally {
    if (activeBackupRuns.get(serverId) === run) activeBackupRuns.delete(serverId);
  }
}

export async function patchBackupServer(
  serverId: string,
  patch: (server: TBackupServerRecord) => void,
): Promise<boolean> {
  let found = false;
  await updateExtStorage("metadata", async (current) => {
    const nextMetadata = structuredClone(current ?? ({} as IMetadataPiniaStorageSchema));
    const updated = await patchBackupServerRecord({
      serverId,
      getMetadata: async () => nextMetadata,
      setMetadata: async () => undefined,
      patch,
    });
    found = updated !== null;
    return nextMetadata;
  });
  return found;
}

function cleanupSummary(result: IBackupCleanupResult, startedAt: number): IBackupCleanupSummary {
  return {
    runId: result.runId,
    status: result.status,
    startedAt,
    finishedAt: Date.now(),
    requestedCount: result.requestedCount,
    deletedCount: result.deletedCount,
    missingCount: result.missingCount,
    skippedCount: result.skippedCount,
    failedCount: result.failedCount,
    releasedBytes: result.releasedBytes,
    error: result.error ? sanitizeDownloadErrorMessage(result.error) : undefined,
  };
}

function emptyCleanupResult(): IBackupCleanupResult {
  return {
    runId: "",
    status: "nothingToDo",
    requestedCount: 0,
    deletedCount: 0,
    missingCount: 0,
    skippedCount: 0,
    failedCount: 0,
    releasedBytes: 0,
    results: [],
  };
}

export interface IBackupSchedulerDeps {
  scheduleTask: (task: { id: string; runAt: number; payload: TDurableTaskPayload }) => Promise<unknown>;
  cancelTask: (id: string) => Promise<boolean>;
  getTask: (id: string) => Promise<IDurableTask<TDurableTaskPayload> | undefined>;
}

export function createBackupSchedulerCoordinator(deps: IBackupSchedulerDeps) {
  async function getCleanupRetryDelay(serverId: string): Promise<number> {
    const metadataStore = (await extStorage.getItem("metadata")) as IMetadataPiniaStorageSchema | undefined;
    const maxAttempts = Math.max(
      1,
      ...(metadataStore?.backupServers?.[serverId]?.pendingCleanup?.items
        .filter((item) => item.status === "pending")
        .map((item) => item.attempts) ?? [1]),
    );
    return Math.min(12 * 60 * 60_000, 5 * 60_000 * 2 ** Math.min(7, Math.max(0, maxAttempts - 1)));
  }

  async function recordBackupSuccess(
    serverId: string,
    trigger: TBackupTrigger,
    startedAt: number,
    finishedAt: number,
    retryIndex: number,
    fields: TBackupFields[],
    exported: IBackupExportResult,
    cleanup?: IBackupCleanupSummary,
  ): Promise<void> {
    await patchBackupServer(serverId, (server) => {
      server.lastBackupAt = finishedAt;
      server.lastBackupAttemptAt = finishedAt;
      server.lastBackupTrigger = trigger;
      const intervalMs = getBackupIntervalMs(server.backupInterval);
      server.nextBackupAt = intervalMs ? finishedAt + intervalMs : undefined;
      server.backupHistory = prependLimitedHistory(server.backupHistory, {
        id: crypto.randomUUID(),
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        status: "success",
        trigger,
        retryIndex,
        fields: [...fields],
        backup: exported.identity,
        cleanup,
      });
      delete server.lastBackupFailureAt;
      delete server.lastBackupError;
      delete server.backupRetryAt;
      delete server.backupRetryCount;
    });
    await deps.cancelTask(backupRetryTaskId(serverId));
  }

  async function recordBackupFailure(
    serverId: string,
    trigger: TBackupTrigger,
    error: unknown,
    retryIndex: number,
    startedAt: number,
    fields: TBackupFields[],
  ): Promise<void> {
    const now = Date.now();
    let message = sanitizeDownloadErrorMessage(error || "Backup server returned a failure result.");
    const configStore = (await extStorage.getItem("config")) as IConfigPiniaStorageSchema | undefined;
    const retryMax = configStore?.backup?.retry?.max ?? DEFAULT_BACKUP_RETRY_MAX;
    const retryInterval = configStore?.backup?.retry?.interval ?? DEFAULT_BACKUP_RETRY_INTERVAL_MINUTES;
    const retryTrigger = trigger === "manual" ? undefined : trigger;
    let retryPlan = retryTrigger ? createBackupRetryPlan(retryIndex, retryMax, retryInterval, now) : undefined;

    if (retryPlan) {
      try {
        await deps.scheduleTask({
          id: backupRetryTaskId(serverId),
          runAt: retryPlan.runAt,
          payload: {
            type: "backupRetry",
            serverId,
            trigger: retryTrigger!,
            retryIndex: retryPlan.retryIndex,
          },
        });
      } catch (scheduleError) {
        message = sanitizeDownloadErrorMessage(
          `${message}; retry scheduling failed: ${sanitizeDownloadErrorMessage(scheduleError)}`,
        );
        retryPlan = undefined;
      }
    }

    await patchBackupServer(serverId, (server) => {
      server.lastBackupAttemptAt = now;
      server.lastBackupFailureAt = now;
      server.lastBackupError = message;
      server.lastBackupTrigger = trigger;
      server.backupHistory = prependLimitedHistory(server.backupHistory, {
        id: crypto.randomUUID(),
        startedAt,
        finishedAt: now,
        durationMs: Math.max(0, now - startedAt),
        status: "failed",
        trigger,
        retryIndex,
        fields: [...fields],
        error: message,
      });
      if (trigger !== "manual") {
        server.backupRetryAt = retryPlan?.runAt;
        server.backupRetryCount = retryPlan?.retryIndex;
      }
      if (!retryPlan && trigger === "interval") {
        const intervalMs = getBackupIntervalMs(server.backupInterval);
        server.nextBackupAt = intervalMs ? now + intervalMs : undefined;
      }
    });

    sendMessage("logger", {
      level: "error",
      msg: `Backup failed for [${serverId}]: ${message}`,
      data: retryPlan ? { retryIndex: retryPlan.retryIndex, retryAt: retryPlan.runAt } : undefined,
    }).catch();
  }

  async function resumePreparedCleanup(serverId: string, runId: string): Promise<IBackupCleanupResult> {
    if (!runId) return emptyCleanupResult();
    await deps.scheduleTask({
      id: backupCleanupTaskId(serverId),
      runAt: Date.now() + 60_000,
      payload: { type: "backupCleanup", serverId, runId },
    });
    const result = await sendMessage("resumeBackupCleanup", { backupServerId: serverId, runId });
    if (result.status === "completed" || result.status === "nothingToDo") {
      await deps.cancelTask(backupCleanupTaskId(serverId));
    } else {
      const retryDelay = await getCleanupRetryDelay(serverId);
      await deps.scheduleTask({
        id: backupCleanupTaskId(serverId),
        runAt: Date.now() + retryDelay,
        payload: { type: "backupCleanup", serverId, runId },
      });
    }
    return result;
  }

  async function prepareAndRunCleanup(
    request: IBackupCleanupRequest,
    mode: "automatic" | "manual",
  ): Promise<IBackupCleanupResult> {
    await setupOffscreenDocument();
    const runId = await sendMessage("prepareBackupCleanup", { ...request, mode });
    return await resumePreparedCleanup(request.backupServerId, runId);
  }

  async function runBackupWithRetry(
    serverId: string,
    trigger: TBackupTrigger,
    retryIndex: number = 0,
  ): Promise<boolean> {
    return await serializeBackupServerOperation(serverId, async () => {
      await setupOffscreenDocument();
      const [metadataStore, configStore] = await Promise.all([
        extStorage.getItem("metadata") as Promise<IMetadataPiniaStorageSchema | undefined>,
        extStorage.getItem("config") as Promise<IConfigPiniaStorageSchema | undefined>,
      ]);
      const server = metadataStore?.backupServers?.[serverId];
      if (!server) return false;
      if (trigger === "interval" && (!server.enabled || !getBackupIntervalMs(server.backupInterval))) return false;
      if (
        trigger === "userDataRefresh" &&
        (!configStore?.backup?.autoUploadUserData?.enabled || configStore.backup.autoUploadUserData.serverId !== serverId)
      ) {
        return false;
      }

      const normalizedFields = normalizeBackupFields(server.backupFields, server.backupFieldsVersion, BackupFields);
      if (normalizedFields.changed) {
        await patchBackupServer(serverId, (current) => {
          current.backupFields = normalizedFields.fields as typeof current.backupFields;
          current.backupFieldsVersion = normalizedFields.version;
        });
      }

      const startedAt = Date.now();
      await patchBackupServer(serverId, (current) => {
        current.lastBackupAttemptAt = startedAt;
        current.lastBackupTrigger = trigger;
      });

      try {
        const backupFields =
          trigger === "userDataRefresh" ? [...BackupFields] : (normalizedFields.fields as typeof server.backupFields);
        const exported = await sendMessage("exportBackupData", {
          backupServerId: serverId,
          backupFields,
          trigger,
        });
        if (!exported.ok || !exported.verifiedRemote || !exported.path) {
          throw new Error("Backup upload was not verified in the remote listing.");
        }

        let cleanup: IBackupCleanupSummary | undefined;
        const retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
        if (trigger !== "manual" && retentionPolicy.enabled) {
          const cleanupStartedAt = Date.now();
          try {
            const preview = await sendMessage("previewBackupCleanup", {
              backupServerId: serverId,
              protectedPaths: [exported.path],
            });
            const result = await prepareAndRunCleanup(
              {
                backupServerId: serverId,
                previewToken: preview.token,
                paths: preview.candidatePaths,
                protectedPaths: [exported.path],
              },
              "automatic",
            );
            cleanup = cleanupSummary(result, cleanupStartedAt);
          } catch (cleanupError) {
            // Cleanup uncertainty never changes a verified upload into a failure and
            // never falls back to deleting without a freshly verified preview.
            cleanup = {
              runId: "",
              status: "failed",
              startedAt: cleanupStartedAt,
              finishedAt: Date.now(),
              requestedCount: 0,
              deletedCount: 0,
              missingCount: 0,
              skippedCount: 0,
              failedCount: 0,
              releasedBytes: 0,
              error: sanitizeDownloadErrorMessage(cleanupError),
            };
          }
        }
        await recordBackupSuccess(serverId, trigger, startedAt, Date.now(), retryIndex, backupFields, exported, cleanup);
        sendMessage("logger", { msg: `Backup completed for [${serverId}] (${trigger}).` }).catch();
        return true;
      } catch (error) {
        const backupFields =
          trigger === "userDataRefresh" ? [...BackupFields] : (normalizedFields.fields as typeof server.backupFields);
        await recordBackupFailure(serverId, trigger, error, retryIndex, startedAt, backupFields);
        return false;
      }
    });
  }

  function autoBackup() {
    return async () => {
      const metadataStore = (await extStorage.getItem("metadata")) as IMetadataPiniaStorageSchema | undefined;
      if (!metadataStore?.backupServers) return;
      const now = Date.now();

      for (const [serverId, server] of Object.entries(metadataStore.backupServers)) {
        if (!server.enabled || !getBackupIntervalMs(server.backupInterval)) continue;
        if (server.backupRetryAt) continue;
        const dueAt = getNextIntervalBackupAt(
          {
            intervalHours: server.backupInterval,
            lastBackupAt: server.lastBackupAt,
            nextBackupAt: server.nextBackupAt,
          },
          now,
        );
        if (!dueAt) continue;
        if (server.nextBackupAt !== dueAt) {
          await patchBackupServer(serverId, (current) => {
            current.nextBackupAt = dueAt;
          });
        }
        if (dueAt <= now) await runBackupWithRetry(serverId, "interval", 0);
      }
    };
  }

  async function restorePendingBackupCleanups(): Promise<void> {
    const metadataStore = (await extStorage.getItem("metadata")) as IMetadataPiniaStorageSchema | undefined;
    for (const [serverId, server] of Object.entries(metadataStore?.backupServers ?? {})) {
      if (!server.pendingCleanup?.id) continue;
      const taskId = backupCleanupTaskId(serverId);
      if (await deps.getTask(taskId)) continue;
      await deps.scheduleTask({
        id: taskId,
        runAt: Date.now(),
        payload: { type: "backupCleanup", serverId, runId: server.pendingCleanup.id },
      });
    }
  }

  async function resumeBackupCleanupTask(serverId: string, runId: string): Promise<void> {
    await serializeBackupServerOperation(serverId, async () => {
      await setupOffscreenDocument();
      const result = await sendMessage("resumeBackupCleanup", { backupServerId: serverId, runId });
      if (result.status !== "completed" && result.status !== "nothingToDo") {
        const retryDelay = await getCleanupRetryDelay(serverId);
        await deps.scheduleTask({
          id: backupCleanupTaskId(serverId),
          runAt: Date.now() + retryDelay,
          payload: { type: "backupCleanup", serverId, runId },
        });
      }
    });
  }

  async function cancelBackupRetry(serverId: string): Promise<boolean> {
    const cancelled = await deps.cancelTask(backupRetryTaskId(serverId));
    await patchBackupServer(serverId, (server) => {
      delete server.backupRetryAt;
      delete server.backupRetryCount;
    });
    return cancelled;
  }

  return {
    autoBackup,
    prepareAndRunCleanup,
    runBackupWithRetry,
    restorePendingBackupCleanups,
    resumeBackupCleanupTask,
    cancelBackupRetry,
  };
}
