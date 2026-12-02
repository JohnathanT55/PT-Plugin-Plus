import path from "node:path";

import { extractSiteCatalog } from "../extractSiteCatalog.ts";

const VIRTUAL_ID = "virtual:ptpp-site-catalog";
const RESOLVED_VIRTUAL_ID = "\0virtual:ptpp-site-catalog";

export function vitePluginSiteCatalog() {
  let repoRoot = process.cwd();
  let cachedModulePromise: Promise<string> | undefined;

  return {
    name: "vite-plugin-ptpp-site-catalog",
    configResolved(config: { root: string }) {
      repoRoot = path.resolve(config.root, "..");
    },
    resolveId(id: string) {
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
    },
    async load(id: string) {
      if (id !== RESOLVED_VIRTUAL_ID) return;
      cachedModulePromise ??= extractSiteCatalog(repoRoot).then(
        (catalog) => `export const siteCatalog = ${JSON.stringify(catalog)};\n`,
      );
      return await cachedModulePromise;
    },
  };
}
