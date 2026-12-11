import { sanitizeAiContext, type IAiAssistRequest } from "@/shared/aiAssistant.ts";
import type { IMcpPageContextRegistration, IMcpPageContextRequest, TMcpPageName } from "@/shared/mcpBridge.ts";
import { pageContextKey, sanitizeMcpPageState, type IMcpPageState } from "@/shared/mcpPageState.ts";

export const PAGE_CONTEXT_FIELDS = ["searchKey", "torrentTitles", "torrentResults", "siteSummary", "failures"] as const;
export type TPageContext = NonNullable<IAiAssistRequest["context"]>;
export type TPageName = TMcpPageName;

export const PAGE_NAMES = [
  "search",
  "my-data",
  "snapshot",
  "download-history",
  "collection",
  "reseed",
  "downloaders",
  "settings-downloader",
  "settings-base",
  "settings-site",
  "settings-download-paths",
  "settings-search-solution",
  "settings-backup",
  "about",
  "timeline",
  "statistic",
  "link-push",
] as const;

// Only standalone pages belong here: link-push requires a local link payload
// and closes its tab when opened without one. Use browser.push_link instead.
export const ROUTE_CATALOG = [
  { id: "my-data", path: "/my-data", title: "我的数据" },
  { id: "downloaders", path: "/my-client", title: "我的下载器" },
  { id: "search", path: "/search-entity", title: "搜索结果" },
  { id: "snapshot", path: "/search-result-snapshot", title: "搜索快照" },
  { id: "download-history", path: "/download-history", title: "下载历史" },
  { id: "collection", path: "/my-collection", title: "收藏列表" },
  { id: "reseed", path: "/keep-upload-task", title: "辅种任务" },
  { id: "settings-downloader", path: "/set-downloader", title: "下载服务器" },
  { id: "settings-base", path: "/set-base", title: "常规设置" },
  { id: "settings-site", path: "/set-site", title: "站点设置" },
  { id: "settings-download-paths", path: "/set-download-paths", title: "下载目录" },
  { id: "settings-search-solution", path: "/set-search-solution", title: "搜索方案" },
  { id: "settings-backup", path: "/set-backup", title: "备份与恢复" },
  { id: "about", path: "/technology-stack", title: "关于" },
  { id: "timeline", path: "/user-data-timeline", title: "数据时间线" },
  { id: "statistic", path: "/user-data-statistic", title: "数据统计" },
] as const;

export interface StoredPageContext {
  page: TPageName;
  instanceId: string;
  context?: TPageContext;
  state?: IMcpPageState;
  updatedAt: number;
}

const PAGE_CONTEXT_TTL_MS = 30 * 60_000;
const MAX_PAGE_CONTEXTS = 32;

export function parsePageContextInput(input: unknown): IMcpPageContextRequest {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const page = (PAGE_NAMES as readonly string[]).includes(String(value.page)) ? (value.page as TPageName) : undefined;
  const instanceId =
    typeof value.instanceId === "string" && value.instanceId.trim() ? value.instanceId.trim().slice(0, 160) : undefined;
  const include = Array.isArray(value.include)
    ? value.include.filter(
        (item): item is (typeof PAGE_CONTEXT_FIELDS)[number] =>
          typeof item === "string" && (PAGE_CONTEXT_FIELDS as readonly string[]).includes(item),
      )
    : undefined;
  const parsedMaxItems = Number(value.maxItems);
  const maxItems = Number.isFinite(parsedMaxItems) ? Math.min(50, Math.max(1, Math.round(parsedMaxItems))) : 30;
  return { page, instanceId, include: include?.length ? [...new Set(include)] : undefined, maxItems };
}

export function limitPageContext(
  context: TPageContext | undefined,
  request: IMcpPageContextRequest,
): TPageContext | undefined {
  if (!context) return undefined;
  const include = new Set(request.include ?? PAGE_CONTEXT_FIELDS);
  const maxItems = request.maxItems ?? 30;
  const bounded = sanitizeAiContext(context);
  if (!bounded) return undefined;
  const result: TPageContext = {
    ...(bounded.page ? { page: bounded.page } : {}),
    ...(bounded.pageInstanceId ? { pageInstanceId: bounded.pageInstanceId } : {}),
    ...(bounded.selection ? { selection: bounded.selection } : {}),
  };
  if (include.has("searchKey") && bounded.searchKey) result.searchKey = bounded.searchKey;
  if (include.has("torrentTitles") && bounded.torrentTitles) {
    result.torrentTitles = bounded.torrentTitles.slice(0, maxItems);
  }
  if (include.has("torrentResults") && bounded.torrentResults) {
    result.torrentResults = bounded.torrentResults.slice(0, maxItems);
  }
  if (include.has("siteSummary") && bounded.siteSummary) {
    result.siteSummary = bounded.siteSummary.slice(0, maxItems);
  }
  if (include.has("failures") && bounded.failures) result.failures = bounded.failures.slice(0, maxItems);
  return Object.keys(result).length ? result : undefined;
}

export function createPageContextStore() {
  const pageContexts = new Map<string, StoredPageContext>();

  function prunePageContexts(now = Date.now()): void {
    for (const [key, item] of pageContexts) {
      if (item.updatedAt + PAGE_CONTEXT_TTL_MS <= now) pageContexts.delete(key);
    }
    if (pageContexts.size <= MAX_PAGE_CONTEXTS) return;
    const oldest = [...pageContexts.entries()].sort((left, right) => left[1].updatedAt - right[1].updatedAt);
    for (const [key] of oldest.slice(0, pageContexts.size - MAX_PAGE_CONTEXTS)) {
      pageContexts.delete(key);
    }
  }

  function get(page: TPageName, instanceId?: string): StoredPageContext | undefined {
    prunePageContexts();
    if (instanceId) return pageContexts.get(pageContextKey(page, instanceId));
    return [...pageContexts.values()]
      .filter((item) => item.page === page)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }

  function set(registration: IMcpPageContextRegistration): void {
    prunePageContexts();
    const instanceId =
      typeof registration.instanceId === "string" && registration.instanceId.trim()
        ? registration.instanceId.trim().slice(0, 160)
        : "legacy";
    const key = pageContextKey(registration.page, instanceId);
    if (registration.context || registration.state) {
      // A page can publish its table snapshot and AI summary independently.
      // Preserve the other channel, but replace snapshots to clear closed forms.
      const previous = pageContexts.get(key);
      const context = registration.context !== undefined ? sanitizeAiContext(registration.context) : previous?.context;
      const state = registration.state !== undefined ? sanitizeMcpPageState(registration.state) : previous?.state;
      if (context || state) {
        pageContexts.set(key, { page: registration.page, instanceId, context, state, updatedAt: Date.now() });
        prunePageContexts();
      } else {
        pageContexts.delete(key);
      }
    } else {
      pageContexts.delete(key);
    }
  }

  return { get, set };
}
