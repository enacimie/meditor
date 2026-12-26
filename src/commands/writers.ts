import type { AppScope } from "../appScope";
import { backend } from "../backend";
import type { DocumentStat } from "../externalChange";
import type { Doc } from "../types";

/**
 * A save refused because the file moved under the buffer. The three-way
 * dialog is already up when this reaches the caller: it is not an error to
 * report, and the caller must not claim success over it either.
 */
export class ConflictOnSaveError extends Error {
  constructor() {
    super("CONFLICT");
    this.name = "ConflictOnSaveError";
  }
}

function isConflictSentinel(error: unknown): boolean {
  return error === "CONFLICT" || (error instanceof Error && error.message === "CONFLICT");
}

/**
 * The writes that wait their turn: a document's file, and the session. Each
 * goes through its own queue, so two of a kind never interleave.
 */
export function createWriters(
  scope: Pick<
    AppScope,
    | "t"
    | "lang"
    | "docsRef"
    | "statsRef"
    | "conflictBusyRef"
    | "confirmBusyRef"
    | "busyOperationRef"
    | "setConflictRequest"
    | "saveQueueRef"
    | "sessionSaveQueueRef"
  >,
) {
  const {
    t,
    lang,
    docsRef,
    statsRef,
    conflictBusyRef,
    confirmBusyRef,
    busyOperationRef,
    setConflictRequest,
    saveQueueRef,
    sessionSaveQueueRef,
  } = scope;

  /**
   * Adopt the fingerprint of a file this application has just written.
   *
   * Without this, saving looks exactly like somebody else editing the file.
   * The write moves the mtime, so the next poll reads the disk and compares it
   * to the buffer — and if the writer typed anything in between, the two
   * differ and the document is dirty again, which the watcher calls a conflict
   * and puts a dialog in front of a change this application made itself.
   *
   * Rare with Ctrl+S, which needs the writer to type inside the three-second
   * poll window. Constant with an autosave.
   *
   * The fingerprint comes back from the write itself, taken beside it rather
   * than fetched afterwards. Asking for it in a second call left a window in
   * which another process could write the same file: its fingerprint would be
   * adopted as ours, and the watcher would then believe the disk matched a
   * buffer it no longer does — silently, and until the file moved again.
   *
   * `stat` is null where a backend cannot answer beside the write. When the
   * bytes that were written are known (`writtenContent`), the fallback reads
   * them back first: if the disk still says what we wrote, the fingerprint
   * fetched next is of our own bytes and is adopted — without this, every
   * autosave on such a backend would read back as somebody else's edit the
   * moment the writer carries on typing. If the disk says something else, a
   * stranger wrote after us and nothing is adopted: the watch classifies it
   * and raises the conflict it is there to raise. Without the bytes (Save As,
   * which has no fingerprint travelling back with it) the plain fetch is what
   * this used to do all the time, over a file the dialog just created.
   */
  async function adoptOwnWrite(
    handle: string,
    stat: DocumentStat,
    writtenContent?: string,
  ): Promise<void> {
    if (stat) {
      statsRef.current.set(handle, stat);
      return;
    }
    try {
      if (writtenContent !== undefined) {
        const disk = await backend.readDocument(handle, lang);
        if (disk !== writtenContent) return;
      }
      const fetched = await backend.documentStat(handle, lang);
      if (fetched) statsRef.current.set(handle, fetched);
    } catch {
      // A fingerprint that cannot be read back is a missed nicety, not a
      // failed save. The next poll will treat the file as changed and, since
      // the bytes match, adopt it quietly anyway.
    }
  }

  /** Something else owns the screen; a Ctrl+S's own lock does not count. */
  function cannotAskNow(): boolean {
    const operation = busyOperationRef.current;
    return (
      conflictBusyRef.current ||
      confirmBusyRef.current ||
      (operation !== null && operation !== "save")
    );
  }

  function writeFileOrdered(
    handle: string,
    content: () => string | null,
  ): Promise<string | null> {
    const next = saveQueueRef.current
      .then(async () => {
        /*
         * Everything is read when the write's turn comes, not when it was
         * queued. A write ahead of this one moves the fingerprint, and one
         * taken earlier would call this application's own bytes a conflict;
         * and the tab can be closed, or a question raised, in the meantime.
         * `content` answers null when there is nothing left to write.
         */
        const text = content();
        if (text === null) return null;
        if (conflictBusyRef.current) throw new ConflictOnSaveError();
        const expected = statsRef.current.get(handle) ?? undefined;
        const stat = await backend.saveDocument(handle, text, lang, expected);
        await adoptOwnWrite(handle, stat, text);
        return text;
      })
      .catch(async (error) => {
        if (!isConflictSentinel(error)) throw error;
        /*
         * The file moved between the watch's last look and this write — the
         * window polling cannot close. Raise the same question the watch
         * raises, with the disk as it is now, and tell the caller the save
         * did not happen. A question or operation already on screen is left
         * alone: the fingerprint has not moved, so the watch asks later.
         */
        const doc = docsRef.current.find((d) => d.handle === handle);
        if (!doc) throw new Error(t("file.documentUnavailable"));
        if (!conflictBusyRef.current) {
          try {
            const stat = await backend.documentStat(handle, lang);
            const diskContent = await backend.readDocument(handle, lang);
            // Looked at again: two awaits have passed, as in the watch.
            if (!cannotAskNow()) {
              conflictBusyRef.current = true;
              setConflictRequest({ id: doc.id, name: doc.name, diskContent, handle, stat });
            }
          } catch {
            // No longer text, grown past the limit, provider gone: there is no
            // version to ask about, so say what happened and name the way out.
            // The fingerprint has not moved, so the next save is refused too.
            throw `${t("conflict.externalMessage", doc.name)}\n${t("conflict.saveAsAction")}`;
          }
        }
        throw new ConflictOnSaveError();
      });
    saveQueueRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function writeSessionOrdered(
    documents: Doc[],
    currentActiveId: string,
    ratio: number,
  ): Promise<void> {
    const next = sessionSaveQueueRef.current.then(() =>
      backend.saveSession(
        {
          docs: documents.map(({ id, name, path, content, dirty, handle, kind }) => ({
            id,
            name,
            path,
            content,
            dirty,
            handle: handle ?? null,
            kind,
            /*
             * The file as the watch last saw it, not as the document was born.
             *
             * This is what a restart needs to tell two identical-looking
             * situations apart: a buffer that differs from its file because
             * the writer had unsaved work, which comes back quietly, and one
             * that differs because something else wrote the file while
             * meditor was closed, which has to be reloaded or asked about.
             * Without it the next launch can only guess, and it used to guess
             * by dropping the file altogether.
             */
            stat: handle ? (statsRef.current.get(handle) ?? null) : null,
          })),
          activeId: currentActiveId,
          split: ratio,
        },
        lang,
      ),
    );
    sessionSaveQueueRef.current = next.catch(() => undefined);
    return next;
  }

  return { adoptOwnWrite, writeFileOrdered, writeSessionOrdered };
}
