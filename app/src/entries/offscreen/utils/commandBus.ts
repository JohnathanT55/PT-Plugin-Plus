import { onMessage, sendMessage } from "@/messages.ts";
import type { IMcpCommandRequest, TMcpCommandName } from "@/shared/mcpBridge.ts";
import { entityList, getBackupServer, getBackupServerMetaData } from "@ptd/backupServer";

import { executeBackupsAndConfigCommand } from "./commandBus/backupsAndConfig.ts";
import { executeContentAndCollectionCommand } from "./commandBus/contentAndCollection.ts";
import { executeDownloadsAndReseedCommand } from "./commandBus/downloadsAndReseed.ts";
import { commandInput, commandSummaries } from "./commandBus/helpers.ts";
import { createMcpBackupCommandService } from "./mcpBackupService.ts";
import { classifyMcpOperationOutcome, McpOperationService } from "./mcpOperationService.ts";

export { commandSummaries };

export const operationService = new McpOperationService({
  load: async () => await sendMessage("getExtStorage", "mcpOperations"),
  save: async (snapshot) => {
    await sendMessage("setExtStorage", { key: "mcpOperations", value: snapshot });
  },
  retentionDays: 30,
  maxRecords: 2_000,
});

export const backupCommandService = createMcpBackupCommandService(
  (type, data) => sendMessage(type as any, data as any),
  {
    getMetadata: (type) => getBackupServerMetaData(type),
    serverTypes: entityList,
    testServer: async (server) => await (await getBackupServer(server)).ping(),
  },
);

async function executeLocalCommand(command: TMcpCommandName, input: unknown): Promise<unknown> {
  const value = commandInput(input);
  const contentResult = await executeContentAndCollectionCommand(command, value);
  if (contentResult.handled) return contentResult.result;

  const downloadResult = await executeDownloadsAndReseedCommand(command, value);
  if (downloadResult.handled) return downloadResult.result;

  const backupResult = await executeBackupsAndConfigCommand(command, value, backupCommandService);
  if (backupResult.handled) return backupResult.result;

  throw new Error("Unsupported PTPP command");
}

let reseedMutationTail: Promise<unknown> = Promise.resolve();

export function executeCommand(command: TMcpCommandName, input: unknown) {
  if (
    command !== "reseed.create" &&
    command !== "reseed.update" &&
    command !== "reseed.set_base" &&
    command !== "reseed.delete" &&
    command !== "reseed.clear"
  ) {
    return executeLocalCommand(command, input);
  }
  // All UI/MCP mutations read and replace the same storage object.
  const execution = reseedMutationTail.then(() => executeLocalCommand(command, input));
  reseedMutationTail = execution.catch(() => undefined);
  return execution;
}

export async function handleExecutePtpCommand(data: IMcpCommandRequest): Promise<unknown> {
  const requestedCommand = data?.command;
  if (typeof requestedCommand !== "string" || !Object.hasOwn(commandSummaries, requestedCommand)) {
    throw new Error("Unknown PTPP command");
  }
  const command = requestedCommand as TMcpCommandName;
  const source = data.source ?? "ui";
  const input = data.input;
  const capability = `ptpp.command.${command}`;
  // MCP action handlers already have the durable proposal/execute wrapper.
  // UI and scheduler calls enter here after their own visible confirmation.
  if (source === "mcp" || source === "ai") return await executeCommand(command, input);
  try {
    const result = await executeCommand(command, input);
    const classified = classifyMcpOperationOutcome(result);
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: classified.status,
      ...(classified.result ? { result: classified.result } : {}),
      ...(classified.error ? { error: classified.error } : {}),
    });
    return result;
  } catch (error) {
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: "failed",
      error: { code: "action_failed", message: "操作未成功，请在对应页面核对业务状态。" },
    });
    throw error;
  }
}

onMessage("executePtpCommand", async ({ data }) => await handleExecutePtpCommand(data));
