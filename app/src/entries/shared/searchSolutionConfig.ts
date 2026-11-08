import { cloneDeep, toMerged } from "es-toolkit";
import { isEmpty, set } from "es-toolkit/compat";
import type { IAdvancedSearchRequestConfig, ISearchCategories, TSelectSearchCategoryValue } from "@ptd/site";
import type { ISearchSolution, ISearchSolutionMetadata } from "./types.ts";

/** The page and MCP both build category requests using this function. */
export function buildSiteSearchSolution(
  siteId: string,
  categories: ISearchCategories[],
  selected: Record<string, TSelectSearchCategoryValue | symbol | undefined>,
  id: string,
): ISearchSolution {
  const solution: ISearchSolution = { id, siteId, selectedCategories: {}, searchEntries: {} };
  let request: IAdvancedSearchRequestConfig = {};
  for (const category of categories) {
    const field = cloneDeep(selected[category.key]);
    if (field === undefined || typeof field === "symbol" || (Array.isArray(field) && !field.length)) continue;
    const values = Array.isArray(field) ? field : [field];
    if (values.some((value) => !category.options.some((option) => option.value === value))) throw new Error("Unknown category option");
    const cross = category.cross && typeof category.cross === "object" ? category.cross : undefined;
    if (Array.isArray(field) && !cross) throw new Error("Category does not allow multiple values");
    solution.selectedCategories![category.key] = field;
    if (category.generateRequestConfig) request = toMerged(request, category.generateRequestConfig(field));
    else if (category.key === "#url") set(request, "requestConfig.url", field);
    else {
      const key = cross?.key ?? category.key;
      const path = `requestConfig.${category.keyPath ?? "params"}`;
      if (cross?.mode === "append") {
        for (const option of values) set(request, `${path}.${key}${option}`, 1);
      } else if (cross?.mode === "appendQuote") set(request, `${path}.${key}`, Object.fromEntries(values.map((option) => [option, 1])));
      else if (cross?.mode === "comma") set(request, `${path}.${key}`, values.join(","));
      else set(request, `${path}.${key}`, field);
    }
  }
  if (isEmpty(request)) solution.id = "default";
  else solution.searchEntries[id] = request;
  return solution;
}

/** Validate serialized request data without ever evaluating imported source. */
function assertJson(value: unknown, depth = 0): void {
  if (depth > 20) throw new Error("Search solution nesting is too deep");
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return;
  if (Array.isArray(value)) { for (const item of value) assertJson(item, depth + 1); return; }
  if (!value || typeof value !== "object") throw new Error("Search solution must contain JSON data only");
  for (const [key, item] of Object.entries(value)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Unsafe search solution key");
    assertJson(item, depth + 1);
  }
}

export function validateSearchSolution(value: unknown): ISearchSolutionMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid search solution");
  const raw = value as ISearchSolutionMetadata;
  if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 160) throw new Error("Search solution name is required");
  if (!Array.isArray(raw.solutions) || raw.solutions.length < 1 || raw.solutions.length > 500) throw new Error("Search solution requires 1-500 entries");
  if (JSON.stringify(raw).length > 2_000_000) throw new Error("Search solution is too large");
  assertJson(JSON.parse(JSON.stringify(raw)));
  for (const entry of raw.solutions) {
    if (!entry || typeof entry.siteId !== "string" || !entry.siteId || typeof entry.id !== "string" || !entry.id) throw new Error("Invalid search entry identity");
    if (!entry.searchEntries || typeof entry.searchEntries !== "object" || Array.isArray(entry.searchEntries)) throw new Error("Invalid search request entries");
    // JSON can describe request data, not executable transforms or adapters.
    for (const request of Object.values(entry.searchEntries)) {
      if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Invalid search request");
      if ("requestConfigTransformer" in request) throw new Error("Executable search transforms cannot be imported");
      const config = request.requestConfig;
      if (config && (typeof config !== "object" || Array.isArray(config) || "adapter" in config || "transformRequest" in config || "transformResponse" in config)) throw new Error("Invalid search request configuration");
    }
  }
  return structuredClone(raw);
}

export function parseSearchSolutionImport(raw: unknown): ISearchSolutionMetadata[] {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error("Import requires 1-100 search solutions");
  return value.map(validateSearchSolution);
}

export function serializeSearchSolutions(solutions: ISearchSolutionMetadata[]): string {
  return JSON.stringify(solutions.map(({ id, enabled, createdAt, isDefault, sort, ...value }) => value), null, 2);
}
