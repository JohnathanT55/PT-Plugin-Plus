import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import { mcpOperationLabel } from "@/shared/mcpOperationPresentation.ts";
import type { McpConfirmationStore } from "../mcpConfirmation.ts";
import { mcpLocalReferences } from "../mcpLocalReferences.ts";
import {
  createMcpOperationExport,
  parseMcpOperationStatus,
  redactOperationDiff,
  type IMcpOperationRecord,
  type McpOperationService,
} from "../mcpOperationService.ts";
import { safeError } from "./transport.ts";

export const operationDescriptors: IMcpCapabilityDescriptor[] = [
  {
    id: "ptpp.operations.list",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "分页读取 MCP 写操作的安全结果摘要，不返回原始参数、凭据或完整业务响应。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", maxLength: 200 },
        status: { enum: ["pending", "running", "done", "failed", "unknown"] },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 65_536,
  },
  {
    id: "ptpp.operations.get",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "读取一个 MCP 写操作的安全状态与结果摘要。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string", minLength: 1, maxLength: 200 },
        scope: { type: "string", maxLength: 200 },
      },
      required: ["operationId"],
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  },
  {
    id: "ptpp.operations.pending",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "读取尚未完成的确认提案安全摘要，便于恢复确认闭环；不返回原始参数、凭据或下载链接。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", maxLength: 200 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  },
  {
    id: "ptpp.operations.cancel",
    version: 1,
    kind: "action",
    sensitivity: "private",
    description: "取消一个尚未执行的确认提案；取消不会触发业务副作用。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: { confirmationId: { type: "string", minLength: 1, maxLength: 200 } },
      required: ["confirmationId"],
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
  {
    id: "ptpp.operations.export",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "生成不含原始参数、确认 ID、作用域或摘要文本的操作审计导出引用；需另行使用 files.export 确认保存到本机。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", maxLength: 200 },
        status: { enum: ["pending", "running", "done", "failed", "unknown"] },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
];

export function publicOperation(record: IMcpOperationRecord) {
  const { operationId, capability, source, summary, createdAt, updatedAt, status, result, error } = record;
  return {
    operationId,
    capability,
    source,
    summary: mcpOperationLabel(capability, summary),
    createdAt,
    updatedAt,
    status,
    result,
    error,
  };
}

export async function observeMcpProposal(
  request: IMcpToolRequest,
  descriptor: IMcpCapabilityDescriptor | undefined,
  handler: ((input: unknown, request?: IMcpToolRequest) => Promise<unknown>) | undefined,
  capabilityDescriptors: IMcpCapabilityDescriptor[],
  operationService: McpOperationService,
): Promise<unknown> {
  const result = await handler?.(request.input, request);
  const item =
    result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : undefined;
  if (
    descriptor &&
    typeof item?.confirmationId === "string" &&
    (item.status === "confirmation_required" || item.status === "proposal")
  ) {
    // A settings preview is exposed as a query, but its confirmation token is
    // bound to the separate apply capability. Audit the execution capability
    // so the later approved request can consume this pending record.
    const executionCapability =
      typeof item.executionCapability === "string" &&
      capabilityDescriptors.some((candidate) => candidate.id === item.executionCapability)
        ? item.executionCapability
        : request.capability;
    const executionDescriptor = capabilityDescriptors.find((candidate) => candidate.id === executionCapability);
    await operationService.recordProposal({
      confirmationId: item.confirmationId,
      capability: executionCapability,
      source: "mcp",
      summary: mcpOperationLabel(executionCapability, executionDescriptor?.description ?? descriptor.description),
      expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : undefined,
    });
    if (item.diff !== undefined) return { ...item, diff: redactOperationDiff(item.diff) };
  }
  return result;
}

export function registerOperationCapabilities(
  registerCapability: (id: TMcpCapabilityName, handler: (input: unknown) => Promise<unknown>) => void,
  operationService: McpOperationService,
  confirmationStore: McpConfirmationStore,
) {
  registerCapability("ptpp.operations.list", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const status = parseMcpOperationStatus(value.status);
    const page = await operationService.list({
      scope: typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined,
      status,
      offset: Number(value.offset),
      limit: Number(value.limit),
    });
    return { ...page, items: page.items.map(publicOperation) };
  });

  registerCapability("ptpp.operations.get", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const operationId = typeof value.operationId === "string" ? value.operationId.trim().slice(0, 200) : "";
    if (!operationId) throw safeError("operationId is required");
    const operation = await operationService.get(
      operationId,
      typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined,
    );
    return { operation: operation ? publicOperation(operation) : undefined };
  });

  registerCapability("ptpp.operations.pending", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const scope = typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined;
    const operations = await operationService.list({
      status: "pending",
      scope,
      offset: Number(value.offset),
      limit: Number(value.limit),
    });
    const confirmations = confirmationStore
      .list(scope ?? "")
      .filter((item) => operations.items.some((operation) => operation.confirmationId === item.confirmationId))
      .map((item) => ({
        confirmationId: item.confirmationId,
        capability: item.capability,
        summary: item.summary,
        diff: redactOperationDiff(item.diff),
        expiresAt: item.expiresAt,
      }));
    return { ...operations, items: operations.items.map(publicOperation), confirmations };
  });

  registerCapability("ptpp.operations.cancel", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const confirmationId = typeof value.confirmationId === "string" ? value.confirmationId.trim().slice(0, 200) : "";
    if (!confirmationId) throw safeError("confirmationId is required");
    const revoked = confirmationStore.revoke(confirmationId);
    const decided = await operationService.decide(confirmationId, "cancelled");
    return { status: revoked || decided ? "cancelled" : "not_found", confirmationId };
  });

  registerCapability("ptpp.operations.export", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const status = parseMcpOperationStatus(value.status);
    const page = await operationService.list({
      scope: typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined,
      status,
      offset: Number(value.offset),
      limit: Number(value.limit),
    });
    const exported = createMcpOperationExport(page.items);
    const output = mcpLocalReferences.put("output", {
      text: JSON.stringify(exported),
      mimeType: "application/json",
      filename: "ptpp-operation-audit.json",
    });
    return {
      status: "preview",
      outputRef: output.ref,
      outputExpiresAt: output.expiresAt,
      total: page.total,
      offset: page.offset,
      limit: page.limit,
      itemCount: exported.items.length,
      localFileRequired: true,
    };
  });
}
