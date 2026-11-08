import assert from "node:assert/strict";
import { createMcpUserDataHistoryCapabilities } from "../../app/src/entries/offscreen/utils/mcpUserDataHistoryCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

let sequence = 0;
const confirmations = new McpConfirmationStore({ createToken: () => `history-${++sequence}` });
const history: Record<string, Record<string, any>> = {
  fixture: {
    "2026-01-01": { site: "fixture", name: "private-user", id: 123, levelId: 0, levelName: "User", uploaded: 50, downloaded: 10, trueUploaded: 0, trueDownloaded: 0, trueRatio: 0, ratio: 5, status: 0, updateAt: 1, joinTime: Date.now() - 7 * 86400000, password: "must-not-appear", url: "https://example.invalid" },
    "2026-01-02": { site: "fixture", name: "private-user", levelId: 0, levelName: "User", uploaded: 60, status: 0, updateAt: 2 },
    "2026-01-03": { site: "fixture", levelName: "User", status: 0, updateAt: 3 },
    latest: { site: "fixture", levelName: "User", status: 0, updateAt: 99 },
  },
  other: {
    "2026-01-01": { uploaded: 70, levelId: 0, levelName: "User", status: 0 },
    latest: { uploaded: 999, levelId: 0, levelName: "User", status: 0 },
    "2026-02-30": { uploaded: 999, levelId: 0, levelName: "User", status: 0 },
  },
};
const calls: string[] = [];
const removePayloads: unknown[] = [];
let projections = 0;
const registry = createMcpUserDataHistoryCapabilities(async (type, data) => {
  calls.push(type);
  if (type === "getSiteUserInfo") return structuredClone(history[String(data)] ?? {});
  if (type === "getExtStorage") return { sites: { fixture: {}, other: {} }, lastUserInfo: {} };
  if (type === "removeSiteUserInfo") {
    removePayloads.push(structuredClone(data));
    for (const date of (data as any).date) delete history[(data as any).siteId][date];
    return;
  }
  throw new Error("unexpected message");
}, {
  confirmationStore: confirmations,
  now: () => new Date(2026, 0, 3),
  getSiteMetadata: async (siteId) => {
    projections++;
    if (siteId === "other") return undefined as any;
    return { id: "fixture", name: "Fixture", levelRequirements: [{ id: 0, name: "User" }, { id: 1, name: "Power User", uploaded: 100, interval: "P80W" }] } as any;
  },
});
const run = (name: string, input: unknown, token?: string) => registry.handlers.get(name as any)!(input, { requestId: `r${++sequence}`, capability: name as any, input, ...(token ? { confirmationToken: token } : {}) });

const list: any = await run("ptpp.user_data.history", { siteId: "fixture", limit: 1 });
assert.equal(list.items.length, 1);
assert.equal(list.total, 3);
assert.equal(list.nextOffset, 1);
assert.equal(list.items[0].date, "2026-01-03");
assert.equal(projections, 1, "pagination happens before definition loading and projection");
const detail: any = await run("ptpp.user_data.history", { siteId: "fixture", date: "2026-01-01" });
assert.equal(detail.item.statistics.uploaded, 50);
assert.equal("trueUploaded" in detail.item.statistics, false);
assert.equal("trueDownloaded" in detail.item.statistics, false);
assert.equal("trueRatio" in detail.item.statistics, false);
assert.equal(detail.item.nextLevel.requirements.uploaded, 100);
assert.equal(detail.item.nextLevel.intervalRequirement, "P80W");
assert.equal(detail.item.nextLevel.registrationStatus, "incomplete");
assert.equal(detail.item.nextLevel.calculationBasis, "stored_statistics_and_current_rules");
assert.equal(JSON.stringify(detail).includes("private-user"), false);
assert.equal(JSON.stringify(detail).includes("must-not-appear"), false);
assert.equal(JSON.stringify(detail).includes("example.invalid"), false);
const missing: any = await run("ptpp.user_data.history", { siteId: "fixture", date: "2025-01-01" });
assert.equal(missing.status, "not_found");
const unknownDefinition: any = await run("ptpp.user_data.history", { siteId: "other" });
assert.equal(unknownDefinition.total, 1, "latest and malformed history keys are not exposed");
assert.equal(unknownDefinition.items[0].statistics.uploaded, 70, "statistics survive absent site definition");
assert.equal(unknownDefinition.items[0].nextLevel.definitionAvailable, false);
await assert.rejects(run("ptpp.user_data.history", { siteId: "fixture", date: "latest" }), /calendar date/);
await assert.rejects(run("ptpp.user_data.history", { siteId: "fixture", date: "2026-02-30" }), /calendar date/);
await assert.rejects(run("ptpp.user_data.history", { siteId: "__proto__" }), /siteId/);
await assert.rejects(run("ptpp.user_data.history", { siteId: "constructor" }), /siteId/);

