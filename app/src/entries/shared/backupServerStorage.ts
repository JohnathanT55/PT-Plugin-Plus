import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";

export type TBackupServerRecord = IMetadataPiniaStorageSchema["backupServers"][string];

export interface IPatchBackupServerStorageOptions {
  serverId: string;
  getMetadata: () => Promise<IMetadataPiniaStorageSchema | undefined>;
  setMetadata: (metadata: IMetadataPiniaStorageSchema) => Promise<void>;
  patch: (server: TBackupServerRecord) => void;
}

/**
 * Shared read-modify-write helper for per-server backup metadata updates across
 * the service-worker scheduler (`extStorage`) and offscreen executor (`getExtStorage`/`setExtStorage`).
 */
export async function patchBackupServerRecord(
  options: IPatchBackupServerStorageOptions,
): Promise<TBackupServerRecord | null> {
  const metadataStore = await options.getMetadata();
  const server = metadataStore?.backupServers?.[options.serverId];
  if (!metadataStore || !server) return null;
  options.patch(server);
  await options.setMetadata(metadataStore);
  return server;
}
