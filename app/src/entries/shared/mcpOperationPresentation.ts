export type TMcpOperationOutcomeKey = "success" | "failed" | "partial" | "cancelled" | "expired" | "rejected" | "running" | "unknown" | "pending" | "queued";

const successStatuses = new Set(["applied", "executed", "success", "completed", "updated", "created", "deleted", "cleared", "queued", "no_change"]);
const failedStatuses = new Set(["failed", "error", "conflict", "invalid", "not_found", "partial_failure", "cancelled", "canceled", "expired", "rejected"]);

export function mcpOperationOutcomeKey(item: {
  status?: string;
  error?: { code?: string };
  result?: Record<string, unknown>;
}): TMcpOperationOutcomeKey {
  const code = item.error?.code;
  const resultStatus = typeof item.result?.status === "string" ? item.result.status : undefined;
  if (code === "cancelled" || code === "canceled" || resultStatus === "cancelled" || resultStatus === "canceled") return "cancelled";
  if (code === "expired" || resultStatus === "expired") return "expired";
  if (code === "rejected" || resultStatus === "rejected") return "rejected";
  if (code === "partial_failure" || resultStatus === "partial_failure") return "partial";
  if (resultStatus && failedStatuses.has(resultStatus)) return "failed";
  if (resultStatus === "unknown") return "unknown";
  // A terminal journal status is authoritative over a success-looking nested
  // transport envelope (for example failed -> executed).
  if (item.status === "failed") return "failed";
  if (item.status === "unknown") return "unknown";
  if (item.status === "pending") return "pending";
  if (item.status === "running") return "running";
  if (resultStatus === "queued") return "queued";
  if (resultStatus && successStatuses.has(resultStatus)) return "success";
  if (resultStatus === "pending" || resultStatus === "confirmation_required" || resultStatus === "proposal") return "pending";
  if (resultStatus === "running") return "running";
  return item.status === "done" ? "success" : "unknown";
}

export interface IMcpConfirmationOutcome {
  succeeded: boolean;
  terminal: boolean;
  expired: boolean;
  status?: string;
  error?: string;
}

function collectStatuses(value: unknown, statuses: string[] = [], depth = 0): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 8) return statuses;
  const record = value as Record<string, unknown>;
  if (record.success === false || (typeof record.failedCount === "number" && record.failedCount > 0)) statuses.push("partial_failure");
  if (record.success === true) statuses.push("success");
  if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
    const code = (record.error as Record<string, unknown>).code;
    if (typeof code === "string") statuses.push(code);
  }
  if (typeof record.status === "string") statuses.push(record.status);
  if (typeof record.result === "object") collectStatuses(record.result, statuses, depth + 1);
  if (typeof record.operation === "object") collectStatuses(record.operation, statuses, depth + 1);
  return statuses;
}

/** A transport-level ok is not proof that the requested business operation succeeded. */
export function inspectMcpConfirmationOutcome(response: {
  ok: boolean;
  result?: unknown;
  error?: string;
}): IMcpConfirmationOutcome {
  const statuses = response.result === true ? ["success"] : collectStatuses(response.result);
  const root = response.result && typeof response.result === "object" && !Array.isArray(response.result)
    ? response.result as Record<string, unknown>
    : undefined;
  if (root?.status === "failed" || root?.status === "unknown") statuses.unshift(root.status);
  const status = statuses.find((item) => failedStatuses.has(item)) ?? [...statuses].reverse().find((item) => item !== "executed");
  const failed = statuses.find((item) => failedStatuses.has(item));
  const uncertain = statuses.some((item) => item === "unknown" || item === "pending" || item === "running" || item === "confirmation_required" || item === "proposal");
  const succeeded = response.ok && !failed && !uncertain && statuses.some((item) => successStatuses.has(item));
  const findNestedError = (value: unknown, depth = 0): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value) || depth > 8) return undefined;
    const record = value as Record<string, unknown>;
    const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>).message
      : undefined;
    return typeof error === "string" ? error : findNestedError(record.result, depth + 1) ?? findNestedError(record.operation, depth + 1);
  };
  const nestedError = findNestedError(response.result);
  const expired = statuses.some((item) => ["expired", "not_found", "cancelled", "canceled"].includes(item))
    || /expired|过期|已取消/i.test((typeof nestedError === "string" ? nestedError : "") + " " + (response.error ?? ""));
  const terminal = !statuses.some((item) => ["pending", "running", "confirmation_required", "proposal"].includes(item));
  return {
    succeeded,
    terminal,
    expired,
    ...(status ? { status } : {}),
    ...(typeof nestedError === "string" ? { error: nestedError } : response.error ? { error: response.error } : {}),
  };
}

