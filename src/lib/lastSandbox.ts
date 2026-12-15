// The sandbox last picked in the New Task dialog, per profile. Most people
// always work one way, so it seeds every new task's cage: the dialog's picker
// and the sidebar's quick create alike (newTaskSandbox).

import { scoped } from "@/lib/profileScope";
import type { SandboxSelection } from "@/lib/types";

export const LS_LAST_SANDBOX = scoped("newTaskLastSandboxMode");

export function readLastSandbox(): SandboxSelection | null {
  try {
    const v = localStorage.getItem(LS_LAST_SANDBOX);
    return v === "off" || v === "monitor" || v === "enforce" || v === "enforce-fs" || v === "docker" ? v : null;
  } catch { return null; }
}
