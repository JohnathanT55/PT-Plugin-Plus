import type { IMcpSearchPresentationPayload } from "./mcpBridge.ts";
import type { IMcpPageState } from "./mcpPageState.ts";
import type { SearchColumn, SearchFilters, SearchPageSize, SearchSort } from "./searchView.ts";

export const MCP_SEARCH_VIEW_PORT = "ptpp-mcp-search-view-v1";

export interface IMcpSearchViewTarget {
  instanceId: string;
  jobId?: string;
  state?: IMcpPageState;
  /** Private structured filter; the public page snapshot is redacted. */
  filters?: SearchFilters;
}

export interface IMcpSearchViewPatch {
  filters?: SearchFilters;
  sort?: SearchSort;
  columns?: SearchColumn[];
  page?: number;
  itemsPerPage?: SearchPageSize;
  presentation?: IMcpSearchPresentationPayload;
}

export type IMcpSearchViewResolveResult =
  { status: "found"; target: IMcpSearchViewTarget } | { status: "not_open" | "ambiguous" | "conflict" };

export interface IMcpSearchViewApplyResult {
  status: "applied" | "not_open" | "conflict" | "timeout";
  state?: IMcpPageState;
  instanceId?: string;
}

export interface IMcpSearchViewApplyMessage {
  kind: "apply";
  requestId: number;
  jobId?: string;
  patch: IMcpSearchViewPatch;
}

export type McpSearchViewUpdate =
  | { kind: "state"; instanceId: string; state: IMcpPageState; filters?: SearchFilters }
  | { kind: "applied"; requestId: number; state?: IMcpPageState };
