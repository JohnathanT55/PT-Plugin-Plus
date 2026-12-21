type SendMessage = (type: string, data?: unknown) => Promise<any>;
const optionRoutes = new Set(["/", "/my-data", "/my-client", "/search-entity", "/search-result-snapshot", "/download-history", "/my-collection", "/keep-upload-task", "/set-downloader", "/set-base", "/set-site", "/set-download-paths", "/set-search-solution", "/set-backup", "/logger", "/technology-stack", "/special-thank"]);
/** Shared by toolbar, context menu, omnibox and MCP; never accepts an arbitrary URL. */
export async function executeBrowserCommand(send: SendMessage, command: string, input: Record<string, unknown>) {
  if (command === "browser.open_options") {
    // Preserve the current route on toolbar clicks. An explicit "/" still opens the home page.
    const { path } = input;
    if (path !== undefined && (typeof path !== "string" || !optionRoutes.has(path))) {
      throw new Error("Unsupported options page");
    }
    await send("openOptionsPage", path);
    return { status: "executed", path };
  }
  if (command === "browser.search") {
    const keyword = typeof input.keyword === "string" ? input.keyword.trim() : "";
    const plan = typeof input.plan === "string" ? input.plan.trim() : "default";
    if (!keyword || keyword.length > 500 || !plan || plan.length > 200) throw new Error("Invalid search keyword or plan");
    await send("openOptionsPage", { path: "/search-entity", query: { search: keyword, plan, flush: 1 } });
    return { status: "executed", presented: true };
  }
  throw new Error("Unsupported browser command");
}
