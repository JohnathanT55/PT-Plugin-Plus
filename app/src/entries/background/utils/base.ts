import { stringify } from "urlencode";
import { onMessage, sendMessage } from "@/messages.ts";
import { extStorage } from "@/storage.ts";
import { patchExtStorage, serializedSetExtStorage } from "./storageQueue.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
import { chooseOptionsPageTabToFocus, chooseReusableOptionsPageTab } from "@/shared/optionsPageNavigation.ts";
import { MCP_USER_DATA_REFRESH_PROGRESS_KEY } from "@/shared/mcpUserDataRefreshProgress.ts";
import { PAGE_CAPTURE_MESSAGE } from "@/shared/pageCapture.ts";

let captureQueue = Promise.resolve();

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      error ? reject(error) : resolve();
    };
    const onUpdated = (updatedTabId: number, changeInfo: { status?: string }) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish();
    };
    const timer = setTimeout(() => finish(new Error("页面导航等待超时")), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((tab) => tab.status === "complete" && finish())
      .catch((error) => finish(error));
  });
}

async function captureNavigationDocument(url: string, timeoutMs = 30_000) {
  const parsedUrl = new URL(url);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error("只允许捕获 HTTP(S) 页面");

  const tab = await chrome.tabs.create({ url: parsedUrl.href, active: false });
  if (typeof tab.id !== "number") throw new Error("无法创建页面导航标签");

  try {
    await waitForTabComplete(tab.id, Math.min(Math.max(timeoutMs, 5_000), 60_000));

    // document_idle content script normally exists before tab completion. A
    // short retry handles the narrow startup race without repeating navigation.
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await chrome.tabs.sendMessage(tab.id, { type: PAGE_CAPTURE_MESSAGE });
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
  }
}

export async function openOptionsPage(
  url?: string | { path: string; query?: Record<string, any>; reuseExisting?: boolean },
) {
  const reuseExisting = typeof url === "object" && url?.reuseExisting === true;
  if (url && typeof url !== "string") {
    url = url.path + (url.query ? "?" + stringify(url.query) : "");
  }
  const optionsPage = chrome.runtime.getURL("src/entries/options/index.html");
  const targetUrl = url === undefined ? undefined : optionsPage + "#" + url;
  if (targetUrl === undefined || reuseExisting) {
    try {
      const optionsContexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.TAB],
      });
      const optionsPath = new URL(optionsPage);
      const optionsTabIds = new Set(optionsContexts.flatMap((context) => {
        if (typeof context.tabId !== "number" || !context.documentUrl) return [];
        try {
          const documentUrl = new URL(context.documentUrl);
          return documentUrl.origin === optionsPath.origin && documentUrl.pathname === optionsPath.pathname
            ? [context.tabId]
            : [];
        } catch {
          return [];
        }
      }));
      const allTabs = (await chrome.tabs.query({})).filter((tab) => typeof tab.id === "number" && optionsTabIds.has(tab.id));
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const target = targetUrl
        ? chooseReusableOptionsPageTab(allTabs, activeTab?.id)
        : chooseOptionsPageTabToFocus(allTabs, activeTab);
      if (target?.id !== undefined) {
        await chrome.tabs.update(target.id, targetUrl ? { url: targetUrl, active: true } : { active: true });
        if (target.windowId !== undefined && target.windowId !== activeTab?.windowId) {
          // A window focus failure must not open another tab after activation succeeded.
          await chrome.windows.update(target.windowId, { focused: true }).catch(() => undefined);
        }
        return;
      }
    } catch {
      // The tab may have closed, or this browser may not support context discovery.
    }
  }
  if (targetUrl === undefined) return chrome.runtime.openOptionsPage();
  await chrome.tabs.create({ url: targetUrl });
}

onMessage("openOptionsPage", async ({ data: url }) => {
  await openOptionsPage(url);
});

onMessage("openSiteTabs", async ({ data: urls }) => {
  const uniqueUrls = [...new Set(urls)].filter((url) => {
    try {
      return ["http:", "https:"].includes(new URL(url).protocol);
    } catch {
      return false;
    }
  });
  const opened = await Promise.allSettled(uniqueUrls.map((url) => chrome.tabs.create({ url, active: false })));
  return opened.filter((result) => result.status === "fulfilled").length;
});

onMessage("captureNavigationDocument", async ({ data: { url, timeoutMs } }) => {
  // Some trackers accept normal browser navigation but intentionally reject
  // XHR/fetch. Serialize these exceptional navigations so one user search does
  // not create concurrent page loads.
  const task = captureQueue.then(() => captureNavigationDocument(url, timeoutMs));
  captureQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return await task;
});

onMessage("downloadFile", async ({ data: downloadOptions }) => {
  return await chrome.downloads.download(downloadOptions);
});

onMessage("getExtStorage", async ({ data: key }) => {
  return (await extStorage.getItem(key)) as never;
});

onMessage("setExtStorage", async ({ data: { key, value } }) => {
  await serializedSetExtStorage(key, value);
});

onMessage("patchExtStorage", async ({ data: { key, ops } }) => {
  return (await patchExtStorage(key, ops)) as never;
});

onMessage("setMcpUserDataRefreshProgress", async ({ data }) => {
  const session = chrome.storage.session;
  if (!session) return;
  if (data) await session.set({ [MCP_USER_DATA_REFRESH_PROGRESS_KEY]: data });
  else await session.remove(MCP_USER_DATA_REFRESH_PROGRESS_KEY);
});

// All writers (settings, restore, migration) use storage; do not rely on one
// settings component to stop an authenticated session after disabling it.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.config) return;
  const oldValue = changes.config.oldValue as IConfigPiniaStorageSchema | undefined;
  const newValue = changes.config.newValue as IConfigPiniaStorageSchema | undefined;
  if (JSON.stringify(oldValue?.mcp) === JSON.stringify(newValue?.mcp)) return;
  void sendMessage("syncMcpBridgeConfig", undefined).catch(() => undefined);
});
