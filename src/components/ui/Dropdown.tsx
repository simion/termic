import * as DM from "@radix-ui/react-dropdown-menu";
import { useEffect, useRef, type ReactNode } from "react";
import { Search } from "lucide-react";
import { MENU_LABEL, MENU_ROW } from "./menuStyle";
import { Checkbox } from "./Checkbox";
import { cn } from "@/lib/utils";

export const DropdownRoot   = DM.Root;
export const DropdownTrigger = DM.Trigger;

interface MenuProps {
  children: ReactNode;
  align?: "start" | "center" | "end";
  /** Which edge of the trigger the menu prefers. Radix still flips on
   *  collision; "right" is handy for sidebar menus that would otherwise
   *  flip UP and overlap the window chrome when the trigger sits near the
   *  bottom of a scrolled list. */
  side?: "top" | "right" | "bottom" | "left";
  /** Vertical gap between trigger and menu. 0 = docked. */
  sideOffset?: number;
  /** Minimum distance to keep from the viewport edges when positioning /
   *  flipping. Keeps a tall menu off the title-bar / window edges. */
  collisionPadding?: number;
  className?: string;
  onMouseEnter?: (e: React.MouseEvent) => void;
  onMouseLeave?: (e: React.MouseEvent) => void;
  /** Pass-through for Radix's `onCloseAutoFocus`. Call
   *  `event.preventDefault()` to skip the auto focus-return to the
   *  trigger when the caller is moving focus elsewhere itself
   *  (e.g. spawning a tab and focusing its terminal). */
  onCloseAutoFocus?: (event: Event) => void;
}

export function DropdownMenu({ children, align = "end", side, sideOffset = 4, collisionPadding = 8, className, onMouseEnter, onMouseLeave, onCloseAutoFocus }: MenuProps) {
  return (
    <DM.Portal>
      <DM.Content
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onCloseAutoFocus={onCloseAutoFocus}
        // React portals keep their React-tree parent for SYNTHETIC events
        // even when the DOM target is document.body. Without these stops,
        // a click on a menu item bubbles through the React tree up to
        // whatever wraps the trigger (e.g. a clickable task row that
        // toggles collapse, or a project header's pointer-drag handler).
        // Stop at the menu root so triggers can stay inside clickable /
        // draggable containers without leaking the event. onPointerDown is
        // the one the project drag-to-reorder arms on, so it must stop too.
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        // Cap the menu to the space Radix measured between the trigger and the
        // viewport edge (its own CSS var) and scroll the overflow. Without this
        // a tall menu (e.g. the 10-agent picker) in a SHORT window can't fit
        // above or below the trigger and spills over the window chrome.
        style={{ maxHeight: "var(--radix-dropdown-menu-content-available-height)" }}
        className={cn(
          "z-50 min-w-[160px] overflow-y-auto overflow-x-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-bg-1)] p-1 shadow-xl",
          "data-[state=open]:animate-in data-[state=open]:fade-in-0",
          className,
        )}
      >{children}</DM.Content>
    </DM.Portal>
  );
}

/** `onSelect` receives Radix's event: call `preventDefault()` on it to keep
 *  the menu OPEN after the pick (for a setting the user toggles mid-menu,
 *  like "Branch from", where closing would make them reopen to continue). */
/** `data-*` attributes are forwarded to the rendered item. They were being
 *  DROPPED, which is worse than not supporting them: a `data-testid` written
 *  on an item compiled, rendered nothing, and left a spec searching the DOM
 *  for a hook that could never exist (the History scope picker's rows, red
 *  since the day they were written). */
type DataAttrs = { [key: `data-${string}`]: string | number | boolean | undefined };

export function DropdownItem({ children, className, onSelect, disabled, ...data }: {
  children: ReactNode; className?: string; onSelect?: (event: Event) => void; disabled?: boolean;
} & DataAttrs) {
  return (
    <DM.Item
      {...data}
      onSelect={onSelect}
      disabled={disabled}
      className={cn(
        // items-start (not items-center): when an item has a two-line layout
        // (title + subtitle), centering the icon vertically against the
        // whole block makes it float between the two lines. Top-align lets
        // it sit next to the title where the eye expects it.
        "flex cursor-pointer items-start gap-2 text-[var(--color-fg)]", MENU_ROW,
        "outline-none data-[highlighted]:bg-[var(--color-hover)] data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed",
        // Nudge leading icons down to sit at the title's optical center
        // (lucide icons are top-heavy at small sizes).
        "[&>svg]:mt-[2px]",
        className,
      )}
    >{children}</DM.Item>
  );
}

/** A row of a multi-select: Radix's checkbox item, so it reads as one
 *  (`menuitemcheckbox`, `aria-checked`), drawn with the themed `Checkbox`.
 *  A pick keeps the menu OPEN, since ticking several rows in a row is the
 *  point, and Radix still calls `onCheckedChange` after that preventDefault.
 *
 *  The box is a picture of the state, not a second control: pointer events
 *  pass through it to the item, so the item is the one thing that toggles. */
