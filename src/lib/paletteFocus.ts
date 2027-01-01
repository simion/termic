/** `onFocusOutside` for a palette (a non-modal Radix dialog).
 *
 *  Radix closes a non-modal dialog when focus leaves it, and focus leaves for
 *  reasons that are not the user's: an editor still loading behind the palette
 *  focuses itself when it is ready. The palette then closed by itself under
 *  whoever had just opened it. So while it is open, focus comes back to the
 *  query. A click outside still closes it (that is `onPointerDownOutside`),
 *  and another dialog opening over it still may take the focus. */
export function keepPaletteFocus(
  e: { target: EventTarget | null; preventDefault: () => void },
  open: boolean,
  input: HTMLElement | null,
): void {
  if (!open) return; // closing: what its command opened is taking over
  if ((e.target as Element | null)?.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
  e.preventDefault();
  input?.focus();
}
