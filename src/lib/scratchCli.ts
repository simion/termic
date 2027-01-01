// The webview half of `termic scratchpad list|new|write|read|rm|clear`: an
// agent's notes for the human, in the task's scratchpads.
//
// The server resolves the task; everything about pads happens here, because
// an OPEN pad's truth is its editor buffer (lib/scratchLive). A write to an
// open pad goes into that buffer, so it shows the moment it lands and Cmd+Z
// takes it back; a closed pad is plain scratch IPC.

import { isUserWatchingIn, useApp } from "@/store/app";
import * as ipc from "@/lib/ipc";
import { livePad, padDiskSettled, trackPadDiskWrite } from "@/lib/scratchLive";
import { scratchTab, scratchTargetId } from "@/lib/scratchTabs";
import { deriveScratchTitle, SCRATCH_UNTITLED } from "@/lib/scratchTitle";
import type { ScratchTab } from "@/lib/types";
import { useUI } from "@/store/ui";
import { i18n } from "@/lib/i18n";

export interface PadInfo {
  id: string;
  title: string;
  syntax?: string;
  open: boolean;
}

interface PadParams {
  taskId: string;
  op: "list" | "new" | "write" | "read" | "remove" | "clear";
  pad?: string;
  title?: string | null;
  content?: string | null;
  append?: boolean;
  /** A language as typed: name, alias or extension (GH #517). */
  syntax?: string | null;
}

function openPads(targetId: string): Map<string, ScratchTab> {
  const tabsState = useApp.getState().tabs;
  const direct = tabsState[targetId];
  if (direct) {
    return new Map(
      direct.filter((t): t is ScratchTab => t.type === "scratch").map(t => [t.scratchId, t]),
    );
  }
  const allTabs = Object.values(tabsState).flat();
  return new Map(
    allTabs
      .filter((t): t is ScratchTab => t.type === "scratch" && scratchTargetId(t) === targetId)
      .map(t => [t.scratchId, t]),
  );
}

/** Every pad in the task, with the window's title where the pad is open (the
 *  index title lags the derived one by a debounce). */
async function padInfos(taskId: string): Promise<PadInfo[]> {
  const recs = await ipc.scratchList(taskId);
  const open = openPads(taskId);
  return recs.map(rec => {
    const tab = open.get(rec.id);
    const title = tab && tab.title !== SCRATCH_UNTITLED ? tab.title : rec.title;
    const syntax = tab?.syntax ?? rec.syntax;
    return { id: rec.id, title, ...(syntax ? { syntax } : {}), open: !!tab };
  });
}

/** A pad by id, else by exact title (case-insensitive). Ids are the stable
 *  selector; a title is a convenience, so two pads sharing one is an error
 *  that names their ids rather than a guess. */
export async function resolvePad(taskId: string, selector: string): Promise<PadInfo> {
  const infos = await padInfos(taskId);
  const byId = infos.find(p => p.id === selector);
  if (byId) return byId;
  const want = selector.trim().toLowerCase();
  const byTitle = infos.filter(p => p.title.trim().toLowerCase() === want);
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) {
    throw new Error(`"${selector}" matches ${byTitle.length} pads (${byTitle.map(p => p.id).join(", ")}); pass an id`);
  }
  throw new Error(`no pad "${selector}" in this task (see \`termic scratchpad list\`)`);
}

/** Mark a pad changed-but-unseen after a write that did not come from the
 *  user: unless its tab is on screen in a focused window, which is the same
 *  "is the user looking" rule the agent badges use. A pad with no open tab
 *  has nowhere to show it. Bails when already marked (a store write per
 *  append would re-run every mounted selector for nothing). */
function markPadUnseen(taskId: string, scratchId: string) {
  const s = useApp.getState();
  const tabs = s.tabs[taskId];
  if (tabs) {
    const tab = tabs.find((t): t is ScratchTab => t.type === "scratch" && t.scratchId === scratchId);
    if (tab && !tab.unseen && !isUserWatchingIn(s, taskId, tab.id)) {
      s.patchTab(taskId, tab.id, { unseen: true });
      return;
    }
  }
  // If not found in taskId directly (e.g. global/project pad open in another task), find across tasks:
  for (const [tId, tabList] of Object.entries(s.tabs)) {
    const tab = tabList.find(
      (t): t is ScratchTab => t.type === "scratch" && t.scratchId === scratchId && scratchTargetId(t, tId) === taskId,
    );
    if (tab && !tab.unseen && !isUserWatchingIn(s, tId, tab.id)) {
      s.patchTab(tId, tab.id, { unseen: true });
      return;
    }
  }
}

