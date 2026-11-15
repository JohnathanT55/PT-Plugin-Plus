import { nanoid } from "nanoid";
import { defineStore } from "pinia";
import { isEmpty, set } from "es-toolkit/compat";
import {
  getHostFromUrl,
  getDefinedSiteMetadata,
  type ISearchCategories,
  type ISearchEntryRequestConfig,
  type ISiteMetadata,
  type ISiteUserConfig,
  type TSiteHost,
  type TSiteID,
} from "@ptd/site";

import {
  BackupFields,
  IDefaultDownloaderConfig,
  IBackupServerMetadata,
  IDownloaderMetadata,
  IMediaServerMetadata,
  IMetadataPiniaStorageSchema,
  ISearchSolution,
  TDownloaderKey,
  TMediaServerKey,
  TSearchSnapshotKey,
  TSolutionKey,
  ISearchSolutionMetadata,
  ISiteDownloadProfile,
} from "@/shared/types.ts";
import { normalizeBackupFields, repairBackupServerRecordIds } from "@foundation/backup/policy";
import {
  createBackupVerificationKey,
  normalizeBackupRetentionPolicy,
  normalizeBackupVerificationKey,
  normalizeUuid,
} from "@foundation/backup/retention";
import { sendMessage } from "@/messages.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { normalizeSiteSignInRecord } from "@/shared/siteSignIn.ts";

type TSimplePatchFieldKey = keyof Pick<
  IMetadataPiniaStorageSchema,
  "sites" | "solutions" | "snapshots" | "downloaders" | "mediaServers" | "backupServers"
>;

