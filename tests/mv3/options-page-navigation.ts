import assert from "node:assert/strict";
import { chooseReusableOptionsPageTab } from "../../app/src/entries/shared/optionsPageNavigation.ts";

const tabs = [
  { id: 1 },
];

assert.equal(chooseReusableOptionsPageTab(tabs, 1)?.id, 1, "reuse the active PTPP tab");
assert.equal(chooseReusableOptionsPageTab(tabs, 99)?.id, 1, "reuse the only existing PTPP tab");
assert.equal(chooseReusableOptionsPageTab([{ id: 1 }, { id: 2 }], 2)?.id, 2, "the active PTPP tab is unambiguous even when others exist");
assert.equal(chooseReusableOptionsPageTab([{ id: 1 }, { id: 2 }], 99), undefined, "do not choose arbitrarily when multiple tabs exist");
assert.equal(chooseReusableOptionsPageTab([], 99), undefined, "create a new options tab when none exist");

console.log("Options-page navigation reuses the active or unique PTPP tab without guessing between multiple tabs.");
