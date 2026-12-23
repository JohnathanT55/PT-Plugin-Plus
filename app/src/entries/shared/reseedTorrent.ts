import type { ITorrent } from "@ptd/site";
import type { IKeepUploadTaskItem } from "./types/storages/keepUploadTask.ts";

/** Older reseed tasks omitted the ID. Only recover it from a recognizable NexusPHP detail URL. */
export function resolveReseedTorrentId(id: unknown, detailUrl?: string): ITorrent["id"] | undefined {
  if (typeof id === "number" && Number.isFinite(id)) return id;
  if (typeof id === "string" && id.trim() && id !== "unknown") return id;
  if (!detailUrl) return undefined;

  try {
    const url = new URL(detailUrl);
    if (!/^https?:$/.test(url.protocol) || !url.pathname.endsWith("/details.php")) return undefined;
    const ids = url.searchParams.getAll("id");
    return ids.length === 1 && /^\d+$/.test(ids[0]) ? ids[0] : undefined;
  } catch {
    return undefined;
  }
}

export function buildReseedDownloadTorrent(item: IKeepUploadTaskItem): Partial<ITorrent> {
  // Reseed records store the detail and download URLs in the opposite fields to ITorrent.
  return {
    site: item.site,
    id: resolveReseedTorrentId(item.id, item.link),
    title: item.title,
    subTitle: item.subTitle,
    link: item.url,
    url: item.link,
    size: item.size,
  };
}
