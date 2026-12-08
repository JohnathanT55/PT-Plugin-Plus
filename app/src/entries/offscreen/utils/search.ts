import { uniqBy } from "es-toolkit";
import { normalizedTorrentTagMap, sortTorrentTags, type TPatterns } from "@ptd/site";

import { onMessage, sendMessage } from "@/messages.ts";
import { clearSearchSnapshotsWithRollback } from "@foundation/storage/clearSnapshots";
import type {
  IConfigPiniaStorageSchema,
  IMetadataPiniaStorageSchema,
  TSearchResultSnapshotStorageSchema,
} from "@/shared/types.ts";

import { logger } from "./logger.ts";
import { getSiteInstance } from "./site.ts";
import { siteSearchLimiter } from "./siteRateLimiter.ts";

onMessage("getSiteSearchResult", async ({ data: { siteId, keyword = "", searchEntry = {} } }) => {
  const configStorage = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;

  return await siteSearchLimiter.schedule(
    siteId,
    async () => {
      logger({
        msg: `getSiteSearchResult for site: ${siteId}`,
        data: { siteId },
      });
      const site = await getSiteInstance<"public">(siteId);

      const searchResult = await site.getSearchResult(keyword, searchEntry);

      if (searchResult.data.length > 0) {
        let autoDetectOfficialGroupFromTitlePattern: TPatterns | undefined;
        if (configStorage?.searchEntity?.autoDetectOfficialGroupFromTitle && site.metadata.officialGroupPattern?.length) {
          autoDetectOfficialGroupFromTitlePattern = site.metadata.officialGroupPattern;
        }

        searchResult.data = searchResult.data.map((item) => {
          item.tags ??= [];

          if (autoDetectOfficialGroupFromTitlePattern && autoDetectOfficialGroupFromTitlePattern.length > 0 && item.title) {
            if (autoDetectOfficialGroupFromTitlePattern.some((pattern) => new RegExp(pattern!, "i").test(item.title))) {
              item.tags.push({ name: "官方" });
            }
          }

          // 尽可能将 tags 转换预定义的部分，去重并排序
          item.tags = sortTorrentTags(
            uniqBy(
              item.tags.map((tag) => {
                for (const normalizedTorrentTag of normalizedTorrentTagMap) {
                  if (normalizedTorrentTag.from.test(tag.name)) {
                    return normalizedTorrentTag.to;
                  }
                }
                return tag;
              }),
              (tag) => tag.name,
            ),
          );
          return item;
        });
      }

      return searchResult;
    },
    { concurrency: configStorage?.searchEntity?.queueConcurrency },
  );
});

async function getSnapshotData() {
  return ((await sendMessage("getExtStorage", "searchResultSnapshot")) ?? {}) as TSearchResultSnapshotStorageSchema;
}

onMessage("getSearchResultSnapshotData", async ({ data: snapshotId }) => {
  const snapshotData = await getSnapshotData();
  return snapshotData?.[snapshotId];
});

onMessage("saveSearchResultSnapshotData", async ({ data: { snapshotId, data } }) => {
  const snapshotData = await getSnapshotData();
  snapshotData[snapshotId] = data;
  logger({
    msg: `A new SearchResult Snapshot will be added at: ${snapshotId}`,
    data: { snapshotId, recordCount: Array.isArray(data.searchResult) ? data.searchResult.length : 0 },
  });
  await sendMessage("setExtStorage", { key: "searchResultSnapshot", value: snapshotData });
});

onMessage("removeSearchResultSnapshotData", async ({ data: snapshotId }) => {
  const snapshotData = await getSnapshotData();
  delete snapshotData[snapshotId];
  await sendMessage("setExtStorage", { key: "searchResultSnapshot", value: snapshotData });
  logger({ msg: `SearchResult Snapshot ${snapshotId} is removed.` });
});

// MCP uses these lifecycle-aware variants so a remote mutation cannot leave
// snapshot metadata pointing at a deleted body. The options store keeps its
// existing split calls for backwards compatibility.
onMessage("removeSearchResultSnapshot", async ({ data: snapshotId }) => {
  const snapshotData = await getSnapshotData();
  delete snapshotData[snapshotId];
  const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  if (metadata?.snapshots) delete metadata.snapshots[snapshotId];
  await sendMessage("setExtStorage", { key: "searchResultSnapshot", value: snapshotData });
  await sendMessage("setExtStorage", { key: "metadata", value: metadata });
  logger({ msg: `SearchResult Snapshot ${snapshotId} and metadata are removed.` });
});

onMessage("renameSearchResultSnapshot", async ({ data: { snapshotId, name } }) => {
  const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  if (!metadata?.snapshots?.[snapshotId]) throw new Error("Search snapshot not found");
  metadata.snapshots[snapshotId].name = name.trim().slice(0, 240);
  await sendMessage("setExtStorage", { key: "metadata", value: metadata });
});

onMessage("clearSearchResultSnapshotData", async () => {
  const count = await clearSearchSnapshotsWithRollback<TSearchResultSnapshotStorageSchema, IMetadataPiniaStorageSchema>(
    {
      loadSnapshotData: getSnapshotData,
      loadMetadata: async () => (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema,
      saveSnapshotData: async (value) => {
        await sendMessage("setExtStorage", { key: "searchResultSnapshot", value });
      },
      saveMetadata: async (value) => {
        await sendMessage("setExtStorage", { key: "metadata", value });
      },
      emptySnapshotData: () => ({}),
    },
  );
  logger({ msg: `All ${count} Search Result Snapshots are removed.` });
});
