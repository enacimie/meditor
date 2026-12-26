import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { makeDoc, newId, normalizeDoc, sameFile, seedWatchBaselines } from "../documentUtils";
import type { DocumentStat } from "../externalChange";
import { isOperationBusy, type FileOperation } from "../fileOperations";
import { TYPST_SAMPLE, LATEX_SAMPLE, MARP_SAMPLE } from "../sample";
import type { Doc } from "../types";

type DocumentActionsArgs = {
  docsRef: RefObject<Doc[]>;
  activeIdRef: RefObject<string>;
  busyOperationRef: RefObject<FileOperation | null>;
  statsRef: RefObject<Map<string, DocumentStat>>;
  setDocs: Dispatch<SetStateAction<Doc[]>>;
  setActiveId: Dispatch<SetStateAction<string>>;
};

/**
 * What changes the list of open documents without asking anybody anything:
 * files arriving, typing into the active one, a new tab of each kind, and
 * stepping between tabs. Every callback keeps its identity for good.
 */
export function useDocumentActions({
  docsRef,
  activeIdRef,
  busyOperationRef,
  statsRef,
  setDocs,
  setActiveId,
}: DocumentActionsArgs) {
  const openQueueRef = useRef<Promise<void>>(Promise.resolve());

  const mergeDocuments = useCallback((incoming: Doc[]): void => {
    if (!incoming.length) return;
    // Built outside the updater, so that running it twice draws the same ids.
    const arrivals = incoming.map((d) => ({ ...normalizeDoc(d), id: newId() }));
    /*
     * Merged into the list as it will be, not as it last rendered: what
     * queued the files behind an operation is that operation ending, in the
     * same tick as its own change to the list -- a new name from Save As, the
     * text of a reload. Replacing the list from `docsRef` undid it.
     */
    setDocs((prev) => {
      const next = [...prev];
      const added: Doc[] = [];
      let activateId = "";
      for (const doc of arrivals) {
        const ex = next.find((d) => sameFile(d, doc));
        if (ex) {
          if (!activateId) activateId = ex.id;
          continue;
        }
        next.push(doc);
        added.push(doc);
        // No open tab holds this handle, so whatever is known of it belongs
        // to a tab since closed: the web build reuses handles across closes.
        if (doc.handle) statsRef.current.delete(doc.handle);
        if (!activateId) activateId = doc.id;
      }
      // Whatever the backend handed over carries the file's fingerprint with
      // it; the watch has to start from there, or a writer who types inside
      // the first poll interval is accused of conflicting with the file they
      // just opened. Only for the documents added: a tab already open keeps
      // what it knew, which is what its own buffer came from.
      seedWatchBaselines(statsRef.current, added);
      docsRef.current = next;
      if (activateId) setActiveId(activateId);
      return next;
    });
  }, [docsRef, statsRef, setDocs, setActiveId]);

  const openPaths = useCallback((documents: Doc[]): Promise<void> => {
    const next = openQueueRef.current.then(() => {
      mergeDocuments(documents);
    });
    openQueueRef.current = next.catch(() => undefined);
    return next;
  }, [mergeDocuments]);

  const updateContent = useCallback((content: string) => {
    setDocs((prev) =>
      prev.map((d) =>
        d.id === activeIdRef.current && d.content !== content
          ? { ...d, content, dirty: true }
          : d,
      ),
    );
  }, [activeIdRef, setDocs]);

  const newTab = useCallback(() => {
    if (isOperationBusy(busyOperationRef)) return;
    const doc = makeDoc("", docsRef.current);
    setDocs((prev) => [...prev, doc]);
    setActiveId(doc.id);
  }, [busyOperationRef, docsRef, setDocs, setActiveId]);

  const newTypstTab = useCallback(() => {
    if (isOperationBusy(busyOperationRef)) return;
    const doc = makeDoc(TYPST_SAMPLE, docsRef.current, null, undefined, "typst");
    setDocs((prev) => [...prev, doc]);
    setActiveId(doc.id);
  }, [busyOperationRef, docsRef, setDocs, setActiveId]);

  const newLatexTab = useCallback(() => {
    if (isOperationBusy(busyOperationRef)) return;
    const doc = makeDoc(LATEX_SAMPLE, docsRef.current, null, undefined, "latex");
    setDocs((prev) => [...prev, doc]);
    setActiveId(doc.id);
  }, [busyOperationRef, docsRef, setDocs, setActiveId]);

  const newMarpTab = useCallback(() => {
    if (isOperationBusy(busyOperationRef)) return;
    // A Marp deck is Markdown that opts in via front-matter, so the kind stays
    // "markdown"; the preview detects the opt-in and renders slides.
    const doc = makeDoc(MARP_SAMPLE, docsRef.current, null, undefined, "markdown");
    setDocs((prev) => [...prev, doc]);
    setActiveId(doc.id);
  }, [busyOperationRef, docsRef, setDocs, setActiveId]);

  /** Move `step` tabs from the active one, wrapping around like the tab bar. */
  const cycleTab = useCallback((step: number) => {
    // The tab bar disables its clicks while an operation runs, and the
    // keyboard owes the same: an export prints the live webview, and cycling
    // under it would print the next tab under this one's name and metadata.
    if (busyOperationRef.current !== null) return;
    const list = docsRef.current;
    if (list.length < 2) return;
    const current = list.findIndex((d) => d.id === activeIdRef.current);
    if (current === -1) return;
    const next = (current + step + list.length) % list.length;
    setActiveId(list[next].id);
  }, [busyOperationRef, docsRef, activeIdRef, setActiveId]);

  return { openPaths, updateContent, newTab, newTypstTab, newLatexTab, newMarpTab, cycleTab };
}
