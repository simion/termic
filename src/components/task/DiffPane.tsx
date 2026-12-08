// Diff viewer with a Side-by-side ⇄ Unified toggle, both backed by
// CodeMirror 6 with full syntax highlighting (langForPath, shared
// with EditorPane). Side-by-side uses MergeView; unified uses
// unifiedMergeView in a single read-only editor.

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DiffTab, Task, GitFile } from "@/lib/types";
import { taskFileDiffSides, taskGitStatus, taskGitCompare, type DiffSides } from "@/lib/ipc";
import { BinaryDiffBody } from "./BinaryDiffBody";
import { orderedFiles, readView } from "./GitPanel";
import { Button } from "@/components/ui/Button";
import { FolderOpen, Columns2, AlignJustify, Eye, CircleAlert, X, Code2, BookOpen } from "lucide-react";
import { htmlPreviewSrcdoc } from "@/lib/htmlPreview";
import { svgDataUrl } from "@/lib/previewPaths";
import { useApp } from "@/store/app";
import { useFileViewed, useIsViewed } from "@/store/fileViewed";
import { usePrefs, resolveTheme } from "@/store/prefs";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers, highlightActiveLine, keymap } from "@codemirror/view";
import { search, searchKeymap } from "@codemirror/search";
import { noAutocorrectOnPanelInputs } from "@/lib/cmPanelInputs";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { cn } from "@/lib/utils";
import { langForPath } from "@/lib/languageExts";
import { resolveEditorTheme, editorSurfaceTheme } from "@/lib/editorTheme";
import { reviewCommentsExtension, dispatchFileComment } from "./reviewCommentsExt";
import { MessageSquarePlus } from "lucide-react";
import { ContextMenuRoot, ContextMenuTrigger, ContextMenuContent } from "@/components/ui/ContextMenu";
import { CopyPathItems } from "./CopyPathItems";
import { attachHiddenScrollRestore } from "@/lib/hiddenScrollRestore";

type Mode = "side" | "unified";
const LS_DIFF_MODE = "diffMode";

// Issue #40: syntax themes color comments dim by design (Atom One, the default
// dark "auto" theme, uses #54636D), which de-emphasizes them while you write
// code. In a DIFF you're reading what changed, so a changed comment block
// renders as dim slate text on the green/red line wash, very low contrast.
// Override comments to the app's `--color-fg-dim` (still subdued, but legible
// on every palette and auto-adapting light/dark). Scoped to the diff only so
// the editor keeps comments recessive. Prec.highest so it wins over the syntax
// theme's own comment rule; other tags fall through (this styles comments only).
const diffCommentContrast = Prec.highest(
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--color-fg-dim)" },
    ]),
  ),
);

function readMode(): Mode {
  try { return (localStorage.getItem(LS_DIFF_MODE) as Mode) === "side" ? "side" : "unified"; }
  catch { return "unified"; }
}
function writeMode(m: Mode) {
  try { localStorage.setItem(LS_DIFF_MODE, m); } catch {}
}

const MarkdownPreview = lazy(() =>
  import("./MarkdownPreview").then(m => ({ default: m.MarkdownPreview })),
);
const MarkdownDiffPreview = lazy(() =>
  import("./MarkdownDiffPreview").then(m => ({ default: m.MarkdownDiffPreview })),
);

/** What a NEW file can be rendered as instead of read as text. A new file's
 *  diff is the whole file, so for a document the useful view is the
 *  document. A CHANGED file has a rendered view only when it is markdown
 *  (MarkdownDiffPreview: both versions side by side, changed blocks tinted);
 *  a changed HTML or SVG keeps the diff only, since nothing maps a rendered
 *  page back to the lines that changed. Images already render in the diff
 *  (BinaryDiffBody). */
export function newFilePreviewKind(path: string): "markdown" | "html" | "svg" | null {
  const base = path.split("/").pop() ?? path;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "svg") return "svg";
  return null;
}

/** Source or rendered, remembered on this machine, as two choices. A new
 *  previewable file is the whole file, so it opens rendered unless the user
 *  said source. A CHANGED markdown file opens on the source diff unless the
 *  user said rendered: the diff is what it is opened for, and it is where
 *  ⌘F in the diff and review comments work. Rendered is one click away. */
const LS_DIFF_NEW_FILE_VIEW = "diffNewFileView";
const LS_DIFF_CHANGED_MD_VIEW = "diffChangedMdView";
type NewFileView = "source" | "preview";
function readSourceOrPreview(key: string, fallback: NewFileView): NewFileView {
  try {
    const v = localStorage.getItem(key);
    return v === "source" || v === "preview" ? v : fallback;
  } catch { return fallback; }
}

