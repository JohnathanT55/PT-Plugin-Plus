import { defineExtensionMessaging } from "@webext-core/messaging";
import type {
  IAdvancedSearchRequestConfig,
  ISearchResult,
  ISiteUserConfig,
  ITorrent,
  IUserInfo,
  TSiteID,
  getFaviconMetadata,
} from "@ptd/site";
import type {
  ISocialInformation,
  ISocialMovieSuggestion,
  ISocialMovieSuggestionResult,
  ISocialRecommendationItem,
  ISocialRecommendationsResult,
  IMovieEntityRequest,
  IMovieEntityResponse,
  IMovieEntityCacheStats,
  TSupportSocialSite$1,
} from "@ptd/social";
import type { IMediaServerId, IMediaServerSearchOptions, IMediaServerSearchResult } from "@ptd/mediaServer";
import type { IBackupData } from "@ptd/backupServer";
import type { CollectionGroupRecord, CollectionItemRecord, CollectionState } from "@foundation/model/schema";
import type { IAiAssistRequest, IAiAssistResponse } from "@/shared/aiAssistant.ts";
import type {
  IBackupCleanupPreview,
  IBackupCleanupRequest,
  IBackupCleanupResult,
  IBackupExportResult,
  IClassifiedBackupFile,
} from "@foundation/backup/retention";
import type { ISiteSignInResult } from "@/shared/siteSignIn.ts";
import type { IMcpBridgeStatus, IMcpCommandRequest, IMcpSearchPresentationPayload } from "@/shared/mcpBridge.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import type { IMcpConfirmationExecution } from "@/offscreen/utils/mcpConfirmation.ts";

// 可序列化的种子信息，用于辅种检测
export interface ITorrentInfoForVerification {
  infoHash: string;
  name: string;
  length: number;
  files: Array<{
    path: string;
    length: number;
  }>;
}

export interface INavigationDocument {
  html: string;
  url: string;
}

export interface IPtppCollectionItem extends CollectionItemRecord {}
export interface IPtppCollectionGroup extends CollectionGroupRecord {}
export interface IPtppCollectionState extends CollectionState {}

import type { TExtensionStorageKey, IExtensionStorageSchema } from "@/storage.ts";
import {
  ILoggerItem,
  IRestoreOptions,
  ITorrentDownloadMetadata,
  TTorrentDownloadKey,
  IDownloaderMetadata,
  ISearchData,
  TSearchSnapshotKey,
  TBackupFields,
  TBackupTrigger,
  TTorrentDownloadStatus,
  IDownloadTorrentOption,
  IDownloadTorrentResult,
  AugmentedRequired,
  IKeepUploadTask,
  TKeepUploadTaskKey,
  BridgeStatus,
  IPtppLegacyBackupImportPayload,
  IPtppLegacyBackupImportResult,
  IQueueDownloadBatchRequest,
  IQueueDownloadBatchResult,
  IDownloadBatchStatus,
  IDownloadBatchStatusPage,
  IClientOperationResult,
  IClientTorrentListResult,
  IClientVersionResult,
  IClientStatusResult,
} from "@/shared/types.ts";

import { isDebug } from "~/helper.ts";
import type { IMcpReferenceStage, IMcpLocalReference } from "@/shared/mcpLocalReferences.ts";

type TMessageMap = Record<string, (data: any) => any>;

interface ProtocolMap extends TMessageMap {
  stageMcpLocalReference(data: IMcpReferenceStage): IMcpLocalReference;
  releaseMcpLocalReference(ref: string): boolean;
  // 1. 与 chrome 相关的功能，需要在 service worker 中注册，主要供 offscreen, options 使用
  ping<T extends any>(data?: T): T extends undefined ? "pong" : T;
  checkRuntimeBuild(data?: { runningBuildId?: string }): { runningBuildId: string; installedBuildId?: string; reloading: boolean };
  openOptionsPage(url?: string | { path: string; query?: Record<string, any>; reuseExisting?: boolean }): void;
  openSiteTabs(urls: string[]): number;
  captureNavigationDocument(data: { url: string; timeoutMs?: number }): INavigationDocument;
  listContentTabs(): { items: Record<string, unknown>[] };
  requestContentPage(data: { tabId: number; input: import("@/shared/contentBridge.ts").ContentRequest }): any;

  // 1.1 chrome.downloads
  downloadFile(downloadOptions: chrome.downloads.DownloadOptions): number;

  // 1.2 chrome.storage
  getExtStorage<T extends TExtensionStorageKey>(key: T): IExtensionStorageSchema[T];
  setExtStorage<T extends TExtensionStorageKey>(data: { key: T; value: IExtensionStorageSchema[T] }): void;

