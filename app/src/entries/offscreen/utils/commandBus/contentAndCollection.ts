import { sendMessage } from "@/messages.ts";
import type { TMcpCommandName } from "@/shared/mcpBridge.ts";
import { executeBrowserCommand } from "@/shared/mcpBrowserCommands.ts";
import type { IMetadataPiniaStorageSchema, ISearchData } from "@/shared/types.ts";
import type { ITorrent, TSiteID } from "@ptd/site";
import { commandInput, commandString, commandStrings } from "./helpers.ts";

export async function executeContentAndCollectionCommand(
  command: TMcpCommandName,
  value: Record<string, unknown>,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (command) {
    case "sites.open": {
      const requestedIds = Array.isArray(value.siteIds)
        ? [
            ...new Set(
              value.siteIds
                .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
                .map((item) => item.trim().slice(0, 240)),
            ),
          ]
        : [];
      if (requestedIds.length > 100) throw new Error("siteIds must contain at most 100 items");
      const sites = (await sendMessage("getSiteList", undefined)) as Array<{
        id?: unknown;
        url?: unknown;
        offline?: unknown;
      }>;
      const requested = requestedIds.length ? new Set(requestedIds) : undefined;
      const selected = sites.filter((site) => {
        if (site.offline === true) return false;
        if (requested && !requested.has(typeof site.id === "string" ? site.id : "")) return false;
        return true;
      });
      const urls = selected
        .map((site) => (typeof site.url === "string" ? site.url.trim() : ""))
        .filter((url) => /^https?:\/\//i.test(url));
      const openedCount = urls.length ? await sendMessage("openSiteTabs", urls) : 0;
      return { handled: true, result: { status: "executed", requestedCount: selected.length, openableCount: urls.length, openedCount } };
    }
    case "user_data.refresh": {
      const siteId = commandString(value, "siteId", 240);
      const userInfo = await sendMessage("getSiteUserInfoResult", siteId);
      return { handled: true, result: { status: "executed", siteId, userInfo } };
    }
    case "user_data.cancel_refresh":
      await sendMessage("cancelUserInfoQueue", undefined);
      return { handled: true, result: { status: "executed" } };
    case "user_data.history_delete": {
      const siteId = commandString(value, "siteId", 240);
      const dates = commandStrings(value, "dates", 100);
      const now = new Date();
      const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const deletableDates = dates.filter((date) => date !== currentDate);
      if (!deletableDates.length) return { handled: true, result: { status: "no_change", siteId, removedCount: 0 } };
      await sendMessage("removeSiteUserInfo", { siteId, date: deletableDates });
      return { handled: true, result: { status: "executed", siteId, removedCount: deletableDates.length } };
    }
    case "signin.run": {
      const siteId = commandString(value, "siteId", 240) as TSiteID;
      const result = await sendMessage("runSiteSignIn", { siteId, force: value.force === true });
      return { handled: true, result };
    }
    case "snapshots.create": {
      const snapshotId = commandString(value, "snapshotId", 200);
      const name = commandString(value, "name", 240);
      const data =
        value.data && typeof value.data === "object" && !Array.isArray(value.data)
          ? (value.data as Partial<ISearchData>)
          : undefined;
      if (!data || !Array.isArray(data.searchResult)) throw new Error("snapshot data is invalid");
      const snapshotData = { ...data };
      delete snapshotData.mcpSource;
      const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema | undefined;
      if (!metadata) throw new Error("snapshot metadata is unavailable");
      if (Object.hasOwn(metadata.snapshots ?? {}, snapshotId)) throw new Error("Search snapshot already exists");
      const snapshot = { id: snapshotId, name, createdAt: Date.now(), recordCount: data.searchResult.length };
      await sendMessage("saveSearchResultSnapshotData", { snapshotId, data: snapshotData as ISearchData });
      try {
        metadata.snapshots ??= {};
        metadata.snapshots[snapshotId] = snapshot;
        await sendMessage("setExtStorage", { key: "metadata", value: metadata });
      } catch (error) {
        await sendMessage("removeSearchResultSnapshotData", snapshotId).catch(() => undefined);
        throw error;
      }
      return {
        handled: true,
        result: { status: "executed", snapshotId, name, createdAt: snapshot.createdAt, recordCount: snapshot.recordCount },
      };
    }
    case "snapshots.rename":
      await sendMessage("renameSearchResultSnapshot", {
        snapshotId: commandString(value, "snapshotId", 200),
        name: commandString(value, "name", 240),
      });
      return { handled: true, result: { status: "executed" } };
    case "snapshots.delete":
      await sendMessage("removeSearchResultSnapshot", commandString(value, "snapshotId", 200));
      return { handled: true, result: { status: "executed" } };
    case "snapshots.clear":
      await sendMessage("clearSearchResultSnapshotData", undefined);
      return { handled: true, result: { status: "executed" } };
    case "collections.remove":
      return { handled: true, result: await sendMessage("removePtppCollectionItems", { links: commandStrings(value, "links") }) };
    case "collections.toggle": {
      const torrent =
        value.torrent && typeof value.torrent === "object" && !Array.isArray(value.torrent)
          ? (value.torrent as ITorrent)
          : undefined;
      if (!torrent || typeof torrent.site !== "string" || typeof torrent.id !== "string" || typeof torrent.title !== "string") {
        throw new Error("torrent is invalid");
      }
      const detailUrl = typeof value.detailUrl === "string" ? value.detailUrl.trim().slice(0, 2_000) : undefined;
      const groupId = typeof value.groupId === "string" ? value.groupId.trim().slice(0, 200) : undefined;
      return {
        handled: true,
        result: await sendMessage("togglePtppCollection", {
          torrent,
          ...(detailUrl ? { detailUrl } : {}),
          ...(groupId ? { groupId } : {}),
        }),
      };
    }
    case "collections.update":
      return {
        handled: true,
        result: await sendMessage("updatePtppCollectionItem", {
          link: commandString(value, "link"),
          patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
        }),
      };
    case "collections.clear":
      return { handled: true, result: await sendMessage("clearPtppCollection", undefined) };
    case "collections.group_create":
      return {
        handled: true,
        result: await sendMessage("createPtppCollectionGroup", {
          name: commandString(value, "name", 120),
          ...(typeof value.color === "string" ? { color: value.color.slice(0, 32) } : {}),
          ...(typeof value.description === "string" ? { description: value.description.slice(0, 240) } : {}),
        }),
      };
    case "collections.group_update":
      return {
        handled: true,
        result: await sendMessage("updatePtppCollectionGroup", {
          groupId: commandString(value, "groupId", 200),
          patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
        }),
      };
    case "collections.group_delete":
      return { handled: true, result: await sendMessage("deletePtppCollectionGroup", { groupId: commandString(value, "groupId", 200) }) };
    case "collections.group_assign":
      return {
        handled: true,
        result: await sendMessage("setPtppCollectionItemGroup", {
          link: commandString(value, "link"),
          groupId: commandString(value, "groupId", 200),
          assigned: value.assigned === true,
        }),
      };
    case "collections.group_default":
      return {
        handled: true,
        result: await sendMessage("setPtppDefaultCollectionGroup", {
          groupId: typeof value.groupId === "string" ? value.groupId : undefined,
        }),
      };
    case "movies.cache_clear":
      await Promise.all([
        sendMessage("clearMovieEntityCache", undefined),
        sendMessage("clearSocialInformationCache", undefined),
      ]);
      return { handled: true, result: { status: "executed" } };
    case "browser.open_options":
    case "browser.search":
      return {
        handled: true,
        result: await executeBrowserCommand((type, data) => sendMessage(type as any, data as any), command, commandInput(value)),
      };
    default:
      return { handled: false };
  }
}
