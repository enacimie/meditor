import type { AppScope } from "../appScope";
import { makeDoc, newId, sameFile } from "../documentUtils";
import type { Doc } from "../types";
import { isOperationBusy } from "../fileOperations";

/**
 * Closed tabs keep their full content so the last one can come back; the
 * stack is capped so a long session does not accumulate every document ever
 * closed, buffers and all.
 */
const CLOSED_TAB_LIMIT = 20;

/** An untitled document with nothing in it and nothing to save. */
function isBlank(doc: Doc): boolean {
  return doc.path === null && doc.content === "" && !doc.dirty;
}

/*
 * Blank documents stay out: there is nothing to bring back, and closing the
 * last tab leaves one behind, so holding Ctrl+W would fill the stack with
 * them and push every real document out.
 */
function pushClosed(stack: Doc[], removed: Doc[]): Doc[] {
  return [...stack, ...removed.filter((d) => !isBlank(d))].slice(-CLOSED_TAB_LIMIT);
}

/**
 * The unsaved text of a closed tab as a document of its own, for when its file
 * is open again: no path and no handle, so it cannot write over that file, and
 * a numbered name, so "save as" does not offer the original's.
 */
function detachedCopy(doc: Doc, open: Doc[]): Doc {
  const taken = new Set(open.map((d) => d.name));
  const dot = doc.name.lastIndexOf(".");
  const stem = dot > 0 ? doc.name.slice(0, dot) : doc.name;
  const extension = doc.name.slice(stem.length);
  let n = 2;
  while (taken.has(`${stem} (${n})${extension}`)) n += 1;
  return {
    ...doc,
    id: newId(),
    name: `${stem} (${n})${extension}`,
    path: null,
    handle: null,
    stat: undefined,
    dirty: true,
  };
}

/**
 * Closing tabs — one, all of them, or all but the one on screen — bringing
 * back the last one closed, and renaming.
 */
export function createTabCommands(
  scope: Pick<
    AppScope,
    | "t"
    | "docs"
    | "renameRequest"
    | "docsRef"
    | "activeIdRef"
    | "busyOperationRef"
    | "closedTabsRef"
    | "setDocs"
    | "setActiveId"
    | "confirmDialog"
    | "renameDialog"
  >,
) {
  const {
    t,
    docs,
    renameRequest,
    docsRef,
    activeIdRef,
    busyOperationRef,
    closedTabsRef,
    setDocs,
    setActiveId,
    confirmDialog,
    renameDialog,
  } = scope;

  async function closeTab(id: string) {
    if (isOperationBusy(busyOperationRef)) return;
    const initial = docsRef.current.find((d) => d.id === id);
    if (!initial) return;
    if (initial.dirty) {
      const ok = await confirmDialog(t("confirm.unsavedTab", initial.name));
      if (!ok) return;
    }
    const current = docsRef.current;
    const idx = current.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const removed = current[idx];
    const next = current.filter((d) => d.id !== id);
    closedTabsRef.current = pushClosed(closedTabsRef.current, [removed]);
    if (next.length === 0) {
      const fresh = makeDoc("", []);
      docsRef.current = [fresh];
      setDocs([fresh]);
      setActiveId(fresh.id);
      return;
    }
    docsRef.current = next;
    setDocs(next);
    if (id === activeIdRef.current) {
      setActiveId(next[Math.max(0, idx - 1)].id);
    }
  }

  async function closeAllTabs() {
    if (isOperationBusy(busyOperationRef)) return;
    const hasDirty = docsRef.current.some((d) => d.dirty);
    if (hasDirty) {
      const ok = await confirmDialog(t("confirm.unsavedClose"));
      if (!ok) return;
    }
    const removed = docsRef.current;
    if (removed.length) {
      closedTabsRef.current = pushClosed(closedTabsRef.current, removed);
    }
    const fresh = makeDoc("", []);
    docsRef.current = [fresh];
    setDocs([fresh]);
    setActiveId(fresh.id);
  }

  async function closeOtherTabs() {
    if (isOperationBusy(busyOperationRef)) return;
    const current = docsRef.current;
    if (current.length <= 1) return;
    const keepId = activeIdRef.current;
    const others = current.filter((d) => d.id !== keepId);
    const hasDirty = others.some((d) => d.dirty);
    if (hasDirty) {
      const ok = await confirmDialog(t("confirm.unsavedClose"));
      if (!ok) return;
    }
    // Close exactly the tabs the question was asked about. The list is re-read
    // because an "open with" event during the confirm can add documents the
    // captured one never knew — replacing the whole list from the stale capture
    // deleted them without a trace, not even into the closed stack.
    const fresh = docsRef.current;
    const confirmedIds = new Set(others.map((d) => d.id));
    const kept = fresh.filter((d) => !confirmedIds.has(d.id));
    const removed = fresh.filter((d) => confirmedIds.has(d.id));
    if (removed.length) {
      closedTabsRef.current = pushClosed(closedTabsRef.current, removed);
    }
    if (kept.length === 0) {
      const fresh = makeDoc("", []);
      docsRef.current = [fresh];
      setDocs([fresh]);
      setActiveId(fresh.id);
      return;
    }
    docsRef.current = kept;
    setDocs(kept);
    if (!kept.some((d) => d.id === activeIdRef.current)) {
      setActiveId(kept[0].id);
    }
  }

  function reopenTab() {
    // Same guard as the tab bar's clicks: an export prints the live webview,
    // and swapping the active tab under it prints the wrong document.
    if (isOperationBusy(busyOperationRef)) return;
    const stack = closedTabsRef.current;
    if (stack.length === 0) return;
    const doc = stack[stack.length - 1];
    closedTabsRef.current = stack.slice(0, -1);
    const current = docsRef.current;
    // The file may have been opened again since it was closed. Restoring the
    // snapshot next to the live tab would put two buffers on one file, every
    // save quietly clobbering the other — activate the live tab instead, the
    // same answer opening the same file twice gets. Unless the snapshot holds
    // unsaved work the live tab does not: it is the only copy of it.
    const existing = current.find((d) => sameFile(d, doc));
    let restored = doc;
    if (existing) {
      if (!doc.dirty || doc.content === existing.content) {
        setActiveId(existing.id);
        return;
      }
      restored = detachedCopy(doc, current);
    }
    // Replace the empty untitled tab that closeTab/closeAllTabs leave behind
    // when nothing else is open, instead of piling a duplicate next to it.
    const placeholder = current.length === 1 && isBlank(current[0]);
    const next = placeholder ? [restored] : [...current, restored];
    docsRef.current = next;
    setDocs(next);
    setActiveId(restored.id);
  }

  async function renameTab(id: string) {
    const current = docs.find((d) => d.id === id);
    if (!current || renameRequest) return;
    const name = await renameDialog(id, current.name);
    if (name) {
      setDocs((prev) =>
        prev.map((d) => (d.id === id ? { ...d, name } : d)),
      );
    }
  }

  return { closeTab, closeAllTabs, closeOtherTabs, reopenTab, renameTab };
}
