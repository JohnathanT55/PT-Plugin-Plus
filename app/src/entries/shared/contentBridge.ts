import type { ITorrent } from "@ptd/site";
import type { ISocialSitePageInformation } from "@ptd/social";

export const CONTENT_BRIDGE_MESSAGE = "PTPP_CONTENT_BRIDGE_V1";
export type ContentPageKind = "unknown" | "detail" | "list" | "social";
export type ContentRequest = {
  action: "context" | "parse" | "selection" | "resolve" | "copy_links" | "toolbar_position";
  snapshotId?: string;
  itemKeys?: string[];
  selectionMode?: "all" | "none" | "seeding" | "not_seeding";
  offset?: number;
  limit?: number;
  dockSide?: "left" | "right";
  reset?: boolean;
};
export interface ContentParseResult {
  pageType: ContentPageKind;
  siteId?: string;
  socialSite?: string;
  keywords?: string;
  torrents: ITorrent[];
  movies: ISocialSitePageInformation[];
}
export interface ContentSnapshot extends ContentParseResult {
  snapshotId: string;
  instanceId: string;
  selectedItemKeys: string[];
  items: Array<{ itemKey: string; torrent: ITorrent }>;
  movieItems: Array<{ itemKey: string; movie: ISocialSitePageInformation }>;
}

/** The full parser output lives only in the content isolated world, never MCP. */
export class ContentReferenceStore {
  readonly instanceId: string;
  private url = "";
  private snapshot?: ContentSnapshot;
  constructor(private createId: () => string = () => crypto.randomUUID()) {
    this.instanceId = createId();
  }
  current(url: string): ContentSnapshot | undefined {
    if (url !== this.url) { this.snapshot = undefined; this.url = url; }
    return this.snapshot;
  }
  set(url: string, parsed: ContentParseResult): ContentSnapshot {
    const previous = this.current(url);
    const signature = (value: ContentParseResult) => JSON.stringify([value.pageType, value.siteId, value.socialSite, value.keywords, value.torrents, value.movies]);
    if (previous && signature(previous) === signature(parsed)) return previous;
    const snapshotId = this.createId();
    this.snapshot = {
      ...parsed, snapshotId, instanceId: this.instanceId, selectedItemKeys: [],
      items: parsed.torrents.map((torrent, index) => ({ itemKey: `${snapshotId}:torrent:${index}`, torrent })),
      movieItems: parsed.movies.map((movie, index) => ({ itemKey: `${snapshotId}:movie:${index}`, movie })),
    };
    return this.snapshot;
  }
  resolve(url: string, snapshotId: string, itemKeys: string[]): ContentSnapshot | undefined {
    const current = this.current(url);
    if (!current || current.snapshotId !== snapshotId) return undefined;
    const keys = new Set([...current.items, ...current.movieItems].map((item) => item.itemKey));
    if (itemKeys.some((key) => !keys.has(key))) return undefined;
    return current;
  }
  select(url: string, snapshotId: string, itemKeys: string[]): ContentSnapshot | undefined {
    const current = this.resolve(url, snapshotId, itemKeys);
    if (!current || itemKeys.some((key) => !current.items.some((item) => item.itemKey === key))) return undefined;
    current.selectedItemKeys = [...new Set(itemKeys)];
    return current;
  }
}
