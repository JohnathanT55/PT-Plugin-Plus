import type { IConfigPiniaStorageSchema } from "@/shared/types/storages/config.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types/storages/metadata.ts";

export type TContentScriptTarget = { socialSite: string } | { siteId: string };

/**
 * Pure URL host parser equivalent to `@ptd/site`'s `getHostFromUrl`, kept free
 * of site/social runtime dependencies for the lightweight content-script probe.
 */
export function getHostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * URL matchers mirroring `pageParserMatches` in `app/src/packages/social/entity/*.ts`.
 * Verified against `@ptd/social`'s `socialPageParserMatchesMap` in `tests/mv3/phase3-arch.ts`.
 */
export const SOCIAL_PAGE_URL_PATTERNS: Record<string, ReadonlyArray<RegExp>> = {
  anidb: [/(?:https?:\/\/)?(?:www\.)?anidb\.net\/(?:a|anime\/)(\d+)/],
  bangumi: [/^(?:https?:\/\/)?(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)\/?/],
  douban: [
    /^(?:https?:\/\/)?(?:movie\.|www\.)?douban\.com\/subject\/(\d+)\/?/,
    /movie\.douban\.com\/top250/,
    /movie\.douban\.com\/chart/,
    /movie\.douban\.com\/(explore|tv)/,
  ],
  imdb: [/^(?:https?:\/\/)?(?:www\.)?imdb\.com\/title\/(tt\d+)\/?/],
  tmdb: [
    /^(?:https?:\/\/)?(?:www\.)?themoviedb\.org\/((?:movie|tv)\/\d+(?:-[^/?#]+)?(?:\/season\/\d+(?:\/episode\/\d+)?)?)\/?(?:\?.*)?$/,
  ],
  tvmaze: [/^(?:https?:\/\/)?(?:www\.)?tvmaze\.com\/shows\/(\d+)(?:\/[^/]+)?\/?$/],
};

export function matchContentScriptTarget(
  url: string,
  config?: Partial<IConfigPiniaStorageSchema>,
  metadata?: Partial<IMetadataPiniaStorageSchema>,
): TContentScriptTarget | null {
  if (!(config?.contentScript?.enabled ?? true)) {
    return null;
  }

  if (config?.contentScript?.enabledAtSocialSite ?? true) {
    for (const [socialSite, patterns] of Object.entries(SOCIAL_PAGE_URL_PATTERNS)) {
      for (const pattern of patterns) {
        if (new RegExp(pattern, "i").test(url)) {
          return { socialSite };
        }
      }
    }
  }

  const host = getHostFromUrl(url);
  const siteId = metadata?.siteHostMap?.[host];
  if (!siteId) {
    return null;
  }

  if (
    config?.contentScript?.allowExceptionSites === true &&
    metadata?.sites?.[siteId]?.allowContentScript === false
  ) {
    return null;
  }

  return { siteId };
}
