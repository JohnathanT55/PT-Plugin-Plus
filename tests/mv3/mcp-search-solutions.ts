import assert from "node:assert/strict";
import { createMcpSearchSolutionCapabilities } from "../../app/src/entries/offscreen/utils/mcpSearchSolutionCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { mcpLocalReferences } from "../../app/src/entries/offscreen/utils/mcpLocalReferences.ts";
import { executeConfigurationCommand } from "../../app/src/entries/offscreen/utils/mcpConfigurationService.ts";

let metadata: any = {
  defaultSolutionId: "solution-1",
  solutions: {
    "solution-1": {
      id: "solution-1", name: "高清方案", sort: 2, enabled: true, isDefault: true, createdAt: 100,
      solutions: [{ id: "entry-1", siteId: "audiences", name: "蓝光", selectedCategories: { category: [1] }, searchEntries: { "entry-1": { requestConfig: { url: "https://private.example/search", params: { cat: 1 } } } } }],
    },
  },
};
const calls: Array<{ type: string; data: unknown }> = [];
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getExtStorage") return metadata;
  if (type === "setExtStorage") { metadata = structuredClone((data as any).value); return undefined; }
  throw new Error(`unexpected message ${type}`);
};

let sequence = 0;
const confirmations = new McpConfirmationStore({ createToken: () => `token-${++sequence}` });
const registry = createMcpSearchSolutionCapabilities(sendMessage, { confirmationStore: confirmations });
const handler = (id: string) => {
  const value = registry.handlers.get(id as any);
  assert(value, `${id} is registered`);
  return value;
};
const request = (capability: string, input: any, token?: string) => ({ requestId: `r-${++sequence}`, capability: capability as any, input, ...(token ? { confirmationToken: token } : {}) });

for (const id of [
  "ptpp.search_solutions.list", "ptpp.search_solutions.form", "ptpp.search_solutions.save",
  "ptpp.search_solutions.enabled", "ptpp.search_solutions.default", "ptpp.search_solutions.copy", "ptpp.search_solutions.delete",
]) assert.ok(registry.descriptors.some((item) => item.id === id));

const listed: any = await handler("ptpp.search_solutions.list")({});
assert.equal(listed.total, 1);
assert.equal(listed.items[0].id, "solution-1");
assert.equal(listed.items[0].entryCount, 1);
assert.equal(listed.items[0].entriesExcluded, true);
assert.equal("searchEntries" in listed.items[0], false);
assert.equal(JSON.stringify(listed).includes("private.example"), false);

const form: any = await handler("ptpp.search_solutions.form")({ solutionId: "solution-1" });
assert.equal(form.mode, "edit");
assert.equal(form.dynamicEntriesExcluded, false);
assert.equal(form.localReferenceKind, "search-solutions");
assert.equal(form.current.isDefault, true);
assert.equal(form.fields.find((item: any) => item.path === "solutions").writable, false);

const saveInput = { solutionId: "solution-1", patch: { name: "高清方案 2", sort: 5 } };
const saveProposal: any = await handler("ptpp.search_solutions.save")(saveInput, request("ptpp.search_solutions.save", saveInput));
assert.equal(saveProposal.status, "confirmation_required");
const saveToken = confirmations.approve(saveProposal.confirmationId)!;
const saved: any = await handler("ptpp.search_solutions.save")(saveInput, request("ptpp.search_solutions.save", saveInput, saveToken));
assert.equal(saved.status, "executed");
assert.equal(metadata.solutions["solution-1"].name, "高清方案 2");
assert.equal(metadata.solutions["solution-1"].solutions[0].searchEntries["entry-1"].requestConfig.url, "https://private.example/search");

const enabledInput = { solutionId: "solution-1", enabled: false };
const enabledProposal: any = await handler("ptpp.search_solutions.enabled")(enabledInput, request("ptpp.search_solutions.enabled", enabledInput));
const enabledToken = confirmations.approve(enabledProposal.confirmationId)!;
await handler("ptpp.search_solutions.enabled")(enabledInput, request("ptpp.search_solutions.enabled", enabledInput, enabledToken));
assert.equal(metadata.solutions["solution-1"].enabled, false);

