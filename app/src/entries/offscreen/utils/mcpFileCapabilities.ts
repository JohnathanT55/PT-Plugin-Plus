import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import { mcpReferenceKinds, type IMcpLocalOutput, type TMcpReferenceKind } from "@/shared/mcpLocalReferences.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import type { McpConfirmationStore } from "./mcpConfirmation.ts";
import { createMcpMutationGuard } from "./mcpMutationPipeline.ts";
import type { TMcpMessage, IMcpBusinessRegistry } from "./mcpBusinessCapabilities.ts";
import { decodeMcpChartPng } from "./mcpChartExport.ts";

export function createMcpFileCapabilities(
  sendMessage: TMcpMessage,
  confirmations: McpConfirmationStore,
): IMcpBusinessRegistry {
  const guard = createMcpMutationGuard(confirmations);
  const schema = (properties: object, required: string[] = []) => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
  const ref = { type: "string", minLength: 1, maxLength: 240 };
  const descriptors: IMcpCapabilityDescriptor[] = [
    {
      id: "ptpp.files.list",
      version: 1,
      kind: "query",
      sensitivity: "private",
      confirmation: "none",
      description: "列出用户在扩展表单或文件导入页主动暂存的引用；只含类型、目标和过期时间，不返回文件正文或秘密。",
      inputSchema: schema({ kind: { enum: mcpReferenceKinds } }),
      outputSchema: { type: "object" },
      maxResultBytes: 16384,
    },
    {
      id: "ptpp.files.release",
      version: 1,
      kind: "action",
      sensitivity: "private",
      confirmation: "none",
      description: "释放一个临时引用，不修改配置或删除原始文件。",
      inputSchema: schema({ ref }, ["ref"]),
      outputSchema: { type: "object" },
      maxResultBytes: 4096,
    },
    {
      id: "ptpp.files.export",
      version: 1,
      kind: "action",
      sensitivity: "private",
      confirmation: "required",
      description: "把已准备的输出引用保存为本地文件；需要确认，文件正文不经过 MCP。",
      inputSchema: schema({ outputRef: ref }, ["outputRef"]),
      outputSchema: { type: "object" },
      maxResultBytes: 4096,
    },
  ];
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const input = (raw: unknown) =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  handlers.set("ptpp.files.list", async (raw) => {
    const { kind } = input(raw);
    if (kind !== undefined && !mcpReferenceKinds.includes(kind as TMcpReferenceKind))
      throw new Error("Unsupported reference kind");
    return { items: mcpLocalReferences.list(kind as TMcpReferenceKind | undefined), expiresOnRestart: true };
  });
  handlers.set("ptpp.files.release", async (raw) => {
    const { ref } = input(raw);
    if (typeof ref !== "string") throw new Error("ref is required");
    return { status: mcpLocalReferences.remove(ref) ? "executed" : "not_found" };
  });
  handlers.set("ptpp.files.export", async (raw, request) => {
    const { outputRef } = input(raw);
    if (typeof outputRef !== "string") throw new Error("outputRef is required");
    const output = mcpLocalReferences.get<IMcpLocalOutput>(outputRef, "output");
    if (typeof output.text !== "string" || !/^[\w.-]{1,160}$/.test(output.filename))
      throw new Error("Invalid local output");
    let blob: Blob;
    if (output.mimeType === "image/png") {
      if (!/^ptpp-user-data-(?:timeline|statistic)\.png$/.test(output.filename))
        throw new Error("Invalid local image output");
      blob = new Blob([decodeMcpChartPng(output.text).buffer as ArrayBuffer], { type: "image/png" });
    } else {
      if (!["application/json", "text/csv", "text/plain"].includes(output.mimeType))
        throw new Error("Invalid local output");
      blob = new Blob([output.text], { type: output.mimeType });
    }
    const bound = { outputRef };
    return await guard.executeGuarded({
      capability: "ptpp.files.export",
      input: bound,
      request,
      summary: "保存导出文件到本机",
      diff: [{ path: "outputRef", after: outputRef }],
      includeProposalMetadata: true,
      includeRequiresConfirmation: false,
      rethrowErrors: true,
      run: async () => {
        const url = URL.createObjectURL(blob);
        try {
          const downloadId = await sendMessage("downloadFile", { url, filename: output.filename, saveAs: false });
          return { status: "queued", downloadId, outputRef, fileCreated: false };
        } finally {
          const timer = setTimeout(() => URL.revokeObjectURL(url), 60_000) as unknown as { unref?: () => void };
          timer?.unref?.();
        }
      },
      formatSuccess: (result) => result,
    });
  });
  return { descriptors, handlers };
}
