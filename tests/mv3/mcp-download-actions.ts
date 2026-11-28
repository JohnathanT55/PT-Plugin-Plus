import assert from "node:assert/strict";
import { EResultParseStatus } from "../../app/src/packages/site/types/base.ts";
import { createMcpSearchCapabilities } from "../../app/src/entries/offscreen/utils/mcpSearchCapabilities.ts";
import { createMcpWriteCapabilities } from "../../app/src/entries/offscreen/utils/mcpWriteCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const metadata: any = {
  sites: { alpha: { allowSearch: true } },
  solutions: { default: { id: "default", enabled: true, name: "Default", solutions: [{ id: "native", siteId: "alpha", searchEntries: {} }] } },
  defaultSolutionId: "default",
  defaultDownloader: { id: "transmission", folder: "/downloads" },
  downloaders: {
    qb: { id: "qb", name: "qBittorrent", enabled: true, feature: { DefaultAutoStart: true }, advanceAddTorrentOptions: { sequentialDownload: true } },
    transmission: { id: "transmission", name: "Transmission", enabled: true, feature: { DefaultAutoStart: false } },
  },
  siteDownloadProfiles: { alpha: { defaultDownloaderId: "qb", byDownloader: { qb: { defaultDirectory: "/site-alpha", directories: ["/site-alpha"], autoStart: true } } } },
};
const history: any[] = [{ id: 42, siteId: "alpha", torrent: { id: "t42", title: "Fixture", size: 12, link: "https://private.invalid/download?token=secret" } }];
const calls: Array<{ type: string; data: any }> = [];
const confirmations = new McpConfirmationStore({ createToken: (() => { let n = 0; return () => `token-${++n}`; })() });
const sendMessage = async (type: string, data?: any): Promise<any> => {
  calls.push({ type, data });
  if (type === "getExtStorage") return data === "metadata" ? metadata : { searchEntity: { queueConcurrency: 1 } };
  if (type === "getSiteSearchResult") return { status: EResultParseStatus.success, data: [
    { id: "t1", title: "Fixture 1080p", size: 10, seeders: 4, site: "alpha", link: "https://private.invalid/t1?token=secret", tags: [] },
    { id: "t2", title: "Fixture 2160p", size: 20, seeders: 8, site: "alpha", link: "https://private.invalid/t2?token=secret", tags: [] },
  ] };
  if (type === "getDownloadHistory") return history;
  if (type === "executePtpCommand" && data?.command === "downloads.submit") {
    assert.equal(data.source, "mcp");
    assert.equal(data.input.background, true, "MCP submissions use the durable path in the shared command");
    return { status: "queued", batchId: "batch-1", totalCount: data.input.items.length };
  }
  if (type === "executePtpCommand" && data?.command === "download_history.retry") {
    return { status: "queued", batchId: "batch-retry", totalCount: data.input.items.length, pendingCount: data.input.items.length };
  }
  throw new Error(`Unexpected message ${type}`);
};
const readSite = async (id: string): Promise<any> => ({ id, name: id, searchEntry: { native: { enabled: true } } });

