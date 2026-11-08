import { shallowRef } from "vue";
import { ETorrentStatus, type ITorrent } from "@ptd/site";
import { sendMessage } from "@/messages.ts";
import { CONTENT_BRIDGE_MESSAGE, ContentReferenceStore, type ContentParseResult, type ContentRequest } from "@/shared/contentBridge.ts";

const references = new ContentReferenceStore();
export const contentSnapshot = shallowRef<ReturnType<ContentReferenceStore["set"]>>();
let provider: (() => Promise<ContentParseResult>) | undefined;
let contextProvider: (() => Record<string, unknown>) | undefined;
let toolbarHandler: ((input: ContentRequest) => unknown) | undefined;
let clipboardHandler: ((text: string) => Promise<boolean>) | undefined;

export async function parseContentPage() {
  if (!provider) throw new Error("Content page is not ready");
  contentSnapshot.value = references.set(location.href, await provider());
  return contentSnapshot.value;
}

export function selectContentTorrents(torrents: ITorrent[]) {
  const snapshot = references.current(location.href);
  if (!snapshot) return;
  const links = new Set(torrents.map((torrent) => `${torrent.site}|${torrent.id}|${torrent.link}`));
  const selected = snapshot.items.filter(({ torrent }) => links.has(`${torrent.site}|${torrent.id}|${torrent.link}`)).map(({ itemKey }) => itemKey);
  references.select(location.href, snapshot.snapshotId, selected);
  contentSnapshot.value = { ...snapshot, selectedItemKeys: selected };
}

async function handle(input: ContentRequest): Promise<unknown> {
  if (!provider || !contextProvider) return { status: "not_ready" };
  if (input.action === "context") {
    const snapshot = references.current(location.href);
    return { status: "ready", instanceId: references.instanceId, ...contextProvider(), snapshotId: snapshot?.snapshotId, selectedItemKeys: snapshot?.selectedItemKeys ?? [] };
  }
  if (input.action === "parse") {
    const snapshot = await parseContentPage();
    return { status: "ready", ...snapshot };
  }
  if (input.action === "toolbar_position") return { status: "executed", placement: toolbarHandler?.(input) };
  const keys = Array.isArray(input.itemKeys) ? input.itemKeys : [];
  const snapshot = references.resolve(location.href, input.snapshotId ?? "", keys);
  if (!snapshot) return { status: "conflict", reason: "content_reference_expired" };
  if (input.action === "selection") {
    let selected = keys;
    if (input.selectionMode === "all") selected = snapshot.items.map((item) => item.itemKey);
    else if (input.selectionMode === "none") selected = [];
    else if (input.selectionMode === "seeding") selected = snapshot.items.filter(({ torrent }) => Boolean(torrent.seeders)).map((item) => item.itemKey);
    else if (input.selectionMode === "not_seeding") selected = snapshot.items.filter(({ torrent }) => torrent.status !== undefined && ![ETorrentStatus.seeding, ETorrentStatus.downloading].includes(torrent.status)).map((item) => item.itemKey);
    if (!references.select(location.href, snapshot.snapshotId, selected)) return { status: "invalid", reason: "torrent_selection_required" };
    contentSnapshot.value = { ...snapshot, selectedItemKeys: [...selected] };
    return { status: "executed", snapshotId: snapshot.snapshotId, selectedItemKeys: selected };
  }
  const selectedItems = snapshot.items.filter((item) => keys.includes(item.itemKey));
  if (input.action === "copy_links") {
    const links = await Promise.all(selectedItems.map(({ torrent }) => sendMessage("getTorrentDownloadLink", torrent)));
    const copied = links.length > 0 && Boolean(await clipboardHandler?.(links.join("\n")));
    return { status: copied ? "executed" : "failed", copiedCount: copied ? links.length : 0, ...(copied ? {} : { reason: "clipboard_unavailable" }) };
  }
  if (input.action === "resolve") return { status: "ready", snapshotId: snapshot.snapshotId, siteId: snapshot.siteId, socialSite: snapshot.socialSite, keywords: snapshot.keywords, items: selectedItems, movieItems: snapshot.movieItems.filter((item) => keys.includes(item.itemKey)) };
  return { status: "unsupported" };
}

export function attachContentBridge(options: {
  parse: () => Promise<ContentParseResult>;
  context: () => Record<string, unknown>;
  toolbar: (input: ContentRequest) => unknown;
  copy: (text: string) => Promise<boolean>;
}): () => void {
  provider = options.parse; contextProvider = options.context; toolbarHandler = options.toolbar; clipboardHandler = options.copy;
  const listener = (message: any, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void) => {
    if (sender.id !== chrome.runtime.id || message?.type !== CONTENT_BRIDGE_MESSAGE) return;
    void handle(message.input ?? {}).then(respond).catch(() => respond({ status: "failed", reason: "content_parse_failed" }));
    return true;
  };
  chrome.runtime.onMessage.addListener(listener);
  return () => { chrome.runtime.onMessage.removeListener(listener); provider = undefined; contextProvider = undefined; toolbarHandler = undefined; clipboardHandler = undefined; };
}
