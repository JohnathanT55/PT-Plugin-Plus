import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { ISiteMetadata, SiteSchema, TSiteFullUrl, TSiteID } from "../src/packages/site/types/site.ts";
import { restoreSecureLink } from "../src/packages/site/utils/html.ts";

export interface ISiteCatalogEntry {
  id: TSiteID;
  name: string;
  aka?: string[];
  urls: TSiteFullUrl[];
  legacyUrls?: TSiteFullUrl[];
  type: "private" | "public";
  schema: SiteSchema;
  version?: number;
  description?: string;
  tags: string[];
  isDead?: boolean;
  favicon?: string;
  hasSearch: boolean;
  hasUserInfo: boolean;
}

/**
 * Bundle and evaluate all `app/src/packages/site/definitions/*.ts` modules in memory
 * using esbuild, returning a lightweight static catalog for UI listing and lookup.
 */
export async function extractSiteCatalog(repoRoot: string): Promise<Record<TSiteID, ISiteCatalogEntry>> {
  const require = createRequire(import.meta.url);
  const esbuild = require(require.resolve("esbuild", {
    paths: [path.dirname(require.resolve("vite/package.json", { paths: [repoRoot] }))],
  })) as typeof import("esbuild");

  const definitionsDir = path.resolve(repoRoot, "app/src/packages/site/definitions");
  const packagesDir = path.resolve(repoRoot, "app/src/packages");
  const srcDir = path.resolve(repoRoot, "app/src");

  const files = fs
    .readdirSync(definitionsDir)
    .filter((file) => file.endsWith(".ts"))
    .sort();

  const virtualEntry = [
    ...files.map((file, idx) => `import * as def_${idx} from "./${file}";`),
    `export const definitions = {`,
    ...files.map((file, idx) => `  ${JSON.stringify(file.slice(0, -3))}: def_${idx}.siteMetadata,`),
    `};`,
  ].join("\n");

  const tempDir = path.resolve(repoRoot, "node_modules/.vite-temp");
  fs.mkdirSync(tempDir, { recursive: true });
  const tempBundle = path.join(tempDir, `site-catalog-${process.pid}-${Date.now()}.mjs`);

  const resolveTsPath = (targetPath: string): string => {
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) return targetPath;
    if (fs.existsSync(`${targetPath}.ts`)) return `${targetPath}.ts`;
    if (fs.existsSync(path.join(targetPath, "index.ts"))) return path.join(targetPath, "index.ts");
    return targetPath;
  };

  try {
    await esbuild.build({
      stdin: {
        contents: virtualEntry,
        resolveDir: definitionsDir,
        loader: "ts",
      },
      bundle: true,
      write: true,
      outfile: tempBundle,
      format: "esm",
      platform: "node",
      packages: "external",
      logLevel: "silent",
      define: {
        __BROWSER__: JSON.stringify(process.env.TARGET || "chrome"),
        __RESOURCE_SITE_ICONS__: "[]",
        "import.meta.env": "{}",
      },
      plugins: [
        {
          name: "ptpp-catalog-extract",
          setup(build) {
            build.onResolve({ filter: /^(?:@\/|sizzle$)/ }, (args) => ({
              path: args.path,
              namespace: "ptpp-stub",
            }));
            build.onLoad({ filter: /.*/, namespace: "ptpp-stub" }, () => ({
              contents: "export const sendMessage = async () => undefined; export const onMessage = () => {}; export default Object.assign(() => [], {});",
              loader: "js",
            }));
            build.onResolve({ filter: /^@ptd(?:\/|$)/ }, (args) => ({
              path: resolveTsPath(
                args.path === "@ptd" ? packagesDir : path.resolve(packagesDir, args.path.slice(5)),
              ),
            }));
            build.onResolve({ filter: /^~\// }, (args) => ({
              path: resolveTsPath(path.resolve(srcDir, args.path.slice(2))),
            }));
            build.onLoad({ filter: /[\\/]app[\\/]src[\\/]packages[\\/].*\.ts$/ }, (args) => {
              let contents = fs.readFileSync(args.path, "utf8");
              if (contents.includes("import.meta.glob")) {
                contents = contents.replace(/import\.meta\.glob(?:<[^>]*>)?\([^)]*\)/g, "({})");
              }
              return { contents, loader: "ts" };
            });
          },
        },
      ],
    });

    const mod = (await import(pathToFileURL(tempBundle).href)) as {
      definitions: Record<string, ISiteMetadata>;
    };

    const catalog: Record<TSiteID, ISiteCatalogEntry> = {};
    for (const [siteId, rawMeta] of Object.entries(mod.definitions)) {
      if (!rawMeta) continue;
      const schema =
        rawMeta.schema ?? (rawMeta.type === "private" ? "AbstractPrivateSite" : "AbstractBittorrentSite");
      const entry: ISiteCatalogEntry = {
        id: (rawMeta.id ?? siteId) as TSiteID,
        name: rawMeta.name ?? siteId,
        ...(rawMeta.aka?.length ? { aka: [...rawMeta.aka] } : {}),
        urls: (rawMeta.urls ?? []).map((u) => restoreSecureLink(String(u))),
        ...(rawMeta.legacyUrls?.length
          ? { legacyUrls: rawMeta.legacyUrls.map((u) => restoreSecureLink(String(u))) }
          : {}),
        type: rawMeta.type,
        schema,
        ...(rawMeta.version !== undefined ? { version: rawMeta.version } : {}),
        ...(rawMeta.description !== undefined ? { description: rawMeta.description } : {}),
        tags: [...(rawMeta.tags ?? [])],
        ...(rawMeta.isDead !== undefined ? { isDead: rawMeta.isDead } : {}),
        ...(rawMeta.favicon !== undefined ? { favicon: rawMeta.favicon } : {}),
        hasSearch: Boolean(rawMeta.search && Object.keys(rawMeta.search).length > 0),
        hasUserInfo: Boolean(rawMeta.userInfo && Object.keys(rawMeta.userInfo).length > 0),
      };
      catalog[siteId as TSiteID] = entry;
    }

    return catalog;
  } finally {
    if (fs.existsSync(tempBundle)) {
      fs.rmSync(tempBundle, { force: true });
    }
  }
}
