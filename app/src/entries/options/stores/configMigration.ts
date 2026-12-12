import { has, unset } from "es-toolkit/compat";

import { normalizeToolbarPlacement } from "@/shared/toolbarPosition.ts";
import type { ToolbarDockSide } from "@/shared/types.ts";

const DEPRECATED_CONFIG_KEYS = [
  "myDataTableControl.tableFontSize", // v0.0.4.961 废弃
  "myDataTableControl.joinTimeWeekOnly", // 已废弃，使用 joinTimeFormat 替代
] as const;

const VALID_SIZE_UNITS = new Set(["KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB"]);

const LEGACY_DOWNLOAD_KEYS = [
  "downloadFailedRetry",
  "downloadFailedFailedRetryCount",
  "downloadFailedFailedRetryInterval",
  "batchDownloadInterval",
  "enableBackgroundDownload",
  "needConfirmWhenExceedSize",
  "exceedSize",
  "exceedSizeUnit",
] as const;

const SOCIAL_PROVIDERS = ["anidb", "bangumi", "douban", "imdb", "tmdb", "tvmaze", "omdb"] as const;

const DEFAULT_MOVIE_ENTITY_CACHE = {
  enabled: true,
  metadataDays: 7,
  ratingHours: 24,
  negativeMinutes: 15,
  retentionDays: 30,
  maxEntries: 200,
} as const;

const DEFAULT_MCP_CONFIG = {
  enabled: false,
  bridgeUrl: "http://127.0.0.1:19799",
  bridgeToken: "",
  timeoutMs: 30_000,
} as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function ensureRecord(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = parent[key];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    return existing as Record<string, unknown>;
  }
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

/**
 * Normalize and migrate restored `config` Pinia state in-place.
 * Returns true when any field changed so callers can persist once.
 */
