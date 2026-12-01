// What the task's agents showed you (`termic show`, MCP `show_user`, Claude's
// SendUserFile): pictures and files, newest first. One tab per task. The files
// are copies kept by Rust (shown.rs); the phone's chat draws the same ones.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, FileText, FolderOpen, Trash2 } from "lucide-react";
import type { Task } from "@/lib/types";
import * as ipc from "@/lib/ipc";
import { useUI } from "@/store/ui";
import { useShown } from "@/lib/shownTabs";
import { Tip } from "@/components/ui/Tooltip";
import { fmtBytes } from "@/lib/shownTabs";

/** Pictures the webview draws. An SVG goes through <img>, which runs none of
 *  its scripts. */
const drawn = (mime: string) => mime.startsWith("image/");

function Picture({ taskId, item, onOpen }: { taskId: string; item: ipc.ShownItem; onOpen: () => void }) {
  const { t } = useTranslation("task");
  const [url, setUrl] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    let on = true;
    ipc.shownRead(taskId, item.id).then(
      b64 => { if (on) setUrl(`data:${item.mime};base64,${b64}`); },
      () => { if (on) setGone(true); },
    );
    return () => { on = false; };
  }, [taskId, item.id, item.mime]);
  if (gone) return <p className="p-3 text-[12.5px] text-[var(--color-fg-dim)]">{t("shown.gone")}</p>;
  if (!url) return <div className="h-40" />;
  return (
    <button type="button" onClick={onOpen} title={t("shown.open")} className="block w-full cursor-zoom-in">
      <img src={url} alt={item.caption || item.name} className="mx-auto block max-h-[560px] max-w-full object-contain" />
    </button>
  );
}

export function ShownPane({ task, visible }: { task: Task; visible: boolean }) {
  const { t, i18n } = useTranslation("task");
  const items = useShown(task.id);
  const act = (p: Promise<unknown>) => { p.catch(e => useUI.getState().pushToast(String(e), "error")); };
  const open = (i: ipc.ShownItem) => act(ipc.shownExport(task.id, i.id).then(ipc.openFileExternal));
  const reveal = (i: ipc.ShownItem) => act(ipc.shownExport(task.id, i.id).then(ipc.revealPath));
  // The bytes of up to 100 pictures: only while somebody can see them.
  const [seen, setSeen] = useState(visible);
  useEffect(() => { if (visible) setSeen(true); }, [visible]);
  if (!items) return null;
  if (!items.length) {
    return <div className="flex h-full items-center justify-center p-6 text-[13px] text-[var(--color-fg-dim)]">{t("shown.empty")}</div>;
  }
  return (
    <div data-testid="shown-pane" className="h-full overflow-y-auto bg-[var(--color-bg)] p-4">
      <div className="mx-auto flex max-w-[900px] flex-col gap-4">
        {[...items].reverse().map(i => (
          <section key={i.id} data-testid="shown-item" className="overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-1)]">
            {drawn(i.mime)
              ? (seen && <Picture taskId={task.id} item={i} onOpen={() => open(i)} />)
              : (
                <button type="button" onClick={() => open(i)} className="flex w-full items-center gap-3 p-4 text-left hover:bg-[var(--color-hover)]">
                  <FileText className="h-5 w-5 shrink-0 text-[var(--color-fg-dim)]" />
                  <span className="min-w-0 truncate text-[13.5px] text-[var(--color-fg)]">{i.name}</span>
                </button>
              )}
            <div className="flex items-center gap-2 border-t border-[var(--color-border-soft)] px-3 py-2">
              <div className="min-w-0 flex-1">
                {i.caption && <div className="text-[13px] text-[var(--color-fg)]">{i.caption}</div>}
                <div className="truncate text-[12px] text-[var(--color-fg-dim)]">
                  {i.name} · {fmtBytes(i.size)} · {new Date(i.at).toLocaleString(i18n.language, { dateStyle: "medium", timeStyle: "short" })}
                </div>
              </div>
              {([
                [ExternalLink, t("shown.open"), () => open(i), "shown-open"],
                [FolderOpen, t("shown.reveal"), () => reveal(i), "shown-reveal"],
                [Trash2, t("shown.remove"), () => act(ipc.shownRemove(task.id, i.id).then(() => useShown.refresh(task.id))), "shown-remove"],
              ] as const).map(([Icon, label, run, id]) => (
                <Tip key={id} content={label}>
                  <button type="button" data-testid={id} aria-label={label} onClick={run}
                    className="rounded p-1.5 text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]">
                    <Icon className="h-4 w-4" />
                  </button>
                </Tip>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
