/*
 * B3 isolated Chrome/MCP audit.
 *
 * Run against a clean, disposable Chrome for Testing profile. The search
 * pages, torrent files, and downloader are served only on loopback. Tasks
 * are created through MCP and confirmed in the extension's Logger UI.
 *
 * Usage:
 *   pnpm test:reseed-cdp http://127.0.0.1:9493 EXTENSION_ID ABSOLUTE_MCP_ROOT
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createServer } from "node:http";

const [endpoint, extensionId, mcpRoot] = process.argv.slice(2);
assert(new URL(endpoint).hostname === "127.0.0.1", "CDP endpoint must be loopback");
assert.match(extensionId ?? "", /^[a-p]{32}$/, "invalid extension id");
assert(mcpRoot && path.isAbsolute(mcpRoot), "MCP root must be absolute");

const sockets = new Set();
const openedTargets = new Set();
async function cdp(url) {
  const socket = new WebSocket(url);
  sockets.add(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener("message", ({ data }) => {
    const value = JSON.parse(String(data));
    pending.get(value.id)?.(value);
  });
  return {
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out: ${method}`));
        }, 25_000);
        pending.set(id, ({ error, result }) => {
          clearTimeout(timer);
          pending.delete(id);
          error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result);
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}
async function evaluate(tab, fn, ...args) {
  const result = await tab.call("Runtime.evaluate", {
    expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function until(fn, label, maxMs = 20_000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out: ${label}`);
}
async function openRoute(browser, route) {
  const { targetId } = await browser.call("Target.createTarget", {
    url: `chrome-extension://${extensionId}/src/entries/options/index.html#/${route}`,
  });
  openedTargets.add(targetId);
  const target = await until(
    async () => (await (await fetch(`${endpoint}/json/list`)).json()).find((item) => item.id === targetId),
    `target ${route}`,
  );
  const tab = await cdp(target.webSocketDebuggerUrl);
  await until(
    () => evaluate(tab, () => typeof chrome?.runtime?.id === "string" && chrome.runtime.id),
    `extension page ${route}`,
  );
  return tab;
}

let bridge;
let server;
let client;
let fixtureSite;
let fixtureDownloader;
let browser;
let cleanupTab;
const downloaderAdds = [];
const createdTaskIds = new Set();
try {
  const importMcp = (name) => import(pathToFileURL(path.join(mcpRoot, "src", name)).href);
  const requireMcp = createRequire(path.join(mcpRoot, "package.json"));
  const importSdk = (name) => import(pathToFileURL(requireMcp.resolve(`@modelcontextprotocol/sdk/${name}`)).href);
  const [{ startBridge }, { createMcpServer }, { Client }, { InMemoryTransport }] = await Promise.all([
    importMcp("bridge.ts"),
    importMcp("mcp.ts"),
    importSdk("client/index.js"),
    importSdk("inMemory.js"),
  ]);
  bridge = await startBridge({
    host: "127.0.0.1",
    port: 0,
    token: randomBytes(24).toString("hex"),
    aiEndpoint: "",
    aiModel: "",
    aiApiKey: "",
  });
  server = createMcpServer(bridge);
  client = new Client({ name: "ptpp-b3-fixture", version: "1.0.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  browser = await cdp((await (await fetch(`${endpoint}/json/version`)).json()).webSocketDebuggerUrl);

  const infoName = "PTPP-MCP-B3-fixture";
  const piece = createHash("sha1").update(Buffer.from("b3 fixture payload")).digest();
  const info = Buffer.concat([
    Buffer.from(`d6:lengthi16384e4:name${Buffer.byteLength(infoName)}:${infoName}12:piece lengthi16384e6:pieces20:`),
    piece,
    Buffer.from("7:privatei1ee"),
  ]);
  const metainfo = Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")]);
  fixtureSite = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/torrents.php") {
      const keyword = "B3 local fixture";
      const html = `<!doctype html><html><body><table class="torrents"><thead><tr><th>类型</th><th>标题</th><th><img class="size"></th><th><img class="seeders"></th><th><img class="leechers"></th><th><img class="snatched"></th><th><img class="time"></th></tr></thead><tbody>
      <tr><td>电影</td><td><a href="details.php?id=101" title="${keyword} A"><b>${keyword} A</b></a><a href="download.php?id=101"><img alt="download"></a></td><td>16 KiB</td><td>12</td><td>1</td><td>20</td><td><span title="2026-12-01 12:00:00">1 天</span></td></tr>
      <tr><td>电影</td><td><a href="details.php?id=102" title="${keyword} B"><b>${keyword} B</b></a><a href="download.php?id=102"><img alt="download"></a></td><td>16 KiB</td><td>8</td><td>2</td><td>15</td><td><span title="2026-11-30 12:00:00">2 天</span></td></tr>
      </tbody></table></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
      return;
    }
    if (url.pathname === "/download.php") {
      res
        .writeHead(200, { "Content-Type": "application/x-bittorrent", "Content-Length": metainfo.length })
        .end(metainfo);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => fixtureSite.listen(0, "127.0.0.1", resolve));
  const siteOrigin = `http://127.0.0.1:${fixtureSite.address().port}`;
  const fixtureDownloaderId = `b3-qb-${fixtureSite.address().port}`;
  fixtureDownloader = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(404).end();
    if (req.url === "/api/v2/auth/login") return res.writeHead(200, { "Content-Type": "text/plain" }).end("Ok.");
    if (req.url !== "/api/v2/torrents/add") return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    downloaderAdds.push(Buffer.concat(chunks));
    res.writeHead(200, { "Content-Type": "text/plain" }).end("Ok.");
  });
  await new Promise((resolve) => fixtureDownloader.listen(0, "127.0.0.1", resolve));
  const downloaderAddress = `http://127.0.0.1:${fixtureDownloader.address().port}/`;

  const page = await openRoute(browser, "keep-upload-task");
  await until(
    () => evaluate(page, () => Boolean(document.querySelector("#app")?.__vue_app__?.config.globalProperties.$pinia)),
    "options app",
  );
  await evaluate(
    page,
    async (bridgePort, bridgeToken, baseUrl, downloaderId, downloaderAddress) => {
      const { config, metadata, keepUploadTask } = await chrome.storage.local.get([
        "config",
        "metadata",
        "keepUploadTask",
      ]);
      if (
        config?.mcp?.enabled ||
        [keepUploadTask, metadata?.sites, metadata?.downloaders].some((value) => Object.keys(value ?? {}).length)
      ) {
        throw new Error("Use a clean isolated test profile");
      }
      const nextConfig = structuredClone(config ?? {});
      const nextMetadata = structuredClone(metadata ?? {});
      nextConfig.showReleaseNoteOnVersionChange = false;
      nextConfig.mcp = { enabled: true, bridgeUrl: `http://127.0.0.1:${bridgePort}`, bridgeToken, timeoutMs: 10_000 };
      nextMetadata.sites = {
        ...(nextMetadata.sites ?? {}),
        cyanbug: {
          ...(nextMetadata.sites?.cyanbug ?? {}),
          url: baseUrl,
          isOffline: false,
          allowSearch: true,
          allowQueryUserInfo: false,
          allowContentScript: false,
          merge: {
            ...(nextMetadata.sites?.cyanbug?.merge ?? {}),
            search: { requestConfig: { url: "/torrents.php", params: {} } },
          },
        },
      };
      nextMetadata.siteNameMap = { ...(nextMetadata.siteNameMap ?? {}), cyanbug: "B3 local fixture" };
      nextMetadata.solutions = {
        ...(nextMetadata.solutions ?? {}),
        b3fixture: {
          id: "b3fixture",
          name: "B3 local fixture",
          enabled: true,
          solutions: [{ siteId: "cyanbug", searchEntries: { native: { enabled: true } } }],
        },
      };
      nextMetadata.defaultSolutionId = "b3fixture";
      nextMetadata.downloaders = {
        ...(nextMetadata.downloaders ?? {}),
        [downloaderId]: {
          id: downloaderId,
          name: "B3 fixture downloader",
          type: "qBittorrent",
          enabled: true,
          feature: { DefaultAutoStart: true },
          address: downloaderAddress,
          username: "fixture-user",
          password: "fixture-password",
          timeout: 5_000,
        },
      };
      nextMetadata.siteDownloadProfiles = {
        ...(nextMetadata.siteDownloadProfiles ?? {}),
        cyanbug: {
          siteId: "cyanbug",
          defaultDownloaderId: downloaderId,
          byDownloader: {
            [downloaderId]: { directories: ["/b3-site"], defaultDirectory: "/b3-site", tags: [], autoStart: true },
          },
        },
      };
      nextMetadata.defaultDownloader = { id: downloaderId, folder: "/downloads", tags: "" };
      nextConfig.download = {
        ...(nextConfig.download ?? {}),
        enableBackgroundDownload: true,
        batchDownloadInterval: 0,
        saveDownloadHistory: true,
      };
      // Only the dedicated test tab keeps a cleanup snapshot, never MCP.
      sessionStorage.setItem("b3FixtureOriginalStorage", JSON.stringify({ config, metadata }));
      await chrome.storage.local.set({ config: nextConfig, metadata: nextMetadata });
    },
    bridge.port,
    bridge.token,
    siteOrigin,
    fixtureDownloaderId,
    downloaderAddress,
  );
  cleanupTab = page;
  await page.call("Page.reload");
  const session = await until(
    () => bridge.listSessions().find((item) => item.extensionId === extensionId),
    "MCP extension session",
  );
  async function call(kind, capability, input = {}) {
    const response = await client.callTool({
      name: `ptpp_${kind}`,
      arguments: { capability: `ptpp.${capability}`, input, sessionId: session.sessionId },
    });
    assert(!response.isError, JSON.stringify(response));
    const parsed = JSON.parse(response.content[0].text);
    return parsed.result ?? parsed;
  }
  let logger;
  async function accept(proposal) {
    assert.equal(proposal.status, "confirmation_required", JSON.stringify(proposal));
    const pending = await call("query", "operations.pending", { limit: 40 });
    assert(pending.confirmations.some((item) => item.confirmationId === proposal.confirmationId));
    assert.equal(pending.items.length, 1);
    const operationId = pending.items[0].operationId;
    assert(operationId, "pending operation has an operationId");
    logger ??= await openRoute(browser, "logger");
    await until(
      () =>
        evaluate(logger, () =>
          Boolean(
            document.querySelector('button[aria-label="Refresh operation records"], button[aria-label="刷新操作记录"]'),
          ),
        ),
      "Logger controls",
    );
    await evaluate(logger, () =>
      document
        .querySelector('button[aria-label="Refresh operation records"], button[aria-label="刷新操作记录"]')
        ?.click(),
    );
    await until(
      () =>
        evaluate(
          logger,
          (summary) => {
            const card = [...document.querySelectorAll("[role=alert], .v-alert")].find((el) =>
              el.textContent?.includes(summary.slice(0, 16)),
            );
            const button =
              card &&
              [...card.querySelectorAll("button")].find(
                (el) => /^(Confirm|确认|确认执行)$/.test(el.textContent?.trim() ?? "") && !el.disabled,
              );
            if (!button) return false;
            button.click();
            return true;
          },
          String(proposal.summary ?? ""),
        ),
      `confirm ${proposal.summary}`,
    );
    return await until(
      async () => {
        const { operation } = await call("query", "operations.get", { operationId });
        return ["done", "failed", "unknown"].includes(operation?.status) ? operation : false;
      },
      "operation terminal",
      30_000,
    );
  }
  await openRoute(browser, "search-entity");
  const started = await call("action", "search.start", { keyword: "B3 local fixture" });
  await until(
    async () =>
      ["completed", "partial", "failed"].includes(
        (await call("query", "search.status", { jobId: started.jobId })).status,
      ),
    "local fixture search",
  );
  const results = await call("query", "search.results", { jobId: started.jobId, limit: 10 });
  assert.equal(results.total, 2, `local NexusPHP fixture yields two results: ${JSON.stringify(results)}`);
  const refs = results.items.map((item) => item.resultRef);
  console.log("search completed with 2 results");
  const verificationInput = { jobId: started.jobId, resultRefs: refs };
  const verification = await call("query", "reseed.verify", verificationInput);
  assert.equal(
    verification.status,
    "verified",
    `valid local torrent metainfo verifies: ${JSON.stringify(verification)}`,
  );
  console.log("metainfo verification passed");
  const createProposal = await call("action", "reseed.create", verificationInput);
  assert.equal((await call("query", "reseed.list", {})).items.length, 0, "not stored before approval");
  const createOperation = await accept(createProposal);
  assert.equal(createOperation.status, "done");
  const listed = await call("query", "reseed.list", {});
  assert.equal(listed.items.length, 1);
  const taskId = listed.items[0].taskId;
  assert.equal(typeof taskId, "string");
  createdTaskIds.add(taskId);
  assert.equal(downloaderAdds.length, 0, "creating a task does not push a download");
  console.log("Logger confirmation created one task");
  const detail = await call("query", "reseed.get", { taskId });
  assert.equal(detail.task.taskId, taskId);
  assert(!JSON.stringify(detail).includes("127.0.0.1"));
  await until(
    async () => (await call("query", "page_context", { page: "reseed" })).state?.route === "KeepUploadTask",
    "reseed page context",
  );
  await until(
    () => evaluate(page, () => Boolean(document.querySelector("#app")?.__vue_app__?.config.globalProperties.$pinia)),
    "reseed UI ready",
  );
  await until(
    () => evaluate(page, (title) => document.querySelector("tbody")?.textContent.includes(title), detail.task.title),
    "created task row",
  );
  await evaluate(
    page,
    (title) =>
      [...document.querySelectorAll("tbody tr")]
        .find((row) => row.textContent?.includes(title))
        ?.querySelector("input[type=checkbox]")
        ?.click(),
    detail.task.title,
  );
  const { instanceId } = await until(async () => {
    const context = await call("query", "page_context", { page: "reseed" });
    return context.state?.selectionIds?.includes(taskId) ? context : false;
  }, "task selection publication");
  const reseedContext = () => call("query", "page_context", { page: "reseed", instanceId });
  const update = await call("action", "reseed.update", {
    taskId,
    savePath: "/b3-updated",
    label: "b3-updated",
    autoStart: false,
  });
  const updateOperation = await accept(update);
  assert.equal(updateOperation.status, "done");
  const updated = await call("query", "reseed.get", { taskId });
  assert.equal(updated.task.autoStart, false);
  assert(!JSON.stringify(updated).includes("/b3-updated"));
  await until(
    () => evaluate(page, () => document.querySelector("tbody")?.textContent.includes("/b3-updated")),
    "UI reflects update",
  );
  console.log("update reflected in open table");
  const base = await call("action", "reseed.set_base", { taskId, itemIndex: 1 });
  const baseOperation = await accept(base);
  assert.equal(baseOperation.status, "done");
  const afterBase = await call("query", "reseed.get", { taskId });
  assert.equal(afterBase.task.items[0].isBase, true);
  assert.equal(afterBase.task.items[0].siteId, "cyanbug");
  assert.equal(afterBase.task.items[0].title, detail.task.items[1].title);
  await until(
    () => evaluate(page, () => document.querySelector("tbody")?.textContent.includes("/b3-site")),
    "base switch target reflected in UI",
  );
  assert((await reseedContext()).state?.selectionIds?.includes(taskId), "edit/base switch retains selection");
  const push = await call("action", "reseed.send", { taskId, mode: "base" });
  assert.equal(downloaderAdds.length, 0, "proposing a push does not start a download");
  const pushOperation = await accept(push);
  assert.equal(pushOperation.status, "done");
  const batchId = pushOperation.result?.batchId;
  assert.ok(batchId, "reseed push schedules a batch");
  const batch = await until(async () => {
    const response = await call("query", "downloads.status", { batchId });
    const status = response.status && typeof response.status === "object" ? response.status : response;
    return status.status === "completed" ? status : false;
  }, "base push batch completes");
  assert.equal(batch.successCount, 1);
  assert.equal(downloaderAdds.length, 1);
  assert(downloaderAdds[0].includes("/b3-site"), "downloader received the resolved site directory");
  assert(downloaderAdds[0].includes(metainfo), "downloader received the actual fixture metainfo");
  console.log("confirmed push delivered metainfo and the site download directory to mock qBittorrent");
  const deletion = await call("action", "reseed.delete", { taskId });
  const deletionOperation = await accept(deletion);
  assert.equal(deletionOperation.status, "done");
  await until(
    async () => !(await call("query", "reseed.list", {})).items.some((item) => item.taskId === taskId),
    "created task deletion",
  );
  await until(async () => {
    const context = await reseedContext();
    return (
      context.state?.route === "KeepUploadTask" &&
      !context.state.selectionIds?.includes(taskId) &&
      (await evaluate(
        page,
        (title) => !document.querySelector("tbody")?.textContent.includes(title),
        afterBase.task.title,
      ))
    );
  }, "UI row and selection removal");

  const batchTaskIds = [];
  for (let count = 0; count < 2; count += 1) {
    const proposal = await call("action", "reseed.create", verificationInput);
    assert.equal((await accept(proposal)).status, "done");
    const tasks = (await call("query", "reseed.list")).items;
    const created = tasks.filter((task) => !createdTaskIds.has(task.taskId));
    assert.equal(created.length, 1);
    createdTaskIds.add(created[0].taskId);
    batchTaskIds.push(created[0].taskId);
  }
  for (let index = 0; index < batchTaskIds.length; index += 1) {
    await until(
      () =>
        evaluate(page, (index) => {
          const checkboxes = [...document.querySelectorAll("tbody input[type=checkbox]")];
          if (checkboxes.length !== 2) return false;
          if (!checkboxes[index].checked) checkboxes[index].click();
          return true;
        }, index),
      "select a new task",
    );
    await until(async () => (await reseedContext()).state?.selectionIds?.length === index + 1, "selection update");
  }
  await until(async () => {
    const selected = (await reseedContext()).state?.selectionIds ?? [];
    return batchTaskIds.every((id) => selected.includes(id));
  }, "both selected tasks published");
  const batchDeletion = await call("action", "reseed.delete", { taskIds: batchTaskIds });
  const batchDeletionOperation = await accept(batchDeletion);
  assert.equal(batchDeletionOperation.status, "done");
  assert.equal(batchDeletionOperation.result?.successCount, 2);
  assert.equal((await call("query", "reseed.list")).items.length, 0);
  await until(async () => {
    const selection = (await reseedContext()).state?.selectionIds ?? [];
    return !selection.length && (await evaluate(page, () => !document.querySelector("tbody input[type=checkbox]")));
  }, "batch deletion cleans up both page selections");
  assert.equal(downloaderAdds.length, 1, "deleting the reseed records does not send or modify downloads");
  console.log(
    "B3 isolated Chrome/MCP audit passed: search, torrent verification, confirmed create/update/base/push, single and batch deletion, and page selection cleanup.",
  );
} finally {
  if (cleanupTab) {
    try {
      await evaluate(
        cleanupTab,
        async (taskIds) => {
          const snapshot = sessionStorage.getItem("b3FixtureOriginalStorage");
          if (!snapshot) return;
          const tasks = { ...((await chrome.storage.local.get("keepUploadTask")).keepUploadTask ?? {}) };
          for (const taskId of taskIds) delete tasks[taskId];
          await chrome.storage.local.set({ ...JSON.parse(snapshot), keepUploadTask: tasks });
          sessionStorage.removeItem("b3FixtureOriginalStorage");
        },
        [...createdTaskIds],
      );
    } catch (error) {
      console.error("B3 fixture cleanup warning:", error?.message ?? String(error));
    }
  }
  await Promise.all(
    [...openedTargets].map((targetId) => browser.call("Target.closeTarget", { targetId }).catch(() => undefined)),
  );
  for (const socket of sockets) socket.close();
  await client?.close();
  await server?.close();
  await bridge?.close();
  fixtureSite?.closeAllConnections();
  if (fixtureSite) await new Promise((resolve) => fixtureSite.close(resolve));
  fixtureDownloader?.closeAllConnections();
  if (fixtureDownloader) await new Promise((resolve) => fixtureDownloader.close(resolve));
}
