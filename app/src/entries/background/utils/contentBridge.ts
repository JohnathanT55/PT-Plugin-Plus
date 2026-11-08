import { onMessage } from "@/messages.ts";
import { CONTENT_BRIDGE_MESSAGE, type ContentRequest } from "@/shared/contentBridge.ts";

function deadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("content_timeout")), timeoutMs);
    promise.then(resolve, reject).finally(() => clearTimeout(timeout));
  });
}

async function request(tabId: number, input: ContentRequest) {
  if (!Number.isInteger(tabId) || tabId < 0) return { status: "invalid", reason: "tab_id_required" };
  let tab: chrome.tabs.Tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch { return { status: "not_found", reason: "tab_closed" }; }
  if (!/^https?:\/\//i.test(tab.url ?? "")) return { status: "unsupported", reason: "not_a_web_page" };
  try {
    return await deadline(chrome.tabs.sendMessage(tabId, { type: CONTENT_BRIDGE_MESSAGE, input }, { frameId: 0 }), input.action === "parse" ? 30_000 : 15_000);
  } catch {
    return { status: "unavailable", reason: "content_script_unavailable_or_timed_out" };
  }
}

onMessage("requestContentPage", async ({ data }) => await request(data.tabId, data.input));
onMessage("listContentTabs", async () => {
  const tabs = (await chrome.tabs.query({})).filter((tab) => typeof tab.id === "number" && /^https?:\/\//i.test(tab.url ?? ""));
  const items: Record<string, unknown>[] = [];
  // Bounded concurrency; discovery never parses pages or requests a tracker.
  for (let offset = 0; offset < tabs.length; offset += 10) {
    const group = await Promise.all(tabs.slice(offset, offset + 10).map(async (tab) => {
      const context = await request(tab.id!, { action: "context" });
      return context?.status === "ready" ? { tabId: tab.id, active: tab.active, ...context } : undefined;
    }));
    items.push(...group.filter((item): item is Record<string, unknown> => Boolean(item)));
  }
  return { items };
});
