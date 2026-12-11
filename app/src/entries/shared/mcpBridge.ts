import type { IAiAssistRequest, IAiAssistResponse } from "./aiAssistant.ts";
import type { IMcpPageState } from "./mcpPageState.ts";
import type { SearchFilters, SearchSort } from "./searchView.ts";
import type { IMovieSearchIdentity } from "../../packages/social/movieEntity.ts";
export type { IMcpPageState } from "./mcpPageState.ts";
export type TMcpPageName =
  | "search"
  | "my-data"
  | "snapshot"
  | "download-history"
  | "collection"
  | "reseed"
  | "downloaders"
  | "settings-downloader"
  | "settings-base"
  | "settings-site"
  | "settings-download-paths"
  | "settings-search-solution"
  | "settings-backup"
  | "about"
  | "timeline"
  | "statistic"
  | "link-push";

export interface IMcpBridgeConfig {
  enabled: boolean;
  bridgeUrl: string;
  bridgeToken: string;
  timeoutMs: number;
}

export interface IMcpBridgeStatus {
  enabled: boolean;
  connected: boolean;
  status: "ready" | "degraded" | "disabled" | "error";
  protocol?: number;
  serverVersion?: string;
  capabilities: string[];
  lastError?: string;
}

/**
 * Capabilities are deliberately named business contracts rather than DOM
 * actions.  The registry is shared by the extension bridge and future MCP
 * tool adapters so a tool can request useful fields without receiving raw
 * storage records.
 */
