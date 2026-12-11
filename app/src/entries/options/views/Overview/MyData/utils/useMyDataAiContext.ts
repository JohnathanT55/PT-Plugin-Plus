import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import { getNextLevelUnMet, type IUserInfo, type TSiteID } from "@ptd/site";

import type { IAiSiteSummaryContext } from "@/shared/aiAssistant.ts";
import { normalizeJoinTime, projectRegistrationProgress } from "@/shared/mcpRedaction.ts";
import { createAiPageContextSession } from "@/options/utils/aiContext.ts";
import type { useConfigStore } from "@/options/stores/config.ts";
import type { useMetadataStore } from "@/options/stores/metadata.ts";

interface IMyDataAiContextOptions<TItem extends IUserInfo> {
  tableData: Ref<TItem[]>;
  tableSelected: Ref<TSiteID[]>;
  tableWaitFilterRef: Ref<string>;
  tablePage: Ref<number>;
  locale: Ref<string>;
  configStore: ReturnType<typeof useConfigStore>;
  metadataStore: ReturnType<typeof useMetadataStore>;
  t: (key: string, params?: Record<string, unknown>) => string;
}

export function useMyDataAiContext<TItem extends IUserInfo>({
  tableData,
  tableSelected,
  tableWaitFilterRef,
  tablePage,
  locale,
  configStore,
  metadataStore,
  t,
}: IMyDataAiContextOptions<TItem>) {
  const aiContextSession = createAiPageContextSession("MyData");
  const aiSiteSummaries = ref<IAiSiteSummaryContext[]>([]);
  let aiSummaryGeneration = 0;
  let aiContextAlive = true;

  async function refreshAiSiteSummaries() {
    const generation = ++aiSummaryGeneration;
    const selectedItems = tableData.value.filter((item) => tableSelected.value.includes(item.site));
    const summaries = await Promise.all(
      selectedItems.map(async (item): Promise<IAiSiteSummaryContext> => {
        const requirements = await metadataStore.getSiteMergedMetadata(item.site, "levelRequirements", []);
        const joinTimestamp = normalizeJoinTime(item.joinTime);
        const unmet = requirements?.length ? getNextLevelUnMet({ ...item, joinTime: joinTimestamp }, requirements) : {};
        const nextLevel: Record<string, string | number> = {};
        for (const [key, value] of Object.entries(unmet ?? {})) {
          if (key === "level" || (typeof value !== "number" && typeof value !== "string")) continue;
          if (typeof value === "number" && !Number.isFinite(value)) continue;
          nextLevel[key] = value;
        }
        if (unmet?.level?.name) nextLevel.levelName = unmet.level.name;
        const registration = projectRegistrationProgress(unmet?.level?.interval, joinTimestamp, unmet?.interval);
        Object.assign(nextLevel, registration);
        if (registration.registrationStatus === "unavailable") delete nextLevel.interval;

        // Only site-level aggregates, registration metadata and locally computed
        // next-level gaps are sent. User identity, URL, cookies and raw site data
        // stay local.
        return {
          site: item.site,
          level: item.levelName,
          ...(joinTimestamp
            ? { joinedAt: new Date(joinTimestamp).toISOString(), joinedAtStatus: "available" as const }
            : { joinedAtStatus: "unavailable" as const }),
          ratio: item.ratio,
          uploaded: item.uploaded,
          downloaded: item.downloaded,
          seeding: item.seeding,
          seedingSize: item.seedingSize,
          bonus: typeof item.bonus === "number" ? item.bonus : undefined,
          hnr:
            typeof item.hnrUnsatisfied === "number" || typeof item.hnrPreWarning === "number"
              ? (item.hnrUnsatisfied ?? 0) + (item.hnrPreWarning ?? 0)
              : undefined,
          updatedAt: item.updateAt ? new Date(item.updateAt).toISOString() : undefined,
          ...(Object.keys(nextLevel).length ? { nextLevel } : {}),
        };
      }),
    );

    if (aiContextAlive && generation === aiSummaryGeneration) {
      aiSiteSummaries.value = summaries;
      // Use public site identifiers, never the account's display name.
      const sites =
        selectedItems
          .slice(0, 6)
          .map((item) => item.site)
          .join(", ") + (selectedItems.length > 6 ? "…" : "");
      const summarySuggestion =
        selectedItems.length === 0
          ? t("aiAssistant.suggestions.siteSummary")
          : selectedItems.length === 1
            ? t("aiAssistant.suggestions.siteSelected", { sites })
            : t("aiAssistant.suggestions.siteSelectedMany", { count: selectedItems.length, sites });
      aiContextSession.set({
        context: {
          siteSummary: summaries,
          selection: {
            source: selectedItems.length ? "selected" : "none",
            siteIds: selectedItems.map((item) => item.site),
          },
        },
        suggestions: [summarySuggestion],
      });
    }
  }

  function publishMcpState() {
    aiContextSession.setState({
      route: "MyData",
      visible: true,
      selectionIds: tableSelected.value.map(String),
      filters: tableWaitFilterRef.value ? { query: tableWaitFilterRef.value } : undefined,
      sortBy: configStore.tableBehavior.MyData.sortBy,
      page: tablePage.value,
      itemsPerPage: configStore.tableBehavior.MyData.itemsPerPage,
      columns: configStore.tableBehavior.MyData.columns,
    });
  }

  watch(
    [tableSelected, tableData, locale],
    () => {
      void refreshAiSiteSummaries();
    },
    { deep: true, immediate: true },
  );

  watch(
    [
      tableSelected,
      tableWaitFilterRef,
      () => configStore.tableBehavior.MyData.sortBy,
      () => configStore.tableBehavior.MyData.itemsPerPage,
      () => configStore.tableBehavior.MyData.columns,
      tablePage,
    ],
    publishMcpState,
    { deep: true },
  );

  onBeforeUnmount(() => {
    aiContextAlive = false;
    ++aiSummaryGeneration;
    aiContextSession.clear();
  });

  return {
    aiSiteSummaries,
    publishMcpState,
  };
}
