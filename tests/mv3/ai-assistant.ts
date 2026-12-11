import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { inspectAiConfirmationResult, sanitizeAiContext } from "../../app/src/entries/shared/aiAssistant.ts";
import { projectLevelStats, redactMcpText } from "../../app/src/entries/shared/mcpRedaction.ts";

const context = sanitizeAiContext({
  searchKey: "  一部电影 ".repeat(100),
  torrentTitles: ["保留标题", "", "x".repeat(400)],
});
assert.deepEqual(
  inspectAiConfirmationResult({ ok: true, result: { status: "done", result: { status: "applied" } } }),
  { succeeded: true, expired: false, status: "applied" },
  "a successful journal outcome exposes its concrete business status",
);
assert.deepEqual(
  inspectAiConfirmationResult({ ok: true, result: { status: "done", result: { status: "no_change" } } }),
  { succeeded: true, expired: false, status: "no_change" },
  "an idempotent no-change result is still a completed confirmation",
);
assert.deepEqual(
  inspectAiConfirmationResult({ ok: false, result: { status: "failed", error: { message: "确认已过期" } } }),
  { succeeded: false, expired: true, status: "failed", error: "确认已过期" },
  "nested operation errors retain their human-readable reason",
);
assert(context?.searchKey && context.searchKey.length <= 240, "search context is bounded");
assert.deepEqual(context?.torrentTitles, ["保留标题", "x".repeat(180)]);
const projected = sanitizeAiContext({
  torrentResults: [
    {
      site: "站点 A",
      title: "电影标题",
      subTitle: "4K HDR",
      size: 1024,
      seeders: 12,
      tags: ["中字"],
      url: "https://private.example/detail/1",
      link: "https://private.example/download/1",
    } as any,
  ],
  siteSummary: [
    {
      site: "站点 A",
      ratio: 2.1,
      uploaded: 1024,
      nextLevel: { uploadedNeeded: 512 },
      username: "must-not-leak",
    } as any,
  ],
  failures: [{ site: "站点 A", status: "timeout", message: "请求超时" }],
});
assert.equal(projected?.torrentResults?.[0].title, "电影标题");
assert(!JSON.stringify(projected).includes("private.example"), "AI projections never include URLs");
assert(!JSON.stringify(projected).includes("must-not-leak"), "AI projections never include unknown private fields");
const registrationProjection = sanitizeAiContext({
  siteSummary: [
    {
      site: "kamept",
      joinedAt: "2025-08-24T18:43:10.000Z",
      joinedAtStatus: "available",
      nextLevel: {
        levelName: "Ultimate User",
        registrationStatus: "incomplete",
        intervalRequirement: "P80W",
        intervalRemaining: "P18W",
        expectedAt: 1_800_000_000_000,
      },
    },
  ],
});
assert.equal(registrationProjection?.siteSummary?.[0].joinedAt, "2025-08-24T18:43:10.000Z");
assert.equal(registrationProjection?.siteSummary?.[0].joinedAtStatus, "available");
assert.deepEqual(registrationProjection?.siteSummary?.[0].nextLevel, {
  levelName: "Ultimate User",
  registrationStatus: "incomplete",
  intervalRequirement: "P80W",
  intervalRemaining: "P18W",
  expectedAt: 1_800_000_000_000,
});
assert.equal(registrationProjection?.siteSummary?.[0].nextLevel?.registrationStatus, "incomplete", "a future requirement can be incomplete while also having an expected completion date");
assert.equal(registrationProjection?.siteSummary?.[0].nextLevel?.expectedAt, 1_800_000_000_000, "expectedAt is the estimate for when the unmet time requirement will become eligible");

const selectionScope = sanitizeAiContext({
  siteSummary: [{ site: "audiences", level: "Insane User" }],
  page: "my-data",
  pageInstanceId: "instance-1",
  selection: { source: "selected", siteIds: ["audiences"] },
});
assert.equal(selectionScope?.page, "my-data");
assert.equal(selectionScope?.pageInstanceId, "instance-1");
assert.deepEqual(selectionScope?.selection, { source: "selected", siteIds: ["audiences"] });
const emptySelectionScope = sanitizeAiContext({ siteSummary: [], page: "my-data", selection: { source: "none", siteIds: [] } });
assert.deepEqual(emptySelectionScope?.selection, { source: "none", siteIds: [] }, "empty selection is explicit, never silently widened to all sites");

