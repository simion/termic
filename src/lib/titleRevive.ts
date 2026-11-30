// A hook done is not always the end of a turn. Claude runs every Stop hook at
// once, so when another one blocks the stop (`/goal` is exactly that) termic's
// has already said done, and no hook says "working" again until the next
// PreToolUse: minutes, if the agent is thinking. The title spins throughout,
// so a spin that OUTLASTS the done is evidence. A short one is not: the title
// flickers for a few frames after a reply (docs/agent-hooks.md).

export const TITLE_REVIVE_MS = 3_000;

export class TitleRevive {
  private armed = false;
  private busySince = 0;
  private revived = false;

  /** A hook reported the turn over. */
  done() { this.armed = true; this.busySince = 0; this.revived = false; }

  /** A hook reported work, or a prompt: hooks have the turn again. */
  reset() { this.armed = false; this.busySince = 0; this.revived = false; }

  /** A busy title. True once: put the tab back to working. */
  busy(now: number): boolean {
    if (!this.armed) return false;
    if (!this.busySince) { this.busySince = now; return false; }
    if (now - this.busySince < TITLE_REVIVE_MS) return false;
    this.armed = false;
    this.revived = true;
    return true;
  }

  /** An idle title. True when the title opened this turn, so it may end it. */
  idle(): boolean {
    this.busySince = 0;
    const end = this.revived;
    if (end) this.done();
    return end;
  }
}
