// Lightweight content-script probe: zero framework UI imports until a page matches.

import { PAGE_CAPTURE_MESSAGE, captureNavigationDocumentInPage } from "@/shared/pageCapture.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types/storages/config.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types/storages/metadata.ts";

import { matchContentScriptTarget } from "./matchPage.ts";

const CONTENT_APP_ENTRY = "src/entries/content-script/app/entry.js";
const MOUNT_FN_KEY = "__PTPP_MOUNT_CONTENT_APP__";

// Azusa and similar sites may permit ordinary page navigation while rejecting
// scripted XHR. The background opens one inactive page and asks this lightweight
// probe for its parsed navigation document without loading UI bundles.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== PAGE_CAPTURE_MESSAGE) return;
  void captureNavigationDocumentInPage().then(sendResponse);
  return true;
});

async function bootstrapMatchedPage(): Promise<void> {
  const stored = (await chrome.storage.local.get(["config", "metadata"])) as {
    config?: Partial<IConfigPiniaStorageSchema>;
    metadata?: Partial<IMetadataPiniaStorageSchema>;
  };

  const match = matchContentScriptTarget(window.location.href, stored.config, stored.metadata);
  if (!match) return;

  if ("socialSite" in match) {
    console.debug(`[PTD] Social site detected: ${match.socialSite}, loading app...`);
  } else {
    console.debug(`[PTD] host found for site: ${match.siteId}, loading app...`);
  }

  const globalScope = globalThis as Record<string, unknown>;
  if (typeof globalScope[MOUNT_FN_KEY] !== "function") {
    await import(/* @vite-ignore */ chrome.runtime.getURL(CONTENT_APP_ENTRY));
  }

  const mountApp = globalScope[MOUNT_FN_KEY] as ((doc: Document, data?: Record<string, unknown>) => unknown) | undefined;
  if (typeof mountApp === "function") {
    mountApp(document, match);
  }
}

void bootstrapMatchedPage();
