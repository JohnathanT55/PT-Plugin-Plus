import {
  EResultParseStatus,
  getDefinedSiteMetadata,
  getNextLevelUnMet,
  type ILevelRequirement,
  type IUserInfo,
} from "@ptd/site";
import {
  normalizeJoinTime,
  projectLevelStats,
  projectRegistrationProgress,
  redactMcpText,
} from "@/shared/mcpRedaction.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import {
  countMcpChartExportPoints,
  createChartExportPayload,
  renderMcpChartPng,
  validateMcpChartExport,
} from "../mcpChartExport.ts";
import { mcpLocalReferences } from "../mcpLocalReferences.ts";
import {
  mcpHistoryMetricFields,
  projectHistoryRows,
  projectStatisticChart,
  projectTimelineChart,
  resolveHistoryMetric,
  summarizeHistoryRows,
} from "../mcpUserDataAnalytics.ts";
import { createUserDataRefreshController } from "../mcpUserDataRefresh.ts";
import {
  type IMcpBusinessCapabilityDef,
  type TMcpHandler,
  type TMcpMessage,
  objectSchema,
  pagedOutputSchema,
  paginate,
  paginationProperties,
} from "./schemas.ts";

const numericUserFields = [
  "totalTraffic",
  "downloaded",
  "uploaded",
  "trueDownloaded",
  "trueUploaded",
  "trueRatio",
  "ratio",
  "seeding",
  "seedingSize",
  "seedingTime",
  "averageSeedingTime",
  "bonus",
  "seedingBonus",
  "bonusPerHour",
  "seedingBonusPerHour",
  "uploads",
  "leeching",
  "snatches",
  "posts",
  "adoptions",
  "hnrUnsatisfied",
  "hnrPreWarning",
] as const;

function numericProjection(value: Record<string, unknown>) {
  const output: Record<string, number> = {};
  for (const key of numericUserFields) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      if ((key === "trueUploaded" || key === "trueDownloaded" || key === "trueRatio") && candidate === 0) continue;
      output[key] = candidate;
    }
  }
  return output;
}

function requirementProjection(requirement: ILevelRequirement | undefined): Record<string, unknown> | undefined {
  if (!requirement) return undefined;
  const output: Record<string, unknown> = { name: requirement.name };
  for (const key of numericUserFields) {
    const value = requirement[key];
    if (typeof value === "number" && Number.isFinite(value)) output[key] = value;
    else if (typeof value === "string" && value.length <= 64) output[key] = value;
    else if (Array.isArray(value) && value.length <= 2 && value.every((item) => typeof item === "number")) {
      output[key] = value;
    }
  }
  if (requirement.interval && typeof requirement.interval === "string") output.interval = requirement.interval;
  return output;
}

async function projectUser(siteId: string, userInfo: IUserInfo | undefined): Promise<Record<string, unknown>> {
  if (!userInfo || typeof userInfo !== "object") return { siteId, available: false };
  const metadata = await getDefinedSiteMetadata(siteId);
  const levelRequirements = (metadata.levelRequirements ?? []) as ILevelRequirement[];
  const cloned = { ...userInfo, joinTime: normalizeJoinTime(userInfo.joinTime) };
  const unmet = getNextLevelUnMet(cloned, levelRequirements);
  const nextLevel = unmet.level as ILevelRequirement | undefined;
  const { level, levelName, status, updateAt, joinTime } = userInfo as Record<string, unknown>;
  const registration = projectRegistrationProgress(nextLevel?.interval, joinTime, unmet.interval);
  const unmetStats = projectLevelStats(unmet) ?? {};
  if (registration.registrationStatus === "unavailable") delete unmetStats.interval;
  const next = nextLevel
    ? {
        // A future registration threshold is still a real unmet requirement;
        // expectedAt explains when it will be met rather than contradicting it.
        status: Object.keys(unmet).some((key) => key !== "level") ? "incomplete" : "met",
        requirements: requirementProjection(nextLevel),
        unmet: { ...unmetStats },
        ...registration,
      }
    : { status: "max-or-unknown" };
  return {
    siteId,
    available: true,
    status,
    updatedAt: typeof updateAt === "number" ? updateAt : undefined,
    joinedAt: normalizeJoinTime(joinTime),
    statistics: { level: levelName ?? level, ...numericProjection(userInfo as Record<string, unknown>) },
    nextLevel: next,
  };
}

const refreshStatusOutputSchema = objectSchema({
  jobId: { type: "string" },
  status: { type: "string" },
  totalCount: { type: "integer" },
  successCount: { type: "integer" },
  failedCount: { type: "integer" },
  skippedCount: { type: "integer" },
  cancelledCount: { type: "integer" },
  items: { type: "array", items: { type: "object" } },
});

const historyFilterProperties = {
  siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
  from: { type: "string", maxLength: 32 },
  to: { type: "string", maxLength: 32 },
};

