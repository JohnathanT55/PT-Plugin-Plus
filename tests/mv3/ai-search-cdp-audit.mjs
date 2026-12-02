/* S4 isolated Chrome/MCP audit: AI-triggered search lifecycle and presentation. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const [endpoint, extensionId, mcpRoot] = process.argv.slice(2);
assert(new URL(endpoint).hostname === "127.0.0.1", "CDP endpoint must be loopback");
assert.match(extensionId ?? "", /^[a-p]{32}$/, "invalid extension id");
assert(mcpRoot && path.isAbsolute(mcpRoot), "MCP root must be absolute");

const sockets = new Set();
const targets = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function cdp(url) {
  const socket = new WebSocket(url);
  sockets.add(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const pending = new Map();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    pending.get(message.id)?.(message);
  });
  return {
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const callId = ++id;
        const timer = setTimeout(() => {
          pending.delete(callId);
          reject(new Error(`CDP timed out: ${method}`));
        }, 30_000);
        pending.set(callId, ({ error, result }) => {
          clearTimeout(timer);
          pending.delete(callId);
          error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result);
        });
        socket.send(JSON.stringify({ id: callId, method, params }));
      });
    },
  };
}
async function evaluate(tab, fn, ...args) {
  const result = await tab.call("Runtime.evaluate", {
    expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function until(fn, description, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
async function openExtensionPage(browser, route) {
  const { targetId } = await browser.call("Target.createTarget", {
    url: `chrome-extension://${extensionId}/src/entries/options/index.html#/${route}`,
  });
  targets.add(targetId);
  const info = await until(async () => (await (await fetch(`${endpoint}/json/list`)).json()).find((item) => item.id === targetId), `extension ${route} target`);
  const tab = await cdp(info.webSocketDebuggerUrl);
  await until(() => evaluate(tab, () => Boolean(chrome?.runtime?.id)), `extension ${route} runtime`);
  return tab;
}
function jsonFromToolMessage(content) {
  try { return JSON.parse(content); } catch { return {}; }
}
function getCapabilityName(body, wanted) {
  const match = (body.tools ?? []).find((tool) => tool.function?.name?.replaceAll("__", ".") === wanted);
  assert(match, `AI did not receive ${wanted} tool`);
  return match.function.name;
}

let bridge;
let mcpServer;
let mcpClient;
let browser;
let page;
let site;
let modelServer;
let fixture;
const modelAudit = { calls: [] };
const downloaderRequests = [];
let trackerRequests = 0;

try {
  const importMcp = (name) => import(pathToFileURL(path.join(mcpRoot, "src", name)).href);
  const requireMcp = createRequire(path.join(mcpRoot, "package.json"));
  const importSdk = (name) => import(pathToFileURL(requireMcp.resolve(`@modelcontextprotocol/sdk/${name}`)).href);
  const [{ startBridge }, { createMcpServer }, { Client }, { InMemoryTransport }] = await Promise.all([
    importMcp("bridge.ts"), importMcp("mcp.ts"), importSdk("client/index.js"), importSdk("inMemory.js"),
  ]);

  // Deterministic OpenAI-compatible test double: it selects the registered
  // search tools and advances one state transition at a time from real tool
  // results. No external model or provider is contacted.
  modelServer = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages ?? [];
    const assistantCalls = messages.filter((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    const lastCall = assistantCalls.at(-1)?.tool_calls?.[0];
    const lastUserPrompt = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
    let nextCapability;
    let args = {};
    if (!lastCall) {
      if (/预检|下载目标|preview/i.test(lastUserPrompt)) {
        assert(!messages.some((message) => /"(?:resultRef|conversationId|presentationId|jobId)"\s*:/.test(String(message.content ?? ""))),
          "The model does not need internal references for an ordinal preview");
        nextCapability = "ptpp.downloads.prepare";
      } else {
        nextCapability = "ptpp.search.start";
        args = { keyword: "S4 synthetic search" };
      }
    } else {
      const lastName = lastCall.function?.name?.replaceAll("__", ".");
      const toolMessage = [...messages].reverse().find((message) => message.role === "tool" && message.tool_call_id === lastCall.id);
      const payload = jsonFromToolMessage(toolMessage?.content ?? "{}");
      const operation = payload.result ?? payload;
      if (lastName === "ptpp.search.start") {
        assert.equal(payload.ok, true, JSON.stringify(payload));
        assert.equal(operation.keyword, "S4 synthetic search");
        assert(!operation.jobId, "search job ID stays in the local bridge");
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          choices: [{ message: { content: "已启动搜索，结果正在自动整理并展示。" }, finish_reason: "stop" }], model: "deterministic-fixture",
        }));
        return;
      } else if (lastName === "ptpp.downloads.prepare") {
        assert.equal(operation.status, "ready", JSON.stringify(operation));
        assert.equal(operation.plan?.count, 1, JSON.stringify(operation));
        assert.equal(operation.plan?.targets?.[0]?.downloaderId, "s4fake", JSON.stringify(operation));
        modelAudit.preview = operation;
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          choices: [{ message: { content: "已完成搜索并展示结果；首条结果的下载目标预检成功，未提交下载。" }, finish_reason: "stop" }], model: "deterministic-fixture",
        }));
        return;
      } else {
        throw new Error(`The model must not drive search lifecycle tools; unexpected call: ${lastName}`);
      }
    }
    const name = getCapabilityName(body, nextCapability);
    const id = `fixture-call-${modelAudit.calls.length + 1}`;
    modelAudit.calls.push({ capability: nextCapability, name, args });
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
      model: "deterministic-fixture",
    }));
  });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const modelBase = `http://127.0.0.1:${modelServer.address().port}`;

  bridge = await startBridge({
    host: "127.0.0.1", port: 0, token: randomBytes(24).toString("hex"),
    aiEndpoint: `${modelBase}/v1`, aiModel: "fixture", aiApiKey: "fixture-only", aiTimeoutMs: 30_000,
  });
  mcpServer = createMcpServer(bridge);
  mcpClient = new Client({ name: "ptpp-s4-fixture", version: "1.0.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  browser = await cdp((await (await fetch(`${endpoint}/json/version`)).json()).webSocketDebuggerUrl);

  // A synthetic tracker page and parser config keep this regression isolated
  // from user sessions, actual tracker accounts, and actual downloads.
  fixture = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/torrents.php") {
      trackerRequests++;
      await sleep(350);
      const titles = ["S4 synthetic search — season 1 BluRay", "S4 synthetic search — complete edition"];
      const html = `<!doctype html><table class="torrents"><thead><tr><th>类型</th><th>标题</th><th><img class="size"></th><th><img class="seeders"></th><th><img class="leechers"></th><th><img class="snatched"></th><th><img class="time"></th></tr></thead><tbody>${titles.map((title, index) => `<tr><td>动画</td><td><a href="details.php?id=${index + 1}" title="${title}"><b>${title}</b></a><a href="download.php?id=${index + 1}"><img alt="download"></a></td><td>${12 + index} GiB</td><td>8</td><td>1</td><td>24</td><td><span title="2026-12-01 12:00:00">今天</span></td></tr>`).join("")}</tbody></table>`;
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
      return;
    }
    downloaderRequests.push({ method: request.method, path: url.pathname });
    response.writeHead(404).end();
  });
  await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  site = `http://127.0.0.1:${fixture.address().port}`;

  page = await openExtensionPage(browser, "search-entity");
  await until(() => evaluate(page, () => Boolean(document.querySelector("#app")?.__vue_app__?.config.globalProperties.$pinia)), "options application");
  await evaluate(page, async (port, token, base) => {
    const stored = await chrome.storage.local.get(["config", "metadata"]);
    const config = structuredClone(stored.config ?? {});
    const metadata = structuredClone(stored.metadata ?? {});
    if (config.mcp?.enabled || Object.keys(metadata.sites ?? {}).length || Object.keys(metadata.downloaders ?? {}).length) {
      throw new Error("Use a clean disposable Chrome profile for this regression");
    }
    config.showReleaseNoteOnVersionChange = false;
    config.mcp = { enabled: true, bridgeUrl: `http://127.0.0.1:${port}`, bridgeToken: token, timeoutMs: 30_000 };
    metadata.sites = {
      cyanbug: {
        url: base, isOffline: false, allowSearch: true, allowQueryUserInfo: false, allowContentScript: false,
        merge: { search: { requestConfig: { url: "/torrents.php", params: {} } } },
      },
    };
    metadata.siteNameMap = { cyanbug: "S4 synthetic tracker" };
    metadata.solutions = {
      s4plan: { id: "s4plan", name: "S4 synthetic plan", enabled: true, solutions: [{ siteId: "cyanbug", searchEntries: { native: { enabled: true } } }] },
    };
    metadata.defaultSolutionId = "s4plan";
    metadata.downloaders = { s4fake: { id: "s4fake", name: "S4 fake downloader", type: "Transmission", enabled: true, url: base, username: "fixture", password: "fixture" } };
    metadata.defaultDownloader = { id: "s4fake", folder: "/fixture-downloads", tags: "S4" };
    await chrome.storage.local.set({ config, metadata });
  }, bridge.port, bridge.token, site);
  await page.call("Page.reload");

  const session = await until(() => bridge.listSessions().find((item) => item.extensionId === extensionId), "extension MCP session");
  const manifest = await evaluate(page, () => ({ ...chrome.runtime.getManifest(), localizedName: chrome.i18n.getMessage("extName") }));
  assert.equal(manifest.manifest_version, 3, "loaded extension must be Manifest V3");
  assert.equal(manifest.localizedName, "PT-Plugin-Plus", "loaded extension must be PTPP");
  const expectedVersion = (await evaluate(page, () => chrome.runtime.getManifest().version));
  assert(expectedVersion, "loaded extension version is unavailable");
  await until(() => evaluate(page, () => Boolean(document.querySelector(".ptpp-ai-fab"))), "AI assistant entry point becomes available after MCP connects");

  async function call(kind, capability, input = {}) {
    const result = await mcpClient.callTool({ name: `ptpp_${kind}`, arguments: { capability: `ptpp.${capability}`, input, sessionId: session.sessionId } });
    assert(!result.isError, JSON.stringify(result));
    const payload = JSON.parse(result.content[0].text);
    return payload.result ?? payload;
  }

  await evaluate(page, () => {
    const fab = document.querySelector(".ptpp-ai-fab");
    if (!(fab instanceof HTMLElement)) throw new Error("AI assistant entry point is not visible");
    fab.click();
  });
  await until(() => evaluate(page, () => Boolean(document.querySelector("#ptpp-ai-panel textarea"))), "AI panel opened");
  const ask = (prompt) => evaluate(page, async (prompt) => {
    const panel = document.querySelector("#ptpp-ai-panel");
    const textarea = panel?.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("AI prompt input not found");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, prompt);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const button = [...panel.querySelectorAll("button")].find((item) => /^(发送|Send)$/.test(item.innerText.trim()));
    if (!(button instanceof HTMLButtonElement) || button.disabled) throw new Error("AI send button not enabled after typing");
    button.click();
  }, prompt);
  await ask("请搜索 S4 synthetic search 并展示结果");
  await until(() => evaluate(page, () => document.querySelector("#ptpp-ai-panel [role=log]")?.innerText.includes("已启动搜索")), "AI search response rendered", 90_000);
  const rendered = await evaluate(page, () => document.querySelector("#ptpp-ai-panel [role=log]")?.innerText ?? "");
  assert.match(rendered, /已启动搜索/);

  const pageContext = await until(async () => {
    const context = await call("query", "page_context", { page: "search" });
    return (context.state?.jobId ?? context.jobId) ? context : undefined;
  }, "presented search page context", 90_000);
  const contextJobId = pageContext.state?.jobId ?? pageContext.jobId;
  const results = await call("query", "search.results", { jobId: contextJobId, limit: 10 });
  assert.equal(results.keyword, "S4 synthetic search", "presented results must bind to the started job");
  assert.equal(results.total, 2, JSON.stringify(results));
  await until(() => evaluate(page, () => document.querySelectorAll("tbody tr").length === 2), "synthetic results rendered in search page", 90_000);

  await ask("预检第一个结果的下载目标，不要提交下载");
  await until(() => evaluate(page, () => document.querySelector("#ptpp-ai-panel [role=log]")?.innerText.includes("下载目标预检成功")), "preview response rendered", 90_000);
  const finalRendered = await evaluate(page, () => document.querySelector("#ptpp-ai-panel [role=log]")?.innerText ?? "");
  assert.match(finalRendered, /未提交下载/);

  const calledCapabilities = modelAudit.calls.map((item) => item.capability);
  assert.equal(calledCapabilities.filter((name) => name === "ptpp.search.start").length, 1, `search must start exactly once: ${calledCapabilities.join(", ")}`);
  assert.deepEqual(calledCapabilities, ["ptpp.search.start", "ptpp.downloads.prepare"], `the model should request only search and explicit preview: ${calledCapabilities.join(", ")}`);
  assert.equal(trackerRequests, 1, "handoff and follow-up must reuse the first tracker query");
  assert.notEqual(results.items[0].size, results.items[1].size, "fixture results must have distinct sizes");
  assert.equal(modelAudit.preview?.plan?.totalBytes, results.items[0].size, "ordinal preview must select the first result");
  assert.deepEqual(downloaderRequests, [], "downloads.prepare must not contact the downloader");
  const audit = {
    extension: { name: manifest.localizedName, version: expectedVersion, manifestVersion: manifest.manifest_version },
    jobId: contextJobId,
    resultCount: results.total,
    aiTools: calledCapabilities,
    downloadsExecuted: false,
    previewTarget: modelAudit.preview?.plan?.targets?.[0],
  };
  console.log(`S4 isolated Chrome/MCP AI search audit passed: ${JSON.stringify(audit)}`);
} finally {
  await Promise.all([...targets].map(async (targetId) => {
    try { await browser?.call("Target.closeTarget", { targetId }); } catch { /* target already closed */ }
  }));
  for (const socket of sockets) socket.close();
  await mcpClient?.close().catch(() => {});
  await mcpServer?.close().catch(() => {});
  await bridge?.close().catch(() => {});
  for (const server of [fixture, modelServer]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
