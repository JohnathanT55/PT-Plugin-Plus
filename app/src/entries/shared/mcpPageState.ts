import { redactMcpText } from "./mcpRedaction.ts";

export interface IMcpPageState {
  route?: string;
  visible?: boolean;
  jobId?: string;
  selectionIds?: string[];
  filters?: Record<string, string | number | boolean | null>;
  sortBy?: Array<{ key: string; order: "asc" | "desc" }>;
  page?: number;
  itemsPerPage?: number;
  columns?: string[];
  resultCount?: number;
  totalResults?: number;
  presentationTruncated?: boolean;
  jobTruncated?: boolean;
  formId?: string;
  draftRevision?: string;
}

/** Vuetify also accepts boolean sort flags; publish only effective directions. */
export function projectMcpTableSort(items: readonly { key: string; order?: boolean | "asc" | "desc" }[]): NonNullable<IMcpPageState["sortBy"]> {
  return items.filter(({ order }) => order !== false).map(({ key, order }) => ({ key, order: order === "desc" ? "desc" : "asc" }));
}

const unsafeKey = /(?:password|passwd|token|secret|cookie|authorization|api[_-]?key|url|address|path|headers?)/i;

function safeId(value: unknown, max = 160): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = redactMcpText(value.trim(), max);
  return normalized || undefined;
}

function safeScalar(value: unknown): string | number | boolean | null | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return safeId(value, 160);
  return undefined;
}

/** Project UI state only; never pass arbitrary objects or DOM data to MCP. */
export function sanitizeMcpPageState(value: unknown): IMcpPageState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const output: IMcpPageState = {};
  const route = safeId(input.route, 120);
  if (route) output.route = route;
  if (typeof input.visible === "boolean") output.visible = input.visible;
  const jobId = safeId(input.jobId, 100);
  if (jobId) output.jobId = jobId;
  if (Array.isArray(input.selectionIds)) {
    const selectionIds = input.selectionIds
      .map((item) => safeId(item, 200))
      .filter((item): item is string => Boolean(item))
      .slice(0, 200);
    if (selectionIds.length) output.selectionIds = [...new Set(selectionIds)];
  }
  if (input.filters && typeof input.filters === "object" && !Array.isArray(input.filters)) {
    const filters: Record<string, string | number | boolean | null> = {};
    for (const [key, raw] of Object.entries(input.filters).slice(0, 30)) {
      if (unsafeKey.test(key)) continue;
      const safeKey = safeId(key, 80);
      const scalar = safeScalar(raw);
      if (safeKey && scalar !== undefined) filters[safeKey] = scalar;
    }
    if (Object.keys(filters).length) output.filters = filters;
  }
  if (Array.isArray(input.sortBy)) {
    const sortBy: Array<{ key: string; order: "asc" | "desc" }> = input.sortBy.slice(0, 10).flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const entry = item as Record<string, unknown>;
      const key = safeId(entry.key, 80);
      const order = entry.order === "asc" || entry.order === "desc" ? entry.order : undefined;
      return key && order ? [{ key, order: order as "asc" | "desc" }] : [];
    });
    if (sortBy.length) output.sortBy = sortBy;
  }
  if (Array.isArray(input.columns)) {
    const columns = input.columns.slice(0, 50).flatMap((column) => {
      const key = safeId(column, 80);
      return key && !unsafeKey.test(key) ? [key] : [];
    });
    if (columns.length) output.columns = [...new Set(columns)];
  }
  for (const key of ["page", "itemsPerPage"] as const) {
    const numeric = input[key];
    if (typeof numeric === "number" && Number.isInteger(numeric)
      && ((key === "itemsPerPage" && numeric === -1) || (numeric >= 1 && numeric <= 10_000))) output[key] = numeric;
  }
  if (route === "SearchEntity") {
    for (const key of ["resultCount", "totalResults"] as const) {
      const numeric = input[key];
      if (typeof numeric === "number" && Number.isSafeInteger(numeric) && numeric >= 0) output[key] = numeric;
    }
    for (const key of ["presentationTruncated", "jobTruncated"] as const) {
      if (typeof input[key] === "boolean") output[key] = input[key];
    }
  }
  const formId = safeId(input.formId, 160);
  if (formId) output.formId = formId;
  const draftRevision = safeId(input.draftRevision, 160);
  if (draftRevision) output.draftRevision = draftRevision;
  return Object.keys(output).length ? output : undefined;
}

export function pageContextKey(page: string, instanceId = "legacy"): string {
  return `${page}:${instanceId}`;
}

/** Match collection read/write projections without exposing their local link. */
export function opaquePageItemId(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  return `item-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
