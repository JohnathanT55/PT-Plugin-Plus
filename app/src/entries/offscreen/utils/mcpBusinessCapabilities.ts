import {
  EResultParseStatus,
  getDefinedSiteMetadata,
  getNextLevelUnMet,
  type IUserInfo,
  type ILevelRequirement,
} from "@ptd/site";
import {
  normalizeJoinTime,
  projectLevelStats,
  projectRegistrationProgress,
  redactMcpText,
} from "@/shared/mcpRedaction.ts";
import { projectBackupFile, projectBackupPreview } from "./mcpBackupProjection.ts";
import {
  mcpHistoryMetricFields,
  projectHistoryRows,
  projectStatisticChart,
  projectTimelineChart,
  resolveHistoryMetric,
  summarizeHistoryRows,
} from "./mcpUserDataAnalytics.ts";
import { createUserDataRefreshController } from "./mcpUserDataRefresh.ts";
import {
  countMcpChartExportPoints,
  createChartExportPayload,
  renderMcpChartPng,
  validateMcpChartExport,
} from "./mcpChartExport.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";

import type {
  IMcpCapabilityDescriptor,
  IMcpSearchPresentationPayload,
  TMcpCapabilityName,
} from "@/shared/mcpBridge.ts";
import type { IMcpToolRequest } from "@/shared/mcpBridge.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";

/**
 * Business-facing MCP projections.  This module intentionally does not expose
 * storage records, cookies, usernames, downloader addresses or backup paths.
 * The bridge supplies the message function so this registry remains easy to
 * test without a browser or CDP.
 */
export type TMcpMessage = (type: string, data?: unknown) => Promise<any>;

export interface IMcpBusinessRegistry {
  descriptors: IMcpCapabilityDescriptor[];
  handlers: Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>;
  consumePresentation?: (
    token: string,
  ) => Promise<IMcpSearchPresentationPayload | { status: "pending" | "expired" } | undefined>;
}

type TPage = { offset: number; limit: number };

type TJsonSchema = Record<string, unknown>;

const paginationProperties: TJsonSchema = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

