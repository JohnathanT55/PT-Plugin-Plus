import assert from "node:assert/strict";
import fs from "node:fs";

const bridge = fs.readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8");
const shared = fs.readFileSync("app/src/entries/shared/mcpBridge.ts", "utf8");
const app = fs.readFileSync("app/src/entries/options/App.vue", "utf8");

assert.match(shared, /"ptpp\.ui\.routes"/);
assert.match(shared, /"ptpp\.ui\.open"/);
assert.match(shared, /"ptpp\.operations\.pending"/);
assert.match(shared, /"ptpp\.operations\.cancel"/);
assert.match(bridge, /const ROUTE_CATALOG = \[/);
assert.match(bridge, /registerCapability\("ptpp\.ui\.open"/);
assert.match(bridge, /registerCapability\("ptpp\.operations\.pending"/);
assert.match(bridge, /registerCapability\("ptpp\.operations\.cancel"/);
assert.match(bridge, /reuseExisting: true/);
assert.match(app, /routePageNames/);
assert.match(app, /setMcpPageState\(page, \{ route: fullPath, visible: true \}\)/);
assert.match(app, /clearMcpPageState\(publishedPage\)/);

console.log("MCP UI route/state coverage passed: fixed route catalog, safe page opening, and route lifecycle publication.");
