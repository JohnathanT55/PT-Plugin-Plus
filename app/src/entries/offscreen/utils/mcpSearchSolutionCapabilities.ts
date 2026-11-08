import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema, ISearchSolutionMetadata } from "@/shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { confirmationFingerprint, McpConfirmationStore } from "./mcpConfirmation.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import { executeConfigurationCommand } from "./mcpConfigurationService.ts";
import { parseSearchSolutionImport, serializeSearchSolutions, validateSearchSolution } from "@/shared/searchSolutionConfig.ts";

type JsonObject = Record<string, unknown>;

interface Options {
  confirmationStore: McpConfirmationStore;
}

const idSchema = { type: "string", minLength: 1, maxLength: 160 };
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const patchSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 160 },
    sort: { type: "integer", minimum: 0, maximum: 100_000 },
    enabled: { type: "boolean" },
  },
  additionalProperties: false,
};

const sensitiveFieldPattern = /(?:cookie|passkey|password|passwd|token|secret|authorization|api[_-]?key|headers?|credential|url|path|host)/i;
const sensitiveTextPattern = /https?:\/\/|\b(?:bearer|basic)\s+|\b(?:cookie|authorization|passkey|password|passwd|token|secret|api[_-]?key)\s*[:=]|\bsk-[A-Za-z0-9_-]{16,}\b/i;

function assertKeys(value: JsonObject, allowed: readonly string[], context: string): void {
  const accepted = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !accepted.has(key));
  if (unknown.length) throw new Error(`${context} contains unsupported field: ${unknown[0]}`);
}

function assertSafeName(value: string, context: string): string {
  const name = value.trim();
  if (!name) throw new Error(`${context} is required`);
  if (sensitiveTextPattern.test(name)) throw new Error(`${context} must not contain an address or credential`);
  return name;
}

function object(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
}

function id(input: unknown, key = "solutionId"): string {
  const value = object(input)[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, 160);
}

function page(input: unknown): { offset: number; limit: number } {
  const value = object(input);
  const offset = Number(value.offset);
  const limit = Number(value.limit);
  return {
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 25,
  };
}

function safeText(value: unknown, max = 160): string | undefined {
  return typeof value === "string" && value.trim() ? redactMcpText(value.trim(), max) : undefined;
}

/**
 * Build a non-sensitive revision marker for confirmation conflict checks.
 * Dynamic request entries are included structurally, but URLs/credentials are
 * redacted before the marker is retained in memory.  The marker is never
 * returned to MCP or persisted in extension storage.
 */
function revisionValue(value: unknown, key?: string): unknown {
  if (value === undefined) return null;
  if (typeof value === "string") return redactMcpText(value, 400);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => revisionValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
      childKey,
      sensitiveFieldPattern.test(childKey) ? "[sensitive omitted]" : revisionValue(childValue, childKey),
    ]));
  }
  return String(value);
}

function revision(value: unknown): string {
  return confirmationFingerprint(revisionValue(value));
}

interface PendingRevision {
  capability: TMcpCapabilityName;
  expected: string;
}

function safeSolutionSummary(solution: ISearchSolutionMetadata, defaultId?: string): JsonObject {
  const items = Array.isArray(solution.solutions) ? solution.solutions : [];
  const siteIds = [...new Set(items.map((item) => typeof item.siteId === "string" ? item.siteId : "").filter(Boolean))];
  const entryCount = items.reduce((total, item) => total + (item.searchEntries && typeof item.searchEntries === "object" ? Object.keys(item.searchEntries).length : 0), 0);
  return {
    id: solution.id,
    name: safeText(solution.name, 160) ?? solution.id,
    sort: Number.isFinite(solution.sort) ? solution.sort : 0,
    enabled: solution.enabled === true,
    isDefault: solution.id === defaultId || solution.isDefault === true,
    createdAt: Number.isFinite(solution.createdAt) ? solution.createdAt : undefined,
    solutionCount: items.length,
    entryCount,
    siteIds: siteIds.slice(0, 100),
    sitesTruncated: siteIds.length > 100,
    // Request configs can contain custom URLs or site-specific parameters;
    // they remain local and are represented only by counts in this batch.
    entriesExcluded: true,
  };
}