export function DiffPane({ task, tab, active = false, ownsFind = false }: {
  task: Task;
  tab: DiffTab;
  active?: boolean;
  /** TaskView's `ownsFind` (docs/gotchas.md, GH #71). Only the rendered
   *  markdown diff uses it; the source views have CodeMirror's own find. */
  ownsFind?: boolean;
}) {
  // `t` is taken by the @lezer/highlight tags import above, so the
  // translation function is `tr`.
  const { t: tr } = useTranslation("panels");
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(() => readMode());
  // New or deleted file: one diff side is empty, so side-by-side would
  // just show a blank pane (issue #26). We render unified instead and
  // disable the toggle, without touching the persisted preference.
  const [oneSided, setOneSided] = useState(false);
  // Set for an image/binary file, where there are no lines to diff: the
  // CodeMirror views are never built and BinaryDiffBody renders instead.
  const [binary, setBinary] = useState<DiffSides | null>(null);
  // True once a comment-bearing editor is mounted (either mode). Gates the
  // header "Comment" button so it never fires into a not-yet-built view.
  const [commentable, setCommentable] = useState(false);
  // Working-tree fingerprint of this file (from the diff load), so the
  // header's "Viewed" toggle anchors to the same fp the Git panel rows use
  // (GH #42). Empty for a deletion → the toggle is hidden.
  const [fp, setFp] = useState("");
  // A new file's text, labeled with the path it was read for (a recycled
  // tab swaps the path before the next read lands), for the preview.
  const [newText, setNewText] = useState<{ path: string; text: string } | null>(null);
  // Both versions of a changed markdown file, labeled the same way, for the
  // rendered diff.
  const [mdPair, setMdPair] = useState<{ path: string; before: string; after: string } | null>(null);
  const [newFileView, setNewFileView] = useState<NewFileView>(() => readSourceOrPreview(LS_DIFF_NEW_FILE_VIEW, "preview"));
  const [changedMdView, setChangedMdView] = useState<NewFileView>(() => readSourceOrPreview(LS_DIFF_CHANGED_MD_VIEW, "source"));
  // Staleness (GH #266). The pane does not live-update: content moving under
  // a reader mid-review is worse than content being old. Instead the tab says
  // it is out of date and re-reads when asked, which is how GitHub handles a
  // PR that gains commits while you read it.
  //
  // `fsRevision` is the task's "files may have changed" tick (bumped when an
  // agent settles). On its rising edge the CURRENT fingerprint is fetched and
  // compared with the loaded one, so the banner only appears when this file
  // actually differs, not merely because the agent touched something.
  const fsRev = useApp(s => s.fsRevision[task.id] ?? 0);
  const [stale, setStale] = useState(false);
  // Read inside an effect that must not re-run when it changes, so a ref
  // rather than a dependency.
  const fpRef = useRef("");
  fpRef.current = fp;
  const viewed = useIsViewed(task.id, tab.path, fp);
  // A History-tab diff (GH #199) compares two REVISIONS: neither side is the
  // working copy. That turns off the two review affordances, which both
  // address the live file — "viewed" is keyed on the worktree fingerprint,
  // and a review comment left here would ride on a file version nobody is
  // about to edit.
  const commitSha = tab.scope?.startsWith("commit:") ? tab.scope.slice("commit:".length) : null;
  // A Compare diff (GH #208) reads a base commit against the LIVE file, so
  // it keeps both affordances the History tab has to drop — but its "next
  // file" is the compare list, not the staging panes, so the walk below forks
  // on this.
  const baseSha = tab.scope?.startsWith("base:") ? tab.scope.slice("base:".length) : null;
  const hostRef = useRef<HTMLDivElement>(null);
  // The host div is the scroll container for both modes; its position
  // dies with the box when a hidden task/tab goes display:none in
  // WKWebView — record and re-apply it. The host outlives mode/file
  // swaps (only innerHTML is replaced), so attach once.
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return attachHiddenScrollRestore(el);
  }, []);
  // Only one of these is mounted at a time depending on `mode`.
  const mergeRef = useRef<MergeView | null>(null);
  const editorRef = useRef<EditorView | null>(null);
  // Focus the diff when its tab comes to the front, as the editor does, so
  // ⌘F finds it straight after a click in the Git panel. Once per arrival:
  // a later rebuild (Refresh, mode switch) must not pull focus from wherever
  // the user went since. Timers, not rAF: WebKit freezes rAF while occluded.
  const activeRef = useRef(active);
  activeRef.current = active;
  const wantFocusRef = useRef(false);
  const focusOnArrival = () => {
    const v = mergeRef.current?.b ?? editorRef.current;
    if (!v || !activeRef.current || !wantFocusRef.current) return;
    wantFocusRef.current = false;
    v.focus();
  };
  useEffect(() => {
    if (!active) return;
    wantFocusRef.current = true;
    const timer = window.setTimeout(focusOnArrival, 0);
    return () => window.clearTimeout(timer);
  }, [active]);
  const addTab = useApp(s => s.addTab);
  const editorFontSize = usePrefs(s => s.editorFontSize);

  /** "Next unseen file" for a Compare diff (GH #208). The staging walk below
   *  cannot serve this one: most of a compare list is already committed, so
   *  those files don't appear in `git status` at all and the walk would stop
   *  at the first of them. Re-reads the same list the Compare panel renders,
   *  in the same view order, and steps to the next file whose viewed mark
   *  isn't current. `mergeBase` is off on purpose — the sha in the scope IS
   *  the resolved left side, and resolving it a second time against HEAD
   *  could move it (a "direct" compare's base is not an ancestor). */
  const advanceWithinCompare = async (sha: string) => {
    try {
      // Member files carry a `dir_name/` prefix, host files don't. Longest
      // match wins so a member called "app" can't claim "apps/whatever".
      const member = (task.composition ?? [])
        .filter(m => tab.path.startsWith(`${m.dir_name}/`))
        .sort((a, b) => b.dir_name.length - a.dir_name.length)[0];
      const pfx = member ? `${member.dir_name}/` : "";
      const rel = tab.path.slice(pfx.length);
      const cmp = await taskGitCompare(task.id, member?.dir_name ?? "", sha, false);
      const seen = useFileViewed.getState().byTask[task.id] ?? {};
      const ordered = orderedFiles(cmp.files, readView());
      const idx = ordered.findIndex(f => f.path === rel);
      if (idx === -1) return;
      const next = ordered.slice(idx + 1).find(f => f.fp !== "" && seen[pfx + f.path] !== f.fp);
      if (!next) return;
      useApp.getState().openPreviewTab(task.id, {
        type: "diff",
        path: pfx + next.path,
        // Same base, so the walked-to diff shows the sides a click on its row
        // in the panel would.
        scope: `base:${sha}`,
        title: `Δ ${next.path.split("/").pop()}`,
      });
    } catch {
      // Compare failed — leave the current (now-viewed) diff open.
    }
  };

  // Mark this file viewed and, when ticking it ON, walk to the next file you
  // haven't looked at yet — the GitHub PR-review flow. Mirrors the Git panel's
  // focusNext (advance after acting on a file) but skips files already viewed,
  // since "what's next" in a review means the next UNSEEN diff. Un-viewing
  // never navigates. Files are flattened to task-relative paths in the
  // same alphabetical order the Git panel rows use.
  const markViewedAndAdvance = async () => {
    const wasViewed = viewed;
    useFileViewed.getState().toggle(task.id, tab.path, fp);
    if (wasViewed) return; // un-viewing: stay put
    if (baseSha) {
      await advanceWithinCompare(baseSha);
      return;
    }
    try {
      const status = await taskGitStatus(task.id);
      const seen = useFileViewed.getState().byTask[task.id] ?? {};
      // Match the sidebar exactly: it shows ONE repo at a time, stacked as
      // Unstaged then Staged, each pane in the active view's render order
      // (tree puts folders first — a flat path sort would jump around). So
      // resolve this file's repo, then walk that repo's files in that order.
      const viewMode = readView();
      const hideUntracked = (() => { try { return localStorage.getItem("gitHideUntracked") === "1"; } catch { return false; } })();
      for (const r of status.repos) {
        const pfx = r.dir_name ? `${r.dir_name}/` : "";
        if (pfx && !tab.path.startsWith(pfx)) continue;
        const rel = pfx ? tab.path.slice(pfx.length) : tab.path;
        const filt = (fs: GitFile[]) => hideUntracked ? fs.filter(f => f.status !== "?") : fs;
        const ordered = [
          ...orderedFiles(filt(r.unstaged), viewMode).map(f => ({ f, pane: "unstaged" as const })),
          ...orderedFiles(filt(r.staged), viewMode).map(f => ({ f, pane: "staged" as const })),
        ];
        // A partially-staged file appears in BOTH panes — anchor the walk
        // at the occurrence this tab was opened from, not the first one.
        const idx = ordered.findIndex(x => x.f.path === rel && (!tab.scope || x.pane === tab.scope));
        if (idx === -1) continue; // file lives in a different repo
        const next = ordered
          .slice(idx + 1)
          .find(x => x.f.fp !== "" && seen[pfx + x.f.path] !== x.f.fp);
        if (next) {
          useApp.getState().openPreviewTab(task.id, {
            type: "diff",
            path: pfx + next.f.path,
            // Keep the pane the file came from so the walked-to diff
            // shows the same sides a click on its row would (GH #122).
            scope: next.pane,
            title: `Δ ${next.f.path.split("/").pop()}`,
          });
        }
        return;
      }
    } catch {
      // Status fetch failed — leave the current (now-viewed) diff open.
    }
  };
  // Same syntax theme as the editor, independently configurable per app
  // mode. A change re-renders → the effect below rebuilds the diff view
  // with the new palette. The "auto" syntax theme also follows the app
  // palette, so rebuild on theme switch too.
  const editorThemeIdDark = usePrefs(s => s.editorThemeIdDark);
  const editorThemeIdLight = usePrefs(s => s.editorThemeIdLight);
  const themeMode = usePrefs(s => s.themeMode);
  const appIsLight = resolveTheme(themeMode) === "light";
  const editorThemeId = appIsLight ? editorThemeIdLight : editorThemeIdDark;

  function setModeAndPersist(m: Mode) {
    writeMode(m);
    setMode(m);
  }

  useEffect(() => {
    // Nothing loaded yet, or this pane is showing a pair of committed blobs
    // (`commit:`), which cannot change under us.
    if (!fpRef.current || commitSha) return;
    let alive = true;
    taskFileDiffSides(task.id, tab.path, tab.scope)
      .then(next => { if (alive && next.fp !== fpRef.current) setStale(true); })
      .catch(() => { /* a read that fails is not evidence of a change */ });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fsRev]);

  useEffect(() => {
    let alive = true;
    setErr(null);
    setCommentable(false);
    setBinary(null);
    setStale(false);
    setNewText(null);
    setMdPair(null);
    // Grammars come from CodeMirror's registry now, so resolving one is a
    // chunk fetch. It rides ALONGSIDE the diff read rather than after it, and
    // needs no guard of its own: `alive` already covers the whole load, the
    // path cannot change without this effect re-running, and a diff has no
    // per-file syntax override to race with.
    Promise.all([
      taskFileDiffSides(task.id, tab.path, tab.scope),
      langForPath(tab.path),
    ]).then(([sides, byPath]) => {
      if (!alive || !hostRef.current) return;
      setFp(sides.fp);
      if (sides.kind !== "text") {
        // Tear down whatever the previous file left mounted — this pane has
        // no editor at all, and a stale MergeView would keep rendering.
        mergeRef.current?.destroy();
        mergeRef.current = null;
        editorRef.current?.destroy();
        editorRef.current = null;
        hostRef.current.innerHTML = "";
        setOneSided(false);
        setBinary(sides);
        return;
      }
      // Existence flags, not content emptiness — "" is what BOTH a missing
      // side and an empty file serialize to, and a file truncated to 0 bytes
      // still has two real sides to compare.
      const degenerate = !sides.original_exists || !sides.modified_exists;
      setOneSided(degenerate);
      setNewText(!sides.original_exists && sides.modified_exists ? { path: tab.path, text: sides.modified } : null);
      setMdPair(!degenerate && newFilePreviewKind(tab.path) === "markdown"
        ? { path: tab.path, before: sides.original, after: sides.modified } : null);
      // Tear any prior view down before mounting the new one.
      mergeRef.current?.destroy();
      mergeRef.current = null;
      editorRef.current?.destroy();
      editorRef.current = null;
      hostRef.current.innerHTML = "";

      const lang = byPath?.ext ?? null;
      const baseExt: Extension[] = [
        // readOnly ALONE, never `EditorView.editable.of(false)`: an
        // uneditable content DOM cannot take focus, and every CodeMirror
        // keymap binds there, so ⌘F (the find bar below) went dead
        // (docs/gotchas.md, the `.claude/` link bullet).
        EditorState.readOnly.of(true),
        // Find in the diff, the editor's own bar: ⌘F in the side that has
        // focus, Enter / ⇧Enter step, Esc closes. Read-only, so its Replace
        // fields do nothing.
        search({ top: true }),
        keymap.of(searchKeymap),
        noAutocorrectOnPanelInputs,
        lineNumbers(),
        highlightActiveLine(),
        EditorView.lineWrapping,
        // Same syntax theme as the editor; surfaces pulled from the app
        // CSS vars. dimActiveLine=true — the diff's per-line red/green
        // tints carry the signal, the active-line wash would muddy it.
        resolveEditorTheme(editorThemeId, appIsLight),
        diffCommentContrast, // issue #40: keep changed comments legible on the wash
        editorSurfaceTheme(editorFontSize, false, true),
        EditorView.theme({
          // @codemirror/merge styles "changed text" as a 2px
          // linear-gradient strip pinned to the bottom of the run —
          // it renders as a ragged green/red underline under every
          // changed word, the eyesore. Replace it with a flat
          // translucent highlight box.
          //
          // !important is REQUIRED: the merge baseTheme's selector
          // (`&dark.cm-merge-b .cm-changedText`, 3 classes) out-
          // specifies a plain `.cm-changedText` rule, so without it
          // our flat background loses and the gradient underline
          // stays. The merge rules aren't !important themselves, so
          // !important wins regardless of specificity.
          // Issue #40: keep the changed-WORD highlights soft so they don't
          // wash out syntax-coloured (often dim, e.g. comments) text on the
          // inserted side. A gentle word tint + a clear per-LINE wash carry
          // the add/remove signal instead of a heavy block behind the text.
          ".cm-changedText": {
            background: "rgba(64,160,90,0.16) !important",
            textDecoration: "none",
            borderRadius: "2px",
            boxShadow: "none",
          },
          // Side-by-side: the original ("a") editor's changed runs are
          // removals — tint them red. More specific than the plain
          // `.cm-changedText` above so it wins on that side only.
          "&.cm-merge-a .cm-changedText": {
            background: "rgba(239,83,80,0.16) !important",
          },
          // Per-line washes. Symmetric green/red so an inserted line and a
          // deleted line read at the same weight (the old setup tinted the
          // deleted side lighter, which made added lines look "louder").
          // The shared @theme tokens, which the rendered markdown diff uses too.
          ".cm-changedLine": {
            backgroundColor: "var(--color-diff-insert) !important",
          },
          "ins.cm-insertedLine, .cm-insertedLine": {
            backgroundColor: "var(--color-diff-insert) !important",
          },
          ".cm-deletedChunk": {
            backgroundColor: "rgba(239,83,80,0.12)",
          },
          "del.cm-deletedLine, .cm-deletedLine": {
            backgroundColor: "var(--color-diff-delete) !important",
          },
          ".cm-deletedText": {
            background: "rgba(239,83,80,0.16) !important",
            textDecoration: "none",
          },
          // CodeMirror merge wraps inserted/deleted lines in <ins>/<del>
          // tags — the browser's UA stylesheet underlines <ins> and
          // strikes through <del>, which is what made every changed
          // line look underlined. Drop those.
          "ins.cm-insertedLine, ins.cm-insertedLine *": {
            textDecoration: "none !important",
          },
          "ins.cm-insertedLine .cm-changedText, .cm-insertedLine .cm-changedText, ins.cm-insertedLine .cm-insertedText, .cm-insertedLine .cm-insertedText, ins.cm-insertedLine .cm-inserted, .cm-insertedLine .cm-inserted": {
            background: "transparent !important",
          },
          "del.cm-deletedLine, del.cm-deletedLine *": {
            textDecoration: "none !important",
          },
          "del.cm-deletedLine .cm-deletedText, .cm-deletedLine .cm-deletedText, del.cm-deletedLine .cm-deleted, .cm-deletedLine .cm-deleted": {
            background: "transparent !important",
          },
          // The "N unchanged lines" collapsed-fold widget. @codemirror/merge
          // ships it with a hard-coded dark gradient that renders as a solid
          // black bar under a light app theme (issue #40). Re-skin it to the
          // app surface vars so it tracks any palette.
          ".cm-collapsedLines": {
            background: "color-mix(in srgb, var(--color-fg) 6%, transparent) !important",
            color: "var(--color-fg-dim) !important",
            backgroundImage: "none !important",
            borderTop: "1px solid var(--color-border-soft)",
            borderBottom: "1px solid var(--color-border-soft)",
          },
          ".cm-collapsedLines:hover": {
            background: "color-mix(in srgb, var(--color-fg) 11%, transparent) !important",
            color: "var(--color-fg) !important",
          },
        }),
      ];
      if (lang) baseExt.push(lang as Extension);

      // Inline review comments (#28) on the MODIFIED side in BOTH modes, so
      // line numbers + quotes always refer to the new file (what an agent
      // acts on). In side-by-side the comment cards are block widgets on the
      // `b` pane: MergeView only re-aligns its two panes at change-chunk
      // boundaries, so the panes drift slightly below a card until the next
      // hunk. Accepted tradeoff (unified is pixel-exact); the alternative is
      // an out-of-flow overlay, which is a lot more machinery for this.
      // Empty for a historical revision: review comments address the file the
      // agent is about to edit, and this diff's right side is a commit that
      // already happened (GH #199).
      const isCommitScope = !!tab.scope?.startsWith("commit:");
      const commentExt = isCommitScope ? [] : reviewCommentsExtension(task.id, tab.path);

      // GH #118: @codemirror/merge's default diffConfig caps the precise
      // diff at scanLimit 500 changed characters per scanned range; a big
      // file with many changes (pnpm-lock.yaml) trips it and falls back
      // to a coarse diff that paints far more as changed than `git diff`
      // reports. Deepen the scan and bound the work by wall-clock instead,
      // so a pathological pair degrades gracefully rather than freezing.
      const diffConfig = { scanLimit: 50_000, timeout: 1_500 };

      if (mode === "side" && !degenerate) {
        mergeRef.current = new MergeView({
          parent: hostRef.current,
          a: { doc: sides.original, extensions: baseExt },
          b: { doc: sides.modified, extensions: [...baseExt, commentExt] },
          highlightChanges: true,
          gutter: true,
          collapseUnchanged: { margin: 3, minSize: 6 },
          diffConfig,
        });
        setCommentable(!isCommitScope);
      } else if (!sides.original_exists) {
        // A NEW file is shown as the file, not as a diff against nothing:
        // every line painted as an insertion is a wall of green that says
        // only "this file is new", which the file list already says. The
        // add/remove washes are kept for files that have a before to compare
        // with, where they carry the signal. (A deleted file keeps its red
        // view: the removed text is the only thing left to show.)
        editorRef.current = new EditorView({
          parent: hostRef.current,
          doc: sides.modified,
          extensions: [...baseExt, commentExt],
        });
        setCommentable(!isCommitScope);
      } else {
        editorRef.current = new EditorView({
          parent: hostRef.current,
          doc: sides.modified,
          extensions: [
            ...baseExt,
            commentExt,
            unifiedMergeView({
              original: sides.original,
              highlightChanges: true,
              gutter: true,
              syntaxHighlightDeletions: true,
              mergeControls: false,
              collapseUnchanged: { margin: 3, minSize: 6 },
              diffConfig,
            }),
          ],
        });
        setCommentable(!isCommitScope);
      }
      window.setTimeout(focusOnArrival, 0);
    }).catch(e => alive && setErr(String(e)));
    return () => {
      alive = false;
      mergeRef.current?.destroy(); mergeRef.current = null;
      editorRef.current?.destroy(); editorRef.current = null;
    };
  }, [task.id, tab.path, tab.scope, editorFontSize, mode, editorThemeId, appIsLight, tab.reloadNonce]);

  const effectiveMode: Mode = oneSided ? "unified" : mode;

  const previewKind = newText && newText.path === tab.path ? newFilePreviewKind(tab.path) : null;
  const mdDiff = mdPair && mdPair.path === tab.path ? mdPair : null;
  // The switch shows the choice of the kind of file on screen.
  const newView = mdDiff ? changedMdView : newFileView;
  const setNewViewAndPersist = (v: NewFileView) => {
    if (mdDiff) {
      setChangedMdView(v);
      try { localStorage.setItem(LS_DIFF_CHANGED_MD_VIEW, v); } catch {}
    } else {
      setNewFileView(v);
      try { localStorage.setItem(LS_DIFF_NEW_FILE_VIEW, v); } catch {}
    }
  };
  const showingPreview = (!!previewKind || !!mdDiff) && newView === "preview";
  const themeDark = !appIsLight;
  const loadRemoteImages = usePrefs(s => s.loadRemoteImages);
  const reader = usePrefs(s => s.markdownReader);
  const memberDirs = useMemo(() => task.composition?.map(m => m.dir_name), [task.composition]);

  return (
    // bg MUST be opaque: tab swap keeps the codex/claude terminal
    // mounted under us via visibility-toggle, and xterm's WebGL canvas
    // bleeds through any transparent ancestor.
    <div className="flex h-full flex-col bg-[var(--color-bg)]" data-testid="diff-pane" data-diff-loaded={fp ? "1" : "0"}>
      {/* Out-of-date notice (GH #266). A strip above the diff rather than
          anything that moves the content, because the whole point is that
          the reader decides when the ground shifts. Dismissible: a reader
          who has decided to finish reading the old state should not have to
          keep looking at it. */}
      {stale && (
        <div
          data-testid="diff-stale-banner"
          className="flex shrink-0 items-center gap-2 border-b border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-3 py-1.5 text-[12px] text-[var(--color-fg-dim)]"
        >
          <CircleAlert className="h-3.5 w-3.5 shrink-0 text-[var(--color-warn)]" />
          <span className="min-w-0 flex-1 truncate">
            {tr("diff.staleNotice")}
          </span>
          <button
            type="button"
            data-testid="diff-stale-refresh"
            onClick={() => useApp.getState().patchTab(task.id, tab.id, {
              reloadNonce: (tab.reloadNonce ?? 0) + 1,
            })}
            className="shrink-0 rounded bg-[var(--color-bg-3)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--color-fg)] hover:bg-[var(--color-hover)]"
          >
            {tr("refresh", { ns: "common" })}
          </button>
          <button
            type="button"
            aria-label={tr("dismiss", { ns: "common" })}
            onClick={() => setStale(false)}
            className="shrink-0 rounded p-0.5 text-[var(--color-fg-faint)] hover:text-[var(--color-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-3">
        {/* Selectable + right-clickable so the path can be copied (GH #44).
            `select-text` overrides the pane's default non-selectable chrome. */}
        <ContextMenuRoot>
          <ContextMenuTrigger asChild>
            <span
              title={tab.path}
              className="font-mono text-[12.5px] text-[var(--color-fg-dim)] truncate cursor-text select-text"
            >{tab.path}</span>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <CopyPathItems rel={tab.path} root={task.path} />
          </ContextMenuContent>
        </ContextMenuRoot>
        {/* Which revision this is. Without it a historical diff is
            indistinguishable from the working-tree one. */}
        {commitSha && (
          <span
            data-testid="diff-commit-chip"
            title={tr("diff.comparingWithParent", { sha: commitSha })}
            className="ml-2 shrink-0 rounded bg-[var(--color-bg-3)] px-1.5 font-mono text-[11px] leading-[18px] text-[var(--color-fg-faint)]"
          >
            {commitSha.slice(0, 7)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {/* Source ⇄ Preview, for a NEW markdown / HTML / SVG file and a
              CHANGED markdown file. */}
          {(previewKind || mdDiff) && (
            <div className="mr-1 inline-flex items-stretch rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-[2px]" role="radiogroup">
              {([
                ["source", Code2, tr("diff.sourceTip")],
                ["preview", BookOpen, tr("diff.previewTip")],
              ] as const).map(([v, Icon, tip]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={newView === v}
                  data-testid={`diff-new-view-${v}`}
                  title={tip}
                  onClick={() => setNewViewAndPersist(v)}
                  className={cn(
                    "h-6 rounded-[5px] px-1.5 text-[11.5px] transition-colors",
                    newView === v
                      ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                      : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                  )}
                ><Icon className="h-3.5 w-3.5" /></button>
              ))}
            </div>
          )}
          {/* Side-by-side ⇄ Unified toggle. Persisted in localStorage
              so the user's preference sticks across launches. Hidden for an
              image/binary diff: both modes are line-based. */}
          <div className={cn(
            "mr-1 inline-flex items-stretch rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-[2px]",
            (binary || showingPreview) && "hidden",
          )}>
            <button
              type="button"
              title={tr("diff.unifiedTip")}
              data-testid="diff-mode-unified"
              onClick={() => setModeAndPersist("unified")}
              className={cn(
                "h-6 rounded-[5px] px-1.5 text-[11.5px] transition-colors",
                effectiveMode === "unified"
                  ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                  : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
              )}
            ><AlignJustify className="h-3.5 w-3.5" /></button>
            <button
              type="button"
              title={oneSided ? tr("diff.sideBySideUnavailable") : tr("diff.sideBySideTip")}
              data-testid="diff-mode-side"
              disabled={oneSided}
              onClick={() => setModeAndPersist("side")}
              className={cn(
                "h-6 rounded-[5px] px-1.5 text-[11.5px] transition-colors",
                effectiveMode === "side"
                  ? "bg-[var(--color-bg-3)] text-[var(--color-fg)]"
                  : "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                oneSided && "cursor-not-allowed opacity-40 hover:text-[var(--color-fg-dim)]",
              )}
            ><Columns2 className="h-3.5 w-3.5" /></button>
          </div>
          {/* Whole-file comment. Targets the modified pane: the `b` editor in
              side-by-side, the single editor in unified. */}
          {commentable && !showingPreview && (
            <Button size="sm" variant="ghost" title={tr("diff.commentFileTip")} onClick={() => {
              const v = mergeRef.current?.b ?? editorRef.current;
              if (v) { v.focus(); dispatchFileComment(v); }
            }}><MessageSquarePlus className="h-4 w-4" /> {tr("diff.comment")}</Button>
          )}
          <Button size="sm" variant="ghost" title={tr("diff.openFileTip")} onClick={() =>
            addTab(task.id, { id: crypto.randomUUID(), type: "edit", path: tab.path, title: tab.path.split("/").pop() || tab.path })
          }><FolderOpen className="h-4 w-4" /> {tr("open", { ns: "common" })}</Button>
          {/* Mark-as-viewed (GH #42): mirrors the Git panel row checkbox.
              Hidden for deletions (no working-tree file to fingerprint). */}
          {fp !== "" && !commitSha && (
            <Button
              size="sm"
              variant="ghost"
              title={viewed ? tr("shared.markNotViewed") : tr("diff.markViewedAdvance")}
              onClick={markViewedAndAdvance}
              className={cn(viewed && "text-[var(--color-accent)]")}
            >
              <Eye className="h-4 w-4" />
              {viewed ? tr("diff.viewed") : tr("shared.markViewed")}
            </Button>
          )}
        </div>
      </div>
      {err && <div className="p-4 font-mono text-[12.5px] text-[var(--color-err)]">{tr("shared.errorWithMessage", { message: err })}</div>}
      {!err && binary && <BinaryDiffBody sides={binary} />}
      {/* Hidden rather than unmounted while `binary` renders: the effect bails
          on a null hostRef, so unmounting the CodeMirror parent here would
          leave the next TEXT file in this tab with nowhere to mount. */}
      {!err && (
        <div
          ref={hostRef}
          data-selectable
          className={cn("min-h-0 flex-1 overflow-auto", (binary || showingPreview) && "hidden")}
        />
      )}
      {/* A changed markdown file, rendered: both versions, changed blocks
          tinted. Comments stay in Source, where lines are lines. */}
      {!err && showingPreview && mdDiff && (
        <div data-testid="diff-md-preview-wrap" className="min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={<div className="p-4 text-[13px] text-[var(--color-fg-dim)]">{tr("shared.loadingPreview")}</div>}>
            <MarkdownDiffPreview
              before={mdDiff.before}
              after={mdDiff.after}
              themeDark={themeDark}
              ctx={{ taskId: task.id, filePath: tab.path, epoch: fsRev, memberDirs }}
              refPath={tab.path}
              reader={reader}
              ownsFind={ownsFind}
              remoteImagesAllowed={loadRemoteImages}
              onAlwaysLoadRemoteImages={loadRemoteImages ? undefined : () => usePrefs.getState().setLoadRemoteImages(true)}
            />
          </Suspense>
        </div>
      )}
      {/* The rendered new file. The source editor above stays mounted
          (hidden), so switching back keeps its scroll and comments. */}
      {!err && showingPreview && newText && (
        <div data-testid="diff-new-preview" data-kind={previewKind} className="min-h-0 flex-1 overflow-hidden">
          {previewKind === "markdown" && (
            <Suspense fallback={<div className="p-4 text-[13px] text-[var(--color-fg-dim)]">{tr("shared.loadingPreview")}</div>}>
              <MarkdownPreview
                text={newText.text}
                themeDark={themeDark}
                ctx={{ taskId: task.id, filePath: tab.path, epoch: fsRev, memberDirs }}
                refPath={tab.path}
                reader={reader}
                ownsFind={false}
                remoteImagesAllowed={loadRemoteImages}
                onAlwaysLoadRemoteImages={loadRemoteImages ? undefined : () => usePrefs.getState().setLoadRemoteImages(true)}
              />
            </Suspense>
          )}
          {previewKind === "html" && (
            // The same boundary as HtmlPane: an empty sandbox (opaque
            // origin, no script) and the CSP the srcdoc carries.
            <iframe
              title={tab.path}
              sandbox=""
              srcDoc={htmlPreviewSrcdoc(newText.text, loadRemoteImages)}
              className="h-full w-full border-0 bg-[var(--color-html-canvas)]"
            />
          )}
          {previewKind === "svg" && (
            <div
              className="flex h-full items-center justify-center overflow-auto p-4"
              style={{
                backgroundImage:
                  "linear-gradient(45deg, var(--color-bg-2) 25%, transparent 25%, transparent 75%, var(--color-bg-2) 75%), " +
                  "linear-gradient(45deg, var(--color-bg-2) 25%, transparent 25%, transparent 75%, var(--color-bg-2) 75%)",
                backgroundSize: "16px 16px",
                backgroundPosition: "0 0, 8px 8px",
              }}
            >
              <img src={svgDataUrl(newText.text)} alt={tab.path} className="max-h-full max-w-full object-contain" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
