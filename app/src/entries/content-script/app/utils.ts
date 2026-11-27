import { computed, shallowRef, ref, toValue } from "vue";
import { uniq } from "es-toolkit";
import { socialPageParserMatchesMap, type TSupportSocialSite } from "@ptd/social";
import type { ContentParseResult } from "@/shared/contentBridge.ts";
import { getSite as createSiteInstance } from "@ptd/site";
import type BittorrentSite from "@ptd/site/schemas/AbstractBittorrentSite.ts";

import { sendMessage } from "@/messages.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";

import SocialSitePage from "./pages/SocialSitePage.vue";
import SiteListPage from "./pages/SiteListPage.vue";
import SiteDetailPage from "./pages/SiteDetailPage.vue";
import { useConfigStore } from "@/options/stores/config.ts";

export const siteInstance = shallowRef<BittorrentSite>();

type TPageType = "unknown" | "social" | "list" | "detail";

export interface IPtdData {
  siteId?: string;
  socialSite?: TSupportSocialSite;
  [key: string]: any;
}

export const pageType = ref<TPageType>("unknown");

export async function updatePageType(ptdData: IPtdData = {}) {
  const metadataStore = useMetadataStore();

  // Resolve first, then publish once. Resetting this ref before an await
  // unmounts App's keyed toolbar page while its click handler is parsing.
  let nextPageType: TPageType = "unknown";
  let nextSiteInstance: BittorrentSite | undefined;
  const url = location.href;

  if (ptdData.socialSite) {
    nextPageType = "social";
  } else if (ptdData.siteId) {
    const siteConfig = await metadataStore.getSiteUserConfig(ptdData.siteId);
    nextSiteInstance = await createSiteInstance(ptdData.siteId, siteConfig);

    if (nextSiteInstance) {
      const metadata = nextSiteInstance.metadata;

      // 首先判断是否为 list 页面
      let listUrlPatterns = [];
      if (metadata.list && metadata.list.length > 0) {
        listUrlPatterns = metadata.list.flatMap((item) => item.urlPattern ?? []).filter(Boolean);
      } else {
        listUrlPatterns = uniq([
          ...(metadata.search?.requestConfig?.url ? [metadata.search.requestConfig.url] : []),
          ...(Object.values(metadata.searchEntry ?? {}).map((entry) => entry.requestConfig?.url) ?? []),
        ]).filter(Boolean);
      }

      const excludeListUrlPatterns =
        metadata.list?.flatMap((item) => item.excludeUrlPattern ?? []).filter(Boolean) ?? [];

      if (
        listUrlPatterns.some((pattern) => new RegExp(pattern!, "i").test(url)) &&
        !excludeListUrlPatterns.some((pattern) => new RegExp(pattern!, "i").test(url))
      ) {
        nextPageType = "list";
      } else {
        // 如果不是 list 页面，再判断是否为 detail 页面
        let detailUrlPatterns = metadata.detail?.urlPattern ?? [];

        if (detailUrlPatterns.some((pattern) => new RegExp(pattern, "i").test(url))) {
          nextPageType = "detail";
        }
      }
    }
  }
  siteInstance.value = nextSiteInstance;
  pageType.value = nextPageType;
}

/** One parser entry for the visible toolbar and the extension's MCP tab bridge. */
export async function parseCurrentContent(ptdData: IPtdData): Promise<ContentParseResult> {
  await updatePageType(ptdData);
  const result: ContentParseResult = { pageType: pageType.value, siteId: ptdData.siteId, socialSite: ptdData.socialSite, torrents: [], movies: [] };
  if (pageType.value === "detail") {
    const torrent = await siteInstance.value?.transformDetailPage(document.cloneNode(true) as Document);
    if (torrent?.link) { result.torrents = [torrent]; result.keywords = torrent.title; }
  } else if (pageType.value === "list") {
    const parsed = await siteInstance.value?.transformListPage(document.cloneNode(true) as Document);
    result.torrents = parsed?.torrents ?? []; result.keywords = parsed?.keywords;
  } else if (pageType.value === "social" && ptdData.socialSite) {
    for (const [pattern, parser] of socialPageParserMatchesMap[ptdData.socialSite]) {
      if (!new RegExp(pattern, "i").test(location.href)) continue;
      const parsed = await parser(document.cloneNode(true) as Document);
      if (parsed) result.movies = Array.isArray(parsed) ? parsed : [parsed];
      break;
    }
  }
  return result;
}

export function wrapperConfirmFn(fn: () => any, message = "确定要执行此操作吗？") {
  const configStore = useConfigStore();
  const confirmStatus = configStore.contentScript.doubleConfirmAction ? confirm(message) : true;

  if (confirmStatus) {
    fn();
  }
}

export function doKeywordSearch(keywords: string, plan = "default") {
  if (!keywords) {
    keywords = prompt("未解析到搜索关键词，请输入：", "")!;
  }

  if (keywords) {
    sendMessage("executePtpCommand", {
      command: "browser.search",
      input: { keyword: toValue(keywords), plan },
      source: "ui",
    }).catch();
  } else {
    const runtimeStore = useRuntimeStore();
    runtimeStore.showSnakebar("搜索关键词不能为空", { color: "error" });
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof text !== "string" || text.length === 0) {
    return false;
  }

  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    // ignore and fallback
  }

  if (typeof document === "undefined") {
    return false;
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const successful = document.execCommand("copy");
    document.body.removeChild(textarea);
    return successful;
  } catch (err) {
    return false;
  }
}

/**
 * 使用 动态组件 的方式来为 content-script 实现一个简单的路由系统
 *
 * refs: https://cn.vuejs.org/guide/scaling-up/routing.html#simple-routing-from-scratch
 */
const routes: Record<TPageType, any> = {
  unknown: "div",
  social: SocialSitePage,
  list: SiteListPage,
  detail: SiteDetailPage,
};

export const currentView = computed(() => {
  return routes[pageType.value ?? "unknown"];
});