const defaultInput = { solutionId: null };
const defaultProposal: any = await handler("ptpp.search_solutions.default")(defaultInput, request("ptpp.search_solutions.default", defaultInput));
const defaultToken = confirmations.approve(defaultProposal.confirmationId)!;
await handler("ptpp.search_solutions.default")(defaultInput, request("ptpp.search_solutions.default", defaultInput, defaultToken));
assert.equal(metadata.defaultSolutionId, "default");
assert.equal(metadata.solutions["solution-1"].isDefault, false);

const copyInput = { solutionId: "solution-1", name: "复制方案" };
const copyProposal: any = await handler("ptpp.search_solutions.copy")(copyInput, request("ptpp.search_solutions.copy", copyInput));
const copyToken = confirmations.approve(copyProposal.confirmationId)!;
const copied: any = await handler("ptpp.search_solutions.copy")(copyInput, request("ptpp.search_solutions.copy", copyInput, copyToken));
assert.equal(copied.status, "executed");
const copiedId = copied.result.solutionId;
assert.ok(metadata.solutions[copiedId]);
assert.equal(metadata.solutions[copiedId].enabled, false);

const deleteInput = { solutionId: copiedId };
const deleteProposal: any = await handler("ptpp.search_solutions.delete")(deleteInput, request("ptpp.search_solutions.delete", deleteInput));
const deleteToken = confirmations.approve(deleteProposal.confirmationId)!;
const deleted: any = await handler("ptpp.search_solutions.delete")(deleteInput, request("ptpp.search_solutions.delete", deleteInput, deleteToken));
assert.equal(deleted.status, "executed");
assert.equal(metadata.solutions[copiedId], undefined);

const importRef = mcpLocalReferences.put("search-solutions", [{
  name: "导入方案", solutions: [{ id: "entry-import", siteId: "audiences", searchEntries: { "entry-import": { requestConfig: { params: { cat: 1 } } } } }],
}]);
const importInput = { fileRef: importRef.ref };
const importProposal: any = await handler("ptpp.search_solutions.import")(importInput, request("ptpp.search_solutions.import", importInput));
assert.equal(importProposal.status, "confirmation_required");
const importToken = confirmations.approve(importProposal.confirmationId)!;
const imported: any = await handler("ptpp.search_solutions.import")(importInput, request("ptpp.search_solutions.import", importInput, importToken));
assert.equal(imported.status, "executed");
assert.equal(imported.result.importedCount, 1);

const missingImport: any = await handler("ptpp.search_solutions.import")({ fileRef: "non-existent-ref" });
assert.deepEqual(missingImport, { status: "not_found", fileRef: "non-existent-ref" });

// A fileRef from another capability namespace must never be accepted as a
// search-solution import, even when its payload happens to be an array.
const wrongKindRef = mcpLocalReferences.put("backup", [{ name: "not a solution" }]);
await assert.rejects(
  () => handler("ptpp.search_solutions.import")({ fileRef: wrongKindRef.ref }),
  /expired or does not match/,
);
mcpLocalReferences.remove(wrongKindRef.ref);

// Direct UI/command-bus import from staged fileRef must import and consume the reference.
const cmdImportRef = mcpLocalReferences.put("search-solutions", [{
  name: "UI 暂存导入方案",
  solutions: [{ id: "entry-cmd", siteId: "audiences", searchEntries: { "entry-cmd": { requestConfig: { params: { cat: 2 } } } } }],
}]);
const cmdImported: any = await executeConfigurationCommand("search_solutions.import", { fileRef: cmdImportRef.ref }, sendMessage);
assert.equal(cmdImported.status, "executed");
assert.equal(cmdImported.importedCount, 1);
assert.equal(mcpLocalReferences.list("search-solutions").some((item) => item.ref === cmdImportRef.ref), false);

const exportInput = { solutionIds: ["solution-1"] };
const exportProposal: any = await handler("ptpp.search_solutions.export")(exportInput, request("ptpp.search_solutions.export", exportInput));
assert.equal(exportProposal.status, "confirmation_required");
const exportToken = confirmations.approve(exportProposal.confirmationId)!;
const exported: any = await handler("ptpp.search_solutions.export")(exportInput, request("ptpp.search_solutions.export", exportInput, exportToken));
assert.equal(exported.status, "executed");
assert.ok(exported.result.outputRef);
assert.ok(mcpLocalReferences.get(exported.result.outputRef, "output"));
assert.ok(calls.some((call) => call.type === "setExtStorage"));

console.log("MCP search-solution capability tests passed: safe listing/forms, confirmed metadata actions, copy/default/delete and request privacy.");
