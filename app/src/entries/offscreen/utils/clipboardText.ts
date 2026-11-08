/** Copy one trusted extension-generated text payload from the offscreen document. */
export function copyTextToClipboard(text: string): boolean {
  if (!text || typeof document === "undefined" || !document.body || typeof document.execCommand !== "function") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let copied = false;
  try {
    copied = document.execCommand("copy") === true;
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }
  return copied;
}
