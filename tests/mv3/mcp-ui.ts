import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const bridge = [
  fs.readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8"),
  ...fs
    .readdirSync("app/src/entries/offscreen/utils/mcpBridge")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => fs.readFileSync(`app/src/entries/offscreen/utils/mcpBridge/${f}`, "utf8")),
].join("\n");
const shared = fs.readFileSync("app/src/entries/shared/mcpBridge.ts", "utf8");
const app = fs.readFileSync("app/src/entries/options/App.vue", "utf8");

assert.match(shared, /"ptpp\.ui\.routes"/);
assert.match(shared, /"ptpp\.ui\.open"/);
assert.match(shared, /"ptpp\.operations\.pending"/);
assert.match(shared, /"ptpp\.operations\.cancel"/);
assert.match(bridge, /const ROUTE_CATALOG = \[/);
const catalogSource = bridge.match(/const ROUTE_CATALOG = (\[[\s\S]*?\]) as const;/)?.[1];
assert.ok(catalogSource, "MCP must declare its fixed standalone route catalog");
const routes = vm.runInNewContext(`(${catalogSource})`) as Array<{ id: string; path: string }>;
assert.equal(routes.length, 16);
assert.equal(new Set(routes.map((route) => route.id)).size, routes.length);
assert.ok(routes.every((route) => route.path.startsWith("/") && !route.path.startsWith("//")));
assert.ok(
  !routes.some((route) => route.id === "link-push" || route.path === "/link-push"),
  "payload-dependent link push must not close an existing options tab through ui.open",
);
assert.match(bridge, /if \(!target\) throw safeError\("route is not a supported PTPP page"\)/);
assert.match(bridge, /registerCapability\("ptpp\.ui\.open"/);
assert.match(bridge, /registerCapability\("ptpp\.operations\.pending"/);
assert.match(bridge, /registerCapability\("ptpp\.operations\.cancel"/);
assert.match(bridge, /reuseExisting: true/);
assert.match(app, /routePageNames/);
assert.match(app, /const formId = page === "settings-base" \? `settings-base:\$\{name\}` : undefined/);
assert.match(app, /setMcpPageState\(page, \{ route: path, visible: true, \..*formId/);
assert.match(app, /clearMcpPageState\(publishedPage\)/);

console.log("MCP UI route/state coverage passed: fixed route catalog, safe page opening, and route lifecycle publication.");