const exported: any = await run("ptpp.user_data.export", { fields: ["siteId", "date", "uploaded"], offset: 2, limit: 1 });
assert.equal(exported.status, "preview");
assert.equal(exported.total, 4);
assert.equal(exported.fileCreated, false);
assert.equal(exported.format, "json");
assert.equal(typeof exported.outputRef, "string", "user history export stages a local output reference");
assert.equal(exported.nextOffset, 3);
assert.deepEqual(Object.keys(exported.items[0]), ["siteId", "date", "uploaded"]);
assert.equal(JSON.stringify(exported).includes("private-user"), false);
assert.equal(JSON.stringify(exported).includes("example.invalid"), false);
const exportedCsv: any = await run("ptpp.user_data.export", { fields: ["siteId", "date", "uploaded"], format: "csv", limit: 1 });
assert.equal(exportedCsv.format, "csv", "user history export supports CSV");
assert.equal(typeof exportedCsv.outputRef, "string");
await assert.rejects(run("ptpp.user_data.export", { fields: ["name"] }), /fields/);
await assert.rejects(run("ptpp.user_data.export", { fields: ["trueUploaded"] }), /fields/);
await assert.rejects(run("ptpp.user_data.export", { siteIds: ["__proto__"] }), /siteIds/);
await assert.rejects(run("ptpp.user_data.history", { siteId: "__proto__.name" }), /siteId/);

const today: any = await run("ptpp.user_data.history_delete", { siteId: "fixture", dates: ["2026-01-03"] });
assert.equal(today.reason, "today_cannot_be_deleted");
await assert.rejects(run("ptpp.user_data.history_delete", { siteId: "fixture", dates: ["latest"] }), /calendar date/);
await assert.rejects(run("ptpp.user_data.history_delete", { siteId: "fixture", dates: ["2026-02-30"] }), /calendar date/);
const absent: any = await run("ptpp.user_data.history_delete", { siteId: "fixture", dates: ["2025-01-01"] });
assert.equal(absent.status, "not_found");
assert.equal(absent.missingDates[0], "2025-01-01");
assert.equal(confirmations.list().length, 0, "missing records never create a pending confirmation");
const input = { siteId: "fixture", dates: ["2026-01-01"] };
const proposal: any = await run("ptpp.user_data.history_delete", input);
assert.equal(proposal.status, "confirmation_required");
assert.equal(calls.includes("removeSiteUserInfo"), false);
history.fixture["2026-01-01"].uploaded++;
const conflict: any = await run("ptpp.user_data.history_delete", input, confirmations.approve(proposal.confirmationId));
assert.equal(conflict.status, "conflict");
assert.equal(calls.includes("removeSiteUserInfo"), false);
const proposal2: any = await run("ptpp.user_data.history_delete", input);
const approved = confirmations.approve(proposal2.confirmationId)!;
const done: any = await run("ptpp.user_data.history_delete", input, approved);
assert.equal(done.status, "executed");
assert.equal(history.fixture["2026-01-01"], undefined);
assert.deepEqual(removePayloads[0], { siteId: "fixture", date: ["2026-01-01"] }, "keep legacy removeSiteUserInfo message shape");
assert.ok(history.fixture["2026-01-02"]);
assert.ok(history.other["2026-01-01"]);
const replay: any = await run("ptpp.user_data.history_delete", input, approved);
assert.equal(replay.status, "not_found");
assert.equal(calls.filter((type) => type === "removeSiteUserInfo").length, 1);
console.log("MCP user history tests passed: paged detail, upgrade requirements, export preview, identity filtering and confirmed conflict-aware deletion.");
