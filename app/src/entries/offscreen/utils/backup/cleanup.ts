import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import type { IBackupCleanupJournal, IBackupCleanupSummary } from "@/shared/types.ts";
import {
  createBackupCleanupPreview,
  executeBackupCleanupItems,
  sameRemoteFile,
  type IBackupCleanupPreview,
  type IBackupCleanupRequest,
  type IBackupCleanupResult,
  type IClassifiedBackupFile,
  type IRemoteBackupFile,
} from "@foundation/backup/retention";

import { activeRestorePaths, getBackupServerInstance, getNormalizedBackupServer, patchBackupServer } from "./serverState.ts";

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return [...new Set(left)].sort().join("\u001f") === [...new Set(right)].sort().join("\u001f");
}

function upsertCleanupResult(journal: IBackupCleanupJournal, result: IBackupCleanupJournal["results"][number]) {
  const index = journal.results.findIndex((item) => item.path === result.path);
  if (index >= 0) journal.results[index] = result;
  else journal.results.push(result);
}

function cleanupResultFromJournal(journal: IBackupCleanupJournal, error?: string): IBackupCleanupResult {
  const pendingWithError = journal.items.filter((item) => item.status === "pending" && item.error);
  const deleted = journal.results.filter((item) => item.status === "deleted");
  const missing = journal.results.filter((item) => item.status === "missing");
  const skipped = journal.results.filter((item) => item.status === "skipped");
  const failed = journal.results.filter((item) => item.status === "failed");
  const pending = journal.items.filter((item) => item.status === "pending");
  return {
    runId: journal.id,
    status:
      pending.length === 0 ? "completed" : deleted.length || missing.length || skipped.length ? "partial" : "failed",
    requestedCount: journal.items.length,
    deletedCount: deleted.length,
    missingCount: missing.length,
    skippedCount: skipped.length,
    failedCount: Math.max(failed.length, pendingWithError.length),
    releasedBytes: journal.items
      .filter((item) => journal.results.some((result) => result.path === item.path && result.status === "deleted"))
      .reduce((total, item) => total + (typeof item.size === "number" ? item.size : 0), 0),
    results: [...journal.results],
    ...(error ? { error } : {}),
  };
}

async function persistCleanupJournal(backupServerId: string, journal: IBackupCleanupJournal): Promise<void> {
  journal.updatedAt = Date.now();
  await patchBackupServer(backupServerId, (server) => {
    if (server.pendingCleanup?.id !== journal.id) throw new Error("Cleanup journal changed during execution.");
    server.pendingCleanup = structuredClone(journal);
  });
}

function toCleanupSummary(journal: IBackupCleanupJournal, result: IBackupCleanupResult): IBackupCleanupSummary {
  return {
    runId: result.runId,
    status: result.status,
    startedAt: journal.createdAt,
    finishedAt: Date.now(),
    requestedCount: result.requestedCount,
    deletedCount: result.deletedCount,
    missingCount: result.missingCount,
    skippedCount: result.skippedCount,
    failedCount: result.failedCount,
    releasedBytes: result.releasedBytes,
    error: result.error,
  };
}

export async function buildBackupCleanupPreview(
  backupServerId: string,
  options: { includeLegacyOnce?: boolean; protectedPaths?: string[]; forcePolicy?: boolean } = {},
): Promise<IBackupCleanupPreview> {
  const { server } = await getNormalizedBackupServer(backupServerId);
  const backupServerInstance = await getBackupServerInstance(backupServerId);
  const files = (await backupServerInstance.list()) as IRemoteBackupFile[];
  return createBackupCleanupPreview({
    files,
    namespaceId: server.backupNamespaceId!,
    verificationKey: server.backupVerificationKey!,
    policy: server.retentionPolicy,
    protectedPaths: [...new Set([...(options.protectedPaths ?? []), ...activeRestorePaths(server)])],
    includeLegacyOnce: options.includeLegacyOnce,
    forcePolicy: options.forcePolicy,
  });
}

export async function getBackupHistory(backupServerId: string): Promise<IClassifiedBackupFile[]> {
  return (await buildBackupCleanupPreview(backupServerId)).files;
}

