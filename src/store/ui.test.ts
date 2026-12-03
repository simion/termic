// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from "vitest";
import { useUI } from "@/store/ui";

// One confirm slot serves the whole window, so a prompt nobody can answer is
// not a small mess: it blocks every other dialog until it is resolved. These
// cover the withdrawal path an asker uses when it goes away first (a terminal
// pane whose tab was closed, a task that got archived mid-prompt).
describe("confirm modal", () => {
  beforeEach(() => {
    useUI.setState({ confirm: null });
  });

  const settle = () => new Promise(r => setTimeout(r, 0));

  it("opens on the next macrotask and resolves with the answer", async () => {
    const p = useUI.getState().askConfirm({ title: "T", message: "M" });
    expect(useUI.getState().confirm).toBeNull(); // deferred, see askConfirm
    await settle();
    expect(useUI.getState().confirm?.req.title).toBe("T");

    useUI.getState().resolveConfirm(true);
    await expect(p).resolves.toBe(true);
    expect(useUI.getState().confirm).toBeNull();
  });

  it("withdraws a prompt that is already on screen", async () => {
    const p = useUI.getState().askConfirm({ key: "k1", title: "T", message: "M" });
    await settle();
    expect(useUI.getState().confirm).not.toBeNull();

    useUI.getState().withdrawConfirm("k1");

    await expect(p).resolves.toBe(false);
    expect(useUI.getState().confirm).toBeNull();
  });

  it("withdraws a prompt that has not appeared yet", async () => {
    // The asker torn down inside askConfirm's deferral gap. The modal must
    // never reach the screen.
    const p = useUI.getState().askConfirm({ key: "k2", title: "T", message: "M" });
    useUI.getState().withdrawConfirm("k2");
    await settle();

    expect(useUI.getState().confirm).toBeNull();
    await expect(p).resolves.toBe(false);
  });

  it("leaves other prompts alone", async () => {
    const p = useUI.getState().askConfirm({ key: "mine", title: "T", message: "M" });
    await settle();

    useUI.getState().withdrawConfirm("someone-else");

    expect(useUI.getState().confirm?.req.title).toBe("T");
    useUI.getState().resolveConfirm(true);
    await expect(p).resolves.toBe(true);
  });

  it("reports a withdrawn checkbox prompt as unchecked, not undefined", async () => {
    const p = useUI.getState().askConfirm({
      key: "k3",
      title: "T",
      message: "M",
      checkbox: { label: "Also delete the branch" },
    });
    await settle();

    useUI.getState().withdrawConfirm("k3");

    await expect(p).resolves.toEqual({ confirmed: false, checked: false, dontAskAgain: false });
  });

  it("reports the object shape for a dontAskAgain prompt with no checkbox", async () => {
    const p = useUI.getState().askConfirm({ title: "T", message: "M", dontAskAgain: true });
    await settle();

    useUI.getState().resolveConfirm(true, false, true);

    await expect(p).resolves.toEqual({ confirmed: true, checked: false, dontAskAgain: true });
  });

  it("carries both checkbox answers back independently", async () => {
    const p = useUI.getState().askConfirm({
      title: "T",
      message: "M",
      checkbox: { label: "Delete the git branch:" },
      dontAskAgain: true,
    });
    await settle();

    useUI.getState().resolveConfirm(true, true, false);

    await expect(p).resolves.toEqual({ confirmed: true, checked: true, dontAskAgain: false });
  });

  it("still resolves a plain confirm as a bare boolean", async () => {
    const p = useUI.getState().askConfirm({ title: "T", message: "M" });
    await settle();

    useUI.getState().resolveConfirm(true, true, true);

    await expect(p).resolves.toBe(true);
  });
});

describe("broadcast dialog modes", () => {
  beforeEach(() => {
    useUI.setState({ broadcastForTaskId: null, broadcastForProjectId: null, broadcastForTaskIds: null });
  });

  it("opening for a task list clears the other two modes, and the reverse", () => {
    useUI.getState().openProjectBroadcast("p1");
    useUI.getState().openTasksBroadcast(["a", "b"]);
    expect(useUI.getState()).toMatchObject({ broadcastForProjectId: null, broadcastForTaskId: null, broadcastForTaskIds: ["a", "b"] });
    useUI.getState().openBroadcast("a");
    expect(useUI.getState()).toMatchObject({ broadcastForTaskId: "a", broadcastForTaskIds: null });
  });

  it("does not write when the same task list is opened again, or when closing a closed dialog", () => {
    useUI.getState().openTasksBroadcast(["a", "b"]);
    let writes = 0;
    const off = useUI.subscribe(() => { writes++; });
    useUI.getState().openTasksBroadcast(["a", "b"]);
    useUI.getState().closeBroadcast();
    useUI.getState().closeBroadcast();
    off();
    expect(writes).toBe(1);
    expect(useUI.getState().broadcastForTaskIds).toBeNull();
  });

  it("keeps its own copy of the list", () => {
    const ids = ["a"];
    useUI.getState().openTasksBroadcast(ids);
    ids.push("b");
    expect(useUI.getState().broadcastForTaskIds).toEqual(["a"]);
  });
});
