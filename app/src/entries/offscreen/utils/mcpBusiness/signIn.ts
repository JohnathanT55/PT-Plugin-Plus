import { getDefinedSiteMetadata } from "@ptd/site";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import type { TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import {
  type IMcpBusinessCapabilityDef,
  type TMcpHandler,
  type TMcpMessage,
  objectSchema,
  pagedOutputSchema,
  paginate,
  paginationProperties,
} from "./schemas.ts";

/**
 * Project the persisted sign-in state into an AI-friendly, secret-free summary.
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

async function getSignInCapability(siteId: string): Promise<Record<string, unknown>> {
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

export const signInDefinitions: IMcpBusinessCapabilityDef[] = [
  {
    id: "ptpp.signin.status",
    kind: "query",
    description: "读取签到状态、启用状态、冷却倒计时、最近错误和最近 30 天历史；不返回 Cookie、地址或凭据。",
    inputSchema: objectSchema({
      siteIds: { type: "array", items: { type: "string" }, maxItems: 50 },
      ...paginationProperties,
    }),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.signin.run",
    kind: "action",
    description: "执行单站点签到并返回结构化结果；结果包含成功/已签到/需手动/未登录/失败状态及持久化历史。",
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
];

export function registerSignInHandlers(handlers: Map<TMcpCapabilityName, TMcpHandler>, sendMessage: TMcpMessage) {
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
          await getSignInCapability(siteId),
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
      await getSignInCapability(siteId),
    );
    return { ...projected, observedAt: Date.now() };
  });
}
