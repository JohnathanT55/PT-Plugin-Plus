import { extStorage, type IExtensionStorageSchema, type TExtensionStorageKey } from "@/storage.ts";
import { applyStoragePatchOps, createKeyedAsyncQueue, type TStoragePatchOp } from "@/shared/storagePatch.ts";

const storageWriteQueue = createKeyedAsyncQueue();

export async function serializedSetExtStorage<K extends TExtensionStorageKey>(
  key: K,
  value: IExtensionStorageSchema[K],
): Promise<void> {
  await storageWriteQueue.enqueue(key, async () => {
    await extStorage.setItem(key, value);
  });
}

export async function updateExtStorage<K extends TExtensionStorageKey>(
  key: K,
  updater: (
    current: IExtensionStorageSchema[K] | undefined,
  ) => IExtensionStorageSchema[K] | Promise<IExtensionStorageSchema[K]>,
): Promise<IExtensionStorageSchema[K]> {
  return await storageWriteQueue.enqueue(key, async () => {
    const current = (await extStorage.getItem(key)) as IExtensionStorageSchema[K] | undefined;
    const next = await updater(current);
    await extStorage.setItem(key, next);
    return next;
  });
}

export async function patchExtStorage<K extends TExtensionStorageKey>(
  key: K,
  ops: readonly TStoragePatchOp[],
): Promise<IExtensionStorageSchema[K]> {
  return await updateExtStorage(key, (current) =>
    applyStoragePatchOps(current as Record<string, unknown> | undefined, ops) as IExtensionStorageSchema[K],
  );
}
