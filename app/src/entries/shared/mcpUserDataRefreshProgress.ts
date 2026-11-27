/** Transient presentation state shared by the offscreen document and My Data tabs. */
export const MCP_USER_DATA_REFRESH_PROGRESS_KEY = "mcpUserDataRefreshProgress";

export type RefreshItemStatus = "queued" | "running" | "success" | "failed" | "skipped" | "cancelled";

export interface IMcpUserDataRefreshProgress {
  jobId: string;
  updatedAt: number;
  expiresAt: number;
  items: Array<{ siteId: string; status: RefreshItemStatus }>;
}
