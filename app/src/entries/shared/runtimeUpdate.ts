/**
 * Keeps long-running extension contexts on the build that is installed on disk.
 *
 * When the files of an unpacked or manually updated extension are replaced,
 * newly opened pages load the new code while the service worker and offscreen
 * document keep running the old build until the whole extension is reloaded.
 * Every context compares the build it runs with build-info.json and asks for
 * one extension reload when they differ.
 */

export const RUNTIME_BUILD_INFO_FILE = "build-info.json";
export const RUNTIME_RELOAD_RECORD_KEY = "ptppRuntimeReload";
export const RUNTIME_BUILD_CHECK_ALARM = "ptpp-runtime-build-check";
export const RUNTIME_BUILD_CHECK_INTERVAL_MINUTES = 5;
/** A reload for the same target is attempted once within this window. */
export const RUNTIME_RELOAD_RETRY_MS = 10 * 60_000;
/** Pages are reopened only right after the reload that recorded them. */
export const RUNTIME_REOPEN_WINDOW_MS = 2 * 60_000;
const MAX_REOPEN_PAGES = 5;

export interface IRuntimeReloadRecord {
  targetBuildId: string;
  requestedAt: number;
  reopenUrls: string[];
}

export function parseBuildInfo(value: unknown): string | undefined {
  const buildId = (value as { buildId?: unknown } | undefined)?.buildId;
  return typeof buildId === "string" && buildId.length > 0 && buildId.length <= 200 ? buildId : undefined;
}

export function parseReloadRecord(value: unknown): IRuntimeReloadRecord | undefined {
  const record = value as Partial<IRuntimeReloadRecord> | undefined;
  if (!record || typeof record.targetBuildId !== "string" || typeof record.requestedAt !== "number") return undefined;
  const reopenUrls = Array.isArray(record.reopenUrls) ? record.reopenUrls.filter((url): url is string => typeof url === "string") : [];
  return { targetBuildId: record.targetBuildId, requestedAt: record.requestedAt, reopenUrls };
}

/**
 * Reload only when the installed build is known and differs from the running
 * one. A failed reload for the same target is not retried in a tight loop.
 */
export function shouldReloadForInstalledBuild(
  runningBuildId: string | undefined,
  installedBuildId: string | undefined,
  lastRecord: IRuntimeReloadRecord | undefined,
  now: number,
): boolean {
  if (!runningBuildId || !installedBuildId || runningBuildId === installedBuildId) return false;
  if (lastRecord?.targetBuildId === installedBuildId && now - lastRecord.requestedAt < RUNTIME_RELOAD_RETRY_MS) return false;
  return true;
}

/** Options pages are the only extension pages worth reopening after a reload. */
export function selectReopenUrls(documentUrls: Array<string | undefined>, optionsPageUrl: string): string[] {
  let optionsPath: URL;
  try {
    optionsPath = new URL(optionsPageUrl);
  } catch {
    return [];
  }
  const urls: string[] = [];
  for (const documentUrl of documentUrls) {
    if (!documentUrl) continue;
    try {
      const parsed = new URL(documentUrl);
      // Extension URLs have an opaque origin; compare scheme and host explicitly.
      if (parsed.protocol !== optionsPath.protocol || parsed.host !== optionsPath.host || parsed.pathname !== optionsPath.pathname) continue;
    } catch {
      continue;
    }
    if (!urls.includes(documentUrl)) urls.push(documentUrl);
    if (urls.length >= MAX_REOPEN_PAGES) break;
  }
  return urls;
}

export async function readInstalledBuildId(): Promise<string | undefined> {
  try {
    const response = await fetch(chrome.runtime.getURL(RUNTIME_BUILD_INFO_FILE), { cache: "no-store" });
    if (!response.ok) return undefined;
    return parseBuildInfo(await response.json());
  } catch {
    return undefined;
  }
}

export async function readReloadRecord(): Promise<IRuntimeReloadRecord | undefined> {
  try {
    const stored = await chrome.storage.local.get(RUNTIME_RELOAD_RECORD_KEY);
    return parseReloadRecord(stored[RUNTIME_RELOAD_RECORD_KEY]);
  } catch {
    return undefined;
  }
}

function optionsPageUrl(): string {
  return chrome.runtime.getURL("src/entries/options/index.html");
}

async function openOptionsDocumentUrls(): Promise<string[]> {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
    return selectReopenUrls(contexts.map((context) => context.documentUrl), optionsPageUrl());
  } catch {
    return [];
  }
}

/**
 * Reload the whole extension so every context runs the installed build.
 * Returns false when the reload was skipped by the retry guard.
 */
export async function reloadForInstalledBuild(runningBuildId: string | undefined, installedBuildId?: string): Promise<boolean> {
  const installed = installedBuildId ?? (await readInstalledBuildId());
  if (!shouldReloadForInstalledBuild(runningBuildId, installed, await readReloadRecord(), Date.now())) return false;
  const record: IRuntimeReloadRecord = {
    targetBuildId: installed!,
    requestedAt: Date.now(),
    reopenUrls: await openOptionsDocumentUrls(),
  };
  await chrome.storage.local.set({ [RUNTIME_RELOAD_RECORD_KEY]: record });
  chrome.runtime.reload();
  return true;
}

/** Share disk I/O and reloads, never the verdict for a different running build. */
export function createRuntimeBuildChecker(
  workerBuildId: string,
  read = readInstalledBuildId,
  reload = reloadForInstalledBuild,
) {
  let reading: Promise<string | undefined> | undefined;
  let reloading: Promise<boolean> | undefined;
  return async (runningBuildId = workerBuildId) => {
    reading ??= read().finally(() => { reading = undefined; });
    const installedBuildId = await reading;
    if (!installedBuildId || installedBuildId === runningBuildId) {
      return { installedBuildId, reloading: false };
    }
    reloading ??= reload(runningBuildId, installedBuildId)
      .catch(() => false)
      .finally(() => { reloading = undefined; });
    return { installedBuildId, reloading: await reloading };
  };
}

/** Called by the new service worker after a reload this module requested. */
export async function reopenPagesAfterRuntimeReload(): Promise<void> {
  const record = await readReloadRecord();
  if (!record?.reopenUrls.length || Date.now() - record.requestedAt > RUNTIME_REOPEN_WINDOW_MS) return;
  // Keep the target and time for the retry guard, but reopen pages only once.
  await chrome.storage.local.set({ [RUNTIME_RELOAD_RECORD_KEY]: { ...record, reopenUrls: [] } });
  const stillOpen = new Set(await openOptionsDocumentUrls());
  const missing = record.reopenUrls.filter((url) => !stillOpen.has(url));
  for (const [index, url] of missing.entries()) {
    await chrome.tabs.create({ url, active: index === missing.length - 1 }).catch(() => undefined);
  }
}
