import { redactMcpText } from "@/shared/mcpRedaction.ts";
import {
  automaticFailuresToday,
  normalizeSiteSignInRecord,
  signInCalendarDay,
  signInFailureCategory,
  signInHistoryWindow,
  signInRecordHistory,
  type ISiteSignInRecord,
} from "@/shared/siteSignIn.ts";

/**
 * Project the persisted sign-in state into an AI-friendly, secret-free summary.
 */
export function projectSignInState(
  siteId: string,
  raw: ISiteSignInRecord | undefined,
  siteConfig: Record<string, unknown> | undefined,
  globalConfig: Record<string, unknown> | undefined,
  siteName?: string,
  capability?: Record<string, unknown>,
  now = Date.now(),
) {
  const record = raw && normalizeSiteSignInRecord(raw);
  const nextRunAt = typeof record?.nextRunAt === "number" ? record.nextRunAt : undefined;
  const today = signInCalendarDay(now);
  const history = signInHistoryWindow(signInRecordHistory(record), 30, now).map((entry) => {
    const category = signInFailureCategory(entry.status, entry.error);
    return {
      date: entry.date,
      status: entry.status,
      ...(typeof entry.attemptedAt === "number" ? { attemptedAt: entry.attemptedAt } : {}),
      ...(typeof entry.successAt === "number" ? { successAt: entry.successAt } : {}),
      ...(typeof entry.error === "string" ? { error: redactMcpText(entry.error, 240) } : {}),
      ...(category ? { failureCategory: category } : {}),
      ...(typeof entry.verified === "boolean" ? { verified: entry.verified } : {}),
      ...(typeof entry.evidence === "string" ? { evidence: redactMcpText(entry.evidence, 120) } : {}),
    };
  });
  const category = signInFailureCategory(record?.status, record?.error);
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
    todayStatus: history.find((entry) => entry.date === today)?.status ?? "idle",
    ...(category ? { failureCategory: category } : {}),
    dailyAutomaticFailures: automaticFailuresToday(record, today),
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
