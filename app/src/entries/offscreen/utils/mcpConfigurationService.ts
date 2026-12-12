import type { ISiteMetadata } from "@ptd/site";
import type { TorrentClientMetaData } from "@ptd/downloader";
import type { IDefaultDownloaderConfig, IMetadataPiniaStorageSchema, ISearchSolutionMetadata, ISiteDownloadProfile } from "@/shared/types.ts";
import { validateDownloaderConfiguration, validateSiteConfiguration } from "@/shared/configurationValidation.ts";
import { parseSearchSolutionImport, serializeSearchSolutions, validateSearchSolution } from "@/shared/searchSolutionConfig.ts";
import { hasSiteDownloadDirectoryBinding, normalizeSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import type { TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";

export type ConfigurationCommand =
  | "downloader_configs.save"
  | "downloader_configs.delete"
  | "download_defaults.save_local"
  | "site_configs.save"
  | "site_configs.delete"
  | "site_download_profiles.save_local"
  | "site_download_profiles.delete_local"
  | "search_solutions.save"
  | "search_solutions.enabled"
  | "search_solutions.default"
  | "search_solutions.copy"
  | "search_solutions.delete"
  | "search_solutions.import"
  | "search_solutions.export";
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
    const raw = value.localRef
      ? mcpLocalReferences.get<Record<string, unknown>>(String(value.localRef), "downloader-config", String(value.downloaderId ?? ""))
      : value.config as Record<string, unknown>;
    const config = validateDownloaderConfiguration(raw, await downloaderMetadata(String(raw?.type ?? "")));
    const metadata = await read();
    if (metadata.downloaders?.[config.id] && metadata.downloaders[config.id].type !== config.type) throw new Error("Downloader type cannot change");
    metadata.downloaders ??= {};
    metadata.downloaders[config.id] = config;
    await save(metadata);
    if (typeof value.localRef === "string") mcpLocalReferences.remove(value.localRef);
    return { status: "executed", downloaderId: config.id };
  }
  if (command === "downloader_configs.delete") {
    const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim() : "";
    if (!downloaderId) throw new Error("downloaderId is required");
    const metadata = await read();
    if (!metadata.downloaders?.[downloaderId]) return { status: "not_found", downloaderId };
    delete metadata.downloaders[downloaderId];
    if (metadata.defaultDownloader?.id === downloaderId) metadata.defaultDownloader = {};
    let removedProfiles = 0;
    for (const [siteId, profile] of Object.entries(metadata.siteDownloadProfiles ?? {})) {
      if (profile.byDownloader?.[downloaderId]) { delete profile.byDownloader[downloaderId]; removedProfiles += 1; }
      if (profile.defaultDownloaderId === downloaderId) delete profile.defaultDownloaderId;
      if (!Object.keys(profile.byDownloader ?? {}).length) delete metadata.siteDownloadProfiles[siteId];
    }
    await save(metadata);
    return { status: "executed", downloaderId, removedProfiles };
  }
  if (command === "download_defaults.save_local") {
    const reference = typeof value.localRef === "string" ? value.localRef : "";
    const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim() : "";
    if (!reference || !downloaderId) throw new Error("localRef and downloaderId are required");
    const config = mcpLocalReferences.get<IDefaultDownloaderConfig>(reference, "default-downloader", downloaderId);
    const metadata = await read();
    if (!metadata.downloaders?.[downloaderId]) return { status: "not_found", downloaderId };
    if (config.id !== downloaderId || typeof config.folder !== "string" || typeof config.tags !== "string") throw new Error("Invalid staged default downloader configuration");
    metadata.defaultDownloader = { id: downloaderId, folder: config.folder, tags: config.tags };
    await save(metadata);
    mcpLocalReferences.remove(reference);
    return { status: "executed", downloaderId };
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
    if (typeof value.localRef === "string") mcpLocalReferences.remove(value.localRef);
    return { status: "executed", siteId };
  }
  if (command === "site_configs.delete") {
    const siteId = typeof value.siteId === "string" ? value.siteId.trim() : "";
    if (!siteId) throw new Error("siteId is required");
    const metadata = await read();
    if (!metadata.sites?.[siteId]) return { status: "not_found", siteId };
    delete metadata.sites[siteId];
    delete metadata.siteDownloadProfiles?.[siteId];
    metadata.siteHostMap = {};
    metadata.siteNameMap = {};
    for (const [id, stored] of Object.entries(metadata.sites)) {
      let current: ISiteMetadata;
      try { current = await siteMetadata(id); } catch { metadata.siteNameMap[id] = stored.merge?.name ?? id; continue; }
      metadata.siteNameMap[id] = stored.merge?.name ?? current.name ?? id;
      for (const url of [stored.url, ...(stored.merge?.urls ?? current.urls ?? []), ...(stored.merge?.legacyUrls ?? current.legacyUrls ?? [])]) {
        if (url) try { metadata.siteHostMap[new URL(url).host] = id; } catch { /* invalid legacy URLs are ignored */ }
      }
    }
    await save(metadata);
    return { status: "executed", siteId };
  }
  if (command === "site_download_profiles.save_local") {
    const reference = typeof value.localRef === "string" ? value.localRef : "";
    const siteId = typeof value.siteId === "string" ? value.siteId.trim() : "";
    if (!reference || !siteId) throw new Error("localRef and siteId are required");
    const profile = mcpLocalReferences.get<ISiteDownloadProfile>(reference, "site-download-profile", siteId);
    const metadata = await read();
    if (!metadata.sites?.[siteId]) return { status: "not_found", siteId };
    const byDownloader = Object.fromEntries(Object.entries(profile.byDownloader ?? {}).flatMap(([downloaderId, target]) => {
      if (!metadata.downloaders?.[downloaderId]) return [];
      const normalized = normalizeSiteDownloadTarget(target);
      return normalized.directories.length || normalized.tags.length || normalized.autoStart !== undefined ? [[downloaderId, normalized]] : [];
    }));
    const defaultDownloaderId = profile.defaultDownloaderId && metadata.downloaders?.[profile.defaultDownloaderId] && hasSiteDownloadDirectoryBinding(byDownloader[profile.defaultDownloaderId])
      ? profile.defaultDownloaderId
      : undefined;
    metadata.siteDownloadProfiles ??= {};
    if (Object.keys(byDownloader).length) metadata.siteDownloadProfiles![siteId] = { siteId, byDownloader, ...(defaultDownloaderId ? { defaultDownloaderId } : {}) };
    else delete metadata.siteDownloadProfiles?.[siteId];
    await save(metadata);
    mcpLocalReferences.remove(reference);
    return { status: "executed", siteId, bindingCount: Object.keys(byDownloader).length };
  }
  if (command === "site_download_profiles.delete_local") {
    const siteId = typeof value.siteId === "string" ? value.siteId.trim() : "";
    const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim() : "";
    if (!siteId) throw new Error("siteId is required");
    const metadata = await read();
    const profile = metadata.siteDownloadProfiles?.[siteId];
    if (!profile) return { status: "not_found", siteId };
    if (downloaderId) {
      if (!profile.byDownloader?.[downloaderId]) return { status: "not_found", siteId, downloaderId };
      delete profile.byDownloader[downloaderId];
      if (profile.defaultDownloaderId === downloaderId) delete profile.defaultDownloaderId;
      if (!Object.keys(profile.byDownloader).length) delete metadata.siteDownloadProfiles?.[siteId];
    } else delete metadata.siteDownloadProfiles?.[siteId];
    await save(metadata);
    return { status: "executed", siteId, downloaderId: downloaderId || undefined };
  }
  if (command === "search_solutions.save") {
    const solutionValue = value.localRef
      ? mcpLocalReferences.get<unknown>(String(value.localRef), "search-solutions", typeof value.solutionId === "string" ? value.solutionId : undefined)
      : value.solution;
    const solution = validateSearchSolution(solutionValue);
    if (typeof solution.id !== "string" || !solution.id || solution.id === "default") throw new Error("Invalid solution ID");
    const metadata = await read();
    metadata.solutions ??= {};
    metadata.solutions[solution.id] = solution;
    await save(metadata);
    if (typeof value.localRef === "string") mcpLocalReferences.remove(value.localRef);
    return { status: "executed", solutionId: solution.id };
  }
  if (command === "search_solutions.enabled") {
    const solutionId = typeof value.solutionId === "string" ? value.solutionId : "";
    if (!solutionId || typeof value.enabled !== "boolean") throw new Error("solutionId and enabled are required");
    const metadata = await read();
    const solution = metadata.solutions?.[solutionId];
    if (!solution) return { status: "not_found", solutionId };
    metadata.solutions[solutionId] = { ...solution, enabled: value.enabled };
    await save(metadata);
    return { status: "executed", solutionId, enabled: value.enabled };
  }
  if (command === "search_solutions.default") {
    const solutionId = value.solutionId === null ? "default" : typeof value.solutionId === "string" ? value.solutionId : "";
    if (!solutionId) throw new Error("solutionId is required");
    const metadata = await read();
    if (solutionId !== "default" && !metadata.solutions?.[solutionId]) return { status: "not_found", solutionId };
    metadata.defaultSolutionId = solutionId;
    for (const [id, solution] of Object.entries(metadata.solutions ?? {})) solution.isDefault = solutionId !== "default" && id === solutionId;
    await save(metadata);
    return { status: "executed", defaultSolutionId: solutionId };
  }
  if (command === "search_solutions.delete") {
    const solutionId = typeof value.solutionId === "string" ? value.solutionId : "";
    if (!solutionId || solutionId === "default") throw new Error("solutionId is invalid");
    const metadata = await read();
    if (!metadata.solutions?.[solutionId]) return { status: "not_found", solutionId };
    delete metadata.solutions[solutionId];
    if (metadata.defaultSolutionId === solutionId) metadata.defaultSolutionId = "default";
    for (const [id, solution] of Object.entries(metadata.solutions ?? {})) solution.isDefault = metadata.defaultSolutionId !== "default" && id === metadata.defaultSolutionId;
    await save(metadata);
    return { status: "executed", solutionId };
  }
  if (command === "search_solutions.copy") {
    const solutionId = typeof value.solutionId === "string" ? value.solutionId : "";
    const name = typeof value.name === "string" ? value.name.trim().slice(0, 160) : "";
    if (!solutionId || !name) throw new Error("solutionId and name are required");
    const metadata = await read();
    const source = metadata.solutions?.[solutionId];
    if (!source) return { status: "not_found", solutionId };
    const copied = structuredClone(source);
    copied.id = crypto.randomUUID();
    copied.name = name;
    copied.createdAt = Date.now();
    copied.enabled = false;
    copied.isDefault = false;
    copied.sort = Math.max(0, ...Object.values(metadata.solutions ?? {}).map((item) => Number(item.sort) || 0)) + 1;
    copied.solutions = copied.solutions.map((entry) => {
      if (entry.id === "default") return entry;
      const previousId = entry.id;
      const nextId = crypto.randomUUID();
      entry.id = nextId;
      if (entry.searchEntries[previousId]) { entry.searchEntries[nextId] = entry.searchEntries[previousId]; delete entry.searchEntries[previousId]; }
      return entry;
    });
    metadata.solutions[copied.id] = copied;
    await save(metadata);
    return { status: "executed", solutionId: copied.id };
  }
  if (command === "search_solutions.import") {
    const rawSolutions = value.fileRef
      ? mcpLocalReferences.get<unknown>(String(value.fileRef), "search-solutions")
      : value.solutions;
    const solutions = parseSearchSolutionImport(rawSolutions);
    const metadata = await read();
    metadata.solutions ??= {};
    const ids: string[] = [];
    for (const source of solutions) {
      const id = crypto.randomUUID();
      metadata.solutions[id] = { ...source, id, enabled: false, createdAt: Date.now(), isDefault: false, sort: 1 };
      ids.push(id);
    }
    await save(metadata);
    if (typeof value.fileRef === "string") mcpLocalReferences.remove(value.fileRef);
    return { status: "executed", importedCount: ids.length, solutionIds: ids };
  }
  const metadata = await read();
  const ids = Array.isArray(value.solutionIds) ? [...new Set(value.solutionIds.filter((id): id is string => typeof id === "string"))] : Object.keys(metadata.solutions ?? {});
  if (!ids.length || ids.length > 100 || ids.some((id) => !metadata.solutions?.[id])) throw new Error("Invalid export selection");
  const text = serializeSearchSolutions(ids.map((id) => metadata.solutions[id] as ISearchSolutionMetadata));
  if (value.local === true) return { status: "executed", text, solutionCount: ids.length };
  const createOutput = services.createOutput ?? ((output) => mcpLocalReferences.put("output", output));
  const output = createOutput({ text, mimeType: "application/json", filename: "ptpp-search-solutions.json" });
  return { status: "prepared", outputRef: output.ref, expiresAt: output.expiresAt, solutionCount: ids.length };
}
