/**
 * 所有和 ui 相关的选项均在本 store 管理
 */
import { defineStore } from "pinia";
import { usePreferredDark } from "@vueuse/core";

import type {
  IConfigPiniaStorageSchema,
  supportThemeType,
  ToolbarDockSide,
  UiTableBehaviorItem,
} from "@/shared/types.ts";
import {
  DEFAULT_TOOLBAR_EDGE_OFFSET,
  normalizeToolbarPlacement,
  TOOLBAR_POSITION_VERSION,
  type ToolbarCoordinates,
  type ToolbarPlacement,
} from "@/shared/toolbarPosition.ts";

import { migrateRestoredConfigState } from "./configMigration.ts";
import { useMetadataStore } from "./metadata.ts";

export const defaultTimelineBackgroundColor = "#455A64";

export const useConfigStore = defineStore("config", {
  persistWebExt: {
    afterRestore: (context) => {
      if (migrateRestoredConfigState(context.store.$state as unknown as Record<string, unknown>)) {
        context.store.$save();
      }
    },
  },
  state: (): IConfigPiniaStorageSchema => ({
    version: "",
    lang: "zh_CN",
    theme: "light",
    isNavBarOpen: true,

    ignoreWrongPixelRatio: false,
    showReleaseNoteOnVersionChange: true,

    saveTableBehavior: true,
    enableTableMultiSort: false,

    contextMenus: {
      enabled: true,
      allowSelectionTextSearch: true,
      allowSocialLinkSearch: true,
      allowLinkDownloadPush: true,
    },

    contentScript: {
      enabled: true,
      enabledAtSocialSite: true,
      allowExceptionSites: false,

      toolbarPositionVersion: 0,
      dockSide: "right",
      edgeOffset: DEFAULT_TOOLBAR_EDGE_OFFSET,
      verticalRatio: 0.5,
      position: { x: 0, y: 0 },

      applyTheme: false,
      defaultOpenSpeedDial: false,
      stackedButtons: false,
      fadeEnterStyle: false,

      doubleConfirmAction: true,
      dragLinkOnSpeedDial: true,

      socialSiteSearchBy: "chosen",
    },

    tableBehavior: {
      MyData: {
        itemsPerPage: -1,
        columns: [
          "siteUserConfig.sortIndex",
          "name",
          "levelName",
          "uploaded",
          "ratio",
          "uploads",
          "seeding",
          "seedingSize",
          "bonus",
          "bonusPerHour",
          "joinTime",
          "updateAt",
        ],
        sortBy: [{ key: "siteUserConfig.sortIndex", order: "desc" }],
      },
      SearchEntity: {
        itemsPerPage: 50,
        columns: [
          "site",
          "title",
          "category",
          "size",
          "seeders",
          "leechers",
          "completed",
          "comments",
          "time",
          "action",
        ],
        sortBy: [{ key: "time", order: "desc" }],
      },
      DownloadHistory: {
        itemsPerPage: 10,
        sortBy: [{ key: "downloadAt", order: "desc" }],
      },
      MyCollection: {
        itemsPerPage: 10,
        sortBy: [{ key: "time", order: "desc" }],
      },
      SearchResultSnapshot: {
        itemsPerPage: 25,
        sortBy: [{ key: "createdAt", order: "desc" }],
      },
      SetDownloader: {
        itemsPerPage: 10,
        sortBy: [{ key: "enabled", order: "desc" }],
      },
      MyClient: {
        itemsPerPage: 25,
        columns: [
          "clientId",
          "name",
          "totalSize",
          "progress",
          "state",
          "ratio",
          "uploadSpeed",
          "downloadSpeed",
          "dateAdded",
          "action",
        ],
        sortBy: [{ key: "dateAdded", order: "desc" }],
      },
      SetSearchSolution: {
        itemsPerPage: 10,
      },
      SetSite: {
        itemsPerPage: -1,
        sortBy: [{ key: "userConfig.sortIndex", order: "desc" }],
      },
    },

    userName: "",

    myDataTableControl: {
      showSiteName: true,
      showUnreadMessage: true,
      showUserName: true,
      normalizeLevelName: true,
      showLevelRequirement: true,
      onlyShowUserLevelRequirement: true,
      showNextLevelInTable: true,
      showNextLevelInDialog: true,
      showHnR: true,
      showSeedingBonus: true,
      //joinTimeWeekOnly: false,
      joinTimeFormat: "alive",
      updateAtFormatAsAlive: true,
      showIntervalAsDate: true,
      simplifyBonusNumbers: false,
      showBonusNeededInterval: true,
    },

    userDataTimelineControl: {
      title: "",
      showField: {
        uploads: true,
        uploaded: true,
        downloaded: true,
        seeding: true,
        seedingSize: true,
        bonus: true,
        bonusPerHour: true,
        ratio: true,
      },
      showPerSiteField: {
        siteName: false,
        name: true,
        level: true,
        uid: true,
      },
      showTop: true,
      showTimeline: true,
      backgroundColor: defaultTimelineBackgroundColor,
      dateFormat: "time_added",
      faviconBlue: 3,
      selectedSites: [],
    },

    userStatisticControl: {
      showChart: {
        totalSiteBase: true,
        totalSiteSeeding: true,
        perSiteKuploaded: true,
        perSiteKuploadedIncr: true,
        perSiteKdownloaded: true,
        perSiteKdownloadedIncr: true,
        perSiteKseeding: true,
        perSiteKseedingIncr: true,
        perSiteKseedingSize: true,
        perSiteKseedingSizeIncr: true,
        perSiteKbonus: true,
        perSiteKbonusIncr: true,
        perSiteKseedingBonus: false,
        perSiteKseedingBonusIncr: false,
      },
      dateRange: 30,
      hidePerSitePrecentThreshold: 1,
      selectedSites: [],
    },

    searchEntifyControl: {
      showSiteName: true,
      showTorrentTag: true,
      showTorrentSubtitle: true,
      showSocialInformation: true,
      socialInformationSearchOnNewTab: true,
      uploadAtFormatAsAlive: false,
      limitTorrentTitleTdWidth: false,
      maxTagCountBeforeGroup: 0,
      hiddenTagNames: [],
    },

    userInfo: {
      queueConcurrency: 5,
      autoReflush: {
        enabled: true,
        interval: 3, // hours
        afterTime: "00:00",
        retry: {
          max: 3,
          interval: 5, // minutes
        },
      },
      alwaysPickLastUserInfo: true,
      showDeadSiteInOverview: false,
      showPassedSiteInOverview: false,
    },

    signIn: {
      enabled: false,
      paused: false,
      dailyTime: "00:00",
      intervalHours: 24,
      ocrEndpoint: "https://movie-pilot.org",
    },

    download: {
      saveDownloadHistory: true,
      allowDownloaderFilterForSite: false,
      initDownloaderTorrentOnEnter: false,
      clientAutoRefreshInterval: 30,
      saveLastDownloader: false,
      allowDirectSendToClient: false,
      localDownloadMethod: "browser",
      ignoreSiteDownloadIntervalWhenLocalDownload: true,
      useQuickSendToClient: true,
      downloadFailedRetry: false,
      downloadFailedFailedRetryCount: 3,
      downloadFailedFailedRetryInterval: 5,
      batchDownloadInterval: 0,
      enableBackgroundDownload: false,
      needConfirmWhenExceedSize: true,
      exceedSize: 10,
      exceedSizeUnit: "GiB",
    },

    searchEntity: {
      queueConcurrency: 8,

      allowSingleSiteSearch: false,
      treatTTQueryAsImdbSearch: true,

      saveLastFilter: true,
      forceImdbIdMatchFilter: true,
      autoDetectOfficialGroupFromTitle: false,

      quickSiteFilter: true,
      showHotRecommendations: true,
      movieSuggestionEnabled: true,
      movieSuggestionCount: 5,
      movieSuggestionSearchMode: "id",
      movieInfoCardEnabled: true,
    },

    mcp: {
      enabled: false,
      bridgeUrl: "http://127.0.0.1:19799",
      bridgeToken: "",
      timeoutMs: 30_000,
    },

    backup: {
      encryptionKey: "",
      encryptionEnabled: false,
      enabledAutoBackup: false,
      autoUploadUserData: {
        enabled: false,
        serverId: "",
      },
      retry: {
        max: 3,
        interval: 5,
      },
    },

    socialSiteInformation: {
      preferPtGen: true,
      timeout: 10e3,
      cacheDay: 7,
      movieEntityCache: {
        enabled: true,
        metadataDays: 7,
        ratingHours: 24,
        negativeMinutes: 15,
        retentionDays: 30,
        maxEntries: 200,
      },
      socialSite: {
        anidb: {},
        bangumi: {},
        douban: {},
        imdb: {},
        tmdb: {},
        tvmaze: {},
        omdb: {},
      },
    },

    autoExtendCookies: {
      enabled: false,
      triggerThreshold: 2,
      extensionDuration: 3,
    },
  }),
  getters: {
    uiTheme(): Exclude<supportThemeType, "auto"> {
      if (this.theme === "auto") {
        const preferDark = usePreferredDark();
        return preferDark.value ? "dark" : "light";
      }
      return this.theme;
    },

    isLightUiTheme(): boolean {
      return this.uiTheme === "light";
    },

    getUserName(): string {
      if (this.userName === "") {
        return this.getUserNames.perfName;
      } else {
        return this.userName;
      }
    },

    getUserNames(state) {
      const metadataStore = useMetadataStore();

      const userNames = {
        perfName: "",
        names: {} as Record<string, number>,
      };

      const allNames = Object.values(metadataStore.lastUserInfo)
        .map((userInfo) => userInfo.name)
        .filter(Boolean) as string[];

      for (const name of allNames) {
        if (!userNames.names[name]) {
          userNames.names[name] = 0;
        }
        userNames.names[name]++;

        if (name !== userNames.perfName && userNames.names[name] > (userNames.names[userNames.perfName] ?? 0)) {
          userNames.perfName = name;
        }
      }

      return userNames;
    },
  },
  actions: {
    updateTableBehavior<K extends keyof UiTableBehaviorItem>(table: string, key: K, data: UiTableBehaviorItem[K]) {
      this.tableBehavior[table] ??= {};
      this.tableBehavior[table][key] = data;
      if (this.saveTableBehavior) {
        this.$save();
      }
    },

    updateContentScriptToolbarPlacement(placement: ToolbarPlacement, coordinates?: ToolbarCoordinates) {
      const normalized = normalizeToolbarPlacement(placement);
      this.contentScript.toolbarPositionVersion = TOOLBAR_POSITION_VERSION;
      this.contentScript.dockSide = normalized.dockSide;
      this.contentScript.edgeOffset = normalized.edgeOffset;
      this.contentScript.verticalRatio = normalized.verticalRatio;
      if (coordinates) {
        this.contentScript.position.x = coordinates.x;
        this.contentScript.position.y = coordinates.y;
      }
      this.$save();
    },

    updateContentScriptDockSide(dockSide: ToolbarDockSide) {
      this.contentScript.toolbarPositionVersion = TOOLBAR_POSITION_VERSION;
      this.contentScript.dockSide = dockSide;
      this.$save();
    },
  },
});