const objectSchema = (properties: TJsonSchema, required: string[] = []): TJsonSchema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const businessSchemas: Partial<Record<TMcpCapabilityName, { inputSchema: TJsonSchema; outputSchema: TJsonSchema }>> = {
  "ptpp.sites.list": {
    inputSchema: objectSchema(paginationProperties),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.user_data.get": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      ...paginationProperties,
    }),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.user_data.refresh": {
    inputSchema: objectSchema({ siteId: { type: "string", minLength: 1 } }, ["siteId"]),
    outputSchema: { type: "object" },
  },
  "ptpp.user_data.refresh_batch": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 50 },
      all: { type: "boolean" },
    }),
    outputSchema: objectSchema({
      jobId: { type: "string" },
      status: { type: "string" },
      totalCount: { type: "integer" },
      successCount: { type: "integer" },
      failedCount: { type: "integer" },
      skippedCount: { type: "integer" },
      cancelledCount: { type: "integer" },
      items: { type: "array", items: { type: "object" } },
    }),
  },
  "ptpp.user_data.refresh_status": {
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 } }, ["jobId"]),
    outputSchema: objectSchema({
      jobId: { type: "string" },
      status: { type: "string" },
      totalCount: { type: "integer" },
      successCount: { type: "integer" },
      failedCount: { type: "integer" },
      skippedCount: { type: "integer" },
      cancelledCount: { type: "integer" },
      items: { type: "array", items: { type: "object" } },
    }),
  },
  "ptpp.user_data.cancel_refresh": {
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 } }, ["jobId"]),
    outputSchema: { type: "object" },
  },
  "ptpp.user_data.timeline": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      from: { type: "string", maxLength: 32 },
      to: { type: "string", maxLength: 32 },
      ...paginationProperties,
    }),
    outputSchema: { type: "object" },
  },
  "ptpp.user_data.statistic": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      from: { type: "string", maxLength: 32 },
      to: { type: "string", maxLength: 32 },
    }),
    outputSchema: { type: "object" },
  },
  "ptpp.charts.timeline": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      from: { type: "string", maxLength: 32 },
      to: { type: "string", maxLength: 32 },
      metric: { type: "string", enum: [...mcpHistoryMetricFields] },
      chartType: { type: "string", enum: ["line"] },
      ...paginationProperties,
    }),
    outputSchema: { type: "object" },
  },
  "ptpp.charts.statistic": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      from: { type: "string", maxLength: 32 },
      to: { type: "string", maxLength: 32 },
      metric: { type: "string", enum: [...mcpHistoryMetricFields] },
      chartType: { type: "string", enum: ["bar"] },
    }),
    outputSchema: { type: "object" },
  },
  "ptpp.charts.export": {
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
  "ptpp.downloaders.list": {
    inputSchema: objectSchema(paginationProperties),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.downloaders.status": {
    inputSchema: objectSchema({ downloaderId: { type: "string", minLength: 1 } }, ["downloaderId"]),
    outputSchema: { type: "object" },
  },
  "ptpp.search.start": {
    inputSchema: objectSchema(
      {
        keyword: { type: "string", minLength: 1, maxLength: 240 },
        siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      },
      ["keyword"],
    ),
    outputSchema: objectSchema({
      jobId: { type: "string" },
      status: { type: "string" },
      createdAt: { type: "integer" },
    }),
  },
  "ptpp.search.status": {
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 } }, ["jobId"]),
    outputSchema: { type: "object" },
  },
  "ptpp.search.results": {
    inputSchema: objectSchema({ jobId: { type: "string", minLength: 1 }, ...paginationProperties }, ["jobId"]),
    outputSchema: { type: "object" },
  },
  "ptpp.signin.status": {
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      ...paginationProperties,
    }),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.signin.run": {
    inputSchema: objectSchema({ siteId: { type: "string", minLength: 1 } }, ["siteId"]),
    outputSchema: objectSchema({
      siteId: { type: "string" },
      siteName: { type: "string" },
      status: { type: "string" },
      error: { type: "string" },
      enabled: { type: "boolean" },
      globalEnabled: { type: "boolean" },
      paused: { type: "boolean" },
      canRun: { type: "boolean" },
      blockedReasons: { type: "array", items: { type: "string" } },
      automaticSupported: { type: "boolean" },
      requiresManual: { type: "boolean" },
      captchaOcr: { type: "boolean" },
      capabilitySource: { type: "string" },
      cooldownMinutes: { type: "integer" },
      cooldownRemainingMs: { type: "integer" },
      lastAttemptAt: { type: "integer" },
      lastSuccessAt: { type: "integer" },
      nextRunAt: { type: "integer" },
      failureCount: { type: "integer" },
      verified: { type: "boolean" },
      evidence: { type: "string" },
      history: { type: "array" },
      observedAt: { type: "integer" },
    }),
  },
  "ptpp.backups.list": {
    inputSchema: objectSchema(paginationProperties),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.backups.history": {
    inputSchema: objectSchema({ backupServerId: { type: "string", minLength: 1 }, ...paginationProperties }, [
      "backupServerId",
    ]),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.backups.files": {
    inputSchema: objectSchema(
      {
        backupServerId: { type: "string", minLength: 1 },
        disposition: { enum: ["keep", "candidate", "protected"] },
        classification: { enum: ["automatic", "manual", "legacy", "otherServer", "temporary", "unverified"] },
        ...paginationProperties,
      },
      ["backupServerId"],
    ),
    outputSchema: objectSchema({
      items: { type: "array", items: { type: "object" } },
      total: { type: "integer" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      nextOffset: { type: "integer" },
    }),
  },
  "ptpp.backups.cleanup_preview": {
    inputSchema: objectSchema(
      { backupServerId: { type: "string", minLength: 1 }, includeLegacyOnce: { type: "boolean" } },
      ["backupServerId"],
    ),
    outputSchema: { type: "object" },
  },
};

function page(input: unknown, defaultLimit = 25): TPage {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const rawOffset = Number(value.offset);
  const rawLimit = Number(value.limit);
  return {
    offset: Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0,
    limit: Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : defaultLimit,
  };
}