export type TMcpCapabilityName =
  | "ptpp.files.list"
  | "ptpp.files.release"
  | "ptpp.files.export"
  | "ptpp.extension_info"
  | "ptpp.page_context"
  | "ptpp.sites.list"
  | "ptpp.sites.open"
  | "ptpp.user_data.get"
  | "ptpp.user_data.refresh"
  | "ptpp.user_data.refresh_batch"
  | "ptpp.user_data.refresh_status"
  | "ptpp.user_data.cancel_refresh"
  | "ptpp.user_data.timeline"
  | "ptpp.user_data.statistic"
  | "ptpp.charts.timeline"
  | "ptpp.charts.statistic"
  | "ptpp.charts.export"
  | "ptpp.user_data.history"
  | "ptpp.user_data.export"
  | "ptpp.user_data.history_delete"
  | "ptpp.downloaders.list"
  | "ptpp.downloaders.status"
  | "ptpp.downloaders.torrents"
  | "ptpp.downloader_configs.list"
  | "ptpp.downloader_configs.form"
  | "ptpp.downloader_configs.test"
  | "ptpp.downloader_configs.save"
  | "ptpp.downloader_configs.enabled"
  | "ptpp.downloader_configs.delete"
  | "ptpp.search_solutions.import"
  | "ptpp.search_solutions.export"
  | "ptpp.content.context"
  | "ptpp.content.parse"
  | "ptpp.content.selection"
  | "ptpp.content.download_prepare"
  | "ptpp.content.download"
  | "ptpp.content.copy_links"
  | "ptpp.content.collection"
  | "ptpp.content.search"
  | "ptpp.content.toolbar_position"
  | "ptpp.browser.tabs"
  | "ptpp.browser.search_selection"
  | "ptpp.browser.search_movie"
  | "ptpp.browser.open_options"
  | "ptpp.browser.push_link"
  | "ptpp.download_defaults.save"
  | "ptpp.site_catalog.list"
  | "ptpp.site_configs.form"
  | "ptpp.site_configs.save"
  | "ptpp.site_configs.delete"
  | "ptpp.site_download_profiles.get"
  | "ptpp.site_download_profiles.save"
  | "ptpp.site_download_profiles.delete"
  | "ptpp.downloaders.pause"
  | "ptpp.downloaders.resume"
  | "ptpp.collections.list"
  | "ptpp.download_history.list"
  | "ptpp.reseed.list"
  | "ptpp.reseed.get"
  | "ptpp.reseed.verify"
  | "ptpp.reseed.create"
  | "ptpp.snapshots.list"
  | "ptpp.snapshots.get"
  | "ptpp.snapshots.open"
  | "ptpp.snapshots.delete"
  | "ptpp.snapshots.rename"
  | "ptpp.snapshots.clear"
  | "ptpp.collections.remove"
  | "ptpp.collections.update"
  | "ptpp.collections.clear"
  | "ptpp.collections.group_create"
  | "ptpp.collections.group_update"
  | "ptpp.collections.group_delete"
  | "ptpp.collections.group_assign"
  | "ptpp.collections.group_default"
  | "ptpp.download_history.delete"
  | "ptpp.download_history.clear"
  | "ptpp.download_history.retry"
  | "ptpp.downloads.status"
  | "ptpp.downloads.prepare"
  | "ptpp.downloads.submit"
  | "ptpp.reseed.delete"
  | "ptpp.reseed.clear"
  | "ptpp.reseed.update"
  | "ptpp.reseed.set_base"
  | "ptpp.reseed.send"
  | "ptpp.reseed.copy_links"
  | "ptpp.downloaders.delete"
  | "ptpp.backups.run"
  | "ptpp.backups.cancel_retry"
  | "ptpp.backup_servers.form"
  | "ptpp.backup_servers.save"
  | "ptpp.backup_servers.test"
  | "ptpp.backup_servers.enabled"
  | "ptpp.backup_servers.delete"
  | "ptpp.backup_retention.save"
  | "ptpp.backups.delete"
  | "ptpp.backups.cleanup"
  | "ptpp.backups.cleanup_resume"
  | "ptpp.backups.restore_prepare"
  | "ptpp.backups.restore"
  | "ptpp.backups.restore_status"
  | "ptpp.operations.list"
  | "ptpp.operations.get"
  | "ptpp.operations.pending"
  | "ptpp.operations.cancel"
  | "ptpp.operations.export"
  | "ptpp.ui.routes"
  | "ptpp.ui.open"
  | "ptpp.movies.search"
  | "ptpp.movies.get"
  | "ptpp.movies.recommendations"
  | "ptpp.search.plans"
  | "ptpp.search_solutions.list"
  | "ptpp.search_solutions.form"
  | "ptpp.search_solutions.save"
  | "ptpp.search_solutions.enabled"
  | "ptpp.search_solutions.default"
  | "ptpp.search_solutions.copy"
  | "ptpp.search_solutions.delete"
  | "ptpp.search.start"
  | "ptpp.search.pause"
  | "ptpp.search.resume"
  | "ptpp.search.retry"
  | "ptpp.search.present"
  | "ptpp.search.status"
  | "ptpp.search.results"
  | "ptpp.search.filter"
  | "ptpp.search.display"
  | "ptpp.search.cancel"
  | "ptpp.snapshots.create"
  | "ptpp.signin.status"
  | "ptpp.signin.run"
  | "ptpp.backups.list"
  | "ptpp.backups.history"
  | "ptpp.backups.files"
  | "ptpp.backups.cleanup_preview"
  | "ptpp.settings.get"
  | "ptpp.settings.form"
  | "ptpp.settings.validate"
  | "ptpp.settings.propose_patch"
  | "ptpp.settings.apply_patch"
  | "ptpp.logs.list"
  | "ptpp.logs.get"
  | "ptpp.about.info"
  | "ptpp.help.open"
  | "ptpp.ui.navigation"
  | "ptpp.ui.theme"
  | "ptpp.ui.theme.set";

/**
 * Stable business commands shared by the options UI and MCP handlers.
 * These are deliberately not DOM actions: the same command may be reached
 * from a page button, the external bridge, the assistant, or a scheduler.
 */
export type TMcpCommandName =
  | "sites.open"
  | "user_data.refresh"
  | "user_data.cancel_refresh"
  | "user_data.history_delete"
  | "signin.run"
  | "downloads.submit"
  | "reseed.create"
  | "snapshots.create"
  | "snapshots.rename"
  | "snapshots.delete"
  | "snapshots.clear"
  | "collections.remove"
  | "collections.toggle"
  | "collections.update"
  | "collections.clear"
  | "collections.group_create"
  | "collections.group_update"
  | "collections.group_delete"
  | "collections.group_assign"
  | "collections.group_default"
  | "download_history.delete"
  | "download_history.clear"
  | "download_history.retry"
  | "reseed.delete"
  | "reseed.clear"
  | "reseed.update"
  | "reseed.set_base"
  | "reseed.send"
  | "reseed.copy_links"
  | "downloaders.pause"
  | "downloaders.resume"
  | "downloaders.delete"
  | "backups.run"
  | "backups.cancel_retry"
  | "backups.export"
  | "backups.restore"
  | "backups.delete"
  | "backups.cleanup"
  | "backups.cleanup_resume"
  | "movies.cache_clear"
  | "browser.open_options"
  | "browser.search"
  | "downloader_configs.save"
  | "downloader_configs.delete"
  | "download_defaults.save_local"
  | "site_configs.save"
  | "site_configs.delete"
  | "site_download_profiles.save_local"
  | "site_download_profiles.delete_local"
  | "search_solutions.save"
  | "search_solutions.enabled"
  | "search_solutions.default"
  | "search_solutions.copy"
  | "search_solutions.delete"
  | "search_solutions.import"
  | "search_solutions.export"
  | "backup_servers.save"
  | "backup_servers.test"
  | "backup_servers.delete";

