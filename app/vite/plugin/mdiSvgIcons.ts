import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const VIRTUAL_ID = "virtual:ptpp-mdi-icons";
const RESOLVED_VIRTUAL_ID = "\0virtual:ptpp-mdi-icons";

const NON_ICON_MDI_CLASSES = new Set([
  "mdi-icons",
  "mdi-spin",
  "mdi-rotate-45",
  "mdi-rotate-90",
  "mdi-rotate-135",
  "mdi-rotate-180",
  "mdi-rotate-225",
  "mdi-rotate-270",
  "mdi-rotate-315",
  "mdi-flip-h",
  "mdi-flip-v",
  "mdi-dark",
  "mdi-light",
  "mdi-inactive",
  "mdi-set",
]);

const DYNAMIC_MDI_ICONS = [
  "mdi-progress-close",
  "mdi-progress-wrench",
  "mdi-progress-check",
  "mdi-progress-alert",
  "mdi-progress-pencil",
  "mdi-progress-clock",
  "mdi-progress-question",
  "mdi-progress-helper",
];

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, out);
    } else if (/\.(ts|vue)$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export function mdiNameToExport(iconName: string): string {
  return (
    "mdi" +
    iconName
      .slice(4)
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("")
  );
}

/**
 * Scan `app/src` for all static and dynamically constructed `mdi-*` icon names
 * and validate that each resolves to an export in `@mdi/js`.
 */
export function scanMdiIcons(srcRoot: string): Array<{ name: string; exportName: string }> {
  const require = createRequire(import.meta.url);
  const mdiJs = require("@mdi/js") as Record<string, string>;

  const discovered = new Set<string>(DYNAMIC_MDI_ICONS);
  for (const filePath of walkSourceFiles(srcRoot)) {
    const content = fs.readFileSync(filePath, "utf8");
    for (const match of content.matchAll(/\bmdi-([a-z0-9-]+)\b/g)) {
      const iconName = `mdi-${match[1]}`;
      if (NON_ICON_MDI_CLASSES.has(iconName) || /^mdi-\d+px$/.test(iconName) || iconName.endsWith("-")) {
        continue;
      }
      discovered.add(iconName);
    }
  }

  const missing: string[] = [];
  const entries: Array<{ name: string; exportName: string }> = [];
  for (const name of [...discovered].sort()) {
    const exportName = mdiNameToExport(name);
    if (typeof mdiJs[exportName] === "string" && mdiJs[exportName].length > 0) {
      entries.push({ name, exportName });
    } else {
      missing.push(`${name} (${exportName})`);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Unmapped MDI icon(s) in @mdi/js: ${missing.join(", ")}`);
  }

  return entries;
}

export function vitePluginMdiSvgIcons() {
  let projectRoot = process.cwd();
  let cachedModuleCode: string | undefined;

  return {
    name: "vite-plugin-ptpp-mdi-svg-icons",
    configResolved(config: { root: string }) {
      projectRoot = config.root;
    },
    resolveId(id: string) {
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
    },
    load(id: string) {
      if (id !== RESOLVED_VIRTUAL_ID) return;
      if (!cachedModuleCode) {
        const srcRoot = path.resolve(projectRoot, "src");
        const entries = scanMdiIcons(srcRoot);
        const imports = entries.map((e) => e.exportName).join(", ");
        const mappings = entries.map((e) => `  "${e.name}": ${e.exportName},`).join("\n");
        cachedModuleCode = `import { ${imports} } from "@mdi/js";\nexport const mdiIconMap = {\n${mappings}\n};\n`;
      }
      return cachedModuleCode;
    },
  };
}