function paginate<T>(items: T[], input: unknown) {
  const { offset, limit } = page(input);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    limit,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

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
    else if (Array.isArray(value) && value.length <= 2 && value.every((item) => typeof item === "number"))
      output[key] = value;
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
        unmet: {
          ...unmetStats,
        },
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

function torrentProjection(item: Record<string, unknown>) {
  const output: Record<string, unknown> = {};
  for (const key of [
    "site",
    "id",
    "title",
    "subTitle",
    "time",
    "size",
    "seeders",
    "leechers",
    "completed",
    "comments",
    "category",
    "tags",
  ]) {
    const value = item[key];
    if (typeof value === "string" || typeof value === "number" || (key === "tags" && Array.isArray(value)))
      output[key] = value;
  }
  return output;
}

interface ISearchJob {
  status: "running" | "completed" | "failed";
  createdAt: number;
  results: Record<string, unknown>[];
  failures: Record<string, unknown>[];
  error?: string;
}

/**
 * Project the persisted sign-in state into an AI-friendly, secret-free
 * summary.  Keeping this projection here prevents the assistant from having
 * to infer cooldowns or enabled state from raw metadata records.
 */
function projectSignInState(
  siteId: string,
  record: Record<string, unknown> | undefined,
  siteConfig: Record<string, unknown> | undefined,
  globalConfig: Record<string, unknown> | undefined,
  siteName?: string,
  capability?: Record<string, unknown>,
) {
  const now = Date.now();
  const nextRunAt = typeof record?.nextRunAt === "number" ? record.nextRunAt : undefined;
  const history = Array.isArray(record?.history)
    ? record.history.slice(0, 30).map((entry: any) => ({
        date: typeof entry?.date === "string" ? entry.date : undefined,
        status: typeof entry?.status === "string" ? entry.status : "unknown",
        ...(typeof entry?.attemptedAt === "number" ? { attemptedAt: entry.attemptedAt } : {}),
        ...(typeof entry?.successAt === "number" ? { successAt: entry.successAt } : {}),
        ...(typeof entry?.error === "string" ? { error: redactMcpText(entry.error, 240) } : {}),
      }))
    : [];
  const signInConfig =
    globalConfig?.signIn && typeof globalConfig.signIn === "object"
      ? (globalConfig.signIn as Record<string, unknown>)
      : undefined;
  const enabled = siteConfig?.signInEnabled === true;
  const globalEnabled = signInConfig?.enabled === true;
  const paused = signInConfig?.paused === true;
  const automaticSupported = capability?.automaticSupported !== false;
  const cooldownRemainingMs = nextRunAt ? Math.max(0, nextRunAt - now) : 0;
  const status = typeof record?.status === "string" ? record.status : "unknown";
  const blockedReasons = [
    ...(!automaticSupported ? ["manual-only"] : []),
    ...(!enabled ? ["site-disabled"] : []),
    ...(!globalEnabled ? ["global-disabled"] : []),
    ...(paused ? ["paused"] : []),
    ...(cooldownRemainingMs > 0 ? ["cooldown"] : []),
    ...(status === "needsManual" ? ["needs-manual"] : []),
    ...(status === "notLoggedIn" ? ["not-logged-in"] : []),
    ...(status === "failed" ? ["last-failure"] : []),
    ...(status === "unknown" && !record?.lastAttemptAt ? ["not-run"] : []),
  ];
  return {
    siteId,
    ...(siteName ? { siteName } : {}),
    ...(capability ?? {}),
    enabled,
    globalEnabled,
    paused,
    status,
    canRun: automaticSupported && enabled && globalEnabled && !paused && cooldownRemainingMs === 0,
    blockedReasons,
    ...(typeof record?.lastAttemptAt === "number" ? { lastAttemptAt: record.lastAttemptAt } : {}),
    ...(typeof record?.lastSuccessAt === "number" ? { lastSuccessAt: record.lastSuccessAt } : {}),
    ...(nextRunAt ? { nextRunAt, cooldownRemainingMs } : {}),
    ...(typeof record?.failureCount === "number" ? { failureCount: record.failureCount } : {}),
    ...(typeof record?.error === "string" ? { error: redactMcpText(record.error, 240) } : {}),
    ...(typeof record?.verified === "boolean" ? { verified: record.verified } : {}),
    ...(typeof record?.evidence === "string" ? { evidence: redactMcpText(record.evidence, 120) } : {}),
    history,
    observedAt: now,
  };
}

async function getSignInCapability(sendMessage: TMcpMessage, siteId: string): Promise<Record<string, unknown>> {
  try {
    const definition = (await getDefinedSiteMetadata(siteId as any)).signIn;
    const requiresManual =
      !definition?.enabled ||
      Boolean(definition.manualOnUnmatched || definition.requiresPageSession || definition.requiresJavaScript);
    const captchaOcr = siteId === "hdsky";
    return {
      // A manual-on-unmatched rule is not advertised as fully automatic. HDSky
      // is the bounded exception because its OCR path is explicitly supported.
      automaticSupported:
        definition?.enabled === true && ((!requiresManual && !definition?.manualOnUnmatched) || captchaOcr),
      ...(definition?.source ? { capabilitySource: definition.source } : {}),
      ...(typeof definition?.cooldownMinutes === "number" ? { cooldownMinutes: definition.cooldownMinutes } : {}),
      requiresManual,
      ...(captchaOcr ? { captchaOcr: true } : {}),
    };
  } catch {
    return { automaticSupported: false, requiresManual: true };
  }
}

async function getSiteDisplayName(sendMessage: TMcpMessage, siteId: string): Promise<string | undefined> {
  try {
    const sites = (await sendMessage("getSiteList")) as Array<{ id?: unknown; name?: unknown }>;
    const site = sites.find((item) => item?.id === siteId);
    return typeof site?.name === "string" && site.name ? site.name : undefined;
  } catch {
    return undefined;
  }
}

export function createMcpBusinessCapabilities(
  sendMessage: TMcpMessage,
  onRefreshProgress?: (progress: IMcpUserDataRefreshProgress) => void,
): IMcpBusinessRegistry {
  const jobs = new Map<string, ISearchJob>();
  const descriptors = (
    [
      ["ptpp.sites.list", "query", "读取已配置站点的非敏感摘要。"],
      ["ptpp.user_data.get", "query", "读取站点统计、等级要求与下一等级差额。"],
      ["ptpp.user_data.refresh", "action", "刷新单个站点用户数据。"],
      [
        "ptpp.user_data.refresh_batch",
        "action",
        "按指定站点批量刷新用户数据并返回逐站结果；不返回 Cookie、URL 或凭据。",
      ],
      ["ptpp.user_data.refresh_status", "query", "读取用户数据批量刷新进度、逐站结果或取消状态。"],
      ["ptpp.user_data.cancel_refresh", "action", "取消指定用户数据批量刷新中尚未开始的站点。"],
      [
        "ptpp.user_data.timeline",
        "query",
        "读取用户数据历史时间线的脱敏指标；不返回用户名、用户 ID、Cookie 或站点地址。",
      ],
      [
        "ptpp.user_data.statistic",
        "query",
        "读取用户数据历史统计汇总的脱敏指标；不返回用户名、用户 ID、Cookie 或站点地址。",
      ],
      [
        "ptpp.charts.timeline",
        "query",
        "返回可直接绘制折线图的脱敏时间序列；不返回用户名、用户 ID、Cookie 或站点地址。",
      ],
      [
        "ptpp.charts.statistic",
        "query",
        "返回可直接绘制柱状图的脱敏站点汇总；不返回用户名、用户 ID、Cookie 或站点地址。",
      ],
      [
        "ptpp.charts.export",
        "query",
        "在扩展本地生成 PNG 图表并返回短期 outputRef；图片正文不会经过 MCP。结果最多 120 个数据点、12 个站点，需另行使用确认式 files.export 保存。",
      ],
      ["ptpp.downloaders.list", "query", "读取下载器的非敏感配置摘要。"],
      ["ptpp.downloaders.status", "query", "读取下载器实时状态。"],
      ["ptpp.search.start", "action", "在指定站点启动一次搜索任务。"],
      ["ptpp.search.status", "query", "读取搜索任务状态。"],
      ["ptpp.search.results", "query", "分页读取搜索任务结果。"],
      [
        "ptpp.signin.status",
        "query",
        "读取签到状态、启用状态、冷却倒计时、最近错误和最近 30 天历史；不返回 Cookie、地址或凭据。",
      ],
      [
        "ptpp.signin.run",
        "action",
        "执行单站点签到并返回结构化结果；结果包含成功/已签到/需手动/未登录/失败状态及持久化历史。",
      ],
      ["ptpp.backups.list", "query", "读取备份服务器摘要。"],
      ["ptpp.backups.history", "query", "读取备份历史摘要，不返回路径或配置。"],
      ["ptpp.backups.files", "query", "读取远程备份文件的分类摘要，不返回文件名、路径、凭据或备份内容。"],
      ["ptpp.backups.cleanup_preview", "query", "按当前保留策略预览可清理的备份文件，不执行删除。"],
    ] as const
  ).map(([id, kind, description]) => ({
    id: id as TMcpCapabilityName,
    version: 1 as const,
    kind,
    sensitivity: "account" as const,
    description,
    confirmation: "none" as const,
    inputSchema: businessSchemas[id as TMcpCapabilityName]?.inputSchema,
    outputSchema: businessSchemas[id as TMcpCapabilityName]?.outputSchema,
    maxResultBytes: 262_144,
  }));

  const handlers = new Map<TMcpCapabilityName, (input: unknown) => Promise<unknown>>();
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
      input && typeof input === "object" && typeof (input as any).siteId === "string" ? (input as any).siteId : "";
    if (!siteId) throw new Error("siteId is required");
    const result = await sendMessage("getSiteUserInfoResult", siteId);
    return await projectUser(siteId, result);
  });
  handlers.set("ptpp.user_data.refresh_batch", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    if (value.siteIds !== undefined && !Array.isArray(value.siteIds)) throw new Error("siteIds must be an array");
    const rawSiteIds = value.siteIds as unknown[] | undefined;
    if (rawSiteIds?.some((site) => typeof site !== "string" || !site.trim()))
      throw new Error("siteIds must contain non-empty strings");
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
    const page = paginate(rows, input);
    return projectTimelineChart(page, metric);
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
    if (sites.size > 12)
      throw new Error("chart export supports at most 12 sites; provide a narrower siteIds selection");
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
  handlers.set("ptpp.downloaders.list", async (input) => {
    const list = (await sendMessage("getDownloaderList")) as Array<{
      id: string;
      name: string;
      type: string;
      enabled: boolean;
    }>;
    return paginate(
      list.map(({ id, name, type, enabled }) => ({ id, name, type, enabled })),
      input,
    );
  });
  handlers.set("ptpp.downloaders.status", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).downloaderId === "string"
        ? (input as any).downloaderId
        : "";
    if (!id) throw new Error("downloaderId is required");
    return { downloaderId: id, status: await sendMessage("getDownloaderStatus", id) };
  });
  handlers.set("ptpp.search.start", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const keyword = typeof value.keyword === "string" ? value.keyword.trim().slice(0, 240) : "";
    if (!keyword) throw new Error("keyword is required");
    const siteIds = Array.isArray(value.siteIds)
      ? value.siteIds.filter((id): id is string => typeof id === "string").slice(0, 50)
      : [];
    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const job: ISearchJob = { status: "running", createdAt: Date.now(), results: [], failures: [] };
    jobs.set(jobId, job);
    void (async () => {
      const sites = siteIds.length
        ? siteIds
        : Object.keys(((await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema)?.sites ?? {});
      await Promise.all(
        sites.map(async (siteId: string) => {
          try {
            const result = await sendMessage("getSiteSearchResult", { siteId, keyword });
            for (const item of result?.data ?? []) job.results.push(torrentProjection(item));
          } catch (error) {
            job.failures.push({
              siteId,
              status: "failed",
              message: error instanceof Error ? error.message.slice(0, 160) : "search failed",
            });
          }
        }),
      );
      job.status = "completed";
    })().catch((error) => {
      job.status = "failed";
      job.error = error instanceof Error ? error.message.slice(0, 160) : "search failed";
    });
    return { jobId, status: job.status, createdAt: job.createdAt };
  });
  handlers.set("ptpp.search.status", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).jobId === "string" ? (input as any).jobId : "";
    const job = jobs.get(id);
    if (!job) throw new Error("unknown search job");
    return {
      jobId: id,
      status: job.status,
      resultCount: job.results.length,
      failureCount: job.failures.length,
      error: job.error,
    };
  });
  handlers.set("ptpp.search.results", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).jobId === "string" ? (input as any).jobId : "";
    const job = jobs.get(id);
    if (!job) throw new Error("unknown search job");
    return { jobId: id, status: job.status, ...paginate(job.results, input), failures: job.failures };
  });
  handlers.set("ptpp.signin.status", async (input) => {
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const config = (await sendMessage("getExtStorage", "config")) as Record<string, unknown> | undefined;
    const requested =
      input && typeof input === "object" && Array.isArray((input as any).siteIds)
        ? (input as any).siteIds
            .filter((id: unknown): id is string => typeof id === "string" && Boolean(id.trim()))
            .slice(0, 50)
        : [];
    const ids = requested.length ? requested : Object.keys(metadata?.sites ?? {});
    let names = new Map<string, string>();
    try {
      const sites = (await sendMessage("getSiteList")) as Array<{ id?: unknown; name?: unknown }>;
      names = new Map(sites.map((site) => [String(site.id ?? ""), typeof site.name === "string" ? site.name : ""]));
    } catch {
      // Site names are optional context; status remains available if the list cannot be loaded.
    }
    const items = await Promise.all(
      ids.map(async (siteId: string) =>
        projectSignInState(
          siteId,
          (metadata?.siteSignIns?.[siteId] ?? undefined) as unknown as Record<string, unknown> | undefined,
          (metadata?.sites?.[siteId] ?? undefined) as unknown as Record<string, unknown> | undefined,
          config,
          names.get(siteId),
          await getSignInCapability(sendMessage, siteId),
        ),
      ),
    );
    return paginate(items, input);
  });
  handlers.set("ptpp.signin.run", async (input) => {
    const siteId =
      input && typeof input === "object" && typeof (input as any).siteId === "string" ? (input as any).siteId : "";
    if (!siteId) throw new Error("siteId is required");
    // MCP never bypasses the low-frequency cooldown. The page-level “立即签到”
    // action may explicitly force a retry, but an assistant must not turn that
    // into an unattended high-frequency loop.
    const result = await sendMessage("runSiteSignIn", { siteId, force: false });
    const record = result && typeof result === "object" ? (result as Record<string, unknown>) : { status: "unknown" };
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const config = (await sendMessage("getExtStorage", "config")) as Record<string, unknown> | undefined;
    const projected = projectSignInState(
      siteId,
      record,
      (metadata?.sites?.[siteId] ?? undefined) as unknown as Record<string, unknown> | undefined,
      config,
      await getSiteDisplayName(sendMessage, siteId),
      await getSignInCapability(sendMessage, siteId),
    );
    return { ...projected, observedAt: Date.now() };
  });
  handlers.set("ptpp.backups.list", async (input) => {
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const list = Object.values(metadata?.backupServers ?? {}).map((server: any) => ({
      id: server.id,
      name: server.name,
      type: server.type,
      enabled: server.enabled,
      backupFields: server.backupFields,
    }));
    return paginate(list, input);
  });
  handlers.set("ptpp.backups.history", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).backupServerId === "string"
        ? (input as any).backupServerId
        : "";
    if (!id) throw new Error("backupServerId is required");
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const history = metadata?.backupServers?.[id]?.backupHistory ?? [];
    return paginate(
      history.map((item: any) => ({
        id: item.id,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        durationMs: item.durationMs,
        status: item.status,
        trigger: item.trigger,
        retryIndex: item.retryIndex,
        fields: item.fields,
        cleanup: item.cleanup,
        error: item.error,
      })),
      input,
    );
  });
  handlers.set("ptpp.backups.files", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const id = typeof value.backupServerId === "string" ? value.backupServerId.trim() : "";
    if (!id) throw new Error("backupServerId is required");
    const raw = await sendMessage("getBackupHistory", id);
    const files = (Array.isArray(raw) ? raw : []).map(projectBackupFile);
    const disposition = typeof value.disposition === "string" ? value.disposition : "";
    const classification = typeof value.classification === "string" ? value.classification : "";
    const filtered = files.filter(
      (file) =>
        (!disposition || file.disposition === disposition) &&
        (!classification || file.classification === classification),
    );
    return paginate(filtered, input);
  });
  handlers.set("ptpp.backups.cleanup_preview", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const id = typeof value.backupServerId === "string" ? value.backupServerId.trim() : "";
    if (!id) throw new Error("backupServerId is required");
    return projectBackupPreview(
      await sendMessage("previewBackupCleanup", {
        backupServerId: id,
        includeLegacyOnce: value.includeLegacyOnce === true,
      }),
    );
  });
  return { descriptors, handlers };
}
