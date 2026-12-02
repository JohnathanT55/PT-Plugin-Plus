import { computedAsync } from "@vueuse/core";
import { ISiteMetadata, type ISiteUserConfig, TSiteID } from "@ptd/site";
import { siteCatalog } from "virtual:ptpp-site-catalog";

import { useMetadataStore } from "@/options/stores/metadata.ts";

export async function getCanAddedSiteMetadata() {
  const canAddedSiteMetadata: Record<TSiteID, ISiteMetadata> = {};
  const metadataStore = useMetadataStore();
  const addedIds = new Set(metadataStore.getAddedSiteIds);
  for (const [siteId, entry] of Object.entries(siteCatalog)) {
    if (!addedIds.has(siteId)) {
      canAddedSiteMetadata[siteId] = entry as unknown as ISiteMetadata;
    }
  }
  return canAddedSiteMetadata;
}

export interface ISiteTableItem {
  id: TSiteID;
  metadata: ISiteMetadata;
  userConfig: ISiteUserConfig;
}

export const allAddedSiteInfo = computedAsync<ISiteTableItem[]>(async () => {
  const metadataStore = useMetadataStore();
  // noinspection BadExpressionStatementJS
  Object.values(metadataStore.sites).map((x) => x);

  const sitesReturn = [];
  for (const [siteId, siteUserConfig] of Object.entries(metadataStore.sites)) {
    sitesReturn.push({
      id: siteId,
      metadata: await metadataStore.getSiteMetadata(siteId),
      userConfig: siteUserConfig,
    });
  }

  return sitesReturn;
});
