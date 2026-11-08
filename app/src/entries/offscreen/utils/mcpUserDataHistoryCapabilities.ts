import type { ILevelRequirement, ISiteMetadata, IUserInfo } from "@ptd/site";
import { getNextLevelUnMet } from "@ptd/site/utils/level.ts";
import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { normalizeJoinTime, projectLevelStats, projectRegistrationProgress, redactMcpText } from "@/shared/mcpRedaction.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";

type JsonObject = Record<string, unknown>;

interface Options {
  confirmationStore?: McpConfirmationStore;
  getSiteMetadata?: (siteId: string) => Promise<ISiteMetadata>;
  now?: () => Date;
}

const pageSchema = {
  siteId: { type: "string", minLength: 1, maxLength: 120 },
  date: { type: "string", minLength: 1, maxLength: 32 },
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};
const metricKeys = [
  "totalTraffic", "downloaded", "uploaded", "ratio",
  "seeding", "seedingSize", "seedingTime", "averageSeedingTime", "bonus", "seedingBonus",
  "bonusPerHour", "seedingBonusPerHour", "uploads", "leeching", "snatches", "posts", "adoptions",
  "hnrUnsatisfied", "hnrPreWarning",
] as const;
const exportFields = ["siteId", "date", "status", "updatedAt", "joinedAt", "level", ...metricKeys] as const;

