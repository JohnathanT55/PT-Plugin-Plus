import type { ISiteMetadata } from "@ptd/site";
import type { TorrentClientMetaData } from "@ptd/downloader";
import type { IMetadataPiniaStorageSchema, ISearchSolutionMetadata } from "@/shared/types.ts";
import { validateDownloaderConfiguration, validateSiteConfiguration } from "@/shared/configurationValidation.ts";
import { parseSearchSolutionImport, serializeSearchSolutions, validateSearchSolution } from "@/shared/searchSolutionConfig.ts";
import type { TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";

export type ConfigurationCommand = "downloader_configs.save" | "site_configs.save" | "search_solutions.save" | "search_solutions.import" | "search_solutions.export";
export interface ConfigurationServices {
  getSiteMetadata?: (id: string) => Promise<ISiteMetadata>;
  getDownloaderMetadata?: (type: string) => Promise<TorrentClientMetaData>;
  createOutput?: (value: { text: string; mimeType: string; filename: string }) => { ref: string; expiresAt: number };
}

export async function executeConfigurationCommand(command: ConfigurationCommand, input: unknown, sendMessage: TMcpMessage, services: ConfigurationServices = {}): Promise<Record<string, unknown>> {
  const value = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const read = async () => structuredClone(await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const save = async (metadata: IMetadataPiniaStorageSchema) => { await sendMessage("setExtStorage", { key: "metadata", value: metadata }); };
  const siteMetadata = services.getSiteMetadata ?? (async (id) => (await import("@ptd/site")).getDefinedSiteMetadata(id));
  const downloaderMetadata = services.getDownloaderMetadata ?? (async (type) => (await import("@ptd/downloader")).getDownloaderMetaData(type));
  if (command === "downloader_configs.save") {
    const raw = value.config as Record<string, unknown>;
    const config = validateDownloaderConfiguration(raw, await downloaderMetadata(String(raw?.type ?? "")));
    const metadata = await read();
    if (metadata.downloaders?.[config.id] && metadata.downloaders[config.id].type !== config.type) throw new Error("Downloader type cannot change");
    metadata.downloaders ??= {};
    metadata.downloaders[config.id] = config;
    await save(metadata);
    return { status: "executed", downloaderId: config.id };
  }
  if (command === "site_configs.save") {
    const siteId = typeof value.siteId === "string" ? value.siteId : "";
    if (!siteId) throw new Error("siteId is required");
    const definition = await siteMetadata(siteId);
    const config = validateSiteConfiguration(value.config, definition);
    const metadata = await read();
    metadata.sites ??= {};
    metadata.sites[siteId] = config;
    metadata.siteHostMap = {};
    metadata.siteNameMap = {};
    for (const [id, stored] of Object.entries(metadata.sites)) {
      let current: ISiteMetadata;
      try { current = id === siteId ? definition : await siteMetadata(id); } catch { metadata.siteNameMap[id] = stored.merge?.name ?? id; continue; }
      metadata.siteNameMap[id] = stored.merge?.name ?? current.name ?? id;
      for (const url of [stored.url, ...(stored.merge?.urls ?? current.urls ?? []), ...(stored.merge?.legacyUrls ?? current.legacyUrls ?? [])]) {
        if (url) try { metadata.siteHostMap[new URL(url).host] = id; } catch { /* obsolete definitions must not prevent saving */ }
      }
    }
    await save(metadata);
    return { status: "executed", siteId };
  }
  if (command === "search_solutions.save") {
    const solution = validateSearchSolution(value.solution);
    if (typeof solution.id !== "string" || !solution.id || solution.id === "default") throw new Error("Invalid solution ID");
    const metadata = await read();
    metadata.solutions ??= {};
    metadata.solutions[solution.id] = solution;
    await save(metadata);
    return { status: "executed", solutionId: solution.id };
  }
  if (command === "search_solutions.import") {
    const solutions = parseSearchSolutionImport(value.solutions);
    const metadata = await read();
    metadata.solutions ??= {};
    const ids: string[] = [];
    for (const source of solutions) {
      const id = crypto.randomUUID();
      metadata.solutions[id] = { ...source, id, enabled: false, createdAt: Date.now(), isDefault: false, sort: 1 };
      ids.push(id);
    }
    await save(metadata);
    return { status: "executed", importedCount: ids.length, solutionIds: ids };
  }
  const metadata = await read();
  const ids = Array.isArray(value.solutionIds) ? [...new Set(value.solutionIds.filter((id): id is string => typeof id === "string"))] : Object.keys(metadata.solutions ?? {});
  if (!ids.length || ids.length > 100 || ids.some((id) => !metadata.solutions?.[id])) throw new Error("Invalid export selection");
  const text = serializeSearchSolutions(ids.map((id) => metadata.solutions[id] as ISearchSolutionMetadata));
  const createOutput = services.createOutput ?? ((output) => mcpLocalReferences.put("output", output));
  const output = createOutput({ text, mimeType: "application/json", filename: "ptpp-search-solutions.json" });
  return { status: "prepared", outputRef: output.ref, expiresAt: output.expiresAt, solutionCount: ids.length };
}