export const userDataDefinitions: IMcpBusinessCapabilityDef[] = [
  {
    id: "ptpp.sites.list",
    kind: "query",
    description: "读取已配置站点的非敏感摘要。",
    inputSchema: objectSchema(paginationProperties),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.user_data.get",
    kind: "query",
    description: "读取站点统计、等级要求与下一等级差额。",
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      ...paginationProperties,
    }),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.user_data.refresh",
    kind: "action",
    description: "刷新单个站点用户数据。",
    inputSchema: objectSchema({ siteId: { type: "string", minLength: 1 } }, ["siteId"]),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.user_data.refresh_batch",
    kind: "action",
    description: "按指定站点批量刷新用户数据并返回逐站结果；不返回 Cookie、URL 或凭据。",
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 50 },
      all: { type: "boolean" },
    }),
    outputSchema: refreshStatusOutputSchema,
  },
  {
    id: "ptpp.user_data.refresh_status",
    kind: "query",
    description: "读取用户数据批量刷新进度、逐站结果或取消状态。",
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 } }, ["jobId"]),
    outputSchema: refreshStatusOutputSchema,
  },
  {
    id: "ptpp.user_data.cancel_refresh",
    kind: "action",
    description: "取消指定用户数据批量刷新中尚未开始的站点。",
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 } }, ["jobId"]),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.user_data.timeline",
    kind: "query",
    description: "读取用户数据历史时间线的脱敏指标；不返回用户名、用户 ID、Cookie 或站点地址。",
    inputSchema: objectSchema({ ...historyFilterProperties, ...paginationProperties }),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.user_data.statistic",
    kind: "query",
    description: "读取用户数据历史统计汇总的脱敏指标；不返回用户名、用户 ID、Cookie 或站点地址。",
    inputSchema: objectSchema(historyFilterProperties),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.charts.timeline",
    kind: "query",
    description: "返回可直接绘制折线图的脱敏时间序列；不返回用户名、用户 ID、Cookie 或站点地址。",
    inputSchema: objectSchema({
      ...historyFilterProperties,
      metric: { type: "string", enum: [...mcpHistoryMetricFields] },
      chartType: { type: "string", enum: ["line"] },
      ...paginationProperties,
    }),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.charts.statistic",
    kind: "query",
    description: "返回可直接绘制柱状图的脱敏站点汇总；不返回用户名、用户 ID、Cookie 或站点地址。",
    inputSchema: objectSchema({
      ...historyFilterProperties,
      metric: { type: "string", enum: [...mcpHistoryMetricFields] },
      chartType: { type: "string", enum: ["bar"] },
    }),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.charts.export",
    kind: "query",
    description:
      "在扩展本地生成 PNG 图表并返回短期 outputRef；图片正文不会经过 MCP。结果最多 120 个数据点、12 个站点，需另行使用确认式 files.export 保存。",
    inputSchema: objectSchema(
      {
        chartType: { type: "string", enum: ["line", "bar"] },
        metric: { type: "string", enum: [...mcpHistoryMetricFields] },
        siteIds: { type: "array", items: { type: "string" }, maxItems: 12 },
        from: { type: "string", maxLength: 32 },
        to: { type: "string", maxLength: 32 },
      },
      ["chartType", "metric"],
    ),
    outputSchema: { type: "object" },
  },
];