const nextLevel = {
  levelName: "PowerUser",
  uploaded: 2 ** 40,
  uploadedNeeded: 2 ** 39,
  downloaded: 2 ** 38,
  ratio: 2.5,
  uploads: 10,
  seeding: 25,
  seedingSize: 2 ** 39,
  bonus: 1_000,
  bonusNeededInterval: 12,
  interval: 28,
};
const credentialBoundary = sanitizeAiContext({
  torrentResults: [
    {
      title: "Useful title https://fixture.example/download?passkey=fixture-url-secret",
      subTitle: "Cookie: session=fixture-cookie; csrf=fixture-csrf\n1080p",
      tags: ["中字", "Authorization: Bearer fixture-header-secret"],
      size: 4 * 2 ** 30,
      seeders: 12,
      leechers: 0,
      cookie: "fixture-hidden-cookie",
    } as any,
  ],
  siteSummary: [
    {
      site: "Fixture site",
      uploaded: 2 ** 39,
      ratio: 0,
      seeding: 25,
      nextLevel: {
        ...nextLevel,
        username: "fixture-private-user",
        nested: { cookie: "fixture-nested-cookie" },
        password: "fixture-password",
      },
      username: "fixture-user",
      config: { token: "fixture-config-token" },
    } as any,
  ],
  failures: [{ site: "Fixture site", message: "timeout https://fixture.example/api?token=fixture-query-secret" }],
});
const boundaryText = JSON.stringify(credentialBoundary);
for (const privateText of [
  "fixture.example",
  "fixture-url-secret",
  "fixture-cookie",
  "fixture-csrf",
  "fixture-header-secret",
  "fixture-hidden-cookie",
  "fixture-private-user",
  "fixture-nested-cookie",
  "fixture-password",
  "fixture-user",
  "fixture-config-token",
  "fixture-query-secret",
]) {
  assert(!boundaryText.includes(privateText), `export boundary removes ${privateText}`);
}
assert.deepEqual(
  credentialBoundary?.siteSummary?.[0].nextLevel,
  nextLevel,
  "next-level thresholds, traffic deficits, publication counts and time requirements remain usable",
);
assert.equal(credentialBoundary?.siteSummary?.[0].uploaded, 2 ** 39);
assert.equal(credentialBoundary?.siteSummary?.[0].ratio, 0, "zero is not treated as missing");
assert.equal(credentialBoundary?.torrentResults?.[0].size, 4 * 2 ** 30);
assert.equal(credentialBoundary?.torrentResults?.[0].leechers, 0);
assert(
  credentialBoundary?.torrentResults?.[0].subTitle?.includes("1080p"),
  "unrelated free-text remains available after redaction",
);
assert.deepEqual(
  projectLevelStats({ ratio: Infinity, uploaded: NaN, downloaded: 0 }),
  { downloaded: 0 },
  "non-finite values do not corrupt exported JSON",
);
assert.deepEqual(
  projectLevelStats({ uploaded: 9, downloaded: 4, trueUploaded: 0, trueDownloaded: 0, ratio: 2, trueRatio: 0 }),
  { uploaded: 9, downloaded: 4, ratio: 2 },
  "true traffic values and trueRatio are not part of the AI-facing level projection",
);
assert.deepEqual(
  projectLevelStats({ trueDownloaded: 120, trueUploaded: 240, trueRatio: 2 }),
  { trueDownloaded: 120, trueUploaded: 240, trueRatio: 2 },
  "non-zero real-traffic requirements remain available for sites that use them",
);
assert.equal(redactMcpText("蓝光 1080p HDR 10bit", 120), "蓝光 1080p HDR 10bit", "ordinary search terms are unchanged");

