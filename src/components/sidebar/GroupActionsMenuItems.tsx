// Shared context-menu body for a project group folder: the Finder-style colour
// swatch row, Rename, and Ungroup. Used by the sidebar's folder header and the
// dashboard's group card header.
//
// Wrap in a `<ContextMenuContent>` at the call site; this renders only the
// items. ContextMenu primitives specifically, not Dropdown ones: Radix's two
// item components are not interchangeable, and right-clicking a folder means
// the same thing in both views, so one set serves both. (`ProjectActionsMenuItems`
// is the precedent for sharing a menu BODY, not for the primitives - it is a
// Dropdown by default; a task group's New task submenu mounts it here through
// ui/MenuKit.tsx, which swaps in the context-menu primitives.)
//
// `onRename` is optional because renaming is an INLINE edit on the header that
// owns it, and only the sidebar has one. Omitting the prop drops the item
// rather than offering an action that would do nothing.

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/ContextMenu";
import { CONTEXT_MENU_KIT, MenuKitProvider } from "@/components/ui/MenuKit";
import { ACCENTS } from "@/lib/accents";
import { cn } from "@/lib/utils";
import { ChevronsDownUp, ChevronsUpDown, CircleStop, FolderMinus, Pencil, Megaphone, Plus } from "lucide-react";

export function GroupActionsMenuItems({ name, accent, onSetColor, onUngroup, onRename, onExpandAll, onCollapseAll, newTaskItems, liveCount = 0, onStopAll, ungroupLabel = "Ungroup projects", noDefaultColour = false, broadcastCount = 0, onBroadcast }: {
  name: string;
  /** The group's resolved accent CSS (`accentCss(groupColors[name])`), or
   *  undefined for an uncoloured folder. */
  accent: string | undefined;
  onSetColor: (key: string | null) => void;
  onUngroup: () => void;
  onRename?: () => void;
  /** Task groups: Expand / Collapse all for the members. */
  onExpandAll?: () => void;
  onCollapseAll?: () => void;
  /** Task groups: broadcast one message to the members' main agents.
   *  `broadcastCount` is how many have one running; like the project menu's
   *  item it is disabled at 0 or 1, where a single-task broadcast does it. */
  broadcastCount?: number;
  onBroadcast?: () => void;
  /** Task groups: the body of the "New task" submenu, the project `+`'s
   *  launcher (ProjectActionsMenuItems), which opens beside the item. */
  newTaskItems?: ReactNode;
  /** Task groups: stop the members that are running. The item is left out
   *  while `liveCount` is 0, like the project menu's. */
  liveCount?: number;
  onStopAll?: () => void;
  /** Task groups reuse this menu; the word is theirs to pick. */
  ungroupLabel?: string;
  /** No "default colour" swatch: a paired computer's `group` verb takes an
   *  accent and has no way to clear one. */
  noDefaultColour?: boolean;
}) {
  const { t } = useTranslation("sidebar");
  return (
    <>
      <ContextMenuLabel>{name}</ContextMenuLabel>
      {/* Finder-tag-style inline swatch row — no submenu to
          aim through, the dots ARE the menu entry. Label-less
          by design (a "Red" label would lie if a theme ever
          re-tunes the hue); names survive as aria-labels.
          Default leads as a fg-faint swatch — the muted tint
          an uncolored folder actually renders with — and the
          active pick carries a ring. */}
      <div className="flex items-center gap-0.5 px-1 pb-1">
        {!noDefaultColour && <ContextMenuItem
          aria-label={t("groupActions.defaultColour")}
          checked={!accent}
          onSelect={() => onSetColor(null)}
          className="rounded-full p-1"
        >
          <span
            className={cn(
              "block h-4 w-4 rounded-full",
              !accent && "ring-1 ring-[var(--color-fg)] ring-offset-1 ring-offset-[var(--color-bg-1)]",
            )}
            style={{ backgroundColor: "var(--color-fg-faint)" }}
          />
        </ContextMenuItem>}
        {ACCENTS.map(c => (
          <ContextMenuItem
            key={c.key}
            aria-label={c.label}
            checked={accent === c.css}
            onSelect={() => onSetColor(c.key)}
            className="rounded-full p-1"
          >
            <span
              className={cn(
                "block h-4 w-4 rounded-full",
                accent === c.css && "ring-1 ring-[var(--color-fg)] ring-offset-1 ring-offset-[var(--color-bg-1)]",
              )}
              style={{ backgroundColor: c.css }}
            />
          </ContextMenuItem>
        ))}
      </div>
      <ContextMenuSeparator />
      {newTaskItems && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-testid="group-menu-new-task">
            <Plus />
            {t("ctxNewTask")}
          </ContextMenuSubTrigger>
          {/* The launcher body is written against Dropdown primitives by
              default; inside this right-click menu it has to render the
              context-menu set (Radix's two kinds throw when mixed). */}
          <ContextMenuSubContent className="w-[276px]">
            <MenuKitProvider value={CONTEXT_MENU_KIT}>{newTaskItems}</MenuKitProvider>
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {onStopAll && liveCount > 0 && (
        <ContextMenuItem data-testid="group-menu-stop-all" onSelect={onStopAll}>
          <CircleStop />
          {t("stopAll", { count: liveCount })}
        </ContextMenuItem>
      )}
      {(newTaskItems || (onStopAll && liveCount > 0)) && <ContextMenuSeparator />}
      {onExpandAll && (
        <ContextMenuItem data-testid="group-menu-expand-all" onSelect={onExpandAll}>
          <ChevronsUpDown />
          {t("expandAll")}
        </ContextMenuItem>
      )}
      {onCollapseAll && (
        <ContextMenuItem data-testid="group-menu-collapse-all" onSelect={onCollapseAll}>
          <ChevronsDownUp />
          {t("collapseAll")}
        </ContextMenuItem>
      )}
      {(onExpandAll || onCollapseAll) && <ContextMenuSeparator />}
      {onBroadcast && (
        <>
          <ContextMenuItem data-testid="group-menu-broadcast" disabled={broadcastCount <= 1} onSelect={onBroadcast}>
            <Megaphone />
            {t("broadcast", { count: broadcastCount })}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      {onRename && (
        <ContextMenuItem onSelect={onRename}>
          <Pencil />
          {t("groupActions.renameGroup")}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={onUngroup}>
        <FolderMinus />
        {ungroupLabel ?? t("groupActions.ungroup")}
      </ContextMenuItem>
    </>
  );
}
