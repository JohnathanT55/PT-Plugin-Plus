import type { ISiteSignInDefinition, TSiteSignInStatus } from "@ptd/site";

import { sanitizeDownloadErrorMessage } from "./downloadError.ts";

export interface ISiteSignInRecord {
  status: TSiteSignInStatus;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  nextRunAt?: number;
  /** Consecutive failures across days, exposed in existing MCP summaries. */
  failureCount?: number;
  /** Failed non-forced attempts on the local date of lastAttemptAt, including the first attempt. */
  dailyAutomaticFailures?: number;
  error?: string;
  /**
   * Whether the site's own header confirmed the outcome. Undefined marks a
   * record from before header verification; such a success is re-checked once.
   */
  verified?: boolean;
  /** Short, non-sensitive description of what decided the status. */
  evidence?: string;
  /** Recent daily outcomes, newest first. Kept separately from the summary fields for compatibility. */
  history?: ISiteSignInHistoryEntry[];
}

export interface ISiteSignInHistoryEntry {
  /** Calendar day represented as YYYY-MM-DD in the user's local timezone. */
  date: string;
  status: TSiteSignInStatus;
  attemptedAt?: number;
  successAt?: number;
  error?: string;
  verified?: boolean;
  evidence?: string;
}

export interface ISiteSignInResult extends ISiteSignInRecord {
  siteId: string;
}

export interface ISiteSignInResponse {
  status: number;
  data?: unknown;
}

const MIN_COOLDOWN_MINUTES = 360;
const MAX_COOLDOWN_MINUTES = 7 * 24 * 60;
const MAX_HISTORY_DAYS = 30;
const SENSITIVE_CONFIG_KEY = /cookie|passkey|token|password|authorization|secret|api[-_]?key/i;

