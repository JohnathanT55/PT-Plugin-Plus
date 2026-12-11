import type {
  IMcpCapabilityDescriptor,
  IMcpSearchPresentationPayload,
  IMcpToolRequest,
  TMcpCapabilityName,
} from "@/shared/mcpBridge.ts";

/**
 * Business-facing MCP projections. This module intentionally does not expose
 * storage records, cookies, usernames, downloader addresses or backup paths.
 */
export type TMcpMessage = (type: string, data?: unknown) => Promise<any>;

export interface IMcpBusinessRegistry {
  descriptors: IMcpCapabilityDescriptor[];
  handlers: Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>;
  consumePresentation?: (
    token: string,
  ) => Promise<IMcpSearchPresentationPayload | { status: "pending" | "expired" } | undefined>;
}

export type TJsonSchema = Record<string, unknown>;
export type TMcpHandler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;

export interface IMcpBusinessCapabilityDef {
  id: TMcpCapabilityName;
  kind: "query" | "action";
  description: string;
  inputSchema: TJsonSchema;
  outputSchema: TJsonSchema;
}

export const paginationProperties: TJsonSchema = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

export const objectSchema = (properties: TJsonSchema, required: string[] = []): TJsonSchema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

export const pagedOutputSchema: TJsonSchema = objectSchema({
  items: { type: "array", items: { type: "object" } },
  total: { type: "integer" },
  offset: { type: "integer" },
  limit: { type: "integer" },
  nextOffset: { type: "integer" },
});

export function page(input: unknown, defaultLimit = 25): { offset: number; limit: number } {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const rawOffset = Number(value.offset);
  const rawLimit = Number(value.limit);
  return {
    offset: Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0,
    limit: Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : defaultLimit,
  };
}

export function paginate<T>(items: T[], input: unknown) {
  const { offset, limit } = page(input);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    limit,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

export function toBusinessDescriptor(def: IMcpBusinessCapabilityDef): IMcpCapabilityDescriptor {
  return {
    id: def.id,
    version: 1,
    kind: def.kind,
    sensitivity: "account",
    description: def.description,
    confirmation: "none",
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    maxResultBytes: 262_144,
  };
}
