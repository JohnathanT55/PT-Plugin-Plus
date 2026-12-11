import { sendMessage } from "@/messages.ts";
import type { TMcpCommandName } from "@/shared/mcpBridge.ts";
import { BackupFields, type IRestoreOptions, type TBackupFields } from "@/shared/types.ts";
import type { IBackupData } from "@ptd/backupServer";
import type { createMcpBackupCommandService } from "../mcpBackupService.ts";
import { executeConfigurationCommand } from "../mcpConfigurationService.ts";
import { commandString, commandStrings } from "./helpers.ts";

export async function executeBackupsAndConfigCommand(
  command: TMcpCommandName,
  value: Record<string, unknown>,
  backupCommandService: ReturnType<typeof createMcpBackupCommandService>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (command) {
    case "backups.run": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("runBackup", { backupServerId, trigger: "manual" });
      return { handled: true, result: { status: "queued", backupServerId, queued: result === true } };
    }
    case "backups.cancel_retry": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("cancelBackupRetry", backupServerId);
      return {
        handled: true,
        result: { status: result === true ? "executed" : "no_change", backupServerId, cancelled: result === true },
      };
    }
    case "backups.export": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const fields = Array.isArray(value.backupFields)
        ? value.backupFields
            .filter(
              (field): field is TBackupFields =>
                typeof field === "string" && (BackupFields as readonly string[]).includes(field),
            )
            .slice(0, BackupFields.length)
        : [];
      const trigger = value.trigger === "interval" || value.trigger === "userDataRefresh" ? value.trigger : "manual";
      const result = await sendMessage("exportBackupData", { backupServerId, backupFields: fields, trigger });
      const exported = result && typeof result === "object" ? (result as unknown as Record<string, unknown>) : {};
      return {
        handled: true,
        result: {
          status: exported.ok === true ? "executed" : "failed",
          local: exported.local === true,
          verifiedRemote: exported.verifiedRemote === true,
        },
      };
    }
    case "backups.restore": {
      const restoreData = value.restoreData;
      if (!restoreData || typeof restoreData !== "object" || Array.isArray(restoreData)) {
        throw new Error("restoreData is required");
      }
      const rawOptions =
        value.restoreOptions && typeof value.restoreOptions === "object" && !Array.isArray(value.restoreOptions)
          ? (value.restoreOptions as Record<string, unknown>)
          : {};
      const restoreOptions: IRestoreOptions = {
        fields: Array.isArray(rawOptions.fields)
          ? rawOptions.fields.filter(
              (field): field is TBackupFields =>
                typeof field === "string" && (BackupFields as readonly string[]).includes(field),
            )
          : undefined,
        expandCookieMinutes:
          typeof rawOptions.expandCookieMinutes === "number" && Number.isFinite(rawOptions.expandCookieMinutes)
            ? Math.max(-1, Math.min(525_600, rawOptions.expandCookieMinutes))
            : undefined,
        keepExistUserInfo:
          typeof rawOptions.keepExistUserInfo === "boolean" ? rawOptions.keepExistUserInfo : undefined,
      };
      await sendMessage("restoreBackupData", { restoreData: restoreData as IBackupData, restoreOptions });
      return { handled: true, result: { status: "executed", fields: restoreOptions.fields ?? [] } };
    }
    case "backups.delete": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const path = commandString(value, "path", 2_000);
      const deleted = await sendMessage("deleteBackupHistory", { backupServerId, path });
      return { handled: true, result: { status: deleted === true ? "executed" : "not_found", backupServerId } };
    }
    case "backups.cleanup": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const previewToken = commandString(value, "previewToken", 240);
      const paths = commandStrings(value, "paths", 100);
      const result = await sendMessage("executeBackupCleanup", {
        backupServerId,
        previewToken,
        paths,
        includeLegacyOnce: value.includeLegacyOnce === true,
      });
      return {
        handled: true,
        result: {
          status:
            result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed",
          ...(result && typeof result === "object"
            ? {
                deletedCount: result.deletedCount,
                failedCount: result.failedCount,
                skippedCount: result.skippedCount,
              }
            : {}),
        },
      };
    }
    case "backups.cleanup_resume": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const runId = commandString(value, "runId", 240);
      const result = await sendMessage("resumeBackupCleanup", { backupServerId, runId });
      return {
        handled: true,
        result: {
          status:
            result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed",
          ...(result && typeof result === "object"
            ? {
                deletedCount: result.deletedCount,
                failedCount: result.failedCount,
                skippedCount: result.skippedCount,
              }
            : {}),
        },
      };
    }
    case "downloader_configs.save":
    case "downloader_configs.delete":
    case "download_defaults.save_local":
    case "site_configs.save":
    case "site_configs.delete":
    case "site_download_profiles.save_local":
    case "site_download_profiles.delete_local":
    case "search_solutions.save":
    case "search_solutions.enabled":
    case "search_solutions.default":
    case "search_solutions.copy":
    case "search_solutions.delete":
    case "search_solutions.import":
    case "search_solutions.export":
      return {
        handled: true,
        result: await executeConfigurationCommand(command, value, (type, data) => sendMessage(type as any, data as any)),
      };
    case "backup_servers.save":
    case "backup_servers.test":
    case "backup_servers.delete":
      return { handled: true, result: await backupCommandService.execute(command, value) };
    default:
      return { handled: false };
  }
}
