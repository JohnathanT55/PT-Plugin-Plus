import type { IKeepUploadTask, IKeepUploadTaskDownloadOptions } from "./types/storages/keepUploadTask.ts";
import { resolveSiteDownloadTarget } from "./downloadTarget.ts";

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}

/** Private revision: bind confirmations to the exact stored task, never its raw fields. */
export async function getReseedTaskRevision(task: IKeepUploadTask): Promise<string> {
  return digestRevision(canonical(task));
}

export async function digestRevision(fingerprint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fingerprint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type ReseedTaskRevisions = Array<{ taskId: string; revision: string }>;

export async function getReseedTaskRevisions(tasks: readonly IKeepUploadTask[]): Promise<ReseedTaskRevisions> {
  const revisions = await Promise.all(tasks.map(async (task) => ({ taskId: task.id, revision: await getReseedTaskRevision(task) })));
  return revisions.sort((left, right) => left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0);
}

export function reseedBaseTarget(metadata: Parameters<typeof resolveSiteDownloadTarget>[0], task: IKeepUploadTask, itemIndex: number): IKeepUploadTaskDownloadOptions {
  const target = resolveSiteDownloadTarget(metadata, task.items[itemIndex].site);
  return target.requiresSelection || !target.downloaderId || !target.downloader ? task.downloadOptions : {
    ...task.downloadOptions,
    downloaderId: target.downloaderId,
    savePath: target.savePath || undefined,
    clientName: target.downloader.name,
    addTorrentOptions: { ...task.downloadOptions.addTorrentOptions, addAtPaused: !target.autoStart, label: target.label || undefined },
  };
}

export async function getReseedTargetRevision(target: IKeepUploadTaskDownloadOptions): Promise<string> {
  return digestRevision(canonical(target));
}
