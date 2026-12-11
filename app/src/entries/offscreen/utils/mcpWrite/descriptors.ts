import type { IMcpCapabilityDescriptor, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import { idSchema, idsSchema, objectSchema } from "./helpers.ts";

const retrySchema = objectSchema(
  {
    downloadIds: idsSchema,
    downloaderId: idSchema,
    savePath: { type: "string", maxLength: 500 },
    label: { type: "string", maxLength: 200 },
    autoStart: { type: "boolean" },
    intervalSeconds: { type: "integer", minimum: 0, maximum: 86_400 },
  },
  ["downloadIds"],
);

const downloaderTorrentBatchProperties = {
  downloaderId: idSchema,
  // `torrentId` remains accepted for clients that only control one task.
  torrentId: idSchema,
  torrentIds: { type: "array", items: idSchema, minItems: 1, maxItems: 100 },
};

const downloaderTorrentBatchSchema = objectSchema(downloaderTorrentBatchProperties, ["downloaderId"]);
const downloaderTorrentDeleteSchema = objectSchema(
  { ...downloaderTorrentBatchProperties, removeData: { type: "boolean" } },
  ["downloaderId"],
);

export function createWriteDescriptors(): IMcpCapabilityDescriptor[] {
  const definitions: Array<{ id: TMcpCapabilityName; description: string; inputSchema: Record<string, unknown> }> = [
    {
      id: "ptpp.sites.open",
      description: "打开选定站点或全部可用站点页面；必须明确确认。",
      inputSchema: objectSchema({ siteIds: { type: "array", items: idSchema, maxItems: 100 } }),
    },
    {
      id: "ptpp.snapshots.rename",
      description: "修改搜索快照名称；必须明确确认。",
      inputSchema: objectSchema({ snapshotId: idSchema, name: { type: "string", minLength: 1, maxLength: 240 } }, [
        "snapshotId",
        "name",
      ]),
    },
    { id: "ptpp.snapshots.clear", description: "清空全部搜索快照；必须明确确认。", inputSchema: objectSchema({}) },
    {
      id: "ptpp.collections.remove",
      description: "删除一个或多个收藏项目；必须明确确认。",
      inputSchema: objectSchema({ itemKeys: idsSchema }, ["itemKeys"]),
    },
    {
      id: "ptpp.collections.update",
      description: "修改收藏项目标题、副标题或影片 ID；必须明确确认。",
      inputSchema: objectSchema(
        {
          itemKey: idSchema,
          patch: {
            type: "object",
            properties: {
              title: { type: "string", maxLength: 240 },
              subTitle: { type: "string", maxLength: 240 },
              imdbId: { type: "string", maxLength: 32 },
              movieInfo: { type: "object" },
            },
            additionalProperties: false,
          },
        },
        ["itemKey", "patch"],
      ),
    },
    { id: "ptpp.collections.clear", description: "清空全部收藏项目；必须明确确认。", inputSchema: objectSchema({}) },
    {
      id: "ptpp.collections.group_create",
      description: "创建收藏分组；必须明确确认。",
      inputSchema: objectSchema(
        {
          name: { type: "string", minLength: 1, maxLength: 120 },
          color: { type: "string", maxLength: 32 },
          description: { type: "string", maxLength: 240 },
        },
        ["name"],
      ),
    },
    {
      id: "ptpp.collections.group_update",
      description: "修改收藏分组名称或描述；必须明确确认。",
      inputSchema: objectSchema(
        {
          groupId: idSchema,
          patch: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, maxLength: 120 },
              color: { type: "string", maxLength: 32 },
              description: { type: "string", maxLength: 240 },
            },
            additionalProperties: false,
          },
        },
        ["groupId", "patch"],
      ),
    },
    {
      id: "ptpp.collections.group_delete",
      description: "删除收藏分组；必须明确确认。",
      inputSchema: objectSchema({ groupId: idSchema }, ["groupId"]),
    },
    {
      id: "ptpp.collections.group_assign",
      description: "把收藏项目加入或移出分组；必须明确确认。",
      inputSchema: objectSchema({ itemKey: idSchema, groupId: idSchema, assigned: { type: "boolean" } }, [
        "itemKey",
        "groupId",
        "assigned",
      ]),
    },
    {
      id: "ptpp.collections.group_default",
      description: "设置默认收藏分组；必须明确确认。",
      inputSchema: objectSchema({ groupId: idSchema }, ["groupId"]),
    },
    {
      id: "ptpp.download_history.delete",
      description: "删除一条下载历史；必须明确确认。",
      inputSchema: objectSchema({ downloadId: idSchema }, ["downloadId"]),
    },
    { id: "ptpp.download_history.clear", description: "清空下载历史；必须明确确认。", inputSchema: objectSchema({}) },
    {
      id: "ptpp.download_history.retry",
      description: "按当前站点绑定或默认下载器策略重新排队下载历史；必须明确确认。",
      inputSchema: retrySchema,
    },
    {
      id: "ptpp.reseed.delete",
      description: "删除一个或多个辅种任务；必须明确确认。",
      inputSchema: objectSchema({
        taskId: idSchema,
        taskIds: { type: "array", items: idSchema, minItems: 1, maxItems: 100 },
      }),
    },
    { id: "ptpp.reseed.clear", description: "清空全部辅种任务；必须明确确认。", inputSchema: objectSchema({}) },
    {
      id: "ptpp.reseed.update",
      description: "修改辅种任务的下载器、保存目录或标签；必须明确确认。",
      inputSchema: objectSchema(
        {
          taskId: idSchema,
          downloaderId: idSchema,
          savePath: { type: "string", maxLength: 500 },
          label: { type: "string", maxLength: 200 },
          autoStart: { type: "boolean" },
        },
        ["taskId"],
      ),
    },
    {
      id: "ptpp.reseed.set_base",
      description: "切换辅种任务的基准种子并同步任务摘要；必须明确确认。",
      inputSchema: objectSchema({ taskId: idSchema, itemIndex: { type: "integer", minimum: 0, maximum: 100 } }, [
        "taskId",
        "itemIndex",
      ]),
    },
    {
      id: "ptpp.reseed.send",
      description: "推送辅种任务的基准、其余或全部种子；必须明确确认。",
      inputSchema: objectSchema({ taskId: idSchema, mode: { type: "string", enum: ["base", "others", "all"] } }, [
        "taskId",
        "mode",
      ]),
    },
    {
      id: "ptpp.reseed.copy_links",
      description: "将指定辅种任务中的种子链接复制到本机剪贴板；链接不会返回 MCP。必须明确确认。",
      inputSchema: objectSchema({ taskId: idSchema }, ["taskId"]),
    },
    {
      id: "ptpp.downloaders.pause",
      description: "暂停下载器中的一个或多个任务；必须明确确认。",
      inputSchema: downloaderTorrentBatchSchema,
    },
    {
      id: "ptpp.downloaders.resume",
      description: "继续下载器中的一个或多个任务；必须明确确认。",
      inputSchema: downloaderTorrentBatchSchema,
    },
    {
      id: "ptpp.downloaders.delete",
      description: "删除下载器中的一个或多个任务，可选择同时删除已下载文件；必须明确确认。",
      inputSchema: downloaderTorrentDeleteSchema,
    },
    {
      id: "ptpp.backups.run",
      description: "启动指定备份服务器的手动备份；必须明确确认。",
      inputSchema: objectSchema({ backupServerId: idSchema }, ["backupServerId"]),
    },
    {
      id: "ptpp.backups.cancel_retry",
      description: "取消指定备份服务器的待重试任务；必须明确确认。",
      inputSchema: objectSchema({ backupServerId: idSchema }, ["backupServerId"]),
    },
    {
      id: "ptpp.backups.delete",
      description: "删除一个或多个已列出的远程备份文件；必须明确确认。",
      inputSchema: objectSchema(
        {
          backupServerId: idSchema,
          fileKey: idSchema,
          fileKeys: { type: "array", items: idSchema, minItems: 1, maxItems: 100 },
        },
        ["backupServerId"],
      ),
    },
    {
      id: "ptpp.backups.cleanup",
      description: "按已生成的备份清理预览删除选定文件；必须明确确认。",
      inputSchema: objectSchema(
        {
          backupServerId: idSchema,
          previewToken: idSchema,
          fileKeys: idsSchema,
          includeLegacyOnce: { type: "boolean" },
        },
        ["backupServerId", "previewToken", "fileKeys"],
      ),
    },
    {
      id: "ptpp.backups.cleanup_resume",
      description: "继续一个中断的备份清理任务；必须明确确认。",
      inputSchema: objectSchema({ backupServerId: idSchema, runId: idSchema }, ["backupServerId", "runId"]),
    },
  ];

  return definitions.map(({ id, description, inputSchema }) => ({
    id,
    version: 1,
    kind: "action",
    sensitivity: "private",
    description,
    confirmation: "required",
    inputSchema,
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  }));
}