function csvCell(value: unknown): string {
  const textValue = value === undefined || value === null ? "" : String(value);
  return /[\",\r\n]/.test(textValue) ? `"${textValue.replace(/"/g, '""')}"` : textValue;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false,
});

function inputObject(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
}

function text(value: unknown, max = 160): string | undefined {
  return typeof value === "string" && value.trim() ? redactMcpText(value.trim(), max) : undefined;
}

function siteIdFrom(input: unknown): string {
  const value = inputObject(input).siteId;
  // The storage layer is object-keyed. Do not allow prototype names even
  // though they satisfy the normal site-id character set.
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(value) ||
    value === "__proto__" ||
    value === "prototype" ||
    value === "constructor"
  ) throw new Error("siteId is invalid");
  return value;
}

function page(input: unknown): { offset: number; limit: number } {
  const value = inputObject(input);
  const offset = Number(value.offset); const limit = Number(value.limit);
  return {
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 25,
  };
}

function paginate<T>(items: T[], input: unknown) {
  const { offset, limit } = page(input);
  return { items: items.slice(offset, offset + limit), total: items.length, offset, limit, ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}) };
}

function dateKey(now: Date): string {
  const year = now.getFullYear(); const month = String(now.getMonth() + 1).padStart(2, "0"); const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** History keys are local-calendar dates, not arbitrary strings. */
function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function metricProjection(value: IUserInfo): JsonObject {
  const output: JsonObject = {};
  for (const key of metricKeys) {
    const item = value[key];
    if (typeof item === "number" && Number.isFinite(item)) output[key] = item;
  }
  return output;
}

function requirementProjection(requirement: ILevelRequirement | undefined): JsonObject | undefined {
  if (!requirement) return undefined;
  const output: JsonObject = { name: text(requirement.name, 120) };
  for (const key of metricKeys) {
    const item = requirement[key];
    if (typeof item === "number" && Number.isFinite(item)) output[key] = item;
    else if (typeof item === "string" && item.length <= 64) output[key] = item;
    else if (Array.isArray(item) && item.length <= 2 && item.every((entry) => typeof entry === "number" && Number.isFinite(entry))) output[key] = item;
  }
  if (typeof requirement.interval === "string") output.interval = requirement.interval;
  return output;
}

async function projectRecord(siteId: string, date: string, raw: unknown, getSiteMetadata: (siteId: string) => Promise<ISiteMetadata>): Promise<JsonObject> {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as IUserInfo : {} as IUserInfo;
  const metadata = await getSiteMetadata(siteId).catch(() => undefined);
  const requirements = (metadata?.levelRequirements ?? []) as ILevelRequirement[];
  const normalized = { ...value, joinTime: normalizeJoinTime(value.joinTime) };
  const unmet = getNextLevelUnMet(normalized, requirements);
  const nextLevel = unmet.level as ILevelRequirement | undefined;
  const registration = projectRegistrationProgress(nextLevel?.interval, value.joinTime, unmet.interval);
  const unmetStats = projectLevelStats(unmet) ?? {};
  if (registration.registrationStatus === "unavailable") delete unmetStats.interval;
  const next = nextLevel ? {
    status: Object.keys(unmet).some((key) => key !== "level") ? "incomplete" : "met",
    requirements: requirementProjection(nextLevel), unmet: unmetStats, ...registration,
  } : { status: "max-or-unknown" };
  return {
    siteId, date,
    status: typeof value.status === "number" && Number.isFinite(value.status) ? value.status : text(value.status, 80),
    updatedAt: typeof value.updateAt === "number" && Number.isFinite(value.updateAt) ? value.updateAt : undefined,
    joinedAt: normalizeJoinTime(value.joinTime),
    statistics: { level: text(value.levelName, 120) ?? text(value.level, 120) ?? (typeof value.level === "number" && Number.isFinite(value.level) ? value.level : undefined), ...metricProjection(value) },
    nextLevel: { ...next, calculationBasis: "stored_statistics_and_current_rules", definitionAvailable: Boolean(metadata) },
  };
}

function recordDates(history: Record<string, IUserInfo>): string[] {
  return Object.keys(history).filter((date) => isDateKey(date)).sort((left, right) => right.localeCompare(left));
}

export function createMcpUserDataHistoryCapabilities(sendMessage: TMcpMessage, options: Options = {}): IMcpBusinessRegistry {
  const confirmations = options.confirmationStore ?? new McpConfirmationStore();
  const now = options.now ?? (() => new Date());
  const loadSiteMetadata = options.getSiteMetadata ?? (async (siteId: string) => (await import("@ptd/site")).getDefinedSiteMetadata(siteId));
  // Original records stay inside the extension; only the date/count diff leaves it.
  const deletionRevisions = new Map<string, { revision: string; expiresAt: number }>();
  const descriptors: IMcpCapabilityDescriptor[] = [
    { id: "ptpp.user_data.history", version: 1, kind: "query", sensitivity: "private", description: "读取指定站点的用户数据历史和下一等级缺口；不返回用户名、用户 ID、头像、Cookie、URL 或原始站点响应。提供 date 时返回该日详情。", confirmation: "none", inputSchema: objectSchema(pageSchema, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 131_072 },
    { id: "ptpp.user_data.export", version: 1, kind: "query", sensitivity: "private", description: "生成有界、脱敏的用户数据历史导出预览和短期本地 outputRef；文件正文不会返回 MCP，需另行调用 files.export 保存。", confirmation: "none", inputSchema: objectSchema({ siteIds: { type: "array", items: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,120}$" }, maxItems: 50 }, fields: { type: "array", items: { type: "string", enum: [...exportFields] }, minItems: 1, maxItems: exportFields.length }, format: { enum: ["json", "csv"] }, offset: pageSchema.offset, limit: pageSchema.limit }), outputSchema: { type: "object" }, maxResultBytes: 131_072 },
    { id: "ptpp.user_data.history_delete", version: 1, kind: "action", sensitivity: "private", description: "删除指定站点的历史用户数据日期；当天记录不可删除，必须明确确认。", confirmation: "required", inputSchema: objectSchema({ siteId: pageSchema.siteId, dates: { type: "array", items: { type: "string", maxLength: 32 }, minItems: 1, maxItems: 100 } }, ["siteId", "dates"]), outputSchema: { type: "object" }, maxResultBytes: 32_768 },
  ];
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const readHistory = async (siteId: string): Promise<Record<string, IUserInfo>> => {
    return (await sendMessage("getSiteUserInfo", siteId) ?? {}) as Record<string, IUserInfo>;
  };

  handlers.set("ptpp.user_data.history", async (input) => {
    const siteId = siteIdFrom(input); const history = await readHistory(siteId); const value = inputObject(input);
    const dates = recordDates(history); const selectedDate = typeof value.date === "string" ? value.date.trim() : "";
    if (selectedDate) {
      if (!isDateKey(selectedDate)) throw new Error("date must be a calendar date (YYYY-MM-DD)");
      if (!Object.prototype.hasOwnProperty.call(history, selectedDate)) return { status: "not_found", siteId, date: selectedDate };
      return { status: "ok", item: await projectRecord(siteId, selectedDate, history[selectedDate], loadSiteMetadata) };
    }
    const selectedPage = paginate(dates, input);
    const items = await Promise.all(selectedPage.items.map((date) => projectRecord(siteId, date, history[date], loadSiteMetadata)));
    return { status: "ok", siteId, ...selectedPage, items };
  });

  handlers.set("ptpp.user_data.export", async (input) => {
    const value = inputObject(input);
    if (value.siteIds !== undefined && (!Array.isArray(value.siteIds) || value.siteIds.length > 50 || value.siteIds.some((item) => {
      try { siteIdFrom({ siteId: item }); return false; } catch { return true; }
    }))) throw new Error("siteIds is invalid");
    const requested = Array.isArray(value.siteIds) ? [...new Set(value.siteIds as string[])] : [];
    const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
    const siteIds = requested.length ? requested : Object.keys(metadata?.sites ?? {});
    const all: Array<{ siteId: string; date: string; record: IUserInfo }> = [];
    for (const siteId of siteIds) {
      const history = await readHistory(siteId);
      for (const date of recordDates(history)) all.push({ siteId, date, record: history[date] });
    }
    all.sort((left, right) => String(right.date).localeCompare(String(left.date)) || String(left.siteId).localeCompare(String(right.siteId)));
    if (value.fields !== undefined && (!Array.isArray(value.fields) || !value.fields.length || value.fields.some((field) => !(exportFields as readonly unknown[]).includes(field)))) throw new Error("fields is invalid");
    const requestedFields = Array.isArray(value.fields) ? value.fields as string[] : [...exportFields];
    const fields = [...new Set(requestedFields)];
    const selectedPage = paginate(all, input);
    const projected = await Promise.all(selectedPage.items.map(({ siteId, date, record }) => projectRecord(siteId, date, record, loadSiteMetadata)));
    const rows = projected.map((item) => Object.fromEntries(fields.map((field) => {
      if (field === "level") return [field, (item.statistics as JsonObject)?.level];
      if ((metricKeys as readonly string[]).includes(field)) return [field, (item.statistics as JsonObject)?.[field]];
      return [field, item[field]];
    })));
    const format = value.format === "csv" ? "csv" : "json";
    const filename = `ptpp-user-data.${format}`;
    const textValue = format === "csv"
      ? [fields.join(","), ...rows.map((row) => fields.map((field) => csvCell(row[field])).join(","))].join("\r\n")
      : JSON.stringify({ fields, items: rows });
    const output = mcpLocalReferences.put("output", {
      text: textValue,
      mimeType: format === "csv" ? "text/csv" : "application/json",
      filename,
    });
    return { status: "preview", fields, ...selectedPage, items: rows, format, outputRef: output.ref, outputExpiresAt: output.expiresAt, fileCreated: false, localFileRequired: true };
  });

  handlers.set("ptpp.user_data.history_delete", async (raw, request) => {
    const value = inputObject(raw); const siteId = siteIdFrom(value);
    if (!Array.isArray(value.dates) || !value.dates.length || value.dates.length > 100 || value.dates.some((date) => !isDateKey(date))) throw new Error("dates must contain 1-100 calendar date keys");
    const dates = [...new Set(value.dates as string[])].sort();
    const today = dateKey(now());
    if (dates.includes(today)) return { status: "invalid", siteId, reason: "today_cannot_be_deleted" };
    const history = await readHistory(siteId);
    const missingDates = dates.filter((date) => !Object.prototype.hasOwnProperty.call(history, date));
    if (missingDates.length) return { status: "not_found", siteId, missingDates };
    const input = { siteId, dates };
    const revision = JSON.stringify(dates.map((date) => history[date]));
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? confirmations.consume(token, "ptpp.user_data.history_delete", input) : undefined;
    if (!approved) {
      const pending = confirmations.create("ptpp.user_data.history_delete", input, "删除站点用户数据历史", dates.map((date) => ({ path: date, before: "已保存", after: "删除" })));
      for (const [id, item] of deletionRevisions) if (item.expiresAt <= Date.now()) deletionRevisions.delete(id);
      deletionRevisions.set(pending.confirmationId, { revision, expiresAt: pending.expiresAt });
      if (deletionRevisions.size > 100) deletionRevisions.delete(deletionRevisions.keys().next().value!);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    const original = deletionRevisions.get(approved.confirmationId);
    deletionRevisions.delete(approved.confirmationId);
    if (!original || original.revision !== revision) return { status: "conflict", siteId, reason: "history_changed" };
    await sendMessage("removeSiteUserInfo", { siteId, date: dates });
    return { status: "executed", siteId, deleted: dates };
  });
  return { descriptors, handlers };
}
