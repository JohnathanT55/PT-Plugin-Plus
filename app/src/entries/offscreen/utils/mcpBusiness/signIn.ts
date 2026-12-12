import { getDefinedSiteMetadata } from "@ptd/site";
import { projectSignInState } from "./signInProjection.ts";
import type { ISiteSignInRecord } from "@/shared/siteSignIn.ts";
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
    description: "读取最近尝试、今日签到结果、失败分类、冷却和最近 30 个本地自然日内的脱敏签到证据。",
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
      dailyAutomaticFailures: { type: "integer" },
      todayStatus: { type: "string" },
      failureCategory: { type: "string" },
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
    const ids = requested.length ? [...new Set<string>(requested)] : Object.keys(metadata?.sites ?? {});
    const observedAt = Date.now();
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
          metadata?.siteSignIns?.[siteId],
          (metadata?.sites?.[siteId] ?? undefined) as unknown as Record<string, unknown> | undefined,
          config,
          names.get(siteId),
          await getSignInCapability(siteId),
          observedAt,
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
    const record = result && typeof result === "object" ? (result as ISiteSignInRecord) : undefined;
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
    return projected;
  });
}
