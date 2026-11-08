import assert from "node:assert/strict";
import { opaquePageItemId, pageContextKey, sanitizeMcpPageState } from "../../app/src/entries/shared/mcpPageState.ts";

const state = sanitizeMcpPageState({
  route: "SearchEntity",
  visible: true,
  selectionIds: ["a", "a", "b"],
  filters: { site: "audiences", minSize: 10, password: "must-not-pass", url: "https://private.invalid" },
  sortBy: [{ key: "seeders", order: "desc" }, { key: "bad", order: "sideways" }],
  page: 2,
  itemsPerPage: 50,
  formId: "search-form",
  draftRevision: "rev-1",
});
assert.deepEqual(state?.selectionIds, ["a", "b"]);
assert.equal(state?.filters?.site, "audiences");
assert.equal(state?.filters?.password, undefined);
assert.equal(state?.filters?.url, undefined);
assert.equal(sanitizeMcpPageState({ filters: { passwordHash: "x", apiKeyHint: "x" } }), undefined);
assert.deepEqual(state?.sortBy, [{ key: "seeders", order: "desc" }]);
assert.equal(pageContextKey("search", "instance-1"), "search:instance-1");
assert.equal(pageContextKey("search"), "search:legacy");
assert.equal(opaquePageItemId("https://private.invalid/item/1"), "item-79183b32");
assert.equal(sanitizeMcpPageState({ filters: { password: "x" } }), undefined);
console.log("MCP page-state projection tests passed: bounded state, secret-key filtering, stable selection and instance keys.");
