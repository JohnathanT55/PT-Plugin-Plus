import type { TMcpCommandName } from "@/shared/mcpBridge.ts";
import type { IDownloadTorrentOption } from "@/shared/types.ts";
import type { ITorrent } from "@ptd/site";

export const commandSummaries: Record<TMcpCommandName, string> = {
  "sites.open": "打开站点页面",
  "user_data.refresh": "刷新站点用户数据",
  "user_data.cancel_refresh": "取消用户数据刷新队列",
  "user_data.history_delete": "删除站点用户数据历史",
  "signin.run": "执行站点签到",
  "downloads.submit": "提交下载任务",
  "reseed.create": "创建辅种任务",
  "snapshots.create": "创建搜索快照",
  "snapshots.rename": "重命名搜索快照",
  "snapshots.delete": "删除搜索快照",
  "snapshots.clear": "清空搜索快照",
  "collections.remove": "删除收藏项目",
  "collections.toggle": "添加或取消收藏项目",
  "collections.update": "修改收藏项目",
  "collections.clear": "清空收藏项目",
  "collections.group_create": "创建收藏分组",
  "collections.group_update": "修改收藏分组",
  "collections.group_delete": "删除收藏分组",
  "collections.group_assign": "调整收藏分组成员",
  "collections.group_default": "设置默认收藏分组",
  "download_history.delete": "删除下载历史",
  "download_history.clear": "清空下载历史",
  "download_history.retry": "重新排队下载历史",
  "reseed.delete": "删除辅种任务",
  "reseed.clear": "清空辅种任务",
  "reseed.update": "修改辅种任务下载设置",
  "reseed.set_base": "切换辅种任务基准种子",
  "reseed.send": "推送辅种任务种子",
  "reseed.copy_links": "复制辅种任务链接",
  "downloaders.pause": "暂停下载器任务",
  "downloaders.resume": "继续下载器任务",
  "downloaders.delete": "删除下载器任务",
  "backups.run": "启动手动备份",
  "backups.cancel_retry": "取消备份重试",
  "backups.export": "导出备份文件",
  "backups.restore": "恢复备份数据",
  "backups.delete": "删除远程备份文件",
  "backups.cleanup": "执行备份清理",
  "backups.cleanup_resume": "继续备份清理",
  "movies.cache_clear": "清理影片资料缓存",
  "browser.open_options": "打开 PTPP 页面",
  "browser.search": "打开搜索结果页面",
  "downloader_configs.save": "保存下载器配置",
  "downloader_configs.delete": "删除下载器配置并清理绑定",
  "download_defaults.save_local": "保存默认下载目标",
  "site_configs.save": "保存站点配置",
  "site_configs.delete": "删除站点配置并清理关联",
  "site_download_profiles.save_local": "保存站点下载绑定",
  "site_download_profiles.delete_local": "删除站点下载绑定",
  "search_solutions.save": "保存搜索方案",
  "search_solutions.enabled": "调整搜索方案启用状态",
  "search_solutions.default": "设置默认搜索方案",
  "search_solutions.copy": "复制搜索方案",
  "search_solutions.delete": "删除搜索方案",
  "search_solutions.import": "导入搜索方案",
  "search_solutions.export": "导出搜索方案",
  "backup_servers.save": "保存备份服务器配置",
  "backup_servers.test": "测试备份服务器连接",
  "backup_servers.delete": "删除备份服务器配置",
};

export function commandInput(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

export function commandString(input: Record<string, unknown>, key: string, max = 500): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, max);
}

export function commandStrings(input: Record<string, unknown>, key: string, maxItems = 100): string[] {
  const value = input[key];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  const result = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map((item) => item.trim().slice(0, 500)),
    ),
  ];
  if (!result.length || result.length > maxItems) throw new Error(`${key} must contain 1-${maxItems} items`);
  return result;
}

export function commandCollectionTorrent(value: unknown): ITorrent {
  const torrent = commandInput(value);
  if (
    typeof torrent.site !== "string" ||
    (typeof torrent.id !== "string" && !Number.isFinite(torrent.id)) ||
    typeof torrent.title !== "string"
  ) {
    throw new Error("torrent is invalid");
  }
  return value as ITorrent;
}

export function commandDownloadItems(input: Record<string, unknown>): IDownloadTorrentOption[] {
  const raw = input.items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw new Error("items must contain 1-100 items");
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`items[${index}] is invalid`);
    const value = item as Record<string, unknown>;
    if (!value.torrent || typeof value.torrent !== "object" || Array.isArray(value.torrent)) {
      throw new Error(`items[${index}].torrent is invalid`);
    }
    if (typeof value.downloaderId !== "string" || !value.downloaderId.trim()) {
      throw new Error(`items[${index}].downloaderId is required`);
    }
    const addTorrentOptions =
      value.addTorrentOptions && typeof value.addTorrentOptions === "object" && !Array.isArray(value.addTorrentOptions)
        ? value.addTorrentOptions
        : undefined;
    return {
      torrent: value.torrent as IDownloadTorrentOption["torrent"],
      downloaderId: value.downloaderId.trim(),
      ...(addTorrentOptions
        ? { addTorrentOptions: addTorrentOptions as IDownloadTorrentOption["addTorrentOptions"] }
        : {}),
      ...(typeof value.localDownloadMethod === "string"
        ? { localDownloadMethod: value.localDownloadMethod as IDownloadTorrentOption["localDownloadMethod"] }
        : {}),
    };
  });
}
