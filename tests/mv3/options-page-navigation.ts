import assert from "node:assert/strict";
import { executeBrowserCommand } from "../../app/src/entries/shared/mcpBrowserCommands.ts";
import {
  chooseOptionsPageTabToFocus,
  chooseReusableOptionsPageTab,
} from "../../app/src/entries/shared/optionsPageNavigation.ts";

const requests: unknown[] = [];
const send = async (type: string, data?: unknown) => {
  assert.equal(type, "openOptionsPage");
  requests.push(data);
};
await executeBrowserCommand(send, "browser.open_options", {});
await executeBrowserCommand(send, "browser.open_options", { path: "/" });
await executeBrowserCommand(send, "browser.open_options", { path: "/my-collection" });
await executeBrowserCommand(send, "browser.search", { keyword: "example" });
assert.deepEqual(
  requests,
  [undefined, "/", "/my-collection", { path: "/search-entity", query: { search: "example", plan: "default", flush: 1 } }],
  "toolbar clicks leave the route unspecified while explicit navigation and searches keep their destinations",
);
await assert.rejects(
  executeBrowserCommand(send, "browser.open_options", { path: "https://example.invalid/" }),
  /Unsupported options page/,
);

const openPages = [
  { id: 1, windowId: 10, lastAccessed: 100, incognito: false },
  { id: 2, windowId: 10, lastAccessed: 200, incognito: false },
  { id: 3, windowId: 20, lastAccessed: 300, incognito: false },
  { id: 4, windowId: 10, lastAccessed: 400, incognito: true },
];
const otherTab = { id: 99, windowId: 10, incognito: false };
assert.equal(chooseOptionsPageTabToFocus(openPages, openPages[0])?.id, 1, "stay on the active PTPP page");
assert.equal(chooseOptionsPageTabToFocus(openPages, otherTab)?.id, 2, "focus the last used page in this window");
assert.equal(chooseOptionsPageTabToFocus(openPages, { ...otherTab, windowId: 30 })?.id, 3, "reuse across windows");
assert.equal(chooseOptionsPageTabToFocus([openPages[3]], otherTab), undefined, "do not switch into private browsing");
assert.equal(chooseOptionsPageTabToFocus(openPages)?.id, 3, "avoid private tabs when the active tab is unknown");
assert.equal(chooseOptionsPageTabToFocus([], otherTab), undefined, "no options page is open");

const tabs = [{ id: 1 }];
assert.equal(chooseReusableOptionsPageTab(tabs, 1)?.id, 1, "reuse the active PTPP tab");
assert.equal(chooseReusableOptionsPageTab(tabs, 99)?.id, 1, "reuse the only existing PTPP tab");
assert.equal(chooseReusableOptionsPageTab([{ id: 1 }, { id: 2 }], 2)?.id, 2, "the active PTPP tab is unambiguous even when others exist");
assert.equal(chooseReusableOptionsPageTab([{ id: 1 }, { id: 2 }], 99), undefined, "do not choose arbitrarily when multiple tabs exist");
assert.equal(chooseReusableOptionsPageTab([], 99), undefined, "create a new options tab when none exist");

console.log("Toolbar clicks focus existing PTPP tabs while explicit navigation avoids overwriting ambiguous targets.");
