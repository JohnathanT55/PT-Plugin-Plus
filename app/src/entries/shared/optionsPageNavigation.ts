export interface OptionsPageTabRef {
  id?: number;
  windowId?: number;
  incognito?: boolean;
  lastAccessed?: number;
}

/** Focusing never replaces a route, so multiple open pages are safe to choose from. */
export function chooseOptionsPageTabToFocus<T extends OptionsPageTabRef>(
  optionsTabs: T[],
  activeTab?: OptionsPageTabRef,
): T | undefined {
  const candidates = optionsTabs.filter((tab) => (tab.incognito ?? false) === (activeTab?.incognito ?? false));
  const current = candidates.find((tab) => tab.id !== undefined && tab.id === activeTab?.id);
  if (current) return current;

  const local = candidates.filter((tab) => tab.windowId === activeTab?.windowId);
  return (local.length ? local : candidates).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}

/** Reuse the current options tab, or the only known options tab; ambiguity creates a new tab. */
export function chooseReusableOptionsPageTab<T extends OptionsPageTabRef>(
  optionsTabs: T[],
  activeTabId?: number,
): T | undefined {
  if (activeTabId !== undefined) {
    const exact = optionsTabs.find((tab) => tab.id === activeTabId);
    if (exact) return exact;
  }
  return optionsTabs.length === 1 ? optionsTabs[0] : undefined;
}
