let creating: Promise<void> | null = null;
const offscreenPath = "src/entries/offscreen/offscreen.html";

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL(offscreenPath);
  for (let attempt = 0; ; attempt++) {
    try {
      // A failed attempt may still have created the document.
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [offscreenUrl],
      });
      if (contexts.length) return;
      await chrome.offscreen.createDocument({
        url: offscreenPath,
        reasons: [chrome.offscreen.Reason.DOM_PARSER, chrome.offscreen.Reason.CLIPBOARD],
        justification: "Allow DOM_PARSER, CLIPBOARD, BLOBS in background.",
      });
      return;
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

export function setupOffscreenDocument(): Promise<void> {
  if (__BROWSER__ === "firefox") return Promise.resolve();

  // Share discovery and retries, then allow a later alarm to try again even on failure.
  creating ??= ensureOffscreenDocument().finally(() => {
    creating = null;
  });
  return creating;
}

void setupOffscreenDocument().catch(() => console.warn("[PTPP MV3] Offscreen document startup failed"));
