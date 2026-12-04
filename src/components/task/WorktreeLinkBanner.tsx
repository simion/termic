import { useTranslation } from "react-i18next";
import { ArrowRight, GitBranch, Link2, X } from "lucide-react";
import { shortDir, type LinkOffer } from "@/lib/worktreeRelink";

// "Link this task to the worktree the agent works in?" strip over an agent
// tab. Same in-flow shape as SudoTouchIdBanner: it pushes the terminal down,
// covers nothing, and stays until answered, so a background task's offer is
// still there when the user comes back to it. Nothing happens without a click
// (see lib/worktreeRelink.ts for what each answer does).
export function WorktreeLinkBanner({ offer, agent, onLink, onNotNow, onHide, onGoToTask, onContinueThere }: {
  offer: LinkOffer;
  /** The agent's display name ("Claude"). */
  agent: string;
  onLink: () => void;
  /** "Not now": remembered for this task and worktree. */
  onNotNow: () => void;
  /** The X: hides the strip until the agent reports it again (next done or
   *  next resume), without remembering anything. */
  onHide: () => void;
  onGoToTask: (taskId: string) => void;
  onContinueThere: () => void;
}) {
  const { t } = useTranslation("task");
  let text: string;
  if (offer.kind === "free") {
    const dir = offer.mainCheckout ? t("worktreeLink.mainCheckout") : shortDir(offer.path);
    const where = offer.branch
      ? t("worktreeLink.whereBranch", { dir, branch: offer.branch })
      : t("worktreeLink.whereDetached", { dir });
    text = offer.resume
      ? t("worktreeLink.resumeOffer", { where, agent })
      : t("worktreeLink.movedOffer", { where, agent });
  } else if (offer.kind === "held-path") {
    text = t("worktreeLink.heldPath", { agent, dir: shortDir(offer.path), task: offer.taskName });
  } else {
    text = t("worktreeLink.heldSession", { task: offer.taskName });
  }

  const btn = "flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-2)] px-2.5 py-1 text-[12px] font-medium hover:border-[var(--color-accent)] hover:bg-[var(--color-hover)]";
  return (
    <div
      data-testid="worktree-link-banner"
      data-offer={offer.kind}
      style={{ background: "color-mix(in srgb, var(--color-accent) 12%, var(--color-bg-1))" }}
      className="flex shrink-0 items-center justify-between gap-3 px-3 py-1.5"
    >
      <span
        className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--color-fg)]"
        title={offer.kind === "held-session" ? undefined : offer.path}
      >
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
        <span className="truncate" data-testid="worktree-link-text">{text}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {offer.kind === "free" && (
          <button type="button" onClick={onLink} className={`${btn} text-[var(--color-fg)]`} data-testid="worktree-link-accept">
            <Link2 className="h-3.5 w-3.5" />
            {offer.resume ? t("worktreeLink.linkAndRestart") : t("worktreeLink.link")}
          </button>
        )}
        {offer.kind === "held-path" && (
          <button type="button" onClick={() => onGoToTask(offer.taskId)} className={`${btn} text-[var(--color-fg)]`} data-testid="worktree-link-goto">
            <ArrowRight className="h-3.5 w-3.5" /> {t("worktreeLink.goToTask")}
          </button>
        )}
        {offer.kind === "held-session" && (
          <button type="button" onClick={onContinueThere} className={`${btn} text-[var(--color-fg)]`} data-testid="worktree-link-continue">
            <ArrowRight className="h-3.5 w-3.5" /> {t("worktreeLink.continueThere")}
          </button>
        )}
        <button
          type="button"
          onClick={onNotNow}
          className={`${btn} text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]`}
          data-testid="worktree-link-not-now"
        >
          {t("worktreeLink.notNow")}
        </button>
        <button
          type="button"
          onClick={onHide}
          aria-label={t("common:dismiss")}
          className="rounded p-1 text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]"
          data-testid="worktree-link-hide"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </span>
    </div>
  );
}