export type TMcpCommandSource = "ui" | "mcp" | "ai" | "scheduler";

export interface IMcpCommandRequest {
  command: TMcpCommandName;
  input?: unknown;
  source?: TMcpCommandSource;
}

/** Stable, non-reversible fingerprint used to bind reseed confirmations to the exact task members. */
export function getReseedItemsSignature(
  items: readonly { site?: unknown; url?: unknown; link?: unknown; title?: unknown; size?: unknown }[],
): string {
  const payload = JSON.stringify(items.map((item) => [item.site, item.url, item.link, item.title, item.size]));
  let hash = 2166136261;
  for (let index = 0; index < payload.length; index += 1) {
    hash = Math.imul(hash ^ payload.charCodeAt(index), 16777619);
  }
  return `${items.length}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export type TMcpCapabilityKind = "query" | "action";
export type TMcpCapabilitySensitivity = "public" | "account" | "private";

export interface IMcpCapabilityDescriptor {
  id: TMcpCapabilityName;
  version: 1;
  kind: TMcpCapabilityKind;
  sensitivity: TMcpCapabilitySensitivity;
  description: string;
  confirmation: "none" | "required";
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  maxResultBytes: number;
}

export interface IMcpPageContextRequest {
  page?: TMcpPageName;
  instanceId?: string;
  include?: Array<"searchKey" | "torrentTitles" | "torrentResults" | "siteSummary" | "failures">;
  maxItems?: number;
}

export interface IMcpPageContextRegistration {
  page: TMcpPageName;
  instanceId?: string;
  context?: IAiAssistRequest["context"];
  state?: IMcpPageState;
}

export interface IMcpToolRequest {
  requestId: string;
  capability: TMcpCapabilityName;
  input?: unknown;
  /** The PTPP-issued confirmation this approved execution belongs to. */
  confirmationId?: string;
  /** One-time user approval minted by PTPP for a confirmation-required action. */
  confirmationToken?: string;
}

/**
 * A short-lived, extension-internal handoff from an MCP search job to the
 * options page.  The result array is never returned by the MCP server; it is
 * consumed through the extension message bus after the opaque token is
 * removed from the URL.
 */
export interface IMcpSearchPresentationPayload {
  presentationId: string;
  jobId: string;
  keyword: string;
  solutionId: string;
  createdAt: number;
  movieIdentity?: IMovieSearchIdentity;
  filters?: SearchFilters;
  sort?: SearchSort;
  totalResults?: number;
  presentationTruncated?: boolean;
  jobTruncated?: boolean;
  searchResult: Array<Record<string, unknown> & { resultRef: string }>;
  searchPlan: Record<string, unknown>;
  failures: unknown[];
}

export interface IMcpToolResult {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface IMcpSessionPollResponse {
  ok: true;
  request: IMcpToolRequest | null;
}

export interface IMcpSessionOpenRequest {
  protocol: 1;
  extensionId: string;
  extensionVersion: string;
  browser: string;
  /** Random per-profile id; lets the bridge replace this profile's stale session after a reload. */
  instanceId?: string;
  capabilities: IMcpCapabilityDescriptor[];
}

export interface IMcpSessionOpenResponse {
  ok: true;
  protocol: 1;
  sessionId: string;
  expiresAt: number;
  capabilities: IMcpCapabilityDescriptor[];
}

export interface IMcpBridgeHandshakeRequest {
  protocol: 1;
  extensionId: string;
  extensionVersion: string;
  browser: string;
  requestedCapabilities: string[];
}

export interface IMcpBridgeHandshakeResponse {
  ok: true;
  protocol: 1;
  serverVersion: string;
  status: "ready" | "degraded";
  capabilities: string[];
}

export interface IMcpBridgeAssistantResponse extends IAiAssistResponse {
  ok: true;
}

export type { IAiAssistRequest, IAiAssistResponse };
