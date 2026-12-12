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

function automaticFailuresToday(previous: ISiteSignInRecord | undefined, day: string): number {
  if (previous?.lastAttemptAt == null || signInCalendarDay(previous.lastAttemptAt) !== day) return 0;
  const count = previous.dailyAutomaticFailures;
  if (count != null && Number.isSafeInteger(count) && count >= 0) return count;
  // Legacy records only prove the most recent failure. Their streak may span several days.
  return previous.status === "failed" ? 1 : 0;
}

export type THeaderSignInState = "signed" | "unsigned" | "unknown";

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
export function detectHeaderSignInState(html: string): THeaderSignInState {
  const candidates: string[] = [];
  for (const match of html.slice(0, 400_000).matchAll(/<a\b[^>]*>([\s\S]{0,160}?)<\/a>/gi)) {
    const text = visibleText(match[1]).trim();
    if (text && text.length <= 40) candidates.push(text);
  }
  for (const match of visibleText(html.slice(0, 400_000)).matchAll(/\[([^\[\]]{1,40})\]/g)) candidates.push(match[1].trim());
  let signed = false;
  let unsigned = false;
  for (const raw of candidates) {
    const text = raw.replace(/^\[|\]$/g, "").replace(/\s+/g, "");
    if (!text.includes("签到")) continue;
    // PTTime replaces "签到领魔力" with a "签到详情" link once attendance is done.
    if (/签到已得|已签到|已经签到|今日已签|签到成功|^签到详情/.test(text)) signed = true;
    else if (/^签到(?:得|领|领取|赚)?(?:魔力|积分|奖励|魔力值)?(?:\(.*\))?$/.test(text)) unsigned = true;
  }
  if (signed === unsigned) return "unknown";
  return signed ? "signed" : "unsigned";
}

export function isSuccessfulSignIn(status: TSiteSignInStatus): boolean {
  return status === "success" || status === "alreadySigned";
}

/** Repair legacy UI cooldown text without inventing successful attempts. */
export function normalizeSiteSignInRecord<T extends ISiteSignInRecord>(record: T): T {
  const normalized = { ...record };
  if (isSuccessfulSignIn(record.status) || record.error?.startsWith("签到冷却中，预计 ")) {
    delete normalized.error;
  }
  if (record.history) {
    normalized.history = record.history.map((entry) => {
      const clean = { ...entry };
      if (isSuccessfulSignIn(entry.status) || entry.error?.startsWith("签到冷却中，预计 ")) delete clean.error;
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

function responseText(data: unknown): string {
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

const SIGN_IN_CHALLENGE_MARKERS = [
  "cf-chl-",
  "challenge-platform",
  "enable javascript and cookies to continue",
  "captcha",
  "turnstile",
];

/**
 * The generic NexusPHP fallback may receive any normal HTML page with HTTP
 * 200.  Require a visible attendance/reward phrase before treating that
 * response as a successful check-in; a status code alone is not evidence.
 */
function hasGenericSignInEvidence(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ");
  return (
    /(签到|check[ -]?in|attendance).{0,48}(成功|完成|已|奖励|获得|bonus|attended)/i.test(normalized) ||
    /(获得|奖励|bonus|points?).{0,48}(魔力|积分|point|bonus)/i.test(normalized)
  );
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
  const text = responseText(response.data);
  const normalizedText = text.toLowerCase();
  if (SIGN_IN_CHALLENGE_MARKERS.some((marker) => normalizedText.includes(marker))) return "needsManual";
  if (matches(definition.notLoggedIn, response, text) || response.status === 401 || response.status === 403) {
    return "notLoggedIn";
  }
  if (matches(definition.alreadySigned, response, text)) return "alreadySigned";
  if (definition.source === "generic" && !hasGenericSignInEvidence(text)) return "needsManual";
  if (matches(definition.success, response, text)) return "success";
  if (definition.manualOnUnmatched) return "needsManual";
  return "failed";
}

export function canRunSiteSignIn(
  state: ISiteSignInRecord | undefined,
  options: { now?: number; cooldownMinutes: number; enabled: boolean; paused: boolean },
): boolean {
  if (!options.enabled || options.paused) return false;
  // A success recorded before header verification existed is re-checked once.
  if (state && isSuccessfulSignIn(state.status) && state.verified === undefined) return true;
  if (state?.nextRunAt && state.nextRunAt > (options.now ?? Date.now())) return false;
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
  const oldHistory = previous?.history?.length
    ? previous.history
    : previous?.lastAttemptAt
      ? [
          {
            date: signInCalendarDay(previous.lastAttemptAt),
            status: previous.status,
            attemptedAt: previous.lastAttemptAt,
            ...(previous.lastSuccessAt ? { successAt: previous.lastSuccessAt } : {}),
            ...(previous.error ? { error: previous.error } : {}),
          },
        ]
      : [];
  const dailyEntry: ISiteSignInHistoryEntry = {
    date: day,
    status,
    attemptedAt: now,
    ...(succeeded ? { successAt: now } : {}),
    ...(failureMessage ? { error: failureMessage } : {}),
    ...(extra.verified !== undefined ? { verified: extra.verified } : {}),
    ...(extra.evidence ? { evidence: extra.evidence.slice(0, 120) } : {}),
  };
  // A later failed verification does not undo an attendance already confirmed
  // today. The summary still describes the latest attempt and its real error.
  // Only a header-confirmed (or legacy) success is kept over a later failure.
  const confirmedToday = oldHistory.find((entry) => entry.date === day && isSuccessfulSignIn(entry.status) && entry.verified !== false);
  const history = [!succeeded && confirmedToday ? confirmedToday : dailyEntry, ...oldHistory.filter((entry) => entry.date !== day)].slice(0, MAX_HISTORY_DAYS);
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

export function classifySignInError(error: unknown): { status: TSiteSignInStatus; error: string } {
  const message = sanitizeDownloadErrorMessage(error);
  const errorName =
    typeof error === "object" && error !== null && "constructor" in error
      ? String((error as { constructor?: { name?: string } }).constructor?.name ?? "")
      : "";
  if (errorName === "CFBlockedError") {
    return { status: "needsManual", error: "站点返回 Cloudflare 挑战，请先在浏览器中打开并完成验证。" };
  }
  if (/need.?login|not.?login|unauthori[sz]ed|\b401\b|\b403\b/i.test(message)) {
    return { status: "notLoggedIn", error: message };
  }
  if (/cloudflare|captcha|challenge|\b429\b/i.test(message)) {
    return { status: "needsManual", error: message };
  }
  return { status: "failed", error: message };
}
