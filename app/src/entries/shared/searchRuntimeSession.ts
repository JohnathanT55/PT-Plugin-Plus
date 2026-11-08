import type { ISearchData, ISearchPlanStatus, ISearchResultTorrent } from "@/shared/types.ts";

export const SEARCH_RUNTIME_SESSION_PREFIX = "ptpp:search-runtime:v1:";
export const SEARCH_RUNTIME_SESSION_TTL_MS = 30 * 60 * 1000;
export const SEARCH_RUNTIME_SESSION_MAX_BYTES = 7 * 1024 * 1024;

export interface ISearchRuntimeSessionStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ISearchRuntimeSessionStore {
  search: ISearchData;
}

interface ISearchRuntimeSessionRecord {
  version: 1;
  updatedAt: number;
  search: ISearchData;
}

export function searchRuntimeSessionKey(tabId: number): string {
  return `${SEARCH_RUNTIME_SESSION_PREFIX}${tabId}`;
}

function isValidSearchData(value: unknown): value is ISearchData {
  if (!value || typeof value !== "object") return false;
  const search = value as Partial<ISearchData>;
  return (
    typeof search.searchKey === "string" &&
    typeof search.searchPlanKey === "string" &&
    typeof search.startAt === "number" &&
    Number.isFinite(search.startAt) &&
    Array.isArray(search.searchResult) &&
    !!search.searchPlan &&
    typeof search.searchPlan === "object"
  );
}

function normalizeRestoredSearch(value: ISearchData, now: number): ISearchData {
  const searchPlan = Object.fromEntries(
    Object.entries(value.searchPlan).map(([key, rawPlan]) => {
      const plan = rawPlan as ISearchPlanStatus;
      // A page reload does not resume network requests. Make interrupted site
      // entries retryable instead of displaying a permanently-running state.
      // EResultParseStatus.waiting/working are numeric values 1 and 2. Keep this
      // low-level recovery helper free of site package runtime imports.
      const interrupted = plan.status === 1 || plan.status === 2;
      return [
        key,
        {
          ...plan,
          status: interrupted ? (0 as ISearchPlanStatus["status"]) : plan.status,
          statusMsg: interrupted ? "i18n.pageReloaded" : plan.statusMsg,
          endAt: interrupted ? now : plan.endAt,
        },
      ];
    }),
  );

  return {
    ...value,
    snapshot: undefined,
    isSearching: false,
    endAt: value.endAt ?? now,
    searchPlan,
    searchResult: value.searchResult as ISearchResultTorrent[],
  };
}

function toPlainSearchData(search: ISearchData): ISearchData {
  return JSON.parse(
    JSON.stringify({
      ...search,
      snapshot: undefined,
      isSearching: false,
    }),
  ) as ISearchData;
}

/**
 * Keeps only a short-lived, tab-scoped search view in Chrome's in-memory
 * storage.session area. It is not browser-disk storage or a PTPP backup.
 */
export async function persistSearchRuntimeSession(
  store: ISearchRuntimeSessionStore,
  storage: ISearchRuntimeSessionStorage,
  tabId: number,
  now = Date.now(),
): Promise<boolean> {
  const key = searchRuntimeSessionKey(tabId);
  const search = store.search;
  if (!search.startAt || search.snapshot || search.isSearching) {
    await storage.remove(key);
    return false;
  }

  let record: ISearchRuntimeSessionRecord;
  try {
    record = {
      version: 1,
      updatedAt: now,
      search: toPlainSearchData(search),
    };
  } catch {
    await storage.remove(key);
    return false;
  }
  const serialized = JSON.stringify(record);
  if (new TextEncoder().encode(serialized).byteLength > SEARCH_RUNTIME_SESSION_MAX_BYTES) {
    await storage.remove(key);
    return false;
  }
  await storage.set({ [key]: record });
  return true;
}

export async function restoreSearchRuntimeSession(
  store: ISearchRuntimeSessionStore,
  storage: ISearchRuntimeSessionStorage,
  tabId: number,
  options: { now?: number; allowRestore?: boolean } = {},
): Promise<boolean> {
  const key = searchRuntimeSessionKey(tabId);
  const now = options.now ?? Date.now();
  if (options.allowRestore === false || store.search.startAt > 0) return false;

  let saved: unknown;
  try {
    saved = (await storage.get(key))[key];
  } catch {
    return false;
  }
  if (!saved || typeof saved !== "object") return false;

  const record = saved as Partial<ISearchRuntimeSessionRecord>;
  if (
    record.version !== 1 ||
    typeof record.updatedAt !== "number" ||
    !Number.isFinite(record.updatedAt) ||
    record.updatedAt > now ||
    now - record.updatedAt >= SEARCH_RUNTIME_SESSION_TTL_MS ||
    !isValidSearchData(record.search) ||
    record.search.snapshot ||
    record.search.isSearching
  ) {
    await storage.remove(key).catch(() => undefined);
    return false;
  }

  const serialized = JSON.stringify(record);
  if (new TextEncoder().encode(serialized).byteLength > SEARCH_RUNTIME_SESSION_MAX_BYTES) {
    await storage.remove(key).catch(() => undefined);
    return false;
  }
  store.search = normalizeRestoredSearch(record.search, now);
  return true;
}

export function createChromeSearchRuntimeSessionStorage(): ISearchRuntimeSessionStorage | undefined {
  try {
    const area = globalThis.chrome?.storage?.session;
    if (!area) return undefined;
    return {
      get: (key) => area.get(key),
      set: (values) => area.set(values),
      remove: (key) => area.remove(key),
    };
  } catch {
    return undefined;
  }
}

export async function persistCurrentTabSearchRuntimeSession(store: ISearchRuntimeSessionStore): Promise<boolean> {
  const storage = createChromeSearchRuntimeSessionStorage();
  if (!storage || !globalThis.chrome?.tabs?.getCurrent) return false;
  try {
    const tab = await chrome.tabs.getCurrent();
    if (typeof tab?.id !== "number") return false;
    return await persistSearchRuntimeSession(store, storage, tab.id);
  } catch {
    return false;
  }
}

export async function clearCurrentTabSearchRuntimeSession(): Promise<void> {
  const storage = createChromeSearchRuntimeSessionStorage();
  if (!storage || !globalThis.chrome?.tabs?.getCurrent) return;
  try {
    const tab = await chrome.tabs.getCurrent();
    if (typeof tab?.id === "number") await storage.remove(searchRuntimeSessionKey(tab.id));
  } catch {
    // An unavailable cleanup API must not block a search operation.
  }
}
