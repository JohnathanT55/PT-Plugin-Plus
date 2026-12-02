declare module "virtual:ptpp-mdi-icons" {
  export const mdiIconMap: Record<string, string>;
}

declare module "virtual:ptpp-site-catalog" {
  import type { TSiteID } from "@ptd/site";
  import type { ISiteCatalogEntry } from "../vite/extractSiteCatalog.ts";

  export const siteCatalog: Record<TSiteID, ISiteCatalogEntry>;
}
