/**
 * The tab commands against a real scope of refs — the same injection App
 * gives them, with the state held in plain objects the assertions can read.
 */
import { describe, expect, it } from "vitest";
import { createTabCommands } from "./tabCommands";
import { makeDoc } from "../documentUtils";
import type { Doc } from "../types";
import type { AppScope } from "../appScope";

function harness(initial: Doc[], duringConfirm?: () => void) {
  const docsRef = { current: initial };
  const activeIdRef = { current: initial[0]?.id ?? "" };
  const closedTabsRef = { current: [] as Doc[] };
  const busyOperationRef = { current: null as AppScope["busyOperationRef"]["current"] };
  const confirmAnswers: boolean[] = [];
  const scope = {
    t: (key: string) => key,
    docs: initial,
    renameRequest: null,
    docsRef,
    activeIdRef,
    busyOperationRef,
    closedTabsRef,
    setDocs: (next: Doc[]) => {
      docsRef.current = next;
    },
    setActiveId: (id: string) => {
      activeIdRef.current = id;
    },
    confirmDialog: async () => {
      duringConfirm?.();
      return confirmAnswers.shift() ?? true;
    },
    renameDialog: async () => null,
  } as unknown as Parameters<typeof createTabCommands>[0];
  return { commands: createTabCommands(scope), docsRef, activeIdRef, closedTabsRef, confirmAnswers };
}

function doc(path: string | null, content = "# x"): Doc {
  return makeDoc(content, [], path);
}

describe("reopenTab", () => {
  it("activates the live tab when the file was opened again since it closed", () => {
    // Close a.md, open it again from disk, then Ctrl+Shift+T: the snapshot
    // must not become a second buffer on the same file, where every save
    // would quietly clobber the other.
    const live = doc("/work/a.md");
    const other = doc("/work/b.md");
    const snapshot = { ...live, id: "old-id", content: "# stale" };
    const h = harness([live, other]);
    h.closedTabsRef.current = [snapshot];

    h.commands.reopenTab();

    expect(h.docsRef.current).toHaveLength(2);
    expect(h.docsRef.current.map((d) => d.id)).toEqual([live.id, other.id]);
    expect(h.activeIdRef.current).toBe(live.id);
    expect(h.closedTabsRef.current).toHaveLength(0);
  });

  it("restores the last closed tab when its file is not open", () => {
    const other = doc("/work/b.md");
    const closed = doc("/work/a.md");
    const h = harness([other]);
    h.closedTabsRef.current = [closed];

    h.commands.reopenTab();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([other.id, closed.id]);
    expect(h.activeIdRef.current).toBe(closed.id);
  });

  it("replaces the empty untitled tab left behind instead of piling next to it", () => {
    const placeholder = makeDoc("", []);
    const closed = doc("/work/a.md");
    const h = harness([placeholder]);
    h.closedTabsRef.current = [closed];

    h.commands.reopenTab();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([closed.id]);
  });

  it("keeps two untitled documents distinct — path null is not a shared file", () => {
    const open = makeDoc("# open", []);
    const closed = makeDoc("# closed", []);
    const h = harness([open]);
    h.closedTabsRef.current = [closed];

    h.commands.reopenTab();

    expect(h.docsRef.current).toHaveLength(2);
    expect(h.activeIdRef.current).toBe(closed.id);
  });

  it("does nothing with an empty closed stack", () => {
    const only = doc("/work/a.md");
    const h = harness([only]);

    h.commands.reopenTab();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([only.id]);
  });
});

describe("closeOtherTabs", () => {
  it("closes the others, keeps the active one, and remembers what it closed", async () => {
    const a = doc("/work/a.md");
    const b = doc("/work/b.md");
    const c = doc("/work/c.md");
    const h = harness([a, b, c]);

    await h.commands.closeOtherTabs();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([a.id]);
    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([b.id, c.id]);
  });

  it("a document opened while the confirm is up survives it", async () => {
    // An OS "open with" event is not blocked by the confirm dialog; the
    // stale capture used to delete the arrival without a trace.
    const a = doc("/work/a.md");
    const b = doc("/work/b.md", "# dirty");
    b.dirty = true;
    const arrival = doc("/work/arrival.md");
    const h = harness([a, b], () => {
      h.docsRef.current = [...h.docsRef.current, arrival];
    });

    await h.commands.closeOtherTabs();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([a.id, arrival.id]);
    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([b.id]);
  });

  it("keeps the tab the question was asked about even if the active moved", async () => {
    const a = doc("/work/a.md");
    const b = doc("/work/b.md", "# dirty");
    b.dirty = true;
    const h = harness([a, b], () => {
      h.activeIdRef.current = b.id;
    });

    await h.commands.closeOtherTabs();

    expect(h.docsRef.current.map((d) => d.id)).toEqual([a.id]);
    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([b.id]);
    expect(h.activeIdRef.current).toBe(a.id);
  });
});

describe("closeTab and reopenTab together", () => {
  it("a closed tab comes back with its content when nothing else holds the file", async () => {
    const a = doc("/work/a.md", "# a");
    const b = doc("/work/b.md", "# b");
    const h = harness([a, b]);

    await h.commands.closeTab(a.id);
    expect(h.docsRef.current.map((d) => d.id)).toEqual([b.id]);

    h.commands.reopenTab();
    expect(h.docsRef.current.map((d) => d.id)).toEqual([b.id, a.id]);
    expect(h.docsRef.current[1].content).toBe("# a");
    expect(h.activeIdRef.current).toBe(a.id);
  });
});