/** The registry name for a typed `--syntax`. Resolved before anything is
 *  written, so a typo creates and changes nothing. */
async function syntaxFor(input: string | null | undefined): Promise<string | null> {
  if (!input?.trim()) return null;
  // Dynamic: the grammar registry must stay off app start (mainChunkGuard).
  const id = (await import("@/lib/languageExts")).languageIdFor(input);
  if (!id) {
    throw new Error(`unknown syntax "${input}"; use a language name or file extension, such as markdown, yaml, json, python or plain`);
  }
  return id;
}

/** Set a pad's syntax for good, as a "Set syntax" pick does: on every tab
 *  showing it, and in its record. */
async function setPadSyntax(taskId: string, info: PadInfo, syntax: string): Promise<PadInfo> {
  const s = useApp.getState();
  for (const [hostId, list] of Object.entries(s.tabs)) {
    for (const tab of list) {
      if (tab.type !== "scratch" || tab.path || tab.scratchId !== info.id || tab.syntax === syntax) continue;
      if (scratchTargetId(tab, hostId) === taskId) s.patchTab(hostId, tab.id, { syntax });
    }
  }
  await ipc.scratchSetMeta(taskId, info.id, { syntax });
  return { ...info, syntax };
}

async function createPad(taskId: string, title: string | null, content: string, picked: string | null): Promise<PadInfo> {
  const id = crypto.randomUUID();
  const fixed = title?.trim() || "";
  const shown = fixed || deriveScratchTitle(content);
  // Only a title someone CHOSE can name a file type: a derived one is prose.
  const syntax = picked ?? (fixed ? (await import("@/lib/languageExts")).languageIdForTitle(fixed) : null);
  await trackPadDiskWrite(taskId, id, ipc.scratchWrite(taskId, id, content));
  if (shown || syntax) await ipc.scratchSetMeta(taskId, id, { ...(shown ? { title: shown } : {}), ...(syntax ? { syntax } : {}) });

  const isGlobal = taskId === "global";
  const isProfile = taskId.startsWith("profile_");
  const isProject = taskId.startsWith("project_");
  const scope: "task" | "project" | "profile" | "global" = isGlobal
    ? "global"
    : isProfile
    ? "profile"
    : isProject
    ? "project"
    : "task";
  const projectId = isProject
    ? taskId.slice("project_".length)
    : isProfile
    ? taskId.slice("profile_".length)
    : undefined;

  const hostTaskId = (!isGlobal && !isProject && !isProfile) ? taskId : useApp.getState().activeTaskId;
  const tabsLoaded = hostTaskId ? useApp.getState().tabs[hostTaskId] !== undefined : false;
  if (hostTaskId && tabsLoaded) {
    // The file is written before the tab opens, so a task being opened right
    // now may have restored this pad already (restoreScratchTabs), maybe
    // before it had its title. One pad, one tab.
    const restored = openPads(taskId).get(id);
    const named = { ...(syntax ? { syntax } : {}), ...(fixed ? { customTitle: true } : {}) };
    if (restored) {
      useApp.getState().patchTab(hostTaskId, restored.id, { ...(shown ? { title: shown } : {}), ...named });
    } else {
      useApp.getState().addTab(
        hostTaskId,
        { ...scratchTab({ id, title: shown, scope, projectId, targetId: taskId }), ...named },
        { focus: false },
      );
    }
    markPadUnseen(hostTaskId, id);
  }
  return { id, title: shown, ...(syntax ? { syntax } : {}), open: tabsLoaded };
}

async function writePad(taskId: string, info: PadInfo, content: string, append: boolean): Promise<PadInfo> {
  const live = livePad(taskId, info.id);
  if (live) {
    live.write(content, append);
    return info;
  }
  // Tracked from HERE, synchronously after the live check, and covering the
  // read too. Tracking only the final write left the read's await open: an
  // editor mounting meanwhile passed its re-read check, registered, and the
  // write then landed on disk behind it. `prior` is taken first so this write
  // does not wait on itself; an unmounting editor's last flush may still be
  // on its way to the file.
  const prior = padDiskSettled(taskId, info.id);
  const next = await trackPadDiskWrite(taskId, info.id, (async () => {
    await prior;
    const text = append ? (await ipc.scratchRead(taskId, info.id)) + content : content;
    await ipc.scratchWrite(taskId, info.id, text);
    return text;
  })());
  // A closed pad has no editor to derive its title, so an untitled one takes
  // it from the text now; a named one keeps its name.
  if (!info.title) {
    const derived = deriveScratchTitle(next);
    if (derived) {
      await ipc.scratchSetMeta(taskId, info.id, { title: derived });
      return { ...info, title: derived };
    }
  }
  return info;
}