export function migrateRestoredConfigState(state: Record<string, unknown>): boolean {
  let needsSave = false;

  for (const key of DEPRECATED_CONFIG_KEYS) {
    if (has(state, key)) {
      unset(state, key);
      needsSave = true;
    }
  }

  const tableBehavior = asRecord(state.tableBehavior);
  const downloadHistoryBehavior = asRecord(tableBehavior.DownloadHistory);
  if (Array.isArray(downloadHistoryBehavior.sortBy)) {
    const sortBy = downloadHistoryBehavior.sortBy as Array<Record<string, unknown>>;
    const filteredSortBy = sortBy.filter((sort) => sort?.key !== "id");
    if (filteredSortBy.length !== sortBy.length) {
      downloadHistoryBehavior.sortBy =
        filteredSortBy.length === 0 ? [{ key: "downloadAt", order: "desc" }] : filteredSortBy;
      needsSave = true;
    }
  }

  // Rich search rows create favicons, tags, action controls and optional social
  // metadata. Old persisted values of 100/All can make the options page
  // unresponsive, so clamp them to the largest supported page size.
  const searchBehavior = tableBehavior.SearchEntity;
  if (searchBehavior && typeof searchBehavior === "object" && !Array.isArray(searchBehavior)) {
    const record = searchBehavior as Record<string, unknown>;
    if (![10, 25, 50].includes(Number(record.itemsPerPage))) {
      record.itemsPerPage = 50;
      needsSave = true;
    }
  }

  // PTPP v1 stored these download settings at the config root.
  const download = ensureRecord(state, "download");
  for (const key of LEGACY_DOWNLOAD_KEYS) {
    if (Object.hasOwn(state, key)) {
      download[key] = state[key];
      delete state[key];
      needsSave = true;
    }
  }

  if (typeof download.exceedSizeUnit !== "string" || !VALID_SIZE_UNITS.has(download.exceedSizeUnit)) {
    download.exceedSizeUnit = "GiB";
    needsSave = true;
  }

  const clientAutoRefreshInterval = Number(download.clientAutoRefreshInterval);
  if (!Number.isFinite(clientAutoRefreshInterval) || clientAutoRefreshInterval < 5) {
    download.clientAutoRefreshInterval = 30;
    needsSave = true;
  } else if (clientAutoRefreshInterval > 3600) {
    download.clientAutoRefreshInterval = 3600;
    needsSave = true;
  }

  const backup = ensureRecord(state, "backup");
  if (typeof backup.encryptionEnabled !== "boolean") {
    const encryptionKey = typeof backup.encryptionKey === "string" ? backup.encryptionKey : "";
    backup.encryptionEnabled = Boolean(encryptionKey.trim());
    needsSave = true;
  }
  if (!backup.autoUploadUserData || typeof backup.autoUploadUserData !== "object") {
    backup.autoUploadUserData = {
      enabled: state.autoBackupData === true,
      serverId: typeof state.autoBackupDataServerId === "string" ? state.autoBackupDataServerId : "",
    };
    needsSave = true;
  }
  if (!backup.retry || typeof backup.retry !== "object") {
    backup.retry = { max: 3, interval: 5 };
    needsSave = true;
  }

  if (!state.signIn || typeof state.signIn !== "object" || Array.isArray(state.signIn)) {
    state.signIn = {
      enabled: false,
      paused: false,
      dailyTime: "00:00",
      intervalHours: 24,
      ocrEndpoint: "https://movie-pilot.org",
    };
    needsSave = true;
  }
  const signIn = state.signIn as Record<string, unknown>;
  if (typeof signIn.dailyTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(signIn.dailyTime)) {
    signIn.dailyTime = "00:00";
    needsSave = true;
  }
  if (typeof signIn.enabled !== "boolean") {
    signIn.enabled = false;
    needsSave = true;
  }
  if (typeof signIn.paused !== "boolean") {
    signIn.paused = false;
    needsSave = true;
  }
  const signInInterval = Number(signIn.intervalHours);
  if (!Number.isFinite(signInInterval) || signInInterval < 6) {
    signIn.intervalHours = 24;
    needsSave = true;
  } else if (signInInterval > 168) {
    signIn.intervalHours = 168;
    needsSave = true;
  }
  if (typeof signIn.ocrEndpoint !== "string") {
    // Vuetify's clear button can persist null. Only a missing legacy key gets the default.
    signIn.ocrEndpoint = Object.hasOwn(signIn, "ocrEndpoint") ? "" : "https://movie-pilot.org";
    needsSave = true;
  }

  for (const key of ["autoBackupData", "autoBackupDataServerId"] as const) {
    if (Object.hasOwn(state, key)) {
      delete state[key];
      needsSave = true;
    }
  }

  const searchEntity = ensureRecord(state, "searchEntity");
  if (state.beforeSearchingOptions && typeof state.beforeSearchingOptions === "object") {
    const legacyBeforeSearching = state.beforeSearchingOptions as Record<string, unknown>;
    if (typeof legacyBeforeSearching.getMovieInformation === "boolean") {
      searchEntity.movieSuggestionEnabled = legacyBeforeSearching.getMovieInformation;
    }
    if (Number.isFinite(legacyBeforeSearching.maxMovieInformationCount)) {
      searchEntity.movieSuggestionCount = legacyBeforeSearching.maxMovieInformationCount;
    }
    if (
      typeof legacyBeforeSearching.searchModeForItem === "string" &&
      ["id", "name"].includes(legacyBeforeSearching.searchModeForItem)
    ) {
      searchEntity.movieSuggestionSearchMode = legacyBeforeSearching.searchModeForItem === "name" ? "title" : "id";
    }
    delete state.beforeSearchingOptions;
    needsSave = true;
  }
  if (typeof searchEntity.movieSuggestionEnabled !== "boolean") {
    searchEntity.movieSuggestionEnabled = true;
    needsSave = true;
  }
  const rawSuggestionCount = Number(searchEntity.movieSuggestionCount ?? 5);
  const suggestionCount = Number.isFinite(rawSuggestionCount) ? Math.min(10, Math.max(1, Math.round(rawSuggestionCount))) : 5;
  if (searchEntity.movieSuggestionCount !== suggestionCount) {
    searchEntity.movieSuggestionCount = suggestionCount;
    needsSave = true;
  }
  if (typeof searchEntity.movieSuggestionSearchMode !== "string" || !["id", "title"].includes(searchEntity.movieSuggestionSearchMode)) {
    searchEntity.movieSuggestionSearchMode = "id";
    needsSave = true;
  }
  if (typeof searchEntity.movieInfoCardEnabled !== "boolean") {
    searchEntity.movieInfoCardEnabled = true;
    needsSave = true;
  }

  const socialSiteInformation = ensureRecord(state, "socialSiteInformation");
  const previousMovieEntityCache = socialSiteInformation.movieEntityCache;
  socialSiteInformation.movieEntityCache = {
    ...DEFAULT_MOVIE_ENTITY_CACHE,
    ...asRecord(previousMovieEntityCache),
  };
  if (!previousMovieEntityCache) needsSave = true;

  const socialSite = ensureRecord(socialSiteInformation, "socialSite");
  for (const provider of SOCIAL_PROVIDERS) {
    if (!socialSite[provider]) {
      socialSite[provider] = {};
      needsSave = true;
    }
  }

  const previousMcp = state.mcp;
  const legacyAiAssistant = state.aiAssistant;
  const mcp: Record<string, unknown> = {
    ...DEFAULT_MCP_CONFIG,
    ...asRecord(previousMcp),
  };
  state.mcp = mcp;
  if (!previousMcp && legacyAiAssistant && typeof legacyAiAssistant === "object") {
    mcp.enabled = (legacyAiAssistant as Record<string, unknown>).enabled === true;
    needsSave = true;
  }
  if (
    typeof mcp.enabled !== "boolean" ||
    typeof mcp.bridgeUrl !== "string" ||
    typeof mcp.bridgeToken !== "string"
  ) {
    state.mcp = { ...DEFAULT_MCP_CONFIG };
    needsSave = true;
  } else {
    const normalizedMcpTimeout = Math.round(Number(mcp.timeoutMs));
    if (!Number.isFinite(normalizedMcpTimeout)) {
      mcp.timeoutMs = DEFAULT_MCP_CONFIG.timeoutMs;
      needsSave = true;
    } else {
      const clampedMcpTimeout = Math.min(60_000, Math.max(1_000, normalizedMcpTimeout));
      if (mcp.timeoutMs !== clampedMcpTimeout) {
        mcp.timeoutMs = clampedMcpTimeout;
        needsSave = true;
      }
    }
  }
  if (!previousMcp) needsSave = true;
  if (Object.hasOwn(state, "aiAssistant")) {
    delete state.aiAssistant;
    needsSave = true;
  }

  const contentScript = ensureRecord(state, "contentScript");
  const normalizedToolbarPlacement = normalizeToolbarPlacement({
    dockSide: contentScript.dockSide as ToolbarDockSide | undefined,
    edgeOffset: contentScript.edgeOffset as number | undefined,
    verticalRatio: contentScript.verticalRatio as number | undefined,
  });
  for (const key of ["dockSide", "edgeOffset", "verticalRatio"] as const) {
    if (contentScript[key] !== normalizedToolbarPlacement[key]) {
      contentScript[key] = normalizedToolbarPlacement[key];
      needsSave = true;
    }
  }
  if (!Number.isInteger(contentScript.toolbarPositionVersion)) {
    contentScript.toolbarPositionVersion = 0;
    needsSave = true;
  }
  if (!contentScript.position || typeof contentScript.position !== "object") {
    contentScript.position = { x: 0, y: 0 };
    needsSave = true;
  }

  return needsSave;
}
