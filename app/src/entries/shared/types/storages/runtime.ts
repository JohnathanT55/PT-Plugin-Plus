/**
 * 此文件描述选项页当前运行态。
 *
 * 普通搜索词、结果和影片身份不写入磁盘型扩展存储或 IndexedDB。已完成的普通搜索
 * 可短暂保存在按 tab 隔离的 chrome.storage.session 中，以支持页面刷新；只有用户主动创建
 * 搜索快照才会持久化完整搜索数据，且关闭 tab 或过期后清除临时副本。
 */
import type { VNodeProps } from "vue";
import type { VSnackbar } from "vuetify/components";
import type { ISearchResult, ITorrent, TSiteID } from "@ptd/site";
import type { IMediaServerItem, IMediaServerSearchResult } from "@ptd/mediaServer";
import type { IMovieSearchIdentity } from "@ptd/social";
import type { SearchFilters, SearchSort } from "../../searchView.ts";

import type { TMediaServerKey, TSearchSnapshotKey, TSolutionKey } from "./metadata.ts";

export type TSearchSolutionKey = `${TSiteID}|$|${TSolutionKey}`;

export interface ISearchResultTorrent extends ITorrent {
  uniqueId: string; // 每个种子的uniqueId，由 `${site}-${id}` 组成
  solutionId: TSolutionKey; // 对应搜索方案的id
  solutionKey: TSearchSolutionKey; // 对应搜索方案的key，由 `${site}-${solutionId}` 组成
}

export interface ISearchPlanStatus extends Pick<ISearchResult, "status" | "statusMsg"> {
  siteId: TSiteID;
  searchEntryName: string;
  searchEntry: Record<string, any>;
  queueAt?: number;
  queuePriority?: number;
  startAt?: number;
  endAt?: number;
  costTime?: number;
  count?: number;
}

export interface ISearchData {
  snapshot?: TSearchSnapshotKey; // 是否是一个搜索快照
  isSearching: boolean; // 是否正在搜索
  // 该搜索相关时间情况
  startAt: number;
  endAt?: number; // 搜索结束时间

  // 该搜索相关的搜索条件
  searchKey: string;
  searchPlanKey: string;
  // Current movie identity stays in volatile runtime/session state unless the user
  // explicitly saves this search as a snapshot.
  movieIdentity?: IMovieSearchIdentity;
  // Only MCP-presented results have job-scoped references. Never save these in a snapshot.
  mcpSource?: {
    jobId: string;
    refsByRow: Record<string, string>;
    filters?: SearchFilters;
    sort?: SearchSort;
    totalResults?: number;
    presentationTruncated?: boolean;
    jobTruncated?: boolean;
  };

  // 该搜索相关的搜索结果
  searchPlan: Record<TSearchSolutionKey, ISearchPlanStatus>;
  searchResult: ISearchResultTorrent[];
}

export type SnackbarMessageOptions = Partial<
  Omit<
    VSnackbar["$props"],
    | "modelValue"
    | "onUpdate:modelValue"
    | "activator"
    | "activatorProps"
    | "closeDelay"
    | "openDelay"
    | "openOnClick"
    | "openOnFocus"
    | "openOnHover"
    | "$children"
    | "v-slots"
    | `v-slot:${string}`
    | keyof VNodeProps
  >
>;

export interface IRuntimePiniaStorageSchema {
  search: ISearchData;
  pendingMovieIdentity?: IMovieSearchIdentity;
  userInfo: {
    flushPlan: Record<TSiteID, boolean>;
  };
  mediaServerSearch: {
    isSearching: boolean; // 是否正在搜索
    searchKey: string;
    searchStatus: Record<TMediaServerKey, Omit<IMediaServerSearchResult, "items"> & { canLoadMore?: boolean }>; // 搜索状态
    searchResult: IMediaServerItem[];
  };
  uiGlobalSnakebar: SnackbarMessageOptions[]; // https://vuetifyjs.com/en/components/snackbar-queue/#props-model-value
}