function copySolution(source: ISearchSolutionMetadata, newId: string, name: string, sort: number): ISearchSolutionMetadata {
  return {
    ...structuredClone(source),
    id: newId,
    name,
    sort,
    enabled: false,
    isDefault: false,
    createdAt: Date.now(),
    // Keep nested request configs local to PTPP; this operation never accepts
    // or returns them across the MCP boundary.
    solutions: structuredClone(source.solutions ?? []),
  };
}

function patchSolution(current: ISearchSolutionMetadata, rawPatch: unknown): { patch: JsonObject; next: ISearchSolutionMetadata } {
  const value = object(rawPatch);
  const next = structuredClone(current);
  const patch: JsonObject = {};
  if (value.name !== undefined) {
    if (typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 160) throw new Error("name is invalid");
    next.name = value.name.trim();
    patch.name = next.name;
  }
  if (value.sort !== undefined) {
    if (!Number.isInteger(value.sort) || Number(value.sort) < 0 || Number(value.sort) > 100_000) throw new Error("sort is invalid");
    next.sort = Number(value.sort);
    patch.sort = next.sort;
  }
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") throw new Error("enabled is invalid");
    next.enabled = value.enabled;
    patch.enabled = next.enabled;
  }
  if (!Object.keys(patch).length) throw new Error("patch must contain name, sort or enabled");
  return { patch, next };
}