  // 1.3 chrome.declarativeNetRequest
  updateDNRSessionRules(data: { rule: chrome.declarativeNetRequest.Rule; extOnly?: boolean }): void;
  removeDNRSessionRuleById(data: chrome.declarativeNetRequest.Rule["id"]): void;

  // 1.4 chrome.alarms
  reDownloadTorrent(data: AugmentedRequired<IDownloadTorrentOption, "downloadId" | "leftInterval">): void;
  queueDownloadBatch(data: IQueueDownloadBatchRequest): IQueueDownloadBatchResult;
  getDownloadBatchStatus(batchId: string): IDownloadBatchStatus | undefined;
  listDownloadBatchStatus(data?: { offset?: number; limit?: number }): IDownloadBatchStatusPage;

  // 1.5 chrome.cookies
  getAllCookies(data: chrome.cookies.GetAllDetails): chrome.cookies.Cookie[];
  setCookie(data: chrome.cookies.SetDetails): void;
  getCookie(data: chrome.cookies.CookieDetails): chrome.cookies.Cookie | null;
  removeCookie(data: chrome.cookies.CookieDetails | chrome.cookies.SetDetails): chrome.cookies.CookieDetails;
  checkAndExtendCookies(url: string): void;

  // 1.6 chrome.notifications
  showNotification(data: { options: chrome.notifications.NotificationOptions; timeout?: number }): void;

  // 1.7 chrome.contextMenus
  addContextMenu(data: chrome.contextMenus.CreateProperties): string;
  removeContextMenu(data: string): void;
  clearContextMenus(): void;

  // 2. 在 offscreen 中注册，涉及页面解析等功能，主要供 options 使用
  logger(data: ILoggerItem): void;
  getLogger(): ILoggerItem[];
  clearLogger(): void;

  // 2.1 站点基础 ( utils/site )
  getSiteUserConfig(data: { siteId: TSiteID; flush?: boolean }): ISiteUserConfig;
  getSiteFavicon(data: { site: TSiteID | getFaviconMetadata; flush?: boolean }): string;
  clearSiteFaviconCache(): void;

  // 2.2 站点搜索、搜索快照 ( utils/search )
  getSiteSearchResult(data: {
    siteId: TSiteID;
    keyword?: string;
    searchEntry?: IAdvancedSearchRequestConfig;
  }): ISearchResult;
  getMediaServerSearchResult(data: {
    mediaServerId: IMediaServerId;
    keywords?: string;
    options?: IMediaServerSearchOptions;
  }): IMediaServerSearchResult;
  getSearchResultSnapshotData(snapshotId: TSearchSnapshotKey): ISearchData;
  saveSearchResultSnapshotData(data: { snapshotId: TSearchSnapshotKey; data: ISearchData }): void;
  removeSearchResultSnapshotData(snapshotId: TSearchSnapshotKey): void;
  removeSearchResultSnapshot(snapshotId: TSearchSnapshotKey): void;
  renameSearchResultSnapshot(data: { snapshotId: TSearchSnapshotKey; name: string }): void;
  clearSearchResultSnapshotData(): void;

  // 2.3 下载器、下载历史 ( utils/download )
  getDownloaderConfig(downloaderId: string): IDownloaderMetadata;
  getDownloaderVersion(downloaderId: string): IClientVersionResult;
  getDownloaderStatus(downloaderId: string): IClientStatusResult;
  getDownloaderFreeSpace(downloaderId: string): number | "N/A";
  getTorrentDownloadLink(torrent: ITorrent): string;
  getTorrentInfoForVerification(torrent: ITorrent): ITorrentInfoForVerification;

  // 2.3.1 PTPP favorites compatibility store
  getPtppCollectionItem(link: string): IPtppCollectionItem | null;
  getPtppCollectionState(): IPtppCollectionState;
  togglePtppCollection(data: { torrent: ITorrent; detailUrl?: string; groupId?: string }): {
    collected: boolean;
    item?: IPtppCollectionItem;
  };
  replacePtppCollectionState(data: IPtppCollectionState): IPtppCollectionState;
  removePtppCollectionItems(data: { links: string[] }): IPtppCollectionState;
  clearPtppCollection(): IPtppCollectionState;
  updatePtppCollectionItem(data: {
    link: string;
    patch: Pick<IPtppCollectionItem, "title" | "subTitle" | "imdbId" | "movieInfo">;
  }): IPtppCollectionState;
  createPtppCollectionGroup(data: { name: string; color?: string; description?: string }): IPtppCollectionState;
  updatePtppCollectionGroup(data: {
    groupId: string;
    patch: Pick<IPtppCollectionGroup, "name" | "color" | "description">;
  }): IPtppCollectionState;
  deletePtppCollectionGroup(data: { groupId: string }): IPtppCollectionState;
  setPtppCollectionItemGroup(data: { link: string; groupId: string; assigned: boolean }): IPtppCollectionState;
  setPtppDefaultCollectionGroup(data: { groupId?: string }): IPtppCollectionState;