// User-facing operation names. Capability descriptions are written for the
// model (arguments, tokens, limits) and must not be shown as audit labels.
const operationLabels: Record<string, string> = {
  "ui.open": "打开 PTPP 页面",
  "ui.navigation": "打开 PTPP 页面",
  "ui.theme.set": "修改界面主题",
  "help.open": "打开帮助页面",
  "browser.open_options": "打开 PTPP 页面",
  "browser.search_selection": "按关键词搜索",
  "browser.search_movie": "按影片搜索",
  "browser.push_link": "推送下载链接",
  "user_data.refresh": "刷新站点用户数据",
  "user_data.refresh_batch": "批量刷新站点用户数据",
  "user_data.cancel_refresh": "取消用户数据刷新队列",
  "user_data.history_delete": "删除站点用户数据历史",
  "signin.run": "执行站点签到",
  "sites.open": "打开站点页面",
  "search.start": "开始资源搜索",
  "search.present": "展示搜索结果",
  "search.filter": "筛选搜索结果",
  "search.display": "调整搜索结果显示",
  "search.cancel": "取消搜索",
  "search.pause": "暂停搜索",
  "search.resume": "继续搜索",
  "search.retry": "重试搜索",
  "settings.apply_patch": "应用设置修改",
  "snapshots.create": "创建搜索快照",
  "snapshots.open": "打开搜索快照",
  "snapshots.rename": "重命名搜索快照",
  "snapshots.delete": "删除搜索快照",
  "snapshots.clear": "清空搜索快照",
  "downloads.submit": "提交下载任务",
  "collections.remove": "删除收藏项目",
  "collections.update": "修改收藏项目",
  "collections.clear": "清空收藏项目",
  "collections.group_create": "创建收藏分组",
  "collections.group_update": "修改收藏分组",
  "collections.group_delete": "删除收藏分组",
  "collections.group_assign": "调整收藏分组成员",
  "collections.group_default": "设置默认收藏分组",
  "download_history.delete": "删除下载历史",
  "download_history.clear": "清空下载历史",
  "download_history.retry": "重新排队下载历史",
  "reseed.create": "创建辅种任务",
  "reseed.delete": "删除辅种任务",
  "reseed.clear": "清空辅种任务",
  "reseed.update": "修改辅种任务下载设置",
  "reseed.set_base": "切换辅种任务基准种子",
  "reseed.send": "推送辅种任务种子",
  "reseed.copy_links": "复制辅种任务链接",
  "downloaders.pause": "暂停下载器任务",
  "downloaders.resume": "继续下载器任务",
  "downloaders.delete": "删除下载器任务",
  "downloader_configs.save": "保存下载器配置",
  "downloader_configs.enabled": "启用或停用下载服务器",
  "downloader_configs.delete": "删除下载器配置并清理绑定",
  "download_defaults.save": "设置默认下载服务器",
  "site_configs.save": "保存站点设置",
  "site_configs.delete": "删除站点配置并清理关联",
  "site_download_profiles.save": "保存站点下载绑定",
  "site_download_profiles.delete": "删除站点下载绑定",
  "search_solutions.save": "保存搜索方案",
  "search_solutions.enabled": "启用或停用搜索方案",
  "search_solutions.default": "设置默认搜索方案",
  "search_solutions.copy": "复制搜索方案",
  "search_solutions.delete": "删除搜索方案",
  "search_solutions.import": "导入搜索方案",
  "search_solutions.export": "导出搜索方案",
  "backup_servers.save": "保存备份服务器配置",
  "backup_servers.enabled": "启用或停用自动备份",
  "backup_servers.delete": "删除备份服务器配置",
  "backup_retention.save": "保存备份保留策略",
  "backups.run": "启动手动备份",
  "backups.cancel_retry": "取消备份重试",
  "backups.delete": "删除远程备份文件",
  "backups.cleanup": "执行备份清理",
  "backups.cleanup_resume": "继续备份清理",
  "backups.restore": "恢复备份数据",
  "backups.export": "导出备份文件",
  "files.export": "保存导出文件",
  "files.release": "释放临时文件",
  "content.selection": "调整页面种子选择",
  "content.download": "推送页面种子",
  "content.copy_links": "复制页面种子链接",
  "content.collection": "切换种子收藏",
  "content.search": "从页面发起搜索",
  "content.toolbar_position": "调整工具栏位置",
  "operations.cancel": "取消待确认操作",
};

/** Prefer a curated label; command records already store a user-facing summary. */
export function mcpOperationLabel(capability: string | undefined, summary?: string): string {
  const id = (capability ?? "").replace(/^ptpp\./, "");
  if (!id.startsWith("command.") && operationLabels[id]) return operationLabels[id];
  return summary?.trim() || operationLabels[id.replace(/^command\./, "")] || capability || "";
}

const sourceLabels: Record<string, string> = { ui: "页面操作", mcp: "MCP", ai: "AI 助手", scheduler: "定时任务" };
export function mcpOperationSourceLabel(source: string | undefined): string {
  return (source && sourceLabels[source]) || source || "";
}

const diffPathLabels: Record<string, string> = {
  fields: "数据范围",
  backupServerId: "备份服务器",
  keepExistUserInfo: "保留现有用户数据",
  expandCookieMinutes: "Cookie 延期（分钟）",
  fileKeys: "备份文件",
  runId: "清理任务",
  taskIds: "辅种任务",
  tasks: "辅种任务数",
  downloadTarget: "下载目标",
  items: "种子数量",
  mode: "推送范围",
  links: "链接",
  enabled: "启用状态",
  theme: "界面主题",
  downloader: "下载服务器",
  defaultSolutionId: "默认搜索方案",
  newSolution: "新方案名称",
  solutionIds: "搜索方案",
  fileRef: "导入文件",
  selection: "选择",
  siteDownloadProfiles: "站点下载绑定",
};

type DiffEntry = { path: string; before?: unknown; after?: unknown };
/** Drop internal concurrency guards and translate known field names for display only. */
export function visibleMcpConfirmationDiff(diff: unknown): DiffEntry[] {
  if (!Array.isArray(diff)) return [];
  return diff
    .filter((entry): entry is DiffEntry => Boolean(entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string"))
    .filter((entry) => entry.path !== "revision")
    .map((entry) => ({ ...entry, path: diffPathLabels[entry.path] ?? entry.path }));
}