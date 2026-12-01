// While the Matrix is on screen, the sidebar says which tasks and sessions
// the board in front holds, and lets you change that from where you look for
// them (docs/ui.md "Matrix view"). A mark sits just left of the row:
//
//   on the board    a filled check; hovering it turns it into a minus,
//                   and a click takes the task (or session) off
//   partly on it    a filled dash (a task some of whose sessions are on);
//                   a click adds the rest
//   not on it       nothing, until the row is hovered: then a plus
//
// Outside the matrix it renders nothing and subscribes to one boolean, so a
// sidebar full of rows pays nothing for it the rest of the time.

import { useTranslation } from "react-i18next";
import { Check, Minus, Plus } from "lucide-react";
import { useApp } from "@/store/app";
import { addTaskToBoard, removeTaskFromBoard, sessionsOf, toggleSession, useMatrix } from "@/store/matrix";
import { cn } from "@/lib/utils";

type Variant = "task" | "tab";

export function MatrixMark({ taskId, tabId, variant }: { taskId: string; tabId?: string; variant: Variant }) {
  const open = useApp(s => s.view.page === "matrix" && !s.activeTaskId);
  const boardId = useMatrix(s => s.activeBoardId);
  if (!open || !boardId) return null;
  return <Mark boardId={boardId} taskId={taskId} tabId={tabId} variant={variant} />;
}

function Mark({ boardId, taskId, tabId, variant }: { boardId: string; taskId: string; tabId?: string; variant: Variant }) {
  const { t } = useTranslation("panels");
  const n = useMatrix(s => {
    const b = s.boards.find(x => x.id === boardId);
    if (!b) return 0;
    let k = 0;
    for (const c of b.cells) if (c.taskId === taskId && (!tabId || c.tabId === tabId)) k++;
    return k;
  });
  // A sleeping task's sessions are not known yet; one is what adding it makes.
  const total = useApp(s => (tabId ? 1 : Math.max(1, sessionsOf(taskId, s.tabs[taskId]).length)));
  const state = n === 0 ? "none" : n >= total ? "all" : "some";

  const act = () => {
    if (tabId) toggleSession(boardId, { taskId, tabId });
    else if (state === "all") removeTaskFromBoard(boardId, taskId);
    else addTaskToBoard(boardId, taskId);
  };

  return (
    <button
      data-testid="matrix-mark"
      data-state={state}
      data-no-drag
      aria-label={state === "all" ? t("matrix.markRemove") : t("matrix.markAdd")}
      title={state === "all" ? t("matrix.markRemove") : t("matrix.markAdd")}
      // Not the row's: no selection, no drag, no menu.
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onContextMenu={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); act(); }}
      className={cn(
        // No transition: measured in the e2e window, an opacity transition
        // from the hidden "+" to the check stayed at 0, so a ticked row
        // looked unticked. Removing it put the check at 1.
        "group/mark absolute top-1/2 z-10 flex h-3.5 w-3.5 -translate-y-1/2 items-center justify-center rounded-full",
        variant === "task" ? "-left-3.5" : "-left-5",
        state === "all" && "bg-[var(--color-ok)] text-[var(--color-bg)] hover:bg-[var(--color-err)]",
        state === "some" && "bg-[var(--color-accent)] text-[var(--color-bg)]",
        state === "none" && "border border-[var(--color-fg-faint)] bg-[var(--color-bg-1)] text-[var(--color-fg-dim)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]",
        // Unticked rows stay quiet until hovered. Literal classes: Tailwind
        // only sees whole strings.
        state === "none" && (variant === "task"
          ? "opacity-0 group-hover/wsrow:opacity-100 focus-visible:opacity-100"
          : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"),
      )}
    >
      {state === "all" && (
        <>
          <Check className="h-2.5 w-2.5 group-hover/mark:hidden" strokeWidth={3.5} />
          <Minus className="hidden h-2.5 w-2.5 group-hover/mark:block" strokeWidth={3.5} />
        </>
      )}
      {state === "some" && <Minus className="h-2.5 w-2.5" strokeWidth={3.5} />}
      {state === "none" && <Plus className="h-2.5 w-2.5" strokeWidth={3} />}
    </button>
  );
}