/** Delete one pad for good: every tab showing it, then its file and record.
 *
 *  The TAB goes first, and the order is the whole point. An open pad's editor
 *  writes its buffer back on a debounce and once more when it unmounts, and
 *  both are skipped only once the tab is out of the store (EditorPane's
 *  unmount flush checks exactly that). Deleting the file first would leave a
 *  live editor to write it straight back, and the note an agent was asked to
 *  remove would reappear a second later. So: close, let any write already on
 *  its way to disk land, then delete.
 *
 *  A pad in a shared scope can be open under whichever task the user opened
 *  it from, so the tabs are looked for in every task, not only the target. */
async function removePad(taskId: string, info: PadInfo): Promise<PadInfo> {
  const s = useApp.getState();
  for (const [hostId, list] of Object.entries(s.tabs)) {
    for (const tab of list) {
      if (tab.type !== "scratch" || tab.scratchId !== info.id) continue;
      // An index pad, not a named file from a scope's tree: those have a
      // path and are not what `scratchpad list` shows.
      if (tab.path || scratchTargetId(tab, hostId) !== taskId) continue;
      s.closeTab(hostId, tab.id);
    }
  }
  await padDiskSettled(taskId, info.id);
  await trackPadDiskWrite(taskId, info.id, ipc.scratchDelete(taskId, info.id));
  return { ...info, open: false };
}

/** Tell the human their notes went, in one line. An agent removing a pad is
 *  the one pad verb that takes something AWAY from the person it was written
 *  for, and a tab vanishing without a word looks like a bug. */
function announceRemoved(removed: PadInfo[]) {
  if (removed.length === 0) return;
  const text = removed.length === 1
    ? i18n.t("backend:scratchCli.removedOne", { title: removed[0].title || SCRATCH_UNTITLED })
    : i18n.t("backend:scratchCli.removedMany", { count: removed.length });
  useUI.getState().pushToast(text, "info");
}

export async function padHandler(raw: unknown): Promise<{ pads: PadInfo[]; content?: string }> {
  const p = raw as PadParams;
  if (typeof p?.taskId !== "string" || !p.taskId) throw new Error("pad requires a taskId");
  switch (p.op) {
    case "list":
      return { pads: await padInfos(p.taskId) };
    case "new":
      return { pads: [await createPad(p.taskId, p.title ?? null, p.content ?? "", await syntaxFor(p.syntax))] };
    case "write": {
      if (typeof p.pad !== "string" || typeof p.content !== "string") {
        throw new Error("pad write requires a pad and content");
      }
      const info = await resolvePad(p.taskId, p.pad);
      const syntax = await syntaxFor(p.syntax);
      let written = await writePad(p.taskId, info, p.content, !!p.append);
      // After the write: turning Markdown on swaps the pane, and the old
      // editor's unmount flush carries the text across.
      if (syntax) written = await setPadSyntax(p.taskId, written, syntax);
      markPadUnseen(p.taskId, info.id);
      return { pads: [written] };
    }
    case "read": {
      if (typeof p.pad !== "string") throw new Error("pad read requires a pad");
      const info = await resolvePad(p.taskId, p.pad);
      const live = livePad(p.taskId, info.id);
      const content = live ? live.text() : await ipc.scratchRead(p.taskId, info.id);
      return { pads: [info], content };
    }
    case "remove": {
      if (typeof p.pad !== "string") throw new Error("pad remove requires a pad");
      const info = await resolvePad(p.taskId, p.pad);
      const removed = [await removePad(p.taskId, info)];
      announceRemoved(removed);
      return { pads: removed };
    }
    case "clear": {
      // Exactly what `list` would show, taken once: a pad created while this
      // runs is not swept up with the ones the caller asked about.
      const infos = await padInfos(p.taskId);
      const removed: PadInfo[] = [];
      for (const info of infos) removed.push(await removePad(p.taskId, info));
      announceRemoved(removed);
      return { pads: removed };
    }
    default:
      throw new Error(`unknown pad op ${String((p as { op?: unknown }).op)}`);
  }
}
