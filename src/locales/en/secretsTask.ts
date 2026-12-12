// Secrets, task side: New Task / sandbox / edit / schedule role picker, the
// cage popover's secrets parts, the sidebar and title bar key.
export default {
  // role picker
  roleLabel: "This task runs as",
  experimental: "Experimental",
  roleHint: "Which secrets this task's agents may use. Saved on the task, switchable later from the task footer.",
  noSecrets: "No secrets",
  noSecretsDesc: "No placeholders, nothing brokered.",
  seededFromProject: "Picked for you from this project's default. Saved on the task when you create it; changing a default later doesn't move this task.",
  seededFromAgent: "Picked for you from {{agent}}'s default. Saved on the task when you create it; changing a default later doesn't move this task.",
  disabledNoSeatbelt: "A role needs Enforcing or Enforcing (FS), which this computer cannot run.",
  roleSwitchesCage: "Picking a role switches this task to Enforcing (FS) and blocks the Keychain: an agent that can reach your Keychain could read the real item itself.",
  disabledDocker: "Not available in Docker yet. Pick Enforcing or Enforcing (FS) above to give this task a role.",

  // right column
  secretsForTask: "Secrets for this task",
  brokered: "Brokered.",
  brokeredBody: "The agent only ever sees placeholders.",
  viaGh: "via gh socket and git proxy",
  reaches: "Reaches {{hosts}}.",
  roleHasNoSecrets: "This role holds no secrets yet.",
  notAvailable: "Not available to this task",
  envTitle: "What the agent's environment will contain",
  envPlaceholder: "placeholder, fresh per agent session",
  envSocket: "routes gh to its socket",
  ruleAllow: "allow",
  ruleDeny: "deny",
  ruleElseAllow: "anything else allowed",
  ruleElseDeny: "anything else denied",

  // key (sidebar, title bar)
  keyTip: "Secrets role: {{role}}",
  keySuspiciousTip: "Secrets role: {{role}}. Something in this task tried to misuse a secret.",
  keyUnappliedTip: "Secrets role {{role}} is set but does not apply: this task does not block its Keychain, or runs in Docker.",

  // the cage popover's Secrets row, status lines and role-rule rows
  pause: "Pause secrets",
  resume: "Resume secrets",
  pauseTip: "Refuse every brokered request from this task until you resume. Applies now, no restart.",
  pausedBanner: "Paused. Every brokered request from this task is refused until you resume.",
  roleRestartBanner: "{{role}} applies when the agent restarts. The running agent has no secrets.",
  suspPlaceholder: "Placeholder sent to an unknown host",
  suspKeychain: "Keychain access denied by the cage",
  suspPeer: "Socket used from outside this task's agent",
  suspOther: "Refused request",
  suspForeignToken: "gh sent its own token, not this spawn's placeholder",
  noSecretNote: "Upstream answered 401 and the role has no secret for this host.",
  grant: "Grant…",
  grantTip: "Add a secret for this host to the role in Settings. The cage chip says if it waits for an agent restart.",

  // the line under a picker for a role switch on a live task, and its confirm
  switchNow_one: "Applies to the running agent now.",
  switchNow_other: "Applies to {{count}} running agents now.",
  switchRestart_one: "{{secrets}} applies when the agent restarts.",
  switchRestart_other: "{{secrets}} apply when the agent restarts.",
  switchRestPartial: "The rest applies now.",
  switchSome_one: "{{secrets}} applies now for some agents or hosts, and fully after a restart.",
  switchSome_other: "{{secrets}} apply now for some agents or hosts, and fully after a restart.",
  switchNoneNow_one: "Until then the running agent has no secrets.",
  switchNoneNow_other: "Until then the running agents have no secrets.",
  switchConfirmTitle_one: "Give the running agent {{secrets}} now?",
  switchConfirmTitle_other: "Give {{count}} running agents {{secrets}} now?",
  switchConfirmBody_one: "{{role}} applies to it from its next request, with no restart.",
  switchConfirmBody_other: "{{role}} applies to them from their next request, with no restart.",
  switchConfirmTitle_some: "Give running agents {{secrets}} now?",
  switchConfirmBody_some: "{{role}} applies from their next request to the agents and hosts that can carry it, the rest after a restart.",
  switchConfirmTitle_unknown: "Give running agents {{secrets}} now?",
  switchConfirmBody_unknown: "Termic could not check which agents are running. {{role}} applies to any running agent of this task from its next request, with no restart.",
  switchConfirmOk: "Switch now",

  // role set but not applied: the one-click cage
};