const storage = readFileSync("app/src/entries/storage.ts", "utf8");
const backup = [
  readFileSync("app/src/entries/offscreen/utils/backup.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/backup")
    .filter((f) => f.endsWith(".ts"))
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/backup/${f}`, "utf8")),
].join("\n");
const bridgeHandler = [
  readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBridge")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBridge/${f}`, "utf8")),
].join("\n");
const bridgeTypes = readFileSync("app/src/entries/shared/mcpBridge.ts", "utf8");
const pageContextPublisher = readFileSync("app/src/entries/options/utils/aiContext.ts", "utf8");
const myDataView = [
  readFileSync("app/src/entries/options/views/Overview/MyData/Index.vue", "utf8"),
  readFileSync("app/src/entries/options/views/Overview/MyData/utils/useMyDataAiContext.ts", "utf8"),
].join("\n");
const searchEntityView = [
  readFileSync("app/src/entries/options/views/Overview/SearchEntity/Index.vue", "utf8"),
  readFileSync("app/src/entries/options/views/Overview/SearchEntity/utils/useSearchMcpBridge.ts", "utf8"),
].join("\n");
const aiDialog = readFileSync("app/src/entries/options/views/Overview/SearchEntity/AiAssistantDialog.vue", "utf8");
const aiFab = readFileSync("app/src/entries/options/components/AiAssistantFab.vue", "utf8");
assert(!storage.includes("aiAssistantSecret"), "AI secret storage key was removed from the extension schema");
assert(!backup.includes("aiAssistantSecret"), "AI secret is excluded from backup storage keys");
assert(bridgeHandler.includes('credentials: "omit"'), "MCP bridge requests omit site cookies");
assert(bridgeHandler.includes("/v1/assistant"), "AI requests are sent through the MCP bridge");
assert(
  bridgeHandler.includes('path === "/v1/assistant" ? 180_000'),
  "multi-round AI turns have a separate budget from connection polling",
);
assert(bridgeHandler.includes("/v1/session/open"), "PTPP opens a capability session with the MCP bridge");
assert(bridgeHandler.includes("/v1/session/") && bridgeHandler.includes("/poll"), "PTPP polls capability requests");
assert(bridgeHandler.includes("/response"), "PTPP returns capability results to the MCP bridge");
assert(
  !bridgeHandler.includes("chrome.runtime.getManifest()"),
  "offscreen bridge does not rely on optional getManifest API",
);
assert(
  bridgeTypes.includes('"ptpp.extension_info"') && bridgeTypes.includes('"ptpp.page_context"'),
  "MCP capability names are explicit and allowlisted",
);
assert(
  pageContextPublisher.includes('"setMcpPageContext"'),
  "page context is published through the MCP message boundary",
);
assert(!bridgeHandler.includes("aiAssistantSecret"), "MCP bridge never reads the old extension-local AI secret");
assert(!bridgeHandler.includes("logger("), "AI prompts and responses are not written to logs");
assert(
  bridgeHandler.includes("sanitizeAiContext(data.context)"),
  "AI context is sanitized before it reaches the MCP bridge",
);
assert(myDataView.includes("aiSiteSummaries"), "My Data uses a dedicated redacted summary projection");
assert(
  myDataView.includes("nextLevel"),
  "My Data context retains next-level requirements needed for useful AI analysis",
);
assert(myDataView.includes('source: selectedItems.length ? "selected" : "none"'), "My Data AI context identifies selected-site scope and does not broaden an empty selection");
assert(aiDialog.includes("MarkdownContent"), "AI responses use the Markdown renderer");
assert(aiDialog.includes("useSuggestion(suggestion)"), "AI suggestions fill an editable draft before sending");
assert(aiDialog.includes("useAiSession()"), "AI conversation restores its short-lived local session");
assert(aiDialog.includes("session.expireIfNeeded()"), "AI conversation checks idle expiry before opening and sending");
assert(aiDialog.includes("pendingRefreshTimer"), "AI panel tracks its pending-confirmation refresh timer");
assert(aiDialog.includes("setInterval(() =>") && aiDialog.includes("clearInterval(pendingRefreshTimer)"), "pending confirmations refresh while the panel is open and stop when it closes");
assert(aiDialog.includes("pendingRefreshInFlight"), "pending-confirmation refreshes are serialized");
assert(aiDialog.includes("{ immediate: true }"), "an already-open AI panel hydrates pending confirmations on mount");
const aiAskSource = aiDialog.match(/async function ask\(\)[\s\S]*?onBeforeUnmount/)?.[0] ?? "";
assert(
  aiAskSource.includes("actionFeedback.value = undefined"),
  "a new AI turn clears stale confirmation feedback instead of leaving it clipped in the chat log",
);
assert(
  aiDialog.includes("actionFeedback.value?.message") && /      confirmationErrors\.value,\r?\n    \]\),/.test(aiDialog),
  "confirmation feedback and errors participate in automatic chat scrolling",
);
assert(
  /watch\(\r?\n  \(\) =>\r?\n    JSON\.stringify\(\[/.test(aiDialog) && aiDialog.includes("pendingConfirmations.value.map((item) => item.confirmationId)"),
  "periodic pending-confirmation sync does not re-trigger auto-scroll when the visible state is unchanged",
);
assert(
  aiDialog.indexOf('class="ai-operation-history"') < aiDialog.indexOf('v-for="item in pendingConfirmations"'),
  "actionable confirmation cards render below the operation history so scroll-to-latest keeps them visible",
);
assert(aiDialog.includes("calc(100dvh - 164px)"), "the floating panel height leaves the 64px top bar uncovered");
assert(aiDialog.includes("scrollChatToLatest"), "AI chat scrolling waits for the rendered message height before moving to the latest content");
assert(
  aiDialog.includes('v-if="actionFeedback" class="ai-chat-notice"') && /\.ai-chat-notice \{\r?\n  flex: 0 0 auto;/.test(aiDialog),
  "confirmation feedback keeps its full rendered height in the chat flex layout",
);
assert(
  aiDialog.includes('class="ptpp-ai-panel"'),
  "AI conversation uses a floating panel instead of a centered dialog",
);
assert(!aiDialog.includes("v-html"), "AI responses are not inserted as raw HTML");
assert(!myDataView.includes("AiAssistantDialog"), "My Data no longer exposes a separate purple AI button");
assert(!searchEntityView.includes("AiAssistantDialog"), "Search results no longer expose a separate purple AI button");
assert(
  aiFab.includes("bridgeConnected") && aiFab.includes('v-if="bridgeConnected"'),
  "AI entry is hidden until MCP is connected",
);
const summaryProjection = myDataView.match(/const aiSiteSummaries[\s\S]*?async function initPtppTable/)?.[0] ?? "";
assert(
  !/item\.(name|id|avatar|siteUserConfig)/.test(summaryProjection),
  "My Data projection excludes identity and site config",
);
assert(
  aiFab.includes("suggestions") && aiFab.includes("activeAiPageContext"),
  "AI suggestions follow the active page context",
);

console.log("AI assistant endpoint, privacy, and response parsing tests passed.");