export function signInCalendarDay(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export const DEFAULT_SIGN_IN_DAILY_TIME = "00:00";
/** Failed automatic attempts are retried on the same day this many times. */
export const SIGN_IN_DAILY_RETRY_LIMIT = 3;
export const SIGN_IN_RETRY_MINUTES = 60;

export function normalizeSignInDailyTime(value: unknown): string {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : DEFAULT_SIGN_IN_DAILY_TIME;
}

/** The next local occurrence of HH:mm strictly after `now`. */
export function nextDailySignInAt(now: number, dailyTime: string): number {
  const [hours, minutes] = normalizeSignInDailyTime(dailyTime).split(":").map(Number);
  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

/**
 * When to try again after an automatic attempt. A confirmed or manual-only
 * outcome waits for the next daily time; an unconfirmed failure retries later
 * the same day a bounded number of times.
 */
export function nextSignInRunAt(status: TSiteSignInStatus, now: number, dailyTime: string, retriesUsedToday: number): number {
  const nextDaily = nextDailySignInAt(now, dailyTime);
  if (status !== "failed" || retriesUsedToday >= SIGN_IN_DAILY_RETRY_LIMIT) return nextDaily;
  const retry = now + SIGN_IN_RETRY_MINUTES * 60_000;
  return signInCalendarDay(retry) === signInCalendarDay(now) ? Math.min(nextDaily, retry) : nextDaily;
}

export function automaticFailuresToday(previous: ISiteSignInRecord | undefined, day: string): number {
  if (previous?.lastAttemptAt == null || signInCalendarDay(previous.lastAttemptAt) !== day) return 0;
  const count = previous.dailyAutomaticFailures;
  if (count != null && Number.isSafeInteger(count) && count >= 0) return count;
  // Legacy records only prove the most recent failure. Their streak may span several days.
  return previous.status === "failed" ? 1 : 0;
}

export type THeaderSignInState = "signed" | "unsigned" | "unknown";

/** Ignore markup that cannot attest to the current visitor's attendance. Never execute page scripts. */
function signInMarkup(html: string): string {
  return html.slice(0, 400_000)
    .replace(/<!--[\s\S]*?-->|<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<([a-z][\w-]*)\b[^>]*\s(?:hidden\b|aria-hidden=["']true["']|class=["'][^"']*\batt-legend\b|style=["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

export function isSignInVerificationPage(html: string): boolean {
  return /<title\b[^>]*>\s*(?:just a moment|attention required|安全验证|人机验证)|cf-chl-|challenge-platform|enable javascript and cookies to continue|<form\b[^>]*\bid=["']challenge-form/i.test(html);
}

export function signInAccessBlock(status: number, html: string): "needsManual" | "notLoggedIn" | undefined {
  if (isSignInVerificationPage(html)) return "needsManual";
  if (status === 401 || /<form\b[^>]*\baction\s*=\s*["'][^"']*login\.php|<input\b[^>]*\btype=["']password["']|请先登录|請先登入/i.test(signInMarkup(html))) {
    return "notLoggedIn";
  }
  if (status === 403 || status === 429) return "needsManual";
  return undefined;
}

/** An inconclusive generic response permits a read of the user bar, never a second attendance request. */
export function canVerifyUnclearSignIn(definition: ISiteSignInDefinition, response: ISiteSignInResponse): boolean {
  if (definition.source !== "generic" || response.status !== 200) return false;
  const html = signInResponseText(response.data);
  return !signInAccessBlock(response.status, html) && !/captcha|turnstile|验证码|人机验证/i.test(html);
}

function visibleText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Read the attendance link that NexusPHP-style sites render in the user bar,
 * for example "[签到得魔力]" before and "[签到已得 30]" after attendance.
 * Only short link or bracket texts count, so statistics such as
 * "今日已签到 120 人" on an attendance page never decide the state.
 */
export function detectHeaderSignInState(html: string, options: { siteId?: string } = {}): THeaderSignInState {
  if (signInAccessBlock(200, html)) return "unknown";
  const candidates: string[] = [];
  const source = signInMarkup(html);
  const signedMarker = /^(?:(?:今日|今天)?已(?:经)?签到|今日已签|签到成功|签到已得(?:[\d,.]+(?:魔力|积分)?)?)[!！。✔✓]?$/;
  // A statistic may put the label in a link or brackets and the count just outside it.
  const followedByCount = (tail: string) => /^\s*\]?\s*[:：]?\s*[\d,]+\s*人/.test(visibleText(tail));
  for (const match of source.matchAll(/<a\b[^>]*>([\s\S]{0,160}?)<\/a>/gi)) {
    const end = match.index + match[0].length;
    const text = visibleText(match[1]).trim();
    if (text.length <= 40 && /签到|簽到/.test(text) && !followedByCount(source.slice(end, end + 120))) candidates.push(text);
  }
  const plain = visibleText(source);
  for (const match of plain.matchAll(/\[([^\[\]]{1,40})\]/g)) {
    const end = match.index + match[0].length;
    if (followedByCount(plain.slice(end, end + 60))) continue;
    candidates.push(match[1].trim());
  }
  let signed = false;
  let unsigned = false;
  for (const raw of candidates) {
    const text = raw.replace(/^\[|\]$/g, "").replace(/\s+/g, "").replaceAll("簽", "签").replaceAll("經", "经");
    if (!text.includes("签到")) continue;
    // PTTime replaces "签到领魔力" with a "签到详情" link once attendance is done.
    if (options.siteId === "u2" && /^(?:已经|已)签到$/.test(text)) continue;
    if (signedMarker.test(text) || (options.siteId === "pttime" && text === "签到详情")) signed = true;
    else if (/^签到(?:得|领|领取|赚)?(?:魔力|积分|奖励|魔力值)?(?:\(.*\))?$/.test(text)) unsigned = true;
  }
  if (signed === unsigned) return "unknown";
  return signed ? "signed" : "unsigned";
}

export function isSuccessfulSignIn(status: TSiteSignInStatus): boolean {
  return status === "success" || status === "alreadySigned";
}

const recordedStatuses = new Set<TSiteSignInStatus>(["success", "alreadySigned", "needsManual", "notLoggedIn", "failed"]);

function isHistoryEntry(entry: ISiteSignInHistoryEntry): boolean {
  if (!entry || !recordedStatuses.has(entry.status) || typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) return false;
  // Validate the stored civil date without converting it to the reader's time zone.
  const date = new Date(entry.date + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === entry.date;
}

function successStrength(entry: ISiteSignInHistoryEntry): number {
  if (!isSuccessfulSignIn(entry.status) || entry.verified === false) return 0;
  return entry.verified === true ? 2 : 1; // Legacy successes survive until more reliable evidence arrives.
}

/** Keep the first strongest confirmation, otherwise the latest outcome of that day. */
function dailySignInEntries(history: ISiteSignInHistoryEntry[] | undefined): ISiteSignInHistoryEntry[] {
  if (!Array.isArray(history)) return [];
  const byDate = new Map<string, ISiteSignInHistoryEntry>();
  for (const entry of history) {
    if (!isHistoryEntry(entry)) continue;
    const current = byDate.get(entry.date);
    if (current) {
      const strength = successStrength(entry);
      const existingStrength = successStrength(current);
      if (strength < existingStrength) continue;
      if (strength === existingStrength) {
        const time = entry.attemptedAt ?? entry.successAt ?? 0;
        const existingTime = current.attemptedAt ?? current.successAt ?? 0;
        if (strength ? time >= existingTime : time <= existingTime) continue;
      }
    }
    byDate.set(entry.date, entry);
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
}

/** Read older summary-only records without attributing a prior day's success to a later attempt. */
export function signInRecordHistory(record: ISiteSignInRecord | undefined): ISiteSignInHistoryEntry[] {
  const history = dailySignInEntries(record?.history);
  if (history.length || !record || !recordedStatuses.has(record.status)) return history;
  const { lastAttemptAt, lastSuccessAt, status, error, verified, evidence } = record;
  if (typeof lastAttemptAt !== "number" || !Number.isFinite(new Date(lastAttemptAt).getTime())) return [];
  const date = signInCalendarDay(lastAttemptAt);
  const sameDaySuccess = isSuccessfulSignIn(status) && typeof lastSuccessAt === "number" && signInCalendarDay(lastSuccessAt) === date;
  return [{
    date,
    status,
    attemptedAt: lastAttemptAt,
    ...(sameDaySuccess ? { successAt: lastSuccessAt } : {}),
    ...(!isSuccessfulSignIn(status) && error ? { error } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(evidence ? { evidence } : {}),
  }];
}

/** The window is measured in local calendar dates, including today, even across DST changes. */
export function signInHistoryWindow(history: ISiteSignInHistoryEntry[] | undefined, days: number, now = Date.now()): ISiteSignInHistoryEntry[] {
  if (!Number.isSafeInteger(days) || days <= 0 || !Number.isFinite(now)) return [];
  const start = new Date(now);
  start.setHours(12, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const first = signInCalendarDay(start.getTime());
  const last = signInCalendarDay(now);
  return dailySignInEntries(history).filter(({ date }) => date >= first && date <= last);
}

/** Callers supply one record per enabled site. Missing days have no recorded attempt. */
export function summarizeSignInDay(records: Array<ISiteSignInRecord | undefined>, now = Date.now()) {
  const summary = { total: records.length, success: 0, alreadySigned: 0, needsManual: 0, notLoggedIn: 0, failed: 0, idle: 0 };
  const today = signInCalendarDay(now);
  for (const record of records) {
    const entry = signInRecordHistory(record).find((item) => item.date === today);
    summary[entry?.status ?? "idle"]++;
  }
  return summary;
}

/** Repair legacy UI cooldown text without inventing successful attempts. */
export function normalizeSiteSignInRecord<T extends ISiteSignInRecord>(record: T): T {
  const normalized = { ...record };
  if (isSuccessfulSignIn(record.status) || (typeof record.error === "string" && record.error.startsWith("签到冷却中，预计 "))) {
    delete normalized.error;
  }
  if (Array.isArray(record.history)) {
    normalized.history = record.history.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const clean = { ...entry };
      if (isSuccessfulSignIn(entry.status) || (typeof entry.error === "string" && entry.error.startsWith("签到冷却中，预计 "))) delete clean.error;
      return clean;
    });
  }
  return normalized;
}

function hasSensitiveConfigKey(value: Record<string, unknown> | undefined): boolean {
  return Object.keys(value ?? {}).some((key) => SENSITIVE_CONFIG_KEY.test(key));
}

export function normalizeSignInDefinition(definition?: ISiteSignInDefinition): ISiteSignInDefinition | undefined {
  if (!definition?.enabled) return undefined;
  if (!definition.path || !definition.path.startsWith("/") || definition.path.startsWith("//")) return undefined;
  if (definition.method && definition.method !== "get" && definition.method !== "post") return undefined;
  if (
    hasSensitiveConfigKey(definition.params) ||
    hasSensitiveConfigKey(definition.data) ||
    hasSensitiveConfigKey(definition.form?.extraData)
  ) {
    return undefined;
  }
  if (definition.form) {
    if (
      !definition.form.submitPath.startsWith("/") ||
      definition.form.submitPath.startsWith("//") ||
      !definition.form.hiddenFieldNames.length ||
      definition.form.hiddenFieldNames.some((name) => !/^[a-zA-Z][a-zA-Z0-9_.:-]{0,80}$/.test(name)) ||
      (definition.form.submitSelector && definition.form.submitSelector.length > 160)
    ) {
      return undefined;
    }
  }
  const cooldownMinutes = Math.min(
    MAX_COOLDOWN_MINUTES,
    Math.max(MIN_COOLDOWN_MINUTES, Math.floor(definition.cooldownMinutes ?? 24 * 60)),
  );
  return { ...definition, method: definition.method ?? "get", cooldownMinutes };
}

export function signInResponseText(data: unknown): string {
  if (typeof data === "string") return data.slice(0, 100_000);
  if (typeof Document !== "undefined" && data instanceof Document) {
    return data.documentElement?.outerHTML?.slice(0, 100_000) ?? "";
  }
  try {
    return JSON.stringify(data).slice(0, 100_000);
  } catch {
    return "";
  }
}

/** Validate the top-level business result, including denials returned with HTTP 200. */
function classifyBusinessReceipt(
  rule: "pter" | "hares" | "yemapt",
  value: unknown,
): TSiteSignInStatus {
  let data = value;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return "needsManual";
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return "needsManual";
  const payload = data as Record<string, unknown>;
  const message = [payload.message, payload.msg, payload.error]
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  if (/登录|登錄|登入|not logged in|login required/i.test(message)) return "notLoggedIn";
  if (/验证|驗證|captcha|challenge|权限不足|拒绝|forbidden|csrf/i.test(message)) return "needsManual";
  if (/失败|錯誤|错误|failed|denied/i.test(message)) return "failed";
  const duplicate = /(?:今天|今日)?已(?:经)?签到(?:过了)?|请勿重复签到|already (?:signed|checked) in/i.test(message);
  if (duplicate && (rule === "yemapt" || (rule === "hares" ? payload.code === 1 : payload.status === "0"))) {
    return "alreadySigned";
  }
  if (payload.error || duplicate) return "needsManual";
  const success = rule === "hares" ? payload.code === 0 : rule === "pter" ? payload.status === "1" : payload.success === true;
  return success ? "success" : "failed";
}

/** A navigation label, a historical reward or a redirect does not verify today's U2 result. */
export function hasU2AttendanceToday(html: string): boolean {
  const page = signInMarkup(html);
  if (signInAccessBlock(200, html) || !/logout\.php|退出登录|登出/i.test(page)) return false;
  if (/<form\b[^>]*\baction=["'][^"']*showup\.php\?action=show(?:["'&])/i.test(page)) return false;
  const text = visibleText(page.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, " "));
  return /感[谢謝][，,！! ]*\s*(?:今天|今日)已[签簽]到(?:[。.!！\s]|$)/.test(text);
}

function attendanceText(html: string): string {
  return visibleText(signInMarkup(html))
    .replaceAll("簽", "签")
    .replaceAll("經", "经")
    .replace(/(?:今日|今天)?已(?:经)?签到\s*[:：]?\s*[\d,]+\s*人/g, " ")
    .replace(/(?:尚未|并未|没有|未能|未)签到(?:成功|完成)/g, " ");
}

/**
 * The generic NexusPHP fallback may receive any normal HTML page with HTTP
 * 200.  Require a visible attendance/reward phrase before treating that
 * response as a successful check-in; a status code alone is not evidence.
 */
function hasGenericSignInEvidence(text: string): boolean {
  return /签到成功|签到完成|本次签到获得|这是您的第\s*\d+\s*次签到|(?:check[ -]?in|attendance) (?:successful|completed)/i.test(text);
}

function matches(
  definition:
    | {
        statusCodes?: number[];
        responseTextIncludes?: string[];
        responseTextIncludesAny?: string[];
        responseTextExcludes?: string[];
      }
    | undefined,
  response: ISiteSignInResponse,
  text: string,
) {
  if (!definition) return false;
  const statusMatches = definition.statusCodes?.length ? definition.statusCodes.includes(response.status) : false;
  const textMatches = definition.responseTextIncludes?.length
    ? definition.responseTextIncludes.every((marker) => text.includes(marker))
    : false;
  const textAnyMatches = definition.responseTextIncludesAny?.length
    ? definition.responseTextIncludesAny.some((marker) => text.includes(marker))
    : false;
  const textExcludesMatch = definition.responseTextExcludes?.length
    ? text.length > 0 && definition.responseTextExcludes.every((marker) => !text.includes(marker))
    : true;
  return textExcludesMatch && (statusMatches || textMatches || textAnyMatches);
}

export function classifySignInResponse(
  definition: ISiteSignInDefinition,
  response: ISiteSignInResponse,
): TSiteSignInStatus {
  const text = signInResponseText(response.data);
  const blocked = signInAccessBlock(response.status, text);
  if (blocked) return blocked;
  if (/captcha|turnstile|验证码|人机验证/i.test(text)) return "needsManual";
  if (response.status < 200 || response.status >= 300) return "failed";
  if (matches(definition.notLoggedIn, response, signInMarkup(text))) return "notLoggedIn";
  if (definition.resultRule === "u2") {
    if (hasU2AttendanceToday(text)) return "alreadySigned";
    if (/已[签簽]到/.test(text)) return "needsManual";
    return "failed";
  }
  if (definition.resultRule) return classifyBusinessReceipt(definition.resultRule, response.data);
  const visible = attendanceText(text);
  if (matches(definition.alreadySigned, response, visible)) return "alreadySigned";
  if (definition.source === "generic") {
    if (/(?:今天|今日)已(?:经)?签到\s*[✔✓]/.test(visible)) return "alreadySigned";
    if (!hasGenericSignInEvidence(visible)) return "needsManual";
  }
  if (matches(definition.success, response, visible)) return "success";
  if (definition.manualOnUnmatched) return "needsManual";
  return "failed";
}

export function canRunSiteSignIn(
  state: ISiteSignInRecord | undefined,
  options: { now?: number; cooldownMinutes: number; enabled: boolean; paused: boolean; dailyTime?: string },
): boolean {
  if (!options.enabled || options.paused) return false;
  const now = options.now ?? Date.now();
  // A periodic catch-up before the configured clock time must not consume today's run.
  if (options.dailyTime !== undefined) {
    const [hour, minute] = normalizeSignInDailyTime(options.dailyTime).split(":").map(Number);
    const current = new Date(now);
    current.setHours(hour, minute, 0, 0);
    const ranToday = state?.lastAttemptAt != null && signInCalendarDay(state.lastAttemptAt) === signInCalendarDay(now);
    if (!ranToday && now < current.getTime()) return false;
  }
  // A success recorded before header verification existed is re-checked once.
  if (state && isSuccessfulSignIn(state.status) && state.verified === undefined) return true;
  if (state?.nextRunAt && state.nextRunAt > now) return false;
  return true;
}

export function updateSiteSignInState(
  previous: ISiteSignInRecord | undefined,
  status: TSiteSignInStatus,
  now: number,
  cooldownMinutes: number,
  error?: unknown,
  extra: { dailyTime?: string; force?: boolean; nextRunAt?: number; verified?: boolean; evidence?: string } = {},
): ISiteSignInRecord {
  previous = previous ? normalizeSiteSignInRecord(previous) : undefined;
  const succeeded = isSuccessfulSignIn(status);
  const failureMessage = !succeeded && error ? sanitizeDownloadErrorMessage(error) : undefined;
  const failed = status === "failed" || status === "notLoggedIn";
  const day = signInCalendarDay(now);
  const priorFailures = automaticFailuresToday(previous, day);
  const dailyAutomaticFailures = priorFailures + (status === "failed" && !extra.force ? 1 : 0);
  let nextRunAt = now + cooldownMinutes * 60_000;
  if (extra.dailyTime !== undefined) {
    // The first failure uses zero retries. On retry N, N failures have already happened.
    nextRunAt = nextSignInRunAt(status, now, extra.dailyTime, priorFailures);
    if (extra.force && status === "failed") {
      // A manual attempt must neither postpone a pending retry nor restart an exhausted schedule.
      nextRunAt = previous?.nextRunAt && previous.nextRunAt > now ? previous.nextRunAt : nextDailySignInAt(now, extra.dailyTime);
    }
  }
  const oldHistory = signInRecordHistory(previous);
  const dailyEntry: ISiteSignInHistoryEntry = {
    date: day,
    status,
    attemptedAt: now,
    ...(succeeded ? { successAt: now } : {}),
    ...(failureMessage ? { error: failureMessage } : {}),
    ...(extra.verified !== undefined ? { verified: extra.verified } : {}),
    ...(extra.evidence ? { evidence: extra.evidence.slice(0, 120) } : {}),
  };
  // Retain up to 30 recorded dates even when the visible calendar window is shorter.
  const history = dailySignInEntries([dailyEntry, ...oldHistory]).slice(0, MAX_HISTORY_DAYS);
  const lastSuccessAt = succeeded ? now : previous?.lastSuccessAt;
  return {
    status,
    lastAttemptAt: now,
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    nextRunAt: extra.nextRunAt ?? nextRunAt,
    dailyAutomaticFailures,
    failureCount: failed ? (previous?.failureCount ?? 0) + 1 : 0,
    ...(failureMessage ? { error: failureMessage } : {}),
    ...(extra.verified !== undefined ? { verified: extra.verified } : {}),
    ...(extra.evidence ? { evidence: extra.evidence.slice(0, 120) } : {}),
    history,
  };
}

/** Derived on read so upgraded installations can also group older messages. */
export function signInFailureCategory(status?: string, error?: string) {
  if (status === "notLoggedIn") return "login";
  if (status !== "failed" && status !== "needsManual") return undefined;
  const message = typeof error === "string" ? error : "";
  if (/未配置|未启用|未声明|地址无效|配置缺失|缺少.*配置/.test(message)) return "configuration";
  if (/cloudflare|challenge|人机验证|站点验证|验证页面|验证页/i.test(message)) return "challenge";
  if (/验证码|captcha|invalid_imagehash|\bOCR\b/i.test(message)) return "captcha";
  if (/超时|timeout|timed out|ETIMEDOUT|\b408\b/i.test(message)) return "timeout";
  if (/\b403\b|forbidden|访问被拒/i.test(message)) return "forbidden";
  if (/\b429\b|访问频率|限流/.test(message)) return "rateLimit";
  if (/\b5\d\d\b/.test(message)) return "server";
  if (/\b4\d\d\b/.test(message)) return "http";
  if (/请求失败|连接失败|网络|无响应|network|failed to fetch|offline|ECONN|ENOTFOUND/i.test(message)) return "network";
  if (/未.*确认|核对|未匹配|仍显示未签到/.test(message)) return "unconfirmed";
  return status === "needsManual" ? "manual" : "other";
}

export function signInResponseError(status: TSiteSignInStatus, httpStatus: number, data?: unknown): string | undefined {
  if (isSuccessfulSignIn(status)) return undefined;
  if (status === "notLoggedIn") return "站点要求登录，请先在浏览器中登录。";
  if (isSignInVerificationPage(signInResponseText(data))) return "站点返回验证页，请打开站点手动核对。";
  if (httpStatus === 403) return "站点拒绝访问（HTTP 403），请打开站点核对权限。";
  if (httpStatus === 429) return "站点限制访问频率（HTTP 429），请稍后再试。";
  if (httpStatus >= 400) return "签到请求返回 HTTP " + httpStatus + "。";
  if (/captcha|turnstile|验证码|人机验证/i.test(signInResponseText(data))) return "站点要求验证码，请打开站点手动核对。";
  if (status === "needsManual") return "未能确认签到状态，请打开站点手动核对。";
  return undefined;
}

export function classifySignInError(error: unknown): { status: TSiteSignInStatus; error: string } {
  const message = sanitizeDownloadErrorMessage(error);
  const errorName =
    typeof error === "object" && error !== null && "constructor" in error
      ? String((error as { constructor?: { name?: string } }).constructor?.name ?? "")
      : "";
  if (errorName === "CFBlockedError") {
    return { status: "needsManual", error: "站点返回 Cloudflare 挑战，请先在浏览器中打开并完成验证。" };
  }
  const responseStatus = (error as { response?: { status?: number } } | null)?.response?.status;
  if (responseStatus === 401 || /need.?login|not.?login|unauthori[sz]ed|\b401\b|请先登录/i.test(message)) {
    return { status: "notLoggedIn", error: message };
  }
  if (/cloudflare|captcha|challenge|人机验证/i.test(message)) {
    return { status: "needsManual", error: message };
  }
  const denied = responseStatus ?? Number(message.match(/\b(403|429)\b/)?.[1]);
  if (denied === 403 || denied === 429) {
    return { status: "needsManual", error: signInResponseError("needsManual", denied)! };
  }
  return { status: "failed", error: message };
}