  getClientTorrents(downloaderId: string): IClientTorrentListResult;
  deleteClientTorrent(data: { downloaderId: string; id: any; removeData?: boolean }): IClientOperationResult;
  pauseClientTorrent(data: { downloaderId: string; id: any }): IClientOperationResult;
  resumeClientTorrent(data: { downloaderId: string; id: any }): IClientOperationResult;

  downloadTorrent(data: IDownloadTorrentOption): IDownloadTorrentResult;
  createDownloadHistory(data: IDownloadTorrentOption): TTorrentDownloadKey;

  getDownloadHistory(): ITorrentDownloadMetadata[];
  getDownloadHistoryById(downloadId: TTorrentDownloadKey): ITorrentDownloadMetadata;
  setDownloadHistoryStatus(data: { downloadId: TTorrentDownloadKey; status: TTorrentDownloadStatus }): void;
  deleteDownloadHistoryById(downloadId: TTorrentDownloadKey): void;
  clearDownloadHistory(): void;

  // 2.4 用户信息 ( utils/userInfo )
  getSiteUserInfoResult(siteId: TSiteID): IUserInfo;
  setSiteLastUserInfo(userInfo: IUserInfo): void;
  cancelUserInfoQueue(): void;
  getSiteUserInfo(siteId: TSiteID): Record<string, IUserInfo>;
  removeSiteUserInfo(data: { siteId: TSiteID; date: string[] }): void;

  // 2.4.1 静态、低频站点签到
  runSiteSignIn(siteId: TSiteID | { siteId: TSiteID; force?: boolean }): ISiteSignInResult;

  // 2.5 社交信息 ( utils/socialInformation )
  getSocialInformation(data: { site: TSupportSocialSite$1; sid: string }): ISocialInformation;
  queryMovieSuggestions(data: { query: string; count?: number; flush?: boolean }): ISocialMovieSuggestionResult;
  getMovieSuggestionDetails(data: { item: ISocialMovieSuggestion }): { item: ISocialMovieSuggestion };
  getMovieEntity(data: IMovieEntityRequest): IMovieEntityResponse;
  getSocialRecommendations(data?: {
    flush?: boolean;
    enrichment?: "all" | "none" | "visible";
  }): ISocialRecommendationsResult;
  getSocialRecommendationItem(data: { item: ISocialRecommendationItem; enrichment?: "all" | "visible" }): {
    item: ISocialRecommendationItem;
  };
  clearSocialInformationCache(): void;
  clearMovieEntityCache(): void;
  getMovieEntityCacheStats(): IMovieEntityCacheStats;

  // 2.5 AI 辅助：通过外部 MCP bridge 执行用户主动触发的请求。
  runAiAssistant(data: IAiAssistRequest): IAiAssistResponse;
  confirmMcpAction(data: { confirmationId: string; capability: string; input: Record<string, unknown> }): { ok: boolean; result?: unknown; error?: string };
  cancelMcpAction(data: { confirmationId: string }): boolean;
  getMcpPendingConfirmations(): IMcpConfirmationExecution[];
  getMcpOperations(data?: { limit?: number; offset?: number; status?: "pending" | "running" | "done" | "failed" | "unknown" }): Array<{
    operationId: string; capability: string; source: string; summary: string; createdAt: number; updatedAt: number;
    status: string; result?: { status?: string; success?: boolean; totalCount?: number; successCount?: number; failedCount?: number; skippedCount?: number }; error?: { code: string; message: string };
  }>;
  getMcpBridgeStatus(): IMcpBridgeStatus;
  testMcpBridge(): IMcpBridgeStatus;
  syncMcpBridgeConfig(): void;
  setMcpPageContext(data: import("@/shared/mcpBridge.ts").IMcpPageContextRegistration): void;
  setMcpUserDataRefreshProgress(data: IMcpUserDataRefreshProgress | null): void;
  consumeMcpSearchPresentation(token: string): IMcpSearchPresentationPayload | { status: "pending" | "expired" } | undefined;
  clearMcpSearchViewFilter(data: { instanceId: string }): boolean;
  /** Execute a stable business command shared by UI and MCP. */
  executePtpCommand(data: IMcpCommandRequest): unknown;

