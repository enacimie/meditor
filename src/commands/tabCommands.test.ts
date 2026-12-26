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
  return { commands: createTabCommands(scope), docsRef, activeIdRef, busyOperationRef, closedTabsRef, confirmAnswers };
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

  it("brings unsaved changes back as a separate document when the file is open again", () => {
    // Closed with "close anyway", opened again from disk: the snapshot is the
    // only copy of those edits, and it must not write over the live tab.
    const live = { ...doc("/work/a.md", "# on disk"), handle: "h-a", stat: { modifiedMs: 1, size: 9 } };
    const closed: Doc = { ...live, id: "old-id", content: "# my edits", dirty: true };
    const h = harness([live]);
    h.closedTabsRef.current = [closed];

    h.commands.reopenTab();

    expect(h.docsRef.current).toHaveLength(2);
    expect(h.docsRef.current[0]).toBe(live);
    const copy = h.docsRef.current[1];
    expect(copy).toMatchObject({
      content: "# my edits",
      name: "a (2).md",
      path: null,
      handle: null,
      dirty: true,
      kind: "markdown",
    });
    expect(copy.stat).toBeUndefined();
    expect(copy.id).not.toBe(live.id);
    expect(h.activeIdRef.current).toBe(copy.id);
    expect(h.closedTabsRef.current).toHaveLength(0);
  });

  it("gives each such copy a name of its own", () => {
    const live = doc("/work/a.md", "# on disk");
    const h = harness([live]);
    h.closedTabsRef.current = ["# one", "# two"].map((content) => ({
      ...live,
      id: content,
      content,
      dirty: true,
    }));

    h.commands.reopenTab();
    h.commands.reopenTab();

    expect(h.docsRef.current.map((d) => d.name)).toEqual(["a.md", "a (2).md", "a (3).md"]);
  });

  it("activates the live tab when the unsaved copy says the same thing", () => {
    const live = doc("/work/a.md", "# same");
    const h = harness([live]);
    h.closedTabsRef.current = [{ ...live, id: "old-id", dirty: true }];

    h.commands.reopenTab();

    expect(h.docsRef.current).toEqual([live]);
    expect(h.closedTabsRef.current).toHaveLength(0);
  });

  it("waits while a file operation is running", () => {
    const h = harness([doc("/work/b.md")]);
    h.closedTabsRef.current = [doc("/work/a.md")];
    h.busyOperationRef.current = "export";

    h.commands.reopenTab();

    expect(h.docsRef.current).toHaveLength(1);
    expect(h.closedTabsRef.current).toHaveLength(1);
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

describe("closeAllTabs", () => {
  it("leaves one empty tab and remembers what it closed, in order", async () => {
    const a = doc("/work/a.md");
    const b = doc("/work/b.md");
    const h = harness([a, b]);

    await h.commands.closeAllTabs();

    expect(h.docsRef.current).toHaveLength(1);
    expect(h.docsRef.current[0]).toMatchObject({ path: null, content: "", dirty: false });
    expect(h.activeIdRef.current).toBe(h.docsRef.current[0].id);
    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([a.id, b.id]);
  });

  it("closes nothing when the question about unsaved work is answered no", async () => {
    const a = doc("/work/a.md");
    a.dirty = true;
    const h = harness([a]);
    h.confirmAnswers.push(false);

    await h.commands.closeAllTabs();

    expect(h.docsRef.current).toEqual([a]);
    expect(h.closedTabsRef.current).toHaveLength(0);
  });
});

describe("the closed stack", () => {
  it("keeps the last twenty", async () => {
    const docs = Array.from({ length: 23 }, (_, i) => doc(`/work/${i}.md`));
    const h = harness(docs);

    await h.commands.closeAllTabs();

    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual(docs.slice(3).map((d) => d.id));
  });

  it("does not take empty, clean, untitled documents", async () => {
    // Holding Ctrl+W past the last tab closes one empty placeholder after
    // another, and twenty of them used to push every real document out.
    const a = doc("/work/a.md");
    const h = harness([a]);

    for (let i = 0; i < 25; i++) {
      await h.commands.closeTab(h.docsRef.current[0].id);
    }

    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([a.id]);
  });

  it("still takes an empty document that has a file or unsaved changes", async () => {
    const emptyFile = doc("/work/empty.md", "");
    const emptied = { ...makeDoc("", []), dirty: true };
    const h = harness([emptyFile, emptied]);

    await h.commands.closeAllTabs();

    expect(h.closedTabsRef.current.map((d) => d.id)).toEqual([emptyFile.id, emptied.id]);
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
