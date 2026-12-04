// Shared by every CodeMirror view that opens a panel with inputs (the
// editor, the diff).
import { ViewPlugin } from "@codemirror/view";

// CodeMirror's search/replace panel inputs (plus any future panel that
// renders text inputs) inherit WKWebView's spellcheck + autocorrect.
// They squiggle every regex, identifier, and non-English token the
// user types. A MutationObserver on the view's DOM strips the attrs
// off any input that appears, including inputs added later when the
// search panel opens. Cheap: one observer per editor instance.
export const noAutocorrectOnPanelInputs = ViewPlugin.define(view => {
  const strip = (root: ParentNode) => {
    root.querySelectorAll("input, textarea").forEach(el => {
      const i = el as HTMLInputElement | HTMLTextAreaElement;
      i.spellcheck = false;
      i.setAttribute("autocorrect", "off");
      i.setAttribute("autocapitalize", "off");
      i.setAttribute("autocomplete", "off");
    });
  };
  strip(view.dom);
  const mo = new MutationObserver(muts => {
    for (const m of muts) {
      m.addedNodes.forEach(n => {
        if (n instanceof HTMLElement) strip(n);
      });
    }
  });
  mo.observe(view.dom, { childList: true, subtree: true });
  return { destroy() { mo.disconnect(); } };
});
