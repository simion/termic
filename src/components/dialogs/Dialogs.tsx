// Central dialog mount point. Each dialog is its own component reading its
// open state from useUI(), so they're cheap to add and don't pollute App.

import { useEffect, useState } from "react";
import { useUI } from "@/store/ui";
import { settingsLoad, settingsSave } from "@/lib/ipc";
import { RedesignSplash } from "@/components/RedesignSplash";
import { useGuide } from "@/store/guide";
import { NewProjectDialog } from "./NewProjectDialog";
import { NewTaskDialog } from "./NewTaskDialog";
import { EditTaskDialog } from "./EditTaskDialog";
import { ScheduleDialog } from "./ScheduleDialog";
import { CustomCommandDialog } from "./CustomCommandDialog";
import { EditCommandDialog } from "./EditCommandDialog";
import { RunCommandsDialog } from "./RunCommandsDialog";
import { ResumeOverrideDialog } from "./ResumeOverrideDialog";
import { ShortcutsHelpDialog } from "./ShortcutsHelpDialog";
import { TokenUsageDialog } from "./TokenUsageDialog";
import { WelcomeDialog } from "./WelcomeDialog";
import { ChangelogDialog } from "./ChangelogDialog";
import { CreatePrDialog } from "./CreatePrDialog";
import { BroadcastDialog } from "./BroadcastDialog";
import { RaceDialog } from "./RaceDialog";
import { ReviewPrDialog } from "./ReviewPrDialog";
import { RaceCompare } from "@/components/task/RaceCompare";
import { TaskSandboxDialog } from "./TaskSandboxDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { CagedAskDialog } from "./CagedAskDialog";
import { PeerPairingDialog } from "./PeerPairingDialog";
import { PeerCodeDialog } from "./PeerCodeDialog";
import { CloseDialog } from "./CloseDialog";
import { NewProfileDialog } from "./NewProfileDialog";
import { DeleteProfileDialog } from "./DeleteProfileDialog";
import { TerminalDropDialog } from "./TerminalDropDialog";
import { DockerRebuildPromptDialog } from "./DockerRebuildPromptDialog";
import { FileFinderDialog } from "./FileFinderDialog";
import { TaskFinderDialog } from "./TaskFinderDialog";
import { FindInFilesDialog } from "./FindInFilesDialog";
import { ProjectPickerDialog } from "./ProjectPickerDialog";
import { CommandPalette } from "./CommandPalette";
import { PromptDestinationDialog } from "./PromptDestinationDialog";
import { PromptPalette } from "./PromptPalette";
import { SyntaxPalette } from "./SyntaxPalette";
import { NewTabPalette } from "./NewTabPalette";
import { SearchEverywhereDialog } from "./SearchEverywhereDialog";
import { ScratchCloseDialog } from "./ScratchCloseDialog";
import { ScratchSaveDialog } from "./ScratchSaveDialog";
import { CopyToWorkspaceDialog } from "./CopyToWorkspaceDialog";
import { Loader2 } from "lucide-react";

export function Dialogs() {
  const openWelcome = useUI(s => s.openWelcome);
  const busyMessage = useUI(s => s.busyMessage);
  const [splash, setSplash] = useState(false);

  // Fire the welcome wizard on first launch (no settings.welcomed flag yet).
  useEffect(() => {
    settingsLoad().then(s => {
      // Before anything can be drawn: an install that is already set up is
      // not shown today's tips (store/guide.ts, `adoptExisting`).
      useGuide.getState().adoptExisting(!!s.welcomed);
      if (!s.welcomed) openWelcome();
      // Upgraders only: a fresh install has welcomed=false here and gets
      // brand_v5_seen=true when it finishes the wizard.
      else if (!s.brand_v5_seen) setSplash(true);
    }).catch(() => {});
  }, [openWelcome]);

  async function splashDone() {
    setSplash(false);
    try { await settingsSave({ ...(await settingsLoad()), brand_v5_seen: true }); }
    catch (e) { console.error("saving brand_v5_seen failed:", e); }
  }

  return (
    <>
      <NewProjectDialog />
      <NewTaskDialog />
      <EditTaskDialog />
      <ScheduleDialog />
      <CustomCommandDialog />
      <EditCommandDialog />
      <RunCommandsDialog />
      <ResumeOverrideDialog />
      <ShortcutsHelpDialog />
      <WelcomeDialog />
      <ChangelogDialog />
      <TokenUsageDialog />
      <CreatePrDialog />
      <BroadcastDialog />
      <RaceDialog />
      <ReviewPrDialog />
      <RaceCompare />
      <TaskSandboxDialog />
      <CagedAskDialog />
      <ConfirmDialog />
      <PeerCodeDialog />
      <PeerPairingDialog />
      <CloseDialog />
      <NewProfileDialog />
      <DeleteProfileDialog />
      <TerminalDropDialog />
      <DockerRebuildPromptDialog />
      <FileFinderDialog />
      <TaskFinderDialog />
      <FindInFilesDialog />
      <ProjectPickerDialog />
      <CommandPalette />
      <PromptDestinationDialog />
      <PromptPalette />
      <SyntaxPalette />
      <NewTabPalette />
      <SearchEverywhereDialog />
      <ScratchCloseDialog />
      <ScratchSaveDialog />
      <CopyToWorkspaceDialog />
      {splash && <RedesignSplash onDone={splashDone} />}
      {/* Blocking work overlay: shown while a slow IPC call is in flight
          (archive task, etc.). Click-blocks the whole window so users
          don't fire the action twice mid-wait. */}
      {busyMessage && (
        <div data-testid="busy-overlay" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55">
          <div className="flex items-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-1)] px-4 py-3 text-[13px] shadow-2xl">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" />
            <span>{busyMessage}</span>
          </div>
        </div>
      )}
    </>
  );
}