const search = createMcpSearchCapabilities(sendMessage, { confirmationStore: confirmations, readSite, createId: (() => { let n = 0; return () => `id-${++n}`; })() });
const searchHandler = (name: string) => {
  const handler = search.handlers.get(name as any);
  assert(handler, `${name} is registered`);
  return handler;
};
const started: any = await searchHandler("ptpp.search.start")({ keyword: "Fixture" });
for (let i = 0; i < 100 && (await searchHandler("ptpp.search.status")({ jobId: started.jobId })).status === "running"; i++) await sleep(1);
const results: any = await searchHandler("ptpp.search.results")({ jobId: started.jobId, limit: 10 });
assert.equal(results.total, 2);
const refs = results.items.map((item: any) => item.resultRef);
const submissions = () => calls.filter((call) => call.type === "executePtpCommand" && call.data?.command === "downloads.submit");
const prepared: any = await searchHandler("ptpp.downloads.prepare")({ jobId: started.jobId, resultRefs: refs });
assert.equal(prepared.status, "ready");
assert.equal(prepared.plan.count, 2);
assert.equal(prepared.plan.targets[0].source, "site-profile");
assert(!JSON.stringify(prepared).includes("private.invalid"));
const submitInput = { jobId: started.jobId, resultRefs: refs };
const proposal: any = await searchHandler("ptpp.downloads.submit")(submitInput, { requestId: "1", capability: "ptpp.downloads.submit", input: submitInput });
assert.equal(proposal.status, "confirmation_required");
assert.equal(submissions().length, 0);
const token = confirmations.approve(proposal.confirmationId)!;
const queued: any = await searchHandler("ptpp.downloads.submit")(submitInput, { requestId: "2", capability: "ptpp.downloads.submit", input: submitInput, confirmationToken: token });
assert.equal(queued.status, "queued");
assert.equal(submissions().length, 1);
assert.equal(submissions()[0].data.input.items[0].addTorrentOptions.savePath, "/site-alpha");
assert.equal(submissions()[0].data.input.items[0].addTorrentOptions.advanceAddTorrentOptions.sequentialDownload, true);
assert(!JSON.stringify(queued).includes("private.invalid"));
const partial: any = await searchHandler("ptpp.downloads.prepare")({ jobId: started.jobId, resultRefs: [refs[0], "expired-job:1"] });
assert.equal(partial.status, "partial");
assert.deepEqual(partial.missingRefs, ["expired-job:1"]);
assert.equal(submissions().length, 1, "preflight never queues partial input");
const conflictInput = { jobId: started.jobId, resultRefs: [refs[0]] };
const conflictProposal: any = await searchHandler("ptpp.downloads.submit")(conflictInput, { requestId: "5", capability: "ptpp.downloads.submit", input: conflictInput });
const conflictToken = confirmations.approve(conflictProposal.confirmationId)!;
metadata.siteDownloadProfiles.alpha.byDownloader.qb.defaultDirectory = "/changed-after-approval";
metadata.siteDownloadProfiles.alpha.byDownloader.qb.directories = ["/changed-after-approval"];
const conflict: any = await searchHandler("ptpp.downloads.submit")(conflictInput, { requestId: "6", capability: "ptpp.downloads.submit", input: conflictInput, confirmationToken: conflictToken });
assert.equal(conflict.status, "conflict");
assert.equal(submissions().length, 1, "a changed target does not queue any items");
metadata.siteDownloadProfiles.alpha.byDownloader.qb.defaultDirectory = "/site-alpha";
metadata.siteDownloadProfiles.alpha.byDownloader.qb.directories = ["/site-alpha"];

const writes = createMcpWriteCapabilities(sendMessage, { confirmationStore: confirmations });
const retry = writes.handlers.get("ptpp.download_history.retry")!;
const retryInput = { downloadIds: ["42"] };
const retryProposal: any = await retry(retryInput, { requestId: "3", capability: "ptpp.download_history.retry", input: retryInput });
assert.equal(retryProposal.status, "confirmation_required");
const retryToken = confirmations.approve(retryProposal.confirmationId)!;
const retried: any = await retry(retryInput, { requestId: "4", capability: "ptpp.download_history.retry", input: retryInput, confirmationToken: retryToken });
assert.equal(retried.status, "queued");
assert.equal(submissions().length, 1);
assert.equal(calls.filter((call) => call.type === "executePtpCommand" && call.data?.command === "download_history.retry").length, 1);
const missingRetry: any = await retry({ downloadIds: ["missing"] }, { requestId: "7", capability: "ptpp.download_history.retry", input: { downloadIds: ["missing"] } });
assert.equal(missingRetry.status, "partial");

console.log("MCP download action tests passed: target precedence, preflight, confirmation, queueing, retry and privacy.");
