import type { TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { projectBackupFile, projectBackupPreview } from "../mcpBackupProjection.ts";
import {
  type IMcpBusinessCapabilityDef,
  type TMcpHandler,
  type TMcpMessage,
  objectSchema,
  pagedOutputSchema,
  paginate,
  paginationProperties,
} from "./schemas.ts";

export const opsReadDefinitions: IMcpBusinessCapabilityDef[] = [
  {
    id: "ptpp.downloaders.list",
    kind: "query",
    description: "读取下载器的非敏感配置摘要。",
    inputSchema: objectSchema(paginationProperties),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.downloaders.status",
    kind: "query",
    description: "读取下载器实时状态。",
    inputSchema: objectSchema({ downloaderId: { type: "string", minLength: 1 } }, ["downloaderId"]),
    outputSchema: { type: "object" },
  },
  {
    id: "ptpp.backups.list",
    kind: "query",
    description: "读取备份服务器摘要。",
    inputSchema: objectSchema(paginationProperties),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.backups.history",
    kind: "query",
    description: "读取备份历史摘要，不返回路径或配置。",
    inputSchema: objectSchema({ backupServerId: { type: "string", minLength: 1 }, ...paginationProperties }, [
      "backupServerId",
    ]),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.backups.files",
    kind: "query",
    description: "读取远程备份文件的分类摘要，不返回文件名、路径、凭据或备份内容。",
    inputSchema: objectSchema(
      {
        backupServerId: { type: "string", minLength: 1 },
        disposition: { enum: ["keep", "candidate", "protected"] },
        classification: { enum: ["automatic", "manual", "legacy", "otherServer", "temporary", "unverified"] },
        ...paginationProperties,
      },
      ["backupServerId"],
    ),
    outputSchema: pagedOutputSchema,
  },
  {
    id: "ptpp.backups.cleanup_preview",
    kind: "query",
    description: "按当前保留策略预览可清理的备份文件，不执行删除。",
    inputSchema: objectSchema(
      { backupServerId: { type: "string", minLength: 1 }, includeLegacyOnce: { type: "boolean" } },
      ["backupServerId"],
    ),
    outputSchema: { type: "object" },
  },
];

export function registerOpsReadHandlers(handlers: Map<TMcpCapabilityName, TMcpHandler>, sendMessage: TMcpMessage) {
  handlers.set("ptpp.downloaders.list", async (input) => {
    const list = (await sendMessage("getDownloaderList")) as Array<{
      id: string;
      name: string;
      type: string;
      enabled: boolean;
    }>;
    return paginate(
      list.map(({ id, name, type, enabled }) => ({ id, name, type, enabled })),
      input,
    );
  });

  handlers.set("ptpp.downloaders.status", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).downloaderId === "string"
        ? (input as any).downloaderId
        : "";
    if (!id) throw new Error("downloaderId is required");
    return { downloaderId: id, status: await sendMessage("getDownloaderStatus", id) };
  });

  handlers.set("ptpp.backups.list", async (input) => {
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const list = Object.values(metadata?.backupServers ?? {}).map((server: any) => ({
      id: server.id,
      name: server.name,
      type: server.type,
      enabled: server.enabled,
      backupFields: server.backupFields,
    }));
    return paginate(list, input);
  });

  handlers.set("ptpp.backups.history", async (input) => {
    const id =
      input && typeof input === "object" && typeof (input as any).backupServerId === "string"
        ? (input as any).backupServerId
        : "";
    if (!id) throw new Error("backupServerId is required");
    const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
    const history = metadata?.backupServers?.[id]?.backupHistory ?? [];
    return paginate(
      history.map((item: any) => ({
        id: item.id,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        durationMs: item.durationMs,
        status: item.status,
        trigger: item.trigger,
        retryIndex: item.retryIndex,
        fields: item.fields,
        cleanup: item.cleanup,
        error: item.error,
      })),
      input,
    );
  });

  handlers.set("ptpp.backups.files", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const id = typeof value.backupServerId === "string" ? value.backupServerId.trim() : "";
    if (!id) throw new Error("backupServerId is required");
    const raw = await sendMessage("getBackupHistory", id);
    const files = (Array.isArray(raw) ? raw : []).map(projectBackupFile);
    const disposition = typeof value.disposition === "string" ? value.disposition : "";
    const classification = typeof value.classification === "string" ? value.classification : "";
    const filtered = files.filter(
      (file) =>
        (!disposition || file.disposition === disposition) &&
        (!classification || file.classification === classification),
    );
    return paginate(filtered, input);
  });

  handlers.set("ptpp.backups.cleanup_preview", async (input) => {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const id = typeof value.backupServerId === "string" ? value.backupServerId.trim() : "";
    if (!id) throw new Error("backupServerId is required");
    return projectBackupPreview(
      await sendMessage("previewBackupCleanup", {
        backupServerId: id,
        includeLegacyOnce: value.includeLegacyOnce === true,
      }),
    );
  });
}
