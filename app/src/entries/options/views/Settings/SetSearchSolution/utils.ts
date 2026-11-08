import { nanoid } from "nanoid";
import type { ISearchCategories, TSelectSearchCategoryValue, TSiteID } from "@ptd/site";

import { useMetadataStore } from "@/options/stores/metadata.ts";
import type { ISearchSolution } from "@/shared/types/storages/metadata.ts";
import { buildSiteSearchSolution } from "@/shared/searchSolutionConfig.ts";

const metadataStore = useMetadataStore();

export const radioDefault = Symbol("default");

export type TSelectCategory = Record<ISearchCategories["key"], TSelectSearchCategoryValue | symbol>;

export async function getSiteMetaCategory(siteId: TSiteID): Promise<ISearchCategories[]> {
  return (await metadataStore.getSiteMergedMetadata(siteId, "category", []))!;
}

export function isDefaultCategory(field: TSelectSearchCategoryValue | symbol) {
  return Array.isArray(field) ? field.length === 0 : field === radioDefault;
}

export async function generateSiteSearchSolution(
  siteId: TSiteID,
  selectCategory: TSelectCategory,
): Promise<ISearchSolution> {
  const siteMetaCategory = await getSiteMetaCategory(siteId);
  return buildSiteSearchSolution(siteId, siteMetaCategory, selectCategory, nanoid());
}

function getCategory(siteMetaCategory: ISearchCategories[], key: string) {
  return siteMetaCategory.find((x) => x.key === key) ?? { key, name: key, options: [] };
}

export function getCategoryName(siteMetaCategory: ISearchCategories[], key: string) {
  return getCategory(siteMetaCategory, key)?.name ?? key;
}

export function getCategoryOptionName(
  siteMetaCategory: ISearchCategories[],
  key: string,
  value: string | number | (string | number)[],
) {
  const options = getCategory(siteMetaCategory, key)?.options ?? [];
  if (Array.isArray(value)) {
    return value.map((v) => options.find((o) => o.value === v)?.name ?? v).join(", ");
  } else {
    return options.find((o) => o.value === value)?.name ?? value;
  }
}
