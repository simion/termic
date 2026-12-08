// The menu primitives a shared menu BODY renders with, so one body can sit in
// a dropdown or in a right-click menu. Radix's two menu kinds do not mix: a
// DropdownMenu.Item inside a ContextMenu throws, because it looks for a
// dropdown context that is not there. So the body asks for its primitives
// here, and a right-click menu that hosts it provides the context-menu set.
//
// The context-menu set is styled like the DROPDOWN primitives, not like
// ContextMenu.tsx's own items: the body was laid out for those (top-aligned
// icons for two-line rows, callers that add their own submenu chevron), and
// it has to look the same wherever it opens.

import * as CM from "@radix-ui/react-context-menu";
import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import { DropdownItem, DropdownSeparator, DropdownSub, DropdownSubContent, DropdownSubTrigger } from "./Dropdown";
import { MENU_ROW } from "./menuStyle";
import { cn } from "@/lib/utils";

type DataAttrs = { [key: `data-${string}`]: string | number | boolean | undefined };

export interface MenuKit {
  Item: ComponentType<{ children: ReactNode; className?: string; onSelect?: (event: Event) => void; disabled?: boolean } & DataAttrs>;
  Separator: ComponentType;
  Sub: ComponentType<{ children: ReactNode }>;
  SubTrigger: ComponentType<{ children: ReactNode; className?: string } & DataAttrs>;
  SubContent: ComponentType<{ children: ReactNode; className?: string }>;
}

const DROPDOWN_KIT: MenuKit = {
  Item: DropdownItem,
  Separator: DropdownSeparator,
  Sub: DropdownSub,
  SubTrigger: DropdownSubTrigger,
  SubContent: DropdownSubContent,
};

export const CONTEXT_MENU_KIT: MenuKit = {
  Item: ({ children, className, onSelect, disabled, ...data }) => (
    <CM.Item
      {...data}
      onSelect={onSelect}
      disabled={disabled}
      className={cn(
        "flex cursor-pointer items-start gap-2 text-[var(--color-fg)]", MENU_ROW,
        "outline-none data-[highlighted]:bg-[var(--color-hover)] data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed",
        "[&>svg]:mt-[2px]",
        className,
      )}
    >{children}</CM.Item>
  ),
  Separator: () => <CM.Separator className="my-1 h-px bg-[var(--color-border-soft)]" />,
  Sub: CM.Sub,
  SubTrigger: ({ children, className, ...data }) => (
    <CM.SubTrigger
      {...data}
      className={cn(
        "flex items-center gap-2 text-[var(--color-fg)]", MENU_ROW,
        "outline-none data-[highlighted]:bg-[var(--color-hover)] data-[state=open]:bg-[var(--color-hover)]",
        className,
      )}
    >{children}</CM.SubTrigger>
  ),
  SubContent: ({ children, className }) => (
    <CM.Portal>
      <CM.SubContent
        sideOffset={2}
        collisionPadding={8}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        style={{ maxHeight: "var(--radix-context-menu-content-available-height)" }}
        className={cn(
          "z-50 min-w-[180px] overflow-y-auto overflow-x-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-bg-1)] p-1 shadow-xl",
          className,
        )}
      >{children}</CM.SubContent>
    </CM.Portal>
  ),
};

const MenuKitContext = createContext<MenuKit>(DROPDOWN_KIT);

export const MenuKitProvider = MenuKitContext.Provider;

/** The primitives to render with: the dropdown set unless a right-click
 *  menu above provided `CONTEXT_MENU_KIT`. */
export const useMenuKit = () => useContext(MenuKitContext);