  // 2.6 备份/恢复 ( utils/backup )
  exportBackupData(data: {
    backupServerId: string | "local";
    backupFields: TBackupFields[];
    trigger?: TBackupTrigger;
  }): IBackupExportResult;
  runBackup(data: { backupServerId: string; trigger?: TBackupTrigger }): boolean;
  cancelBackupRetry(data: string): boolean;
  getBackupHistory(data: string): IClassifiedBackupFile[];
  previewBackupCleanup(data: {
    backupServerId: string;
    includeLegacyOnce?: boolean;
    protectedPaths?: string[];
  }): IBackupCleanupPreview;
  executeBackupCleanup(data: IBackupCleanupRequest): IBackupCleanupResult;
  prepareBackupCleanup(data: IBackupCleanupRequest & { mode: "automatic" | "manual" }): string;
  resumeBackupCleanup(data: { backupServerId: string; runId: string }): IBackupCleanupResult;
  deleteBackupHistory(data: { backupServerId: string; path: string }): boolean;
  restoreBackupData(data: { restoreData: IBackupData; restoreOptions?: IRestoreOptions }): boolean;
  importPtppLegacyBackup(data: IPtppLegacyBackupImportPayload): IPtppLegacyBackupImportResult;
  getRemoteBackupData(data: { backupServerId: string; path: string; decryptKey?: string }): IBackupData;

  // 2.7 辅种任务 ( utils/keepUploadTask )
  getKeepUploadTasks(): IKeepUploadTask[];
  getKeepUploadTaskById(taskId: TKeepUploadTaskKey): IKeepUploadTask;
  createKeepUploadTask(task: IKeepUploadTask): void;
  updateKeepUploadTask(task: IKeepUploadTask): void;
  deleteKeepUploadTask(taskId: TKeepUploadTaskKey): void;
  clearKeepUploadTasks(): void;

  // 2.8 Lightweight list queries (for CLI discovery)
  getSiteList(): Array<{ id: string; name: string; url: string; offline: boolean }>;
  getDownloaderList(): Array<{ id: string; name: string; type: string; enabled: boolean; address: string }>;

  // 2.9 Native messaging bridge control
  nativeBridgeGetStatus(): BridgeStatus;
  nativeBridgeSetEnabled(data: boolean): BridgeStatus;
  nativeBridgeReconnect(): BridgeStatus;
}

// 全局消息处理函数映射
const messageMaps: Partial<ProtocolMap> = {};

/**
 * 为 sendMessage 和 onMessage 创建一个包装器
 * 如果 sendMessage 和 onMessage 对应的 type 是在同一个 tab 中创建的，则直接调用，不然传递给 chrome.{runtime, tab}.sendMessage
 * 有效避免 chrome 中 background 是 server worker + offscreen, 而 firefox 中是 background script
 * 而导致的 chrome.runtime.sendMessage 无响应的问题
 */
function createMessageWrapper<PM extends ProtocolMap>(original: {
  sendMessage: <K extends keyof PM>(type: K, data: Parameters<PM[K]>[0]) => Promise<ReturnType<PM[K]>>;
  onMessage: <K extends keyof PM>(
    type: K,
    handler: (message: { data: Parameters<PM[K]>[0] }) => void | Promise<ReturnType<PM[K]>>,
  ) => void;
}) {
  // 包装后的 onMessage：将异步处理函数存入 messageMaps
  const wrappedOnMessage = <K extends keyof PM>(
    type: K,
    handler: (message: { data: Parameters<PM[K]>[0] }) => void | Promise<ReturnType<PM[K]>>,
  ) => {
    // @ts-expect-error
    messageMaps[type] = handler;
    original.onMessage(type, handler);
  };

  // 包装后的 sendMessage：优先使用 messageMaps 中的异步处理函数
  const wrappedSendMessage = async <K extends keyof PM>(
    type: K,
    data: Parameters<PM[K]>[0],
  ): Promise<ReturnType<PM[K]>> => {
    // @ts-expect-error
    const localHandler = messageMaps[type] as PM[K] | undefined;

    if (__BROWSER__ == "firefox" && typeof data !== "undefined") {
      data = JSON.parse(JSON.stringify(data)); // 为 firefox 深拷贝数据，避免传递 proxy 出现的 DataCloneError
    }

    if (localHandler) {
      return await localHandler({ data }); // 执行本地异步处理
    }

    return await original.sendMessage(type, data); // 执行远程异步调用
  };

  return {
    sendMessage: wrappedSendMessage,
    onMessage: wrappedOnMessage,
  };
}

export const { sendMessage, onMessage } = createMessageWrapper(
  defineExtensionMessaging<ProtocolMap>({
    logger: __BROWSER__ == "firefox" || isDebug ? console : undefined,
  }),
);
