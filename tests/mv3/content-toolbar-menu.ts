import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { listenForOutsidePointer } from "../../app/src/entries/shared/outsidePointer.ts";

class FakeShadowRoot extends EventTarget {
  host: object;

  constructor(host: object) {
    super();
    this.host = host;
  }
}

const previousShadowRoot = (globalThis as any).ShadowRoot;
(globalThis as any).ShadowRoot = FakeShadowRoot;

try {
  const documentTarget = new EventTarget();
  const host = {};
  const shadowRoot = new FakeShadowRoot(host);
  const anchor = { ownerDocument: documentTarget, getRootNode: () => shadowRoot } as any;
  const menu = {};
  let outsideCount = 0;
  const stop = listenForOutsidePointer(
    anchor,
    () => [anchor, menu],
    () => {
      outsideCount += 1;
    },
  );

  const dispatch = (target: EventTarget, path: object[]) => {
    const event = new Event("pointerdown");
    Object.defineProperty(event, "composedPath", { value: () => path });
    target.dispatchEvent(event);
  };

  dispatch(shadowRoot, [menu, shadowRoot]);
  dispatch(shadowRoot, [anchor, shadowRoot]);
  assert.equal(outsideCount, 0, "anchor and menu clicks remain inside the menu");

  // A closed shadow root is visible to the page only through its host. The
  // document listener must defer to the root listener rather than closing the
  // menu before the menu item click can run.
  dispatch(documentTarget, [host, documentTarget]);
  assert.equal(outsideCount, 0, "document host event is handled by the shadow root");

  dispatch(shadowRoot, [{}, shadowRoot]);
  assert.equal(outsideCount, 1, "a pointer outside both anchor and menu closes once");
  stop();
  dispatch(shadowRoot, [{}, shadowRoot]);
  assert.equal(outsideCount, 1, "cleanup removes both document and shadow listeners");
} finally {
  if (previousShadowRoot === undefined) delete (globalThis as any).ShadowRoot;
  else (globalThis as any).ShadowRoot = previousShadowRoot;
}

const contentUtils = readFileSync("app/src/entries/content-script/app/utils.ts", "utf8");
assert.match(contentUtils, /let nextPageType: TPageType = "unknown"/);
assert.match(contentUtils, /siteInstance\.value = nextSiteInstance/);
assert.match(contentUtils, /pageType\.value = nextPageType/);
assert.doesNotMatch(contentUtils, /pageType\.value = "unknown"; \/\/ 重置为 unknown/);

console.log("Content toolbar menu tests passed: closed-shadow outside handling and atomic page-type publication.");