export function DropdownCheckboxItem({ children, checked, onCheckedChange, className, disabled, ...data }: {
  children: ReactNode; checked: boolean; onCheckedChange: (next: boolean) => void;
  className?: string; disabled?: boolean;
} & DataAttrs) {
  return (
    <DM.CheckboxItem
      {...data}
      checked={checked}
      onCheckedChange={onCheckedChange}
      onSelect={(e) => e.preventDefault()}
      disabled={disabled}
      className={cn(
        "flex cursor-pointer items-center gap-2 text-[var(--color-fg)]", MENU_ROW,
        "outline-none data-[highlighted]:bg-[var(--color-hover)] data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed",
        className,
      )}
    >
      <Checkbox checked={checked} tabIndex={-1} aria-hidden className="pointer-events-none h-3.5 w-3.5" />
      {children}
    </DM.CheckboxItem>
  );
}

/** Nested submenu. Radix keeps focus/keyboard nav inside the parent menu, so
 *  a submenu is the one way to hang a long list (branches, …) off a menu row
 *  without closing it or stacking a second popover. Wrap trigger + content in
 *  `DropdownSub`. */
export const DropdownSub = DM.Sub;

/** `data-*` is forwarded here for the same reason it is on `DropdownItem`
 *  above: a submenu trigger is a row a spec has to find, and silently
 *  dropping the attribute leaves it hunting for a hook that cannot exist. */
export function DropdownSubTrigger({ children, className, ...data }: {
  children: ReactNode; className?: string;
} & DataAttrs) {
  return (
    <DM.SubTrigger
      {...data}
      className={cn(
        // Mirrors DropdownItem, minus the cursor: a submenu trigger opens on
        // hover, it isn't a click target that does something.
        "flex items-center gap-2 text-[var(--color-fg)]", MENU_ROW,
        "outline-none data-[highlighted]:bg-[var(--color-hover)] data-[state=open]:bg-[var(--color-hover)]",
        className,
      )}
    >{children}</DM.SubTrigger>
  );
}

export function DropdownSubContent({ children, className }: {
  children: ReactNode; className?: string;
}) {
  return (
    <DM.Portal>
      <DM.SubContent
        sideOffset={2}
        collisionPadding={8}
        // Same event containment as DropdownMenu: a portaled submenu still
        // bubbles SYNTHETIC events to the React-tree parent, which for the
        // sidebar is a clickable/draggable project row.
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        style={{ maxHeight: "var(--radix-dropdown-menu-content-available-height)" }}
        className={cn(
          "z-50 min-w-[180px] overflow-y-auto overflow-x-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-bg-1)] p-1 shadow-xl",
          className,
        )}
      >{children}</DM.SubContent>
    </DM.Portal>
  );
}

export const DropdownSeparator = () => (
  <DM.Separator className="my-1 h-px bg-[var(--color-border-soft)]" />
);
export const DropdownLabel = ({ children }: { children: ReactNode }) => (
  <DM.Label className={MENU_LABEL}>
    {children}
  </DM.Label>
);

/** A filter field as the first row of a menu (the branch menus). It takes
 *  focus when the menu opens, and keeps the keys: Radix's typeahead would
 *  otherwise jump to the item whose label starts with the typed letter.
 *  ArrowDown and Enter move into the list, Escape closes the menu as usual.
 *  Typing while the pointer has focused an item comes back here, so the
 *  query never splits between the field and the typeahead. */
export function DropdownSearch({ value, onChange, placeholder, testId }: {
  value: string; onChange: (v: string) => void; placeholder: string; testId?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    const menu = input?.closest('[role="menu"]');
    if (!input || !menu) return;
    // Radix focuses the content after mount; take it back once it has.
    const id = setTimeout(() => input.focus({ preventScroll: true }), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.target === input || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length === 1 || e.key === "Backspace") { e.stopPropagation(); input.focus(); }
    };
    menu.addEventListener("keydown", onKey as EventListener, true);
    return () => { clearTimeout(id); menu.removeEventListener("keydown", onKey as EventListener, true); };
  }, []);
  const firstItem = () => {
    const menu = ref.current?.closest('[role="menu"]');
    menu?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled]), [role="menuitemcheckbox"]:not([data-disabled])')?.focus();
  };
  return (
    <div className="sticky -top-1 z-10 -mx-1 -mt-1 mb-1 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-1 pb-1 pt-1">
      <div className="relative flex items-center">
        <Search className={cn("pointer-events-none absolute left-2 h-3.5 w-3.5", value ? "text-[var(--color-accent)]" : "text-[var(--color-fg-faint)]")} />
        <input
          ref={ref}
          autoFocus
          value={value}
          placeholder={placeholder}
          data-testid={testId}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); e.stopPropagation(); firstItem(); }
            else if (e.key !== "Escape" && e.key !== "Tab") e.stopPropagation();
          }}
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          className="h-7 w-full rounded-md border border-[var(--color-border-soft)] bg-transparent pl-7 pr-2 text-[12px] text-[var(--color-fg)] outline-none placeholder:text-[var(--color-fg-faint)] focus:border-[var(--color-accent)]/50"
        />
      </div>
    </div>
  );
}
