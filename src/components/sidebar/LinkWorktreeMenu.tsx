import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, FolderGit2, Home, Link2 } from "lucide-react";
import { taskImportableWorktrees } from "@/lib/ipc";
import { relinkTask } from "@/lib/worktreeRelink";
import { DropdownItem, DropdownSub, DropdownSubTrigger, DropdownSubContent } from "@/components/ui/Dropdown";
import type { ImportableWorktree, Project, Task } from "@/lib/types";

/** claude's own subagent worktrees (`Agent` with `isolation: "worktree"`):
 *  detached, short-lived, and never what a task should point at. */
export const isSubagentWorktree = (path: string) => /\/\.claude\/worktrees\/agent-[^/]*\/?$/.test(path);

/** Only claude reports where it works, so only a claude task gets the menu
 *  for now (docs/data-model.md "Relinking a task"). Not on a server project,
 *  whose paths are on that box and whose task record lives there. */
export const taskCanRelink = (task: Pick<Task, "cli" | "persisted_tabs" | "composition">, project: Pick<Project, "non_git" | "server"> | undefined) =>
  !!project && !project.non_git && !project.server && !(task.composition?.length)
  && (task.cli === "claude" || (task.persisted_tabs ?? []).some(p => p.cli === "claude"));

// "Link to worktree" in the task menu: the hand-driven way to the same relink
// the banner offers (lib/worktreeRelink.ts). The list is the repo's worktrees
// no task holds, minus claude's subagent ones, plus the main checkout when the
// task is not on it. Loaded when the submenu opens, not with the menu: it runs
// `git worktree list`.
export function LinkWorktreeMenu({ task, project }: { task: Task; project: Project }) {
  const { t } = useTranslation("sidebar");
  const [list, setList] = useState<ImportableWorktree[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = () => {
    taskImportableWorktrees(project.id)
      .then(l => setList(l.filter(wt => !isSubagentWorktree(wt.path))))
      .catch(e => setFailed(String(e)));
  };
  return (
    <DropdownSub onOpenChange={(open) => { if (open) load(); }}>
      <DropdownSubTrigger data-testid={`task-link-worktree-${task.id}`} className="w-full justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <Link2 className="h-4 w-4 shrink-0" />
          <span className="truncate">{t("linkWorktree.menu")}</span>
        </span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
      </DropdownSubTrigger>
      <DropdownSubContent className="max-w-[340px]">
        {!task.is_main_checkout && (
          <DropdownItem data-testid="link-worktree-main" onSelect={() => { void relinkTask(task.id, project.root_path); }}>
            <Home className="h-4 w-4 shrink-0 text-[var(--color-fg-dim)]" />
            <div className="min-w-0 flex-1">
              <div className="truncate">{t("linkWorktree.mainCheckout")}</div>
              <div className="truncate text-[11px] text-[var(--color-fg-faint)]">{project.root_path}</div>
            </div>
          </DropdownItem>
        )}
        {list?.map(wt => (
          <DropdownItem key={wt.path} data-testid="link-worktree-item" onSelect={() => { void relinkTask(task.id, wt.path); }}>
            <FolderGit2 className="h-4 w-4 shrink-0 text-[var(--color-fg-dim)]" />
            <div className="min-w-0 flex-1">
              <div className="truncate">
                {wt.branch || <span className="italic text-[var(--color-fg-dim)]">{t("linkWorktree.detached", { head: wt.head })}</span>}
              </div>
              <div className="truncate text-[11px] text-[var(--color-fg-faint)]">{wt.path}</div>
            </div>
          </DropdownItem>
        ))}
        {list && list.length === 0 && task.is_main_checkout && (
          <DropdownItem disabled>{t("linkWorktree.none")}</DropdownItem>
        )}
        {!list && !failed && <DropdownItem disabled>{t("linkWorktree.loading")}</DropdownItem>}
        {failed && <DropdownItem disabled>{t("linkWorktree.failed", { error: failed })}</DropdownItem>}
      </DropdownSubContent>
    </DropdownSub>
  );
}