export function createMcpSearchSolutionCapabilities(sendMessage: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const definitions: Array<{ id: TMcpCapabilityName; kind: "query" | "action"; description: string; inputSchema: Record<string, unknown>; confirmation: "none" | "required" }> = [
    { id: "ptpp.search_solutions.list", kind: "query", description: "分页读取搜索方案安全摘要；站点请求条目和自定义 URL 只返回数量与站点 ID。", inputSchema: objectSchema({ query: { type: "string", maxLength: 160 }, enabled: { type: "boolean" }, ...pageSchema() }), confirmation: "none" },
    { id: "ptpp.search_solutions.form", kind: "query", description: "读取搜索方案的动态站点分类、选项和当前选择；请求地址与认证字段不返回。", inputSchema: objectSchema({ solutionId: idSchema, siteId: idSchema }), confirmation: "none" },
    { id: "ptpp.search_solutions.save", kind: "action", description: "保存搜索方案基本字段或页面已校验的动态方案 localRef；必须明确确认。", inputSchema: objectSchema({ solutionId: idSchema, patch: patchSchema, localRef: idSchema }, ["solutionId"]), confirmation: "required" },
    { id: "ptpp.search_solutions.enabled", kind: "action", description: "启用或停用搜索方案；必须明确确认。", inputSchema: objectSchema({ solutionId: idSchema, enabled: { type: "boolean" } }, ["solutionId", "enabled"]), confirmation: "required" },
    { id: "ptpp.search_solutions.default", kind: "action", description: "设置或清除默认搜索方案；传入 null 恢复自动方案，必须明确确认。", inputSchema: objectSchema({ solutionId: { type: ["string", "null"] } }, ["solutionId"]), confirmation: "required" },
    { id: "ptpp.search_solutions.copy", kind: "action", description: "复制已有搜索方案并指定新名称；站点请求条目只在扩展内部复制，必须明确确认。", inputSchema: objectSchema({ solutionId: idSchema, name: { type: "string", minLength: 1, maxLength: 160 } }, ["solutionId", "name"]), confirmation: "required" },
    { id: "ptpp.search_solutions.delete", kind: "action", description: "删除搜索方案并在必要时恢复自动默认方案；必须明确确认。", inputSchema: objectSchema({ solutionId: idSchema }, ["solutionId"]), confirmation: "required" },
    { id: "ptpp.search_solutions.import", kind: "action", description: "从受控 search-solutions fileRef 导入方案；导入内容只允许 JSON 请求配置，不执行脚本或适配器。", inputSchema: objectSchema({ fileRef: idSchema }, ["fileRef"]), confirmation: "required" },
    { id: "ptpp.search_solutions.export", kind: "action", description: "导出选定搜索方案到短期 outputRef，不返回正文；必须明确确认。", inputSchema: objectSchema({ solutionIds: { type: "array", items: idSchema, maxItems: 100 } }), confirmation: "required" },
  ];
  const descriptors: IMcpCapabilityDescriptor[] = definitions.map((item) => ({
    id: item.id,
    version: 1,
    kind: item.kind,
    sensitivity: "private",
    description: item.description,
    confirmation: item.confirmation,
    inputSchema: item.inputSchema,
    outputSchema: { type: "object" },
    maxResultBytes: 65_536,
  }));
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const pendingRevisions = new Map<string, PendingRevision>();
  const read = async () => structuredClone(await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const save = async (metadata: IMetadataPiniaStorageSchema) => { await sendMessage("setExtStorage", { key: "metadata", value: metadata }); };
  const prunePendingRevisions = () => {
    const active = new Set(options.confirmationStore.list().map((item) => item.confirmationId));
    for (const confirmationId of pendingRevisions.keys()) if (!active.has(confirmationId)) pendingRevisions.delete(confirmationId);
  };
  const guarded = async (
    capability: TMcpCapabilityName,
    input: JsonObject,
    request: IMcpToolRequest | undefined,
    summary: string,
    diff: unknown,
    expectedRevision: string,
    readCurrentRevision: () => Promise<string>,
    run: () => Promise<unknown>,
  ) => {
    prunePendingRevisions();
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, summary, diff);
      pendingRevisions.set(pending.confirmationId, { capability, expected: expectedRevision });
      while (pendingRevisions.size > 100) pendingRevisions.delete(pendingRevisions.keys().next().value!);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    const pendingRevision = pendingRevisions.get(approved.confirmationId);
    pendingRevisions.delete(approved.confirmationId);
    if (!pendingRevision || pendingRevision.capability !== capability || pendingRevision.expected !== await readCurrentRevision()) {
      return { status: "conflict", capability, error: "确认期间搜索方案已变化，请重新预览并确认" };
    }
    try {
      return { status: "executed", capability, result: await run() };
    } catch (error) {
      return { status: "failed", capability, error: error instanceof Error ? redactMcpText(error.message, 240) : "operation failed" };
    }
  };
  const getSolution = async (metadata: IMetadataPiniaStorageSchema, solutionId: string) => metadata.solutions?.[solutionId] as ISearchSolutionMetadata | undefined;

  handlers.set("ptpp.search_solutions.list", async (input) => {
    const metadata = await read();
    const value = object(input);
    assertKeys(value, ["query", "enabled", "offset", "limit"], "list input");
    const query = typeof value.query === "string" ? value.query.trim().toLocaleLowerCase() : "";
    const enabled = typeof value.enabled === "boolean" ? value.enabled : undefined;
    const defaultId = metadata.defaultSolutionId;
    const items = Object.values(metadata.solutions ?? {})
      .map((solution) => safeSolutionSummary(solution as ISearchSolutionMetadata, defaultId))
      .filter((item) => enabled === undefined || item.enabled === enabled)
      .filter((item) => !query || `${item.id} ${item.name}`.toLocaleLowerCase().includes(query));
    const { offset, limit } = page(input);
    return { items: items.slice(offset, offset + limit), total: items.length, offset, limit, ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}) };
  });

  handlers.set("ptpp.search_solutions.form", async (input) => {
    const metadata = await read();
    const value = object(input);
    assertKeys(value, ["solutionId"], "form input");
    const solutionId = typeof value.solutionId === "string" ? value.solutionId.trim() : "";
    const solution = solutionId ? await getSolution(metadata, solutionId) : undefined;
    const requestedSiteId = typeof value.siteId === "string" ? value.siteId.trim() : "";
    const dynamicEntries = solution?.solutions ?? (requestedSiteId ? [{ id: "new", siteId: requestedSiteId, searchEntries: {} }] : []);
    return {
      mode: solution ? "edit" : "create",
      solutionId: solution?.id,
      fields: [
        { path: "name", writable: true, schema: { type: "string", minLength: 1, maxLength: 160 } },
        { path: "sort", writable: true, schema: { type: "integer", minimum: 0, maximum: 100_000 } },
        { path: "enabled", writable: true, schema: { type: "boolean" } },
        { path: "solutions", writable: false, writeHint: "在 PTPP 页面根据站点分类编辑", schema: { type: "array" } },
      ],
      current: solution ? safeSolutionSummary(solution, metadata.defaultSolutionId) : undefined,
      dynamicEntriesExcluded: false,
      defaultSolutionId: metadata.defaultSolutionId,
      createSupported: true,
      localReferenceKind: "search-solutions",
      dynamicCategories: await Promise.all(dynamicEntries.slice(0, 100).map(async (entry) => {
        try {
          const site = await (await import("@ptd/site")).getDefinedSiteMetadata(entry.siteId);
          const categories = (site.category ?? []).map((category) => ({ key: category.key, name: category.name, notes: category.notes, multiple: Boolean(category.cross), options: category.options.slice(0, 500), selected: entry.selectedCategories?.[category.key] }));
          return { siteId: entry.siteId, entryId: entry.id, name: entry.name, categories };
        } catch { return { siteId: entry.siteId, entryId: entry.id, categories: [] }; }
      })),
    };
  });

  handlers.set("ptpp.search_solutions.save", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["solutionId", "patch", "localRef"], "save input");
    const localRef = typeof value.localRef === "string" ? value.localRef : undefined;
    const staged = localRef ? mcpLocalReferences.get<ISearchSolutionMetadata>(localRef, "search-solutions") : undefined;
    const solutionId = typeof value.solutionId === "string" && value.solutionId.trim() ? value.solutionId.trim().slice(0, 160) : staged?.id;
    if (!solutionId) throw new Error("solutionId or localRef is required");
    const metadata = await read();
    const current = await getSolution(metadata, solutionId);
    if (!current && !staged) return { status: "not_found", solutionId };
    if (staged && staged.id !== solutionId) throw new Error("Local reference solution ID does not match");
    const rawPatch = object(value.patch);
    assertKeys(rawPatch, ["name", "sort", "enabled"], "patch");
    const { patch, next } = value.patch === undefined ? { patch: {}, next: current ?? staged! } : patchSolution(current ?? staged!, value.patch);
    const full = staged ? validateSearchSolution(staged) : next;
    const input = { solutionId, ...(Object.keys(patch).length ? { patch } : {}), ...(localRef ? { localRef } : {}) };
    const expected = revision(current ?? null);
    return await guarded("ptpp.search_solutions.save", input, request, "保存搜索方案基本设置", Object.entries(patch).map(([path, after]) => ({ path, before: "当前值", after })), expected, async () => {
      const latest = await read();
      return revision(await getSolution(latest, solutionId) ?? null);
    }, async () => {
      if (localRef) {
        const result = await executeConfigurationCommand("search_solutions.save", { solution: { ...full, id: solutionId } }, sendMessage);
        mcpLocalReferences.remove(localRef);
        return { solutionId, changed: Object.keys(full), result };
      }
      const latest = await read();
      const latestCurrent = await getSolution(latest, solutionId);
      if (!latestCurrent && !localRef) return { status: "conflict", solutionId };
      const latestNext = { ...latestCurrent, ...patch } as ISearchSolutionMetadata;
      latest.solutions[solutionId] = latestNext;
      await save(latest);
      return { solutionId, changed: Object.keys(patch), solution: safeSolutionSummary(latestNext, latest.defaultSolutionId) };
    });
  });

  handlers.set("ptpp.search_solutions.import", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["fileRef"], "import input");
    const fileRef = typeof value.fileRef === "string" ? value.fileRef : "";
    const solutions = mcpLocalReferences.get<unknown>(fileRef, "search-solutions");
    const parsed = parseSearchSolutionImport(solutions);
    const input = { fileRef };
    const currentRevision = confirmationFingerprint((await read()).solutions ?? {});
    const proposal = await guarded("ptpp.search_solutions.import", input, request, "导入搜索方案", [{ path: "fileRef", before: "受控本地文件", after: `${parsed.length} 个方案` }], currentRevision, async () => confirmationFingerprint((await read()).solutions ?? {}), async () => {
      const result = await executeConfigurationCommand("search_solutions.import", { solutions: parsed }, sendMessage);
      mcpLocalReferences.remove(fileRef);
      return result;
    });
    return proposal;
  });

  handlers.set("ptpp.search_solutions.export", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["solutionIds"], "export input");
    const metadata = await read();
    const solutionIds = Array.isArray(value.solutionIds) && value.solutionIds.length ? value.solutionIds : Object.keys(metadata.solutions ?? {});
    if (!Array.isArray(solutionIds) || solutionIds.length > 100 || solutionIds.some((id) => typeof id !== "string" || !metadata.solutions?.[id])) throw new Error("Invalid export selection");
    const input = { solutionIds };
    const currentRevision = confirmationFingerprint((await read()).solutions ?? {});
    return await guarded("ptpp.search_solutions.export", input, request, "导出搜索方案", [{ path: "solutionIds", before: undefined, after: `${solutionIds.length} 个方案` }], currentRevision, async () => confirmationFingerprint((await read()).solutions ?? {}), async () => {
      const output = mcpLocalReferences.put("output", { text: serializeSearchSolutions(solutionIds.map((id) => metadata.solutions[id] as ISearchSolutionMetadata)), mimeType: "application/json", filename: "ptpp-search-solutions.json" });
      return { outputRef: output.ref, expiresAt: output.expiresAt, solutionCount: solutionIds.length };
    });
  });

  handlers.set("ptpp.search_solutions.enabled", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["solutionId", "enabled"], "enabled input");
    const solutionId = id(value);
    if (typeof value.enabled !== "boolean") throw new Error("enabled is required");
    const enabled = value.enabled;
    const metadata = await read();
    const current = await getSolution(metadata, solutionId);
    if (!current) return { status: "not_found", solutionId };
    const input = { solutionId, enabled };
    const expected = revision(current);
    return await guarded("ptpp.search_solutions.enabled", input, request, enabled ? "启用搜索方案" : "停用搜索方案", [{ path: "enabled", before: current.enabled === true, after: enabled }], expected, async () => {
      const latest = await read();
      return revision(await getSolution(latest, solutionId));
    }, async () => {
      const latest = await read();
      const latestCurrent = await getSolution(latest, solutionId);
      if (!latestCurrent) return { status: "conflict", solutionId };
      latest.solutions[solutionId] = { ...latestCurrent, enabled };
      await save(latest);
      return { solutionId, enabled };
    });
  });

  handlers.set("ptpp.search_solutions.default", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["solutionId"], "default input");
    const requested = value.solutionId === null ? null : id(value);
    const metadata = await read();
    if (requested !== null && !(await getSolution(metadata, requested))) return { status: "not_found", solutionId: requested };
    const input = { solutionId: requested };
    const expected = revision({ defaultSolutionId: metadata.defaultSolutionId ?? "default", solution: requested ? metadata.solutions?.[requested] : null });
    return await guarded("ptpp.search_solutions.default", input, request, requested ? "设置默认搜索方案" : "恢复自动搜索方案", [{ path: "defaultSolutionId", before: metadata.defaultSolutionId, after: requested ?? "default" }], expected, async () => {
      const latest = await read();
      return revision({ defaultSolutionId: latest.defaultSolutionId ?? "default", solution: requested ? latest.solutions?.[requested] : null });
    }, async () => {
      const latest = await read();
      const latestId = requested ?? "default";
      if (latestId !== "default" && !latest.solutions?.[latestId]) return { status: "conflict", solutionId: latestId };
      latest.defaultSolutionId = latestId;
      for (const [key, solution] of Object.entries(latest.solutions ?? {})) solution.isDefault = latestId !== "default" && key === latestId;
      await save(latest);
      return { defaultSolutionId: latestId };
    });
  });

  handlers.set("ptpp.search_solutions.copy", async (raw, request) => {
    const value = object(raw);
    assertKeys(value, ["solutionId", "name"], "copy input");
    const solutionId = id(value);
    const name = typeof value.name === "string" ? assertSafeName(value.name, "name").slice(0, 160) : "";
    if (!name) throw new Error("name is required");
    const metadata = await read();
    const current = await getSolution(metadata, solutionId);
    if (!current) return { status: "not_found", solutionId };
    const input = { solutionId, name };
    const expected = revision(current);
    return await guarded("ptpp.search_solutions.copy", input, request, "复制搜索方案", [{ path: "newSolution", before: undefined, after: name }], expected, async () => {
      const latest = await read();
      return revision(await getSolution(latest, solutionId));
    }, async () => {
      const latest = await read();
      const latestCurrent = await getSolution(latest, solutionId);
      if (!latestCurrent) return { status: "conflict", solutionId };
      const newId = `mcp-${crypto.randomUUID()}`;
      const nextSort = Math.max(0, ...Object.values(latest.solutions ?? {}).map((item) => Number.isFinite(item.sort) ? item.sort : 0)) + 1;
      const created = copySolution(latestCurrent, newId, name, nextSort);
      latest.solutions[newId] = created;
      await save(latest);
      return { solutionId: newId, solution: safeSolutionSummary(created, latest.defaultSolutionId) };
    });
  });

  handlers.set("ptpp.search_solutions.delete", async (raw, request) => {
    assertKeys(object(raw), ["solutionId"], "delete input");
    const solutionId = id(raw);
    const metadata = await read();
    const current = await getSolution(metadata, solutionId);
    if (!current) return { status: "not_found", solutionId };
    if (solutionId === "default") return { status: "invalid", message: "不能删除内置自动搜索方案" };
    const input = { solutionId };
    const expected = revision({ defaultSolutionId: metadata.defaultSolutionId ?? "default", solution: current });
    return await guarded("ptpp.search_solutions.delete", input, request, "删除搜索方案", [{ path: `solutions.${solutionId}`, before: "已配置", after: "删除" }], expected, async () => {
      const latest = await read();
      return revision({ defaultSolutionId: latest.defaultSolutionId ?? "default", solution: latest.solutions?.[solutionId] });
    }, async () => {
      const latest = await read();
      if (!latest.solutions?.[solutionId]) return { status: "conflict", solutionId };
      delete latest.solutions[solutionId];
      if (latest.defaultSolutionId === solutionId) latest.defaultSolutionId = "default";
      for (const [key, solution] of Object.entries(latest.solutions ?? {})) solution.isDefault = latest.defaultSolutionId !== "default" && key === latest.defaultSolutionId;
      await save(latest);
      return { solutionId, removed: true, defaultSolutionId: latest.defaultSolutionId };
    });
  });
  return { descriptors, handlers };
}

function pageSchema() {
  return {
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  };
}
