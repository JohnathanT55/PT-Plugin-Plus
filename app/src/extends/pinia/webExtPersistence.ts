/**
 * this plugin is edit from ohmree/pinia-plugin-webext-storage
 */
import type { Ref } from "vue";
import { ref, unref } from "vue";
import { MutationType, PiniaPluginContext } from "pinia";
import { mergeStorageSnapshots, replaceStateSnapshot } from "./storageMerge.ts";

function clonePersisted<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export async function persistent<T>(key: string, newValue: T, storage: chrome.storage.AreaName = "local") {
  await chrome.storage[storage].set({ [key]: JSON.parse(JSON.stringify(newValue)) });
}

export interface restoreOptions<T = any> {
  initialValue?: T | Ref<T>;
  storage?: chrome.storage.AreaName;
  writeDefaults?: boolean;
  onError?: null | ((e: any) => void);
}

export async function restore<T>(key: string, options: restoreOptions<T> = {}): Promise<T> {
  const { initialValue, storage = "local", writeDefaults = true, onError = null } = options;

  const rawInit: T = unref(initialValue)!;

  try {
    console.debug("Restoring state for key:", key, "from storage:", storage);
    const { [key]: fromStorage } = await chrome.storage[storage].get(key);
    if (fromStorage) {
      return fromStorage as T;
    } else {
      if (writeDefaults && rawInit !== null) {
        await persistent(key, rawInit, storage);
      }
      return rawInit;
    }
  } catch (e) {
    onError?.(e);
    return rawInit;
  }
}

export interface PersistedStateOptions {
  /**
   * Storage key to use.
   * @default $store.id
   */
  key?: string;

  /**
   * Where to store persisted state.
   * @default 'local'
   */
  storageArea?: chrome.storage.AreaName;

  writeDefaultState?: boolean;
  autoSaveType?: boolean | MutationType[];

  /**
   * Hook called before state is hydrated from storage.
   * @default undefined
   */
  beforeRestore?: (context: PiniaPluginContext) => void;

  /**
   * Hook called after state is hydrated from storage.
   * @default undefined
   */
  afterRestore?: (context: PiniaPluginContext) => void;

  onRestoreError?: (e: any) => void;
}

declare module "pinia" {
  export interface DefineStoreOptionsBase<S, Store> {
    /**
     * Persist store in storage.
     */
    persistWebExt?: boolean | PersistedStateOptions;
  }

  export interface PiniaCustomProperties {
    readonly $ready: Ref<boolean>;

    $save(): Promise<void>;
    $onReady(callback?: () => void): Promise<void>;
  }
}

export function piniaWebExtPersistencePlugin(context: PiniaPluginContext) {
  const {
    options: { persistWebExt },
    store,
  } = context;

  if (!persistWebExt) {
    return {};
  }

  // Pinia exposes a built-in dispose method. Capture it before returning the
  // persistence plugin's cleanup hook so the custom hook cannot recurse into
  // itself when Pinia installs it on the store.
  const originalDispose = store.$dispose.bind(store);

  const {
    key = store.$id,
    storageArea = "local",
    writeDefaultState = true,
    autoSaveType = false,
    beforeRestore = null,
    afterRestore = null,
    onRestoreError = null,
  } = typeof persistWebExt !== "boolean" ? persistWebExt : {};

  const $ready = ref(false);
  let persistedSnapshot: unknown;

  beforeRestore?.(context);
  let restorePromise = restore(key, {
    initialValue: store.$state,
    storage: storageArea,
    writeDefaults: writeDefaultState,
    onError: onRestoreError,
  }).then((value) => {
    store.$patch(value as unknown as typeof store.$state);
    persistedSnapshot = clonePersisted(value);
    $ready.value = true;
    afterRestore?.(context);
  });

  const $onReady = async (callback?: () => void) => {
    const promise = restorePromise || Promise.resolve();
    if (callback) {
      promise.then(callback);
    }
    return promise;
  };

  function onChanged(changes: Record<string, chrome.storage.StorageChange>, areaName: string) {
    if (areaName === storageArea && Object.hasOwn(changes, key)) {
      const remoteValue = changes[key].newValue;
      const baseline = persistedSnapshot ?? clonePersisted(store.$state);
      const merged = mergeStorageSnapshots(baseline, clonePersisted(store.$state), remoteValue);
      if (merged.value && typeof merged.value === "object" && !Array.isArray(merged.value)) {
        replaceStateSnapshot(store.$state as unknown as Record<string, unknown>, merged.value as Record<string, unknown>);
      } else if (merged.value === undefined) {
        replaceStateSnapshot(store.$state as unknown as Record<string, unknown>, {});
      } else {
        store.$patch(merged.value as Parameters<typeof store.$patch>[0]);
      }
      persistedSnapshot = clonePersisted(merged.baseline);
      if (merged.conflicts.length) {
        console.warn(`Storage changes conflicted with local edits for ${key}:`, merged.conflicts);
      }
    }
  }

  chrome.storage.onChanged.addListener(onChanged);

  let activeSave: Promise<void> | null = null;

  const performSave = async (newState = store.$state) => {
    const localValue = clonePersisted(newState);
    const stored = await chrome.storage[storageArea].get(key);
    const remoteValue = stored[key];
    const baseline = persistedSnapshot ?? clonePersisted(store.$state);
    const merged = mergeStorageSnapshots(baseline, localValue, remoteValue);
    if (merged.conflicts.length) {
      throw new Error(`Storage conflict for ${key}: ${merged.conflicts.join(", ")}`);
    }
    const value = merged.value;
    await persistent(key, value, storageArea);
    persistedSnapshot = clonePersisted(value);
    // Do not replace state here: the user may have edited the form while the
    // storage write was in flight. The next save rebases those edits on the
    // acknowledged snapshot instead of discarding them.
  };

  const $save = (newState = store.$state) => {
    const run = activeSave
      ? activeSave.catch(() => undefined).then(() => performSave(newState))
      : performSave(newState);
    const tracked = run.finally(() => {
      if (activeSave === tracked) activeSave = null;
    });
    activeSave = tracked;
    return tracked;
  };

  if (autoSaveType && Array.isArray(autoSaveType)) {
    store.$subscribe((mutation, state: any) => {
      console?.log("Store `" + store.$id + "` change subscribed: ", mutation);
      if (autoSaveType.includes(mutation.type)) {
        $save(state);
      }
    });
  }

  const $dispose = () => {
    chrome.storage.onChanged.removeListener(onChanged);
    originalDispose();
  };

  return { $dispose, $save, $ready, $onReady };
}
