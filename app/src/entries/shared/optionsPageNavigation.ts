export interface OptionsPageTabRef { id?: number }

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