export async function prepareBackupCleanup(
  request: IBackupCleanupRequest,
  mode: "automatic" | "manual",
): Promise<string> {
  const protectedPaths = [...new Set(request.protectedPaths ?? [])];
  const { server } = await getNormalizedBackupServer(request.backupServerId);
  if (mode === "automatic" && !server.retentionPolicy?.enabled) {
    throw new Error("Automatic cleanup is disabled for this backup server.");
  }
  if (mode === "automatic" && request.includeLegacyOnce) {
    throw new Error("Legacy backups can only be included in an explicit manual cleanup.");
  }
  if (server.pendingCleanup) {
    const pendingPaths = server.pendingCleanup.items.map((item) => item.path);
    if (
      server.pendingCleanup.previewToken === request.previewToken &&
      server.pendingCleanup.includeLegacyOnce === (request.includeLegacyOnce === true) &&
      sameStringSet(pendingPaths, request.paths) &&
      sameStringSet(server.pendingCleanup.protectedPaths, protectedPaths)
    ) {
      return server.pendingCleanup.id;
    }
    throw new Error("A cleanup run is already pending for this backup server.");
  }

  const preview = await buildBackupCleanupPreview(request.backupServerId, {
    includeLegacyOnce: request.includeLegacyOnce,
    protectedPaths,
    forcePolicy: mode === "manual",
  });
  if (preview.token !== request.previewToken) {
    throw new Error("The remote backup list or cleanup policy changed. Create a new preview before deleting.");
  }
  const candidateByPath = new Map(
    preview.files
      .filter((file) => file.disposition === "candidate" && (mode === "manual" || file.classification === "automatic"))
      .map((file) => [file.path, file]),
  );
  const selectedPaths = [...new Set(request.paths)];
  if (selectedPaths.some((path) => !candidateByPath.has(path))) {
    throw new Error("The cleanup request contains a file that is not a current candidate.");
  }
  if (selectedPaths.length === 0) return "";

  const now = Date.now();
  const journal: IBackupCleanupJournal = {
    id: crypto.randomUUID(),
    mode,
    status: "pending",
    createdAt: now,
    updatedAt: now,
    previewToken: preview.token,
    includeLegacyOnce: request.includeLegacyOnce === true,
    protectedPaths,
    items: selectedPaths.map((path) => ({
      ...candidateByPath.get(path)!,
      status: "pending",
      attempts: 0,
    })),
    results: [],
  };
  await patchBackupServer(request.backupServerId, (current) => {
    if (current.pendingCleanup) throw new Error("A cleanup run is already pending for this backup server.");
    current.pendingCleanup = journal;
  });
  return journal.id;
}

export async function resumeBackupCleanup(backupServerId: string, runId: string): Promise<IBackupCleanupResult> {
  const { server } = await getNormalizedBackupServer(backupServerId);
  if (!server.pendingCleanup || server.pendingCleanup.id !== runId) {
    if (server.lastCleanup?.runId === runId) {
      return {
        runId,
        status: server.lastCleanup.status,
        requestedCount: server.lastCleanup.requestedCount,
        deletedCount: server.lastCleanup.deletedCount,
        missingCount: server.lastCleanup.missingCount,
        skippedCount: server.lastCleanup.skippedCount,
        failedCount: server.lastCleanup.failedCount,
        releasedBytes: server.lastCleanup.releasedBytes,
        results: [],
        error: server.lastCleanup.error,
      };
    }
    throw new Error("Cleanup journal is not available.");
  }

  const journal = structuredClone(server.pendingCleanup);
  journal.status = "running";
  await persistCleanupJournal(backupServerId, journal);
  const backupServerInstance = await getBackupServerInstance(backupServerId);
  let runError = "";
  await executeBackupCleanupItems({
    items: journal.items,
    list: async () => (await backupServerInstance.list()) as IRemoteBackupFile[],
    remove: async (path) => await backupServerInstance.deleteFile(path),
    validate: async (item, current, currentFiles) => {
      const currentServer = (await getNormalizedBackupServer(backupServerId)).server;
      if (journal.mode === "automatic" && !currentServer.retentionPolicy?.enabled) {
        return "Automatic cleanup was disabled after the preview.";
      }
      const preview = createBackupCleanupPreview({
        files: currentFiles,
        namespaceId: currentServer.backupNamespaceId!,
        verificationKey: currentServer.backupVerificationKey!,
        policy: currentServer.retentionPolicy,
        protectedPaths: [...new Set([...journal.protectedPaths, ...activeRestorePaths(currentServer)])],
        includeLegacyOnce: journal.includeLegacyOnce,
        forcePolicy: journal.mode === "manual",
      });
      return sameRemoteFile(item, current) && preview.candidatePaths.includes(item.path)
        ? true
        : "Remote metadata or retention eligibility changed after preview.";
    },
    sanitizeError: sanitizeDownloadErrorMessage,
    persist: async (_item, result) => {
      if (result.status === "failed") runError ||= result.error ?? "Cleanup failed.";
      upsertCleanupResult(journal, result);
      await persistCleanupJournal(backupServerId, journal);
    },
  });

  const result = cleanupResultFromJournal(journal, runError || undefined);
  journal.status = result.status === "completed" ? "running" : "partial";
  const summary = toCleanupSummary(journal, result);
  await patchBackupServer(backupServerId, (current) => {
    if (current.pendingCleanup?.id !== journal.id) throw new Error("Cleanup journal changed before completion.");
    current.lastCleanup = summary;
    if (result.status === "completed") delete current.pendingCleanup;
    else current.pendingCleanup = structuredClone(journal);
  });
  return result;
}
