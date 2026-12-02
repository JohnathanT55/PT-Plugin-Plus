export const PAGE_CAPTURE_MESSAGE = "PTPP_CAPTURE_NAVIGATION_DOCUMENT";

/**
 * Poll briefly after load so server-rendered tracker rows appended just after
 * document completion are present in the captured DOM snapshot.
 */
export async function captureNavigationDocumentInPage(): Promise<{ html: string; url: string }> {
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline && !document.querySelector("a[href*='details.php?id=']")) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return { html: document.documentElement.outerHTML, url: window.location.href };
}
