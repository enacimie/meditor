import type { AppScope } from "../appScope";
import { isOperationBusy } from "../fileOperations";
import type { createFileCommands } from "./fileCommands";

/**
 * The three answers to a file that changed on disk under unsaved edits: take
 * the file, keep the edits, or save the edits somewhere else.
 */
export function createConflictCommands(
  scope: Pick<
    AppScope,
    | "conflictRequest"
    | "setConflictRequest"
    | "setDocs"
    | "conflictBusyRef"
    | "conflictRequestRef"
    | "busyOperationRef"
    | "nudgeAutosave"
  >,
  { saveAs }: Pick<ReturnType<typeof createFileCommands>, "saveAs">,
) {
  const {
    conflictRequest,
    setConflictRequest,
    setDocs,
    conflictBusyRef,
    conflictRequestRef,
    busyOperationRef,
    nudgeAutosave,
  } = scope;

  function resolveConflictReload() {
    if (!conflictRequest) return;
    // The modal blocked editing while it was up, so the buffer still matches
    // what the user chose to throw away.
    const { id, diskContent } = conflictRequest;
    setDocs((prev) =>
      prev.map((d) => (d.id === id ? { ...d, content: diskContent, dirty: false } : d)),
    );
    conflictBusyRef.current = false;
    setConflictRequest(null);
  }

  function resolveConflictKeep() {
    conflictBusyRef.current = false;
    setConflictRequest(null);
    // The buffer the writer has just chosen to defend is still unsaved, and
    // keeping it changes no document, so nothing else would ask for it.
    nudgeAutosave();
  }

  async function resolveConflictSaveAs() {
    const req = conflictRequest;
    if (!req) return;
    /*
     * The lock before the picker, the dismissal only after it answers.
     *
     * `saveAs` declines in silence while another operation holds it, so the
     * conflict lock is released for its own check — but the question stays on
     * screen until the file is actually written. Cancelling the picker used to
     * dismiss the dialog first, and then `endOperation` nudged autosave into
     * overwriting the very external edit the question was about: the watch had
     * adopted that fingerprint up front, so nothing ever asked again. Cancel
     * is not an answer; the conflict is still there, and so is the dialog.
     *
     * While the picker is up the operation lock blocks autosave and the watch,
     * so releasing the conflict lock opens no window onto the file.
     */
    if (isOperationBusy(busyOperationRef)) return;
    conflictBusyRef.current = false;
    const saved = await saveAs(req.id);
    if (saved) {
      conflictBusyRef.current = false;
      setConflictRequest(null);
      return;
    }
    // The question may have been answered while the picker was up (Reload or
    // Keep); re-locking a conflict nobody is asking about would block autosave
    // and the watch forever. Only the still-pending one is restored.
    if (conflictRequestRef.current?.id === req.id) {
      conflictBusyRef.current = true;
    }
  }

  return { resolveConflictReload, resolveConflictKeep, resolveConflictSaveAs };
}
