/** Listen inside a closed shadow boundary as well as on the surrounding page. */
export function listenForOutsidePointer(
  anchor: HTMLElement,
  elements: () => Array<HTMLElement | undefined>,
  onOutside: (event: Event) => void,
): () => void {
  const ownerDocument = anchor.ownerDocument;
  const root = anchor.getRootNode();
  const shadowRoot = root instanceof ShadowRoot ? root : undefined;
  const check = (event: Event) => {
    const path = event.composedPath();
    if (!elements().some((element) => element && path.includes(element))) onOutside(event);
  };
  const checkDocument = (event: Event) => {
    // document only sees the host for a closed root. The root listener can
    // distinguish a menu item from another toolbar button without closing
    // the menu at pointerdown, before the item's click can run.
    if (shadowRoot && event.composedPath().includes(shadowRoot.host)) return;
    check(event);
  };
  const capture = { capture: true };
  shadowRoot?.addEventListener("pointerdown", check, capture);
  ownerDocument.addEventListener("pointerdown", checkDocument, capture);
  return () => {
    shadowRoot?.removeEventListener("pointerdown", check, capture);
    ownerDocument.removeEventListener("pointerdown", checkDocument, capture);
  };
}
