import assert from "node:assert/strict";

(globalThis as { __BROWSER__?: string }).__BROWSER__ = "chrome";
const { runtimeBrowserName, safeBridgeErrorMessage } = await import("../../app/src/entries/shared/runtimeBrowser.ts");

const chromeAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
assert.equal(runtimeBrowserName({ userAgent: chromeAgent, userAgentData: { brands: [{ brand: "Google Chrome" }, { brand: "Chromium" }] } }), "chrome");
assert.equal(runtimeBrowserName({ userAgent: `${chromeAgent} Edg/143.0.0.0`, userAgentData: { brands: [{ brand: "Microsoft Edge" }, { brand: "Chromium" }] } }), "edge", "Edge loading dist-chrome is reported as edge");
assert.equal(runtimeBrowserName({ userAgent: `${chromeAgent} Edg/143.0.0.0` }), "edge", "user agent fallback recognises Edge");
assert.equal(runtimeBrowserName({ userAgent: `${chromeAgent} OPR/120.0.0.0` }), "opera");
assert.equal(runtimeBrowserName(undefined), "chrome");

assert.equal(safeBridgeErrorMessage("Multiple PTPP sessions are connected; specify sessionId explicitly"), "MCP 同时连接了多个浏览器，但请求没有指定会话");
assert.equal(safeBridgeErrorMessage("Requested PTPP session is disconnected or expired; list sessions again"), "当前浏览器的 MCP 会话已断开，请重新测试连接");
assert.equal(safeBridgeErrorMessage("MCP AI 请求失败，请检查 MCP 服务和模型配置"), "MCP AI 请求失败，请检查 MCP 服务和模型配置");
assert.equal(safeBridgeErrorMessage("AI 服务返回 HTTP 429"), "AI 服务返回 HTTP 429");
assert.equal(safeBridgeErrorMessage('[{"code":"invalid_type","path":["prompt"],"received":"sk-secret"}]'), undefined, "validation dumps are never echoed");
assert.equal(safeBridgeErrorMessage("upstream https://private.example/v1 failed"), undefined, "unknown texts with addresses are never echoed");
assert.equal(safeBridgeErrorMessage(undefined), undefined);

console.log("Runtime browser detection and safe bridge error tests passed.");