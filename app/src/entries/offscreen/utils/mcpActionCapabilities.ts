import type { IMcpCapabilityDescriptor, TMcpCapabilityName, IMcpToolRequest } from "@/shared/mcpBridge.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";

type JsonObject = Record<string, unknown>;

interface Options {
  confirmationStore: McpConfirmationStore;
}

const snapshotInputSchema = {
  type: "object",
  properties: {
    snapshotId: { type: "string", minLength: 1, maxLength: 200 },
  },
  required: ["snapshotId"],
  additionalProperties: false,
};

/**
 * Confirmation-protected actions that operate on local PTPP state.
 *
 * Actions deliberately live in a separate registry from read projections so
 * the standard MCP adapter can route them through `ptpp_action` and clients
 * can clearly distinguish a state change from a query.  The extension owns
 * the one-time token; the adapter never creates or guesses one.
 */
export function createMcpActionCapabilities(sendMessage: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const actionDefinitions = [
    {
      id: "ptpp.snapshots.open" as TMcpCapabilityName,
      description: "在 PTPP 搜索结果页打开一个本地搜索快照。",
      inputSchema: snapshotInputSchema,
      confirmation: "none" as const,
    },
    {
      id: "ptpp.snapshots.delete" as TMcpCapabilityName,
      description: "删除一个本地搜索快照；必须在 PTPP 中明确确认后执行。",
      inputSchema: snapshotInputSchema,
      confirmation: "required" as const,
    },
  ] as const;
  const descriptors: IMcpCapabilityDescriptor[] = actionDefinitions.map(({ id, description, inputSchema, confirmation }) => ({
    id,
    version: 1 as const,
    kind: "action" as const,
    sensitivity: "private" as const,
    description,
    confirmation,
    inputSchema,
    outputSchema: { type: "object" },
    maxResultBytes: 16_384,
  }));

  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const snapshotOpenId = "ptpp.snapshots.open" as TMcpCapabilityName;
  handlers.set(snapshotOpenId, async (input) => {
    const value = input && typeof input === "object" ? input as JsonObject : {};
    const snapshotId = typeof value.snapshotId === "string" ? value.snapshotId.trim().slice(0, 200) : "";
    if (!snapshotId) throw new Error("snapshotId is required");
    const storage = await sendMessage("getExtStorage", "searchResultSnapshot") as Record<string, unknown> | undefined;
    if (!storage || !Object.prototype.hasOwnProperty.call(storage, snapshotId)) return { status: "not_found", snapshotId };
    await sendMessage("openOptionsPage", { path: "/search-entity", query: { snapshot: snapshotId } });
    return { status: "opened", snapshotId };
  });
  const snapshotDeleteId = "ptpp.snapshots.delete" as TMcpCapabilityName;
  handlers.set(snapshotDeleteId, async (input, request) => {
    const value = input && typeof input === "object" ? input as JsonObject : {};
    const snapshotId = typeof value.snapshotId === "string" ? value.snapshotId.trim().slice(0, 200) : "";
    if (!snapshotId) throw new Error("snapshotId is required");

    const storage = await sendMessage("getExtStorage", "searchResultSnapshot") as Record<string, unknown> | undefined;
    if (!storage || !Object.prototype.hasOwnProperty.call(storage, snapshotId)) {
      return { status: "not_found", snapshotId };
    }

    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, snapshotDeleteId, { snapshotId }) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(
        snapshotDeleteId,
        { snapshotId },
        "删除搜索快照",
        [{ path: "snapshotId", before: snapshotId, after: "删除" }],
      );
      return {
        status: "confirmation_required",
        confirmationId: pending.confirmationId,
        expiresAt: pending.expiresAt,
        summary: pending.summary,
        requiresConfirmation: true,
      };
    }

    await sendMessage("executePtpCommand", { command: "snapshots.delete", input: { snapshotId }, source: "mcp" });
    return { status: "deleted", snapshotId };
  });

  return { descriptors, handlers };
}