export const useMetadataStore = defineStore("metadata", {
  persistWebExt: {
    afterRestore: (context) => {
      const state = context.store.$state as IMetadataPiniaStorageSchema;
      let needsSave = repairBackupServerRecordIds(state.backupServers);
      for (const [siteId, record] of Object.entries(state.siteSignIns ?? {})) {
        const normalized = normalizeSiteSignInRecord(record);
        if (JSON.stringify(normalized) !== JSON.stringify(record)) {
          state.siteSignIns[siteId] = normalized;
          needsSave = true;
        }
      }
      for (const server of Object.values(state.backupServers ?? {})) {
        const normalized = normalizeBackupFields(server.backupFields, server.backupFieldsVersion, BackupFields);
        if (normalized.changed) {
          server.backupFields = normalized.fields as IBackupServerMetadata["backupFields"];
          server.backupFieldsVersion = normalized.version;
          needsSave = true;
        }
        if (!normalizeUuid(server.backupNamespaceId ?? "")) {
          server.backupNamespaceId = crypto.randomUUID();
          needsSave = true;
        }
        if (!normalizeBackupVerificationKey(server.backupVerificationKey ?? "")) {
          server.backupVerificationKey = createBackupVerificationKey();
          needsSave = true;
        }
        const retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
        if (JSON.stringify(retentionPolicy) !== JSON.stringify(server.retentionPolicy)) {
          server.retentionPolicy = retentionPolicy;
          needsSave = true;
        }
      }
      if (needsSave) context.store.$save();
    },
  },
  state: (): IMetadataPiniaStorageSchema => ({
    sites: {},
    solutions: {},
    snapshots: {},
    downloaders: {},
    mediaServers: {},
    backupServers: {},

    defaultSolutionId: "default",
    defaultDownloader: {},
    siteDownloadProfiles: {},

    lastSearchFilter: "",
    lastUserInfo: {},
    siteSignIns: {},
    lastDownloader: {},
    lastKeepUpload: {},
    lastUserInfoAutoFlushAt: 0,

    siteHostMap: {},
    siteNameMap: {},
  }),

  getters: {
    getAddedSiteIds(state) {
      return Object.keys(state.sites);
    },

    getAddedSites(state) {
      return Object.entries(state.sites).map(([siteId, metadata]) => {
        return { ...metadata, id: siteId };
      });
    },

    getSortedAddedSites(state): Array<ISiteUserConfig & { id: string }> {
      return this.getAddedSites.sort((a, b) => {
        return (b.sortIndex ?? 0) - (a.sortIndex ?? 0);
      });
    },

    getSitesGroupData(state) {
      const sitesGroupData: Record<string, TSiteID[]> = {};
      for (const siteId in state.sites) {
        const site = state.sites[siteId];
        if (site.groups) {
          for (const group of site.groups) {
            sitesGroupData[group] ??= [];
            sitesGroupData[group].push(siteId);
          }
        }
      }
      return sitesGroupData;
    },

    getSiteMetadata(state) {
      return async (siteId: TSiteID): Promise<ISiteMetadata> => {
        return await getDefinedSiteMetadata(siteId);
      };
    },

    getSiteUserConfig(state) {
      return async (siteId: TSiteID, flush: boolean = false): Promise<ISiteUserConfig> => {
        const siteUserConfig = state.sites[siteId] ?? {};
        if (flush || isEmpty(siteUserConfig)) {
          return await sendMessage("getSiteUserConfig", { siteId, flush });
        }
        return siteUserConfig;
      };
    },

    getSiteMergedMetadata(state) {
      return async <T extends keyof ISiteMetadata>(
        siteId: TSiteID,
        field: T,
        defaultValue?: ISiteMetadata[T],
      ): Promise<ISiteMetadata[T]> => {
        const siteConfig = await this.getSiteUserConfig(siteId);
        if (siteConfig.merge?.[field]) {
          return siteConfig.merge[field];
        }
        const siteMetadata = await this.getSiteMetadata(siteId);
        return siteMetadata[field] ?? (defaultValue as ISiteMetadata[T]);
      };
    },

    getSiteName(state) {
      return async (siteId: TSiteID): Promise<string> => {
        return await this.getSiteMergedMetadata(siteId, "name", siteId);
      };
    },

    getSiteUrl(state) {
      return async (siteId: TSiteID): Promise<string> => {
        const siteConfig = await this.getSiteUserConfig(siteId);
        if (siteConfig.url) {
          return siteConfig.url;
        }
        const siteMetadata = await this.getSiteMetadata(siteId);
        return siteMetadata.urls?.[0] ?? "#";
      };
    },

    getSiteCategory(state) {
      return async (siteId: TSiteID, categoryKey?: string): Promise<ISearchCategories | ISearchCategories[]> => {
        const siteMetadataCategory = await this.getSiteMergedMetadata(siteId, "category", []);
        if (categoryKey) {
          return siteMetadataCategory?.find((x) => x.key === categoryKey) as ISearchCategories;
        }
        return siteMetadataCategory as ISearchCategories[];
      };
    },

    getSiteCategoryName(state) {
      return async (siteId: TSiteID, categoryKey: string): Promise<string> => {
        const siteMetadataCategory = (await this.getSiteCategory(siteId, categoryKey)) as ISearchCategories;
        return siteMetadataCategory?.name ?? categoryKey;
      };
    },

    getSiteCategoryOptionName(state) {
      return async (
        siteId: TSiteID,
        categoryKey: string,
        optionKey: string | number | (string | number)[],
      ): Promise<string> => {
        const siteMetadataCategory = (await this.getSiteCategory(siteId, categoryKey)) as ISearchCategories;
        const options = siteMetadataCategory?.options ?? [];
        if (Array.isArray(optionKey)) {
          return optionKey.map((v) => options.find((o) => o.value === v)?.name ?? v).join(", ");
        } else {
          return options.find((o) => o.value === optionKey)?.name ?? (optionKey as string);
        }
      };
    },

    getSearchSolutionIds(state) {
      return Object.keys(state.solutions);
    },

    getSearchSolutions(state) {
      return Object.values(state.solutions);
    },

    getSiteDefaultSearchSolution(state) {
      // 如果站点 isDead 或者 isOffline 则不返回搜索方案（ undefined ），调用该方法的地方需要额外判断
      return async (siteId: TSiteID): Promise<Record<string, ISearchEntryRequestConfig> | undefined> => {
        const siteUserConfig = state.sites[siteId];
        const siteMetadata = await getDefinedSiteMetadata(siteId);

        if (siteUserConfig.isOffline || siteMetadata.isDead || siteUserConfig.allowSearch === false) {
          return;
        }

        let searchEntries = siteMetadata.searchEntry ?? { default: {} };
        for (const [key, value] of Object.entries(siteUserConfig?.merge?.searchEntry ?? {})) {
          if (searchEntries[key] && typeof value.enabled === "boolean") {
            /**
             * 由于我们需要通过 sendMessage 向 offscreen 发送搜索方案，然而 sendMessage 不支持 Function 等复杂类型，
             * 所以我们这里只传递 id, name, enabled，其他的搜索方案的内容在 站点实例里面组合
             */
            searchEntries[key] = { id: key, name: searchEntries[key].name, enabled: value.enabled };
          }
        }
        return searchEntries;
      };
    },

    getSearchSolution(state) {
      return async (
        solutionId: TSolutionKey | `site:${string}` | "default" | "all",
      ): Promise<ISearchSolutionMetadata> => {
        // 首先判断是否是约定的 "all"  "default"  "site:xxx,xxx" 站点搜索方案
        if (
          // 全部站点
          solutionId === "all" ||
          (solutionId === "default" && state.defaultSolutionId === "default") ||
          // 特定站点
          solutionId.startsWith("site:")
        ) {
          const solutions: ISearchSolution[] = [];

          let addedSiteIds = Object.keys(state.sites);
          if (solutionId.startsWith("site:")) {
            addedSiteIds = solutionId
              .slice(5) //  /^site:/
              .split(",")
              .map((id) => id.trim());
          }

          for (const siteId of addedSiteIds) {
            const searchEntries = await this.getSiteDefaultSearchSolution(siteId);
            if (searchEntries) {
              solutions.push({ id: "default", siteId, searchEntries });
            }
          }

          return {
            name: "all",
            id: solutionId.startsWith("site:") ? (solutionId as `site:${string}`) : "all",
            sort: 0,
            enabled: true,
            isDefault: true,
            createdAt: 0,
            solutions,
          };
        } else if (solutionId === "default") {
          // 如果 solutionId 是 "default"，则使用默认的搜索方案 ID
          solutionId = state.defaultSolutionId;
        }

        // 对于已经存在的搜索方案，其中如果有 id === "default" 的特殊情况，将其动态解开
        let solution = state.solutions[solutionId] as ISearchSolutionMetadata;
        let solutionItems = [];
        for (const solutionItem of solution.solutions) {
          const siteUserConfig = state.sites[solutionItem.siteId];
          if (!siteUserConfig || siteUserConfig.isOffline || siteUserConfig.allowSearch === false) {
            continue;
          }
          if (solutionItem.id === "default") {
            const searchEntries = await this.getSiteDefaultSearchSolution(solutionItem.siteId);
            if (searchEntries) {
              solutionItem.searchEntries = searchEntries;
              solutionItems.push(solutionItem);
            }
          } else {
            solutionItems.push(solutionItem);
          }
        }

        solution.solutions = solutionItems;
        return solution;
      };
    },

    getSearchSolutionName(state) {
      return (solutionId: TSolutionKey): string => {
        if (solutionId === "all") {
          return "全站"; // FIXME i18n
        }

        return state.solutions[solutionId]?.name ?? solutionId;
      };
    },

    getSearchSnapshotList(state) {
      return Object.values(state.snapshots);
    },

    getSearchSnapshotData(state) {
      return async (id: TSearchSnapshotKey) => {
        const snapshotInfo = state.snapshots[id];
        if (snapshotInfo?.id) {
          return await sendMessage("getSearchResultSnapshotData", id);
        } else {
          const runtimeStorage = useRuntimeStore();
          runtimeStorage.showSnakebar("未找到该搜索快照...", { color: "error" });
          return;
        }
      };
    },

    getDownloaderIds(state) {
      return Object.keys(state.downloaders);
    },

    getDownloaders(state) {
      return Object.values(state.downloaders);
    },

    getEnabledDownloaders(state) {
      return Object.values(state.downloaders).filter((downloader) => downloader.enabled);
    },

    getSortedEnabledDownloaders(state): Array<IDownloaderMetadata> {
      return this.getEnabledDownloaders.sort((a, b) => {
        return (b.sortIndex ?? 0) - (a.sortIndex ?? 0);
      });
    },

    getEnabledDownloadersBySite(state) {
      return (siteId: string): IDownloaderMetadata[] => {
        const configStore = useConfigStore();
        if (!configStore.download.allowDownloaderFilterForSite) {
          return this.getEnabledDownloaders;
        }
        return this.getEnabledDownloaders.filter((d) => !d.excludedSites?.includes(siteId));
      };
    },

    getSortedEnabledDownloadersBySite(state) {
      return (siteId: string): IDownloaderMetadata[] => {
        return [...this.getEnabledDownloadersBySite(siteId)].sort((a, b) => {
          return (b.sortIndex ?? 0) - (a.sortIndex ?? 0);
        });
      };
    },

    getSiteDownloadProfile(state) {
      return (siteId: string): ISiteDownloadProfile =>
        state.siteDownloadProfiles[siteId] ?? { siteId, byDownloader: {} };
    },

    getMediaServerIds(state) {
      return Object.keys(state.mediaServers);
    },

    getMediaServers(state) {
      return Object.values(state.mediaServers);
    },

    getEnabledMediaServers(state) {
      return Object.values(state.mediaServers).filter((mediaServer) => mediaServer.enabled);
    },

    getBackupServerIds(state) {
      return Object.keys(state.backupServers);
    },

    getBackupServers(state) {
      return Object.entries(state.backupServers).map(([serverId, server]) =>
        server.id === serverId ? server : { ...server, id: serverId },
      );
    },
  },
  actions: {
    async simplePatch<
      Field extends TSimplePatchFieldKey,
      Id extends keyof IMetadataPiniaStorageSchema[Field],
      Key extends keyof IMetadataPiniaStorageSchema[Field][Id],
      Value extends IMetadataPiniaStorageSchema[Field][Id][Key],
    >(schemaKey: Field, id: Id, key: Key | string, value: Value | any) {
      if (schemaKey === "sites" || schemaKey === "downloaders") {
        const current = (this[schemaKey] as Record<string, any>)[String(id)];
        if (!current) return;
        const next = structuredClone(current);
        set(next, key as string, value);
        delete next.valid;
        await sendMessage("executePtpCommand", {
          command: schemaKey === "sites" ? "site_configs.save" : "downloader_configs.save",
          input: schemaKey === "sites" ? { siteId: String(id), config: next } : { config: next },
          source: "ui",
        });
        return;
      }
      set(this[schemaKey][id], key, value);
      if (schemaKey === "backupServers" && key === "enabled" && value === false) {
        await this.$save();
        await sendMessage("executePtpCommand", { command: "backups.cancel_retry", input: { backupServerId: String(id) }, source: "ui" }).catch(() => false);
        return;
      }
      await this.$save();
    },

    async addSite(siteId: TSiteID, siteConfig: ISiteUserConfig, options?: { reBuildMap?: boolean }) {
      const { reBuildMap = true } = options ?? {};

      delete siteConfig.valid;
      // One-click import temporarily places a candidate in storage while it
      // probes the site. Keep that transient path local; committed edits use
      // the same command as the MCP capability and are operation-audited.
      if (reBuildMap) {
        await sendMessage("executePtpCommand", {
          command: "site_configs.save",
          input: { siteId, config: siteConfig },
          source: "ui",
        });
        return;
      }
      this.sites[siteId] = siteConfig;
      await this.$save();
    },

    async removeSite(siteId: TSiteID, options?: { reBuildMap?: boolean }) {
      const { reBuildMap = true } = options ?? {};

      if (reBuildMap) {
        await sendMessage("executePtpCommand", { command: "site_configs.delete", input: { siteId }, source: "ui" } as any);
        return;
      }
      delete this.sites[siteId];
      delete this.siteDownloadProfiles[siteId];
      await this.$save();
    },

    /**
     * 在添加、编辑站点时调用，重新生成 host 对站点的映射，
     * 便于 content-script 等其他地方通过 (await extStorage.getItem('metadata')).siteHostMap[host] 获取站点 ID
     */
    async buildSiteHostMap() {
      const siteHostMap: Record<TSiteHost, TSiteID> = {};
      for (const siteId in this.sites) {
        const site = this.sites[siteId];
        if (site.url) {
          siteHostMap[getHostFromUrl(site.url)] = siteId;
        }
        const urls = await this.getSiteMergedMetadata(siteId, "urls", []);
        if (urls.length > 0) {
          for (const url of urls) {
            siteHostMap[getHostFromUrl(url)] = siteId;
          }
        }
        const legacyUrls = (await this.getSiteMergedMetadata(siteId, "legacyUrls", []))!;
        if (legacyUrls.length > 0) {
          for (const url of legacyUrls) {
            siteHostMap[getHostFromUrl(url)] = siteId;
          }
        }
      }
      this.siteHostMap = siteHostMap;
    },

    async buildSiteNameMap() {
      const siteNameMap: Record<TSiteID, string> = {};
      for (const siteId in this.sites) {
        siteNameMap[siteId] = await this.getSiteName(siteId);
      }
      this.siteNameMap = siteNameMap;
    },

    async buildSiteMapCache(save: boolean = false) {
      await this.buildSiteNameMap();
      await this.buildSiteHostMap();

      if (save) {
        await this.$save();
      }
    },

    async addSearchSolution(solution: ISearchSolutionMetadata) {
      await sendMessage("executePtpCommand", {
        command: "search_solutions.save",
        input: { solution },
        source: "ui",
      });
    },

    async removeSearchSolution(solutionId: TSolutionKey) {
      await sendMessage("executePtpCommand", { command: "search_solutions.delete", input: { solutionId }, source: "ui" } as any);
    },

    async setSearchSolutionEnabled(solutionId: TSolutionKey, enabled: boolean) {
      await sendMessage("executePtpCommand", { command: "search_solutions.enabled", input: { solutionId, enabled }, source: "ui" } as any);
    },

    async setDefaultSearchSolution(solutionId: TSolutionKey | null) {
      await sendMessage("executePtpCommand", { command: "search_solutions.default", input: { solutionId }, source: "ui" } as any);
    },

    async copySearchSolution(solutionId: TSolutionKey, name: string) {
      return await sendMessage("executePtpCommand", { command: "search_solutions.copy", input: { solutionId, name }, source: "ui" } as any);
    },

    async importSearchSolutions(solutions: unknown) {
      return await sendMessage("executePtpCommand", { command: "search_solutions.import", input: { solutions }, source: "ui" } as any);
    },

    async exportSearchSolutions(solutionIds: TSolutionKey[]) {
      return await sendMessage("executePtpCommand", { command: "search_solutions.export", input: { solutionIds, local: true }, source: "ui" } as any);
    },

    async saveSearchSnapshotData(name: string) {
      const runtimeStorage = useRuntimeStore();
      const searchSnapshotData = runtimeStorage.search;

      if (searchSnapshotData.isSearching) {
        runtimeStorage.showSnakebar("你不能创建一个正在搜索中的快照...", { color: "error" });
        return;
      }

      const snapshotId = nanoid();
      const snapshot = {
        id: snapshotId,
        name,
        createdAt: Date.now(),
        recordCount: searchSnapshotData.searchResult.length,
      };

      await sendMessage("executePtpCommand", {
        command: "snapshots.create",
        input: { snapshotId, name, data: searchSnapshotData },
        source: "ui",
      });
      this.snapshots[snapshotId] = snapshot;
      await this.$save();
    },

    async editSearchSnapshotDataName(id: TSearchSnapshotKey, name: string) {
      this.snapshots[id].name = name;
      await sendMessage("executePtpCommand", { command: "snapshots.rename", input: { snapshotId: id, name }, source: "ui" });
      await this.$save();
    },

    async removeSearchSnapshotData(id: TSearchSnapshotKey) {
      delete this.snapshots[id]; // 删除搜索快照元数据
      await sendMessage("executePtpCommand", { command: "snapshots.delete", input: { snapshotId: id }, source: "ui" });
      await this.$save();
    },

    async clearSearchSnapshotData() {
      await sendMessage("executePtpCommand", { command: "snapshots.clear", input: {}, source: "ui" });
      this.snapshots = {};
    },

    async addDownloader(downloaderConfig: IDownloaderMetadata) {
      delete downloaderConfig.valid;
      await sendMessage("executePtpCommand", {
        command: "downloader_configs.save",
        input: { config: downloaderConfig },
        source: "ui",
      });
    },

    async removeDownloader(downloaderId: TDownloaderKey) {
      await sendMessage("executePtpCommand", { command: "downloader_configs.delete", input: { downloaderId }, source: "ui" } as any);
    },

    async setDefaultDownloaderConfig(config: IDefaultDownloaderConfig) {
      if (!config.id) throw new Error("downloader id is required");
      const staged = await sendMessage("stageMcpLocalReference", {
        kind: "default-downloader",
        targetId: config.id,
        value: config,
      });
      try {
        await sendMessage("executePtpCommand", {
          command: "download_defaults.save_local",
          input: { downloaderId: config.id, localRef: staged.ref },
          source: "ui",
        } as any);
      } catch (error) {
        await sendMessage("releaseMcpLocalReference", staged.ref).catch(() => undefined);
        throw error;
      }
    },

    async setSiteDownloadProfile(siteId: TSiteID, profile: ISiteDownloadProfile) {
      const staged = await sendMessage("stageMcpLocalReference", {
        kind: "site-download-profile",
        targetId: siteId,
        value: { ...profile, siteId },
      });
      try {
        await sendMessage("executePtpCommand", {
          command: "site_download_profiles.save_local",
          input: { siteId, localRef: staged.ref },
          source: "ui",
        } as any);
      } catch (error) {
        await sendMessage("releaseMcpLocalReference", staged.ref).catch(() => undefined);
        throw error;
      }
    },

    async setLastSearchFilter(filter: string) {
      this.lastSearchFilter = (filter ?? "").replace(/\s*site:\S+/g, "").trim();
      await this.$save();
    },

    async setLastDownloader(downloader: IMetadataPiniaStorageSchema["lastDownloader"]) {
      this.lastDownloader = downloader;
      await this.$save();
    },

    async addMediaServer(mediaServerConfig: IMediaServerMetadata) {
      this.mediaServers[mediaServerConfig.id] = mediaServerConfig;
      await this.$save();
    },

    async removeMediaServer(mediaServerId: TMediaServerKey) {
      delete this.mediaServers[mediaServerId];
      await this.$save();
    },

    async addBackupServer(backupServerConfig: IBackupServerMetadata) {
      const normalized = normalizeBackupFields(
        backupServerConfig.backupFields,
        backupServerConfig.backupFieldsVersion,
        BackupFields,
      );
      backupServerConfig.backupFields = normalized.fields as IBackupServerMetadata["backupFields"];
      backupServerConfig.backupFieldsVersion = normalized.version;
      if (!normalizeUuid(backupServerConfig.backupNamespaceId ?? "")) {
        backupServerConfig.backupNamespaceId = crypto.randomUUID();
      }
      if (!normalizeBackupVerificationKey(backupServerConfig.backupVerificationKey ?? "")) {
        backupServerConfig.backupVerificationKey = createBackupVerificationKey();
      }
      backupServerConfig.retentionPolicy = normalizeBackupRetentionPolicy(backupServerConfig.retentionPolicy);
      this.backupServers[backupServerConfig.id] = backupServerConfig;
      await this.$save();
    },

    async removeBackupServer(backupServerId: string) {
      delete this.backupServers[backupServerId];
      await this.$save();
      await sendMessage("executePtpCommand", { command: "backups.cancel_retry", input: { backupServerId }, source: "ui" }).catch(() => false);

      const configStore = useConfigStore();
      if (configStore.backup.autoUploadUserData.serverId === backupServerId) {
        configStore.backup.autoUploadUserData.enabled = false;
        configStore.backup.autoUploadUserData.serverId = "";
        await configStore.$save();
      }
    },
  },
});
