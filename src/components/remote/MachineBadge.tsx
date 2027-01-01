// Which machine you are looking at, when it is not this one. A server and a
// paired computer each keep one colour and one icon everywhere they appear
// (sidebar, top bar, the remote task view), so they are told apart without
// reading.

import { Monitor, Server } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useRemote, type MachineView } from "@/lib/remote";

export type MachineKind = MachineView["kind"];

export const MACHINE_COLOR: Record<MachineKind, string> = {
  server: "var(--color-palette-purple)",
  computer: "var(--color-palette-blue)",
};

export const MACHINE_ICON = { server: Server, computer: Monitor } as const;

/** The machine's colour as a background wash, over the surface it sits on. */
export const machineTint = (kind: MachineKind, percent: number) =>
  `color-mix(in srgb, ${MACHINE_COLOR[kind]} ${percent}%, var(--color-bg-1))`;

export function MachineBadge({ machineId }: { machineId: string }) {
  const { t } = useTranslation("remote");
  // Two primitives, not the machine: its task list changes all the time.
  const name = useRemote(s => s.machines.find(m => m.id === machineId)?.name);
  const kind = useRemote(s => s.machines.find(m => m.id === machineId)?.kind);
  if (!name || !kind) return null;
  const Icon = MACHINE_ICON[kind];
  return (
    <span
      data-testid="machine-badge"
      data-kind={kind}
      className="inline-flex min-w-0 max-w-[45%] shrink-0 items-center gap-1.5 self-center rounded-md border px-2 py-0.5 text-[12.5px] leading-tight"
      style={{ borderColor: MACHINE_COLOR[kind], background: machineTint(kind, 22) }}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: MACHINE_COLOR[kind] }} />
      <span className="truncate font-medium text-[var(--color-fg)]">{name}</span>
      <span className="shrink-0 text-[var(--color-fg-dim)]">{t(kind === "server" ? "task.kindServer" : "task.kindComputer")}</span>
    </span>
  );
}
