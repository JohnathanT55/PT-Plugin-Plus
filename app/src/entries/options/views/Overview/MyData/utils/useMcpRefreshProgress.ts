import { computed, onBeforeUnmount, onMounted, shallowRef } from "vue";
import {
  MCP_USER_DATA_REFRESH_PROGRESS_KEY,
  type IMcpUserDataRefreshProgress,
} from "@/shared/mcpUserDataRefreshProgress.ts";

export function useMcpRefreshProgress() {
  const snapshot = shallowRef<IMcpUserDataRefreshProgress>();
  const key = MCP_USER_DATA_REFRESH_PROGRESS_KEY;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let stopListening: (() => void) | undefined;

  function apply(next: IMcpUserDataRefreshProgress | undefined) {
    clearTimeout(expiry);
    const remaining = (next?.expiresAt ?? 0) - Date.now();
    snapshot.value = remaining > 0 ? next : undefined;
    if (remaining > 0) expiry = setTimeout(() => (snapshot.value = undefined), remaining);
  }

  onMounted(() => {
    const storage = chrome.storage.session;
    if (!storage) return;
    const onChange: Parameters<typeof storage.onChanged.addListener>[0] = (changes) => {
      if (!changes[key]) return;
      ++revision;
      apply(changes[key].newValue as IMcpUserDataRefreshProgress | undefined);
    };
    storage.onChanged.addListener(onChange);
    stopListening = () => storage.onChanged.removeListener(onChange);
    const initialRevision = revision;
    void storage
      .get(key)
      .then((value) => {
        if (revision === initialRevision) apply(value[key] as IMcpUserDataRefreshProgress | undefined);
      })
      .catch(() => undefined);
  });

  onBeforeUnmount(() => {
    ++revision;
    stopListening?.();
    clearTimeout(expiry);
  });

  const bySite = computed(() => new Map(snapshot.value?.items.map(({ siteId, status }) => [siteId, status])));
  return (siteId: string, recordUpdatedAt?: number) => {
    const status = bySite.value.get(siteId);
    const newerRecord = (recordUpdatedAt ?? 0) > (snapshot.value?.updatedAt ?? 0);
    return status === "queued" || status === "running" || !newerRecord ? status : undefined;
  };
}