export function registerUserDataHandlers(
  handlers: Map<import("@/shared/mcpBridge.ts").TMcpCapabilityName, TMcpHandler>,
  sendMessage: TMcpMessage,
  onRefreshProgress?: (progress: IMcpUserDataRefreshProgress) => void,
) {
  const refreshController = createUserDataRefreshController<IUserInfo>({
    onProgress: onRefreshProgress,
    execute: async (siteId) => (await sendMessage("getSiteUserInfoResult", siteId)) as IUserInfo,
    isSuccess: (result) => result?.status === EResultParseStatus.success,
    project: (siteId, result) => projectUser(siteId, result),
    errorMessage: (error) => (error instanceof Error ? redactMcpText(error.message, 240) : "refresh failed"),
  });

  handlers.set("ptpp.sites.list", async (input) => {
    const sites = (await sendMessage("getSiteList")) as Array<{ id: string; name: string; offline: boolean }>;
    return paginate(
      sites.map(({ id, name, offline }) => ({ id, name, offline })),
      input,
    );
  });

  handlers.set("ptpp.user_data.get", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const requested = Array.isArray(value.siteIds)
      ? value.siteIds.filter((site): site is string => typeof site === "string")
      : [];
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const siteIds = requested.length ? requested : Object.keys(metadata?.lastUserInfo ?? {});
    const items = await Promise.all(siteIds.map((siteId) => projectUser(siteId, metadata?.lastUserInfo?.[siteId])));
    return paginate(items, input);
  });

  handlers.set("ptpp.user_data.refresh", async (input) => {
    const siteId =
      input && typeof input === "object" && typeof (input as Record<string, unknown>).siteId === "string"
        ? ((input as Record<string, unknown>).siteId as string)
        : "";
    if (!siteId) throw new Error("siteId is required");
    const result = await sendMessage("getSiteUserInfoResult", siteId);
    return await projectUser(siteId, result);
  });

  handlers.set("ptpp.user_data.refresh_batch", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    if (value.siteIds !== undefined && !Array.isArray(value.siteIds)) throw new Error("siteIds must be an array");
    const rawSiteIds = value.siteIds as unknown[] | undefined;
    if (rawSiteIds?.some((site) => typeof site !== "string" || !site.trim())) {
      throw new Error("siteIds must contain non-empty strings");
    }
    if (value.all !== undefined && typeof value.all !== "boolean") throw new Error("all must be boolean");
    if (value.all === true && rawSiteIds !== undefined) throw new Error("Choose all or siteIds, not both");
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const configuredSiteIds = Object.keys(metadata?.sites ?? {});
    const requested = rawSiteIds?.map((site) => (site as string).trim()) ?? [];
    const siteIds = value.all === true ? configuredSiteIds : [...new Set(requested)];
    if (!siteIds.length) throw new Error("siteIds must contain at least one site");
    if (siteIds.length > 50) throw new Error("A refresh batch cannot contain more than 50 sites");
    const unknown = siteIds.filter((siteId) => !Object.prototype.hasOwnProperty.call(metadata?.sites ?? {}, siteId));
    if (unknown.length) throw new Error("Unknown configured site in refresh batch");
    const siteList = (await sendMessage("getSiteList")) as Array<{ id?: unknown; offline?: unknown }>;
    const offlineIds = new Set(
      siteList.filter((site) => site?.offline === true).map((site) => (typeof site.id === "string" ? site.id : "")),
    );
    const skipReasons: Record<string, "disabled" | "offline"> = {};
    for (const siteId of siteIds) {
      if (metadata.sites[siteId]?.allowQueryUserInfo === false) skipReasons[siteId] = "disabled";
      else if (metadata.sites[siteId]?.isOffline === true || offlineIds.has(siteId)) skipReasons[siteId] = "offline";
    }
    return refreshController.start({ siteIds, skipReasons });
  });

  handlers.set("ptpp.user_data.refresh_status", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    if (typeof value.jobId !== "string" || !value.jobId.trim()) throw new Error("jobId is required");
    const snapshot = refreshController.status(value.jobId.trim());
    return snapshot ?? { status: "expired", jobId: value.jobId.trim() };
  });

  handlers.set("ptpp.user_data.cancel_refresh", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    if (typeof value.jobId !== "string" || !value.jobId.trim()) throw new Error("jobId is required");
    const snapshot = refreshController.cancel(value.jobId.trim());
    return snapshot ?? { status: "expired", jobId: value.jobId.trim() };
  });

  const loadHistoryRows = async (input: unknown) => {
    const store = ((await sendMessage("getExtStorage", "userInfo")) ?? {}) as Record<string, Record<string, unknown>>;
    return projectHistoryRows(store, input);
  };

  handlers.set("ptpp.user_data.timeline", async (input) => {
    const rows = await loadHistoryRows(input);
    return { ...paginate(rows, input), metricFields: [...mcpHistoryMetricFields] };
  });

  handlers.set("ptpp.user_data.statistic", async (input) => {
    const rows = await loadHistoryRows(input);
    return summarizeHistoryRows(rows);
  });

  handlers.set("ptpp.charts.timeline", async (input) => {
    const rows = await loadHistoryRows(input);
    const metric = resolveHistoryMetric(
      input && typeof input === "object" ? (input as Record<string, unknown>).metric : undefined,
      "uploaded",
    );
    const currentPage = paginate(rows, input);
    return projectTimelineChart(currentPage, metric);
  });

  handlers.set("ptpp.charts.statistic", async (input) => {
    const rows = await loadHistoryRows(input);
    const metric = resolveHistoryMetric(
      input && typeof input === "object" ? (input as Record<string, unknown>).metric : undefined,
      "uploaded",
    );
    const summary = summarizeHistoryRows(rows);
    return projectStatisticChart(summary, metric);
  });

  handlers.set("ptpp.charts.export", async (input) => {
    const value = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
    if (value.chartType !== "line" && value.chartType !== "bar") throw new Error("chartType must be line or bar");
    const metric = resolveHistoryMetric(value.metric, "uploaded");
    const rows = await loadHistoryRows(input);
    const sites = new Set(rows.map((row) => row.siteId));
    if (sites.size > 12) {
      throw new Error("chart export supports at most 12 sites; provide a narrower siteIds selection");
    }
    const payload = createChartExportPayload(value.chartType, metric, rows);
    validateMcpChartExport(payload);
    const base64 = await renderMcpChartPng(
      payload,
      value.chartType === "line" ? "User Data Timeline" : "User Data Statistics",
    );
    const filename = value.chartType === "line" ? "ptpp-user-data-timeline.png" : "ptpp-user-data-statistic.png";
    const output = mcpLocalReferences.put("output", { text: base64, mimeType: "image/png", filename });
    return {
      status: "preview",
      chartType: value.chartType,
      metric,
      siteCount: sites.size,
      dataPointCount: countMcpChartExportPoints(payload),
      outputRef: output.ref,
      outputExpiresAt: output.expiresAt,
      fileCreated: false,
      localFileRequired: true,
    };
  });
}
