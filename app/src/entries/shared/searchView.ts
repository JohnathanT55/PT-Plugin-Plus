/** Search filtering and presentation contracts shared by MCP and the search page. */
export type SearchSortField = "title" | "site" | "category" | "size" | "seeders" | "leechers" | "completed" | "comments" | "time";
export type SearchSort = { field: SearchSortField; direction: "asc" | "desc" };
export type SearchColumn = "site" | "title" | "category" | "size" | "seeders" | "leechers" | "completed" | "comments" | "time" | "action";
export type SearchPageSize = 10 | 25 | 50;

export const SEARCH_COLUMNS: readonly SearchColumn[] = ["site", "title", "category", "size", "seeders", "leechers", "completed", "comments", "time", "action"];
export const SEARCH_PAGE_SIZES: readonly SearchPageSize[] = [10, 25, 50];
export const REQUIRED_SEARCH_COLUMNS: readonly SearchColumn[] = ["site", "title", "action"];
export const SEARCH_STATUSES = ["unknown", "downloading", "seeding", "inactive", "completed"] as const;

export type SearchFilters = {
  text?: string; excludeText?: string; resolution?: string; source?: string; codec?: string; subtitle?: string;
  year?: string; season?: string; minSeeders?: number; maxSeeders?: number; minLeechers?: number; maxLeechers?: number;
  minCompleted?: number; maxCompleted?: number; minTime?: number; maxTime?: number; minSize?: number; maxSize?: number;
  siteIds?: string[]; statuses?: string[]; tags?: string[];
};

type SearchRow = Record<string, unknown>;
const normalized = (value: string) => value.normalize("NFKC").toLocaleLowerCase();
const asText = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";
const rowTags = (item: SearchRow): string[] => Array.isArray(item.tags)
  ? item.tags.map((tag) => typeof tag === "string" ? tag : tag && typeof tag === "object" ? asText((tag as Record<string, unknown>).name) : "").filter(Boolean)
  : [];

/** Missing numeric values intentionally fail a configured range bound. */
export function matchesSearchFilters(item: SearchRow, filter: SearchFilters): boolean {
  if (Object.keys(filter).length === 0) return true;
  const tags = rowTags(item);
  const haystack = normalized([item.title, item.subTitle, item.category, ...tags].map(asText).join(" "));
  const contains = (value: string) => normalized(value).split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
  if (filter.text && !contains(filter.text)) return false;
  if (filter.excludeText && normalized(filter.excludeText).split(/\s+/).filter(Boolean).some((word) => haystack.includes(word))) return false;
  if (filter.siteIds?.length && !filter.siteIds.includes(asText(item.site))) return false;
  if (filter.statuses?.length && !filter.statuses.includes(asText(item.status ?? "unknown"))) return false;
  if (filter.tags?.length && !filter.tags.every((tag) => tags.some((actual) => normalized(actual) === normalized(tag)))) return false;
  if (filter.resolution) {
    const value = normalized(filter.resolution);
    if (["4k", "2160p", "uhd"].includes(value) ? !/(^|[^a-z0-9])(?:4k|2160p|uhd)(?=$|[^a-z0-9])/.test(haystack) : !contains(value)) return false;
  }
  if (filter.source) {
    const value = normalized(filter.source);
    if (["bluray", "blu-ray", "蓝光", "bd"].includes(value) ? !/(^|[^a-z0-9])(?:blu[ ._-]?ray|bd(?:rip|remux)?|brrip|bdmv)(?=$|[^a-z0-9])|蓝光/.test(haystack) : !contains(value)) return false;
  }
  for (const key of ["codec", "subtitle", "year"] as const) if (filter[key] && !contains(filter[key]!)) return false;
  if (filter.season) {
    const value = filter.season.replace(/^s/i, "");
    if (/^\d{1,2}$/.test(value)) {
      const season = String(Number(value)).padStart(2, "0");
      if (!haystack.includes(`s${season}`) && !haystack.includes(`season ${Number(value)}`) && !haystack.includes(`第${Number(value)}季`)) return false;
    } else if (!contains(filter.season)) return false;
  }
  const ranges: Array<[keyof SearchFilters, keyof SearchRow, "min" | "max"]> = [
    ["minSeeders", "seeders", "min"], ["maxSeeders", "seeders", "max"],
    ["minLeechers", "leechers", "min"], ["maxLeechers", "leechers", "max"],
    ["minCompleted", "completed", "min"], ["maxCompleted", "completed", "max"],
    ["minTime", "time", "min"], ["maxTime", "time", "max"],
    ["minSize", "size", "min"], ["maxSize", "size", "max"],
  ];
  for (const [filterKey, field, mode] of ranges) {
    const bound = filter[filterKey];
    if (typeof bound !== "number") continue;
    const actual = item[field];
    if (typeof actual !== "number" || !Number.isFinite(actual) || (mode === "min" ? actual < bound : actual > bound)) return false;
  }
  return true;
}

export function sortSearchRows<T extends SearchRow>(rows: readonly T[], order: SearchSort): T[] {
  const field = order.field;
  return rows.map((row, index) => ({ row, index })).sort((a, b) => {
    const comparison = compareSearchValues(a.row[field], b.row[field], order.direction);
    if (comparison === 0) return a.index - b.index;
    return comparison;
  }).map(({ row }) => row);
}

/** Compare values with the search table's stable ordering (missing values last). */
export function compareSearchValues(left: unknown, right: unknown, direction: SearchSort["direction"]): number {
  const leftMissing = left === undefined || left === null;
  const rightMissing = right === undefined || right === null;
  if (leftMissing || rightMissing) return leftMissing === rightMissing ? 0 : leftMissing ? 1 : -1;
  const comparison = typeof left === "number" && typeof right === "number"
    ? left - right
    : asText(left).localeCompare(asText(right), undefined, { numeric: true, sensitivity: "base" });
  return direction === "asc" ? comparison : -comparison;
}

export function normalizeSearchColumns(value: readonly string[] | undefined): SearchColumn[] | undefined {
  if (value === undefined) return undefined;
  if (value.some((column) => !(SEARCH_COLUMNS as readonly string[]).includes(column))) throw new Error("Unsupported search column");
  return [...new Set([...REQUIRED_SEARCH_COLUMNS, ...value])] as SearchColumn[];
}
