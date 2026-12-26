// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  webBackend,
  type FsFileHandleLike,
} from "./webBackend";

function fakeHandle(file: {
  name: string;
  content: string;
  lastModified?: number;
  /** What the file says after a write closes — an external writer, if set. */
  externalWrite?: string;
}): { handle: FsFileHandleLike; written: string[] } {
  const written: string[] = [];
  let content = file.content;
  let lastModified = file.lastModified ?? 1000;
  const handle: FsFileHandleLike = {
    kind: "file",
    name: file.name,
    getFile: async () => ({
      name: file.name,
      text: async () => content,
      lastModified,
      size: content.length,
    }),
    createWritable: async () => ({
      write: async (data) => {
        written.push(String(data));
      },
      close: async () => {
        // A real handle's file reflects the write once it closes; the
        // externalWrite hook stands for another process landing after it.
        content = file.externalWrite ?? written[written.length - 1] ?? content;
        lastModified += 1;
      },
    }),
  };
  return { handle, written };
}

beforeEach(() => {
  localStorage.clear();
  window.URL.createObjectURL = vi.fn(() => "blob:mock");
  window.URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
});

afterEach(() => {
  delete (window as Partial<PickerWindow>).showOpenFilePicker;
  delete (window as Partial<PickerWindow>).showSaveFilePicker;
  vi.restoreAllMocks();
});

type PickerWindow = Window & {
  showOpenFilePicker?(options?: unknown): Promise<FsFileHandleLike[]>;
  showSaveFilePicker?(options?: unknown): Promise<FsFileHandleLike>;
};

describe("webBackend sessions", () => {
  it("round-trips a session and strips handles", async () => {
    await webBackend.saveSession(
      {
        docs: [
          {
            id: "d1",
            name: "a.md",
            path: "a.md",
            content: "A",
            dirty: true,
            handle: "web-9",
            kind: "markdown",
          },
        ],
        activeId: "d1",
        split: 50,
      },
      "en",
    );
    const restored = await webBackend.loadSession("en");
    expect(restored).not.toBeNull();
    expect(restored!.docs[0]).toMatchObject({ id: "d1", content: "A", dirty: true });
    expect(restored!.docs[0].handle).toBeUndefined();
    expect(restored!.activeId).toBe("d1");
    expect(restored!.split).toBe(50);
  });

  it("falls back to the first document and clamps the split", async () => {
    localStorage.setItem(
      "meditor.web.session.v3",
      JSON.stringify({
        version: 3,
        activeId: "missing",
        split: 99,
        docs: [{ id: "only", name: "b.md", path: null, content: "", dirty: false, kind: "markdown" }],
      }),
    );
    const restored = await webBackend.loadSession("en");
    expect(restored!.activeId).toBe("only");
    expect(restored!.split).toBe(80);
  });

  it("rejects corrupt, foreign-version and empty payloads", async () => {
    localStorage.setItem("meditor.web.session.v3", "{not json");
    expect(await webBackend.loadSession("en")).toBeNull();
    localStorage.setItem(
      "meditor.web.session.v3",
      JSON.stringify({ version: 2, docs: [{ id: "x" }], activeId: "x", split: 50 }),
    );
    expect(await webBackend.loadSession("en")).toBeNull();
    localStorage.setItem("meditor.web.session.v3", JSON.stringify({ version: 3, docs: [], activeId: "", split: 50 }));
    expect(await webBackend.loadSession("en")).toBeNull();
  });
});

describe("webBackend files without the File System Access API", () => {
  it("save-as downloads and returns an unhandled document so saves stay explicit", async () => {
    const saved = await webBackend.saveAs("# hi", "notes.md", "en");
    expect(saved).toMatchObject({
      name: "notes.md",
      path: "notes.md",
      content: "# hi",
      handle: null,
      kind: "markdown",
    });
    expect(window.URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    // Without a live handle, saving again must not silently re-download.
    await expect(webBackend.saveDocument(saved!.handle ?? "", "x", "en")).rejects.toThrow();
  });

  it("stats and reads of unknown handles degrade like unwatchable files", async () => {
    expect(await webBackend.documentStat("nope", "en")).toBeNull();
    expect(await webBackend.readDocument("nope", "en")).toBe("");
  });

  it("validates PDF output before downloading", async () => {
    await expect(webBackend.writePdfBytes(new TextEncoder().encode("nope"), "x.pdf", "en")).rejects.toThrow(
      /valid PDF/,
    );
    const ok = new TextEncoder().encode("%PDF-1.7 rest");
    // True, and so is printing: a page is never told whether the reader saved
    // or cancelled, so the web build goes on reporting the export.
    await expect(webBackend.writePdfBytes(ok, "doc.pdf", "en")).resolves.toBe(true);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    window.print = vi.fn();
    await expect(webBackend.exportPdf("doc.pdf", "en", true)).resolves.toBe(true);
    expect(window.print).toHaveBeenCalledTimes(1);
  });
});

describe("webBackend files with the File System Access API", () => {
  it("keeps a live handle: save writes in place, watcher can stat and read", async () => {
    const { handle, written } = fakeHandle({ name: "live.md", content: "" });
    // fsaAvailable() probes the open picker; a browser with FSA has both.
    (window as PickerWindow).showOpenFilePicker = vi.fn();
    (window as PickerWindow).showSaveFilePicker = vi.fn(async () => handle);

    const saved = await webBackend.saveAs("# live", "live.md", "en");
    expect(written).toEqual(["# live"]);
    expect(saved!.handle).toMatch(/^web-/);

    const stat = await webBackend.saveDocument(saved!.handle!, "# edited", "en");
    expect(written).toEqual(["# live", "# edited"]);
    // The fingerprint comes back vouched: the bytes read straight after the
    // write are the bytes written, from the same File snapshot.
    expect(stat).toEqual({ modifiedMs: 1002, size: "# edited".length });

    expect(await webBackend.documentStat(saved!.handle!, "en")).toEqual(stat);
    expect(await webBackend.readDocument(saved!.handle!, "en")).toBe("# edited");

    // The picker's cancel is not an error.
    (window as PickerWindow).showSaveFilePicker = vi.fn(async () => {
      throw new DOMException("cancelled", "AbortError");
    });
    expect(await webBackend.saveAs("y", "y.md", "en")).toBeNull();
  });

  it("cannot vouch for the fingerprint when another write lands after ours", async () => {
    // The contract's whole point: a fingerprint fetched after the write could
    // be a stranger's. The web backend reads the bytes back from the same File
    // snapshot and refuses to vouch when they are not what it wrote.
    const { handle } = fakeHandle({
      name: "race.md",
      content: "v1",
      externalWrite: "their edit",
    });
    (window as PickerWindow).showOpenFilePicker = vi.fn();
    (window as PickerWindow).showSaveFilePicker = vi.fn(async () => handle);
    const saved = await webBackend.saveAs("mine", "race.md", "en");

    expect(await webBackend.saveDocument(saved!.handle!, "mine", "en")).toBeNull();
  });

  it("the same entry opened twice keeps one handle; two files sharing a name keep two", async () => {
    const a1 = fakeHandle({ name: "notes.md", content: "a" });
    const a2 = fakeHandle({ name: "notes.md", content: "a" });
    const b = fakeHandle({ name: "notes.md", content: "b" });
    const same = (x: FsFileHandleLike, y: FsFileHandleLike) =>
      Promise.resolve(
        (x === a1.handle && y === a2.handle) ||
          (x === a2.handle && y === a1.handle) ||
          x === y,
      );
    a1.handle.isSameEntry = (other) => same(a1.handle, other);
    a2.handle.isSameEntry = (other) => same(a2.handle, other);
    b.handle.isSameEntry = (other) => same(b.handle, other);
    (window as PickerWindow).showOpenFilePicker = vi
      .fn()
      .mockResolvedValueOnce([a1.handle])
      .mockResolvedValueOnce([a2.handle])
      .mockResolvedValueOnce([b.handle]);

    const first = await webBackend.openFiles("en");
    const again = await webBackend.openFiles("en");
    const other = await webBackend.openFiles("en");

    expect(again[0].handle, "one file, one handle").toBe(first[0].handle);
    expect(other[0].handle, "a different file is a different handle").not.toBe(first[0].handle);
    expect(other[0].name).toBe("notes.md");
  });

  it("save-as takes the kind from the name the picker settled on", async () => {
    const { handle } = fakeHandle({ name: "deck.typ", content: "= slide" });
    (window as PickerWindow).showOpenFilePicker = vi.fn();
    (window as PickerWindow).showSaveFilePicker = vi.fn(async () => handle);

    const saved = await webBackend.saveAs("= slide", "doc.md", "en");
    expect(saved!.kind).toBe("typst");
    expect(saved!.name).toBe("deck.typ");
  });

  it("open returns [] when the picker is cancelled or unavailable", async () => {
    (window as PickerWindow).showOpenFilePicker = vi.fn(async () => {
      throw new DOMException("cancelled", "AbortError");
    });
    expect(await webBackend.openFiles("en")).toEqual([]);

    delete (window as Partial<PickerWindow>).showOpenFilePicker;
    // Input fallback with no dialog possible: focus-with-timeout resolves empty.
    const pending = webBackend.openFiles("en");
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 400));
    await expect(pending).resolves.toEqual([]);
  }, 10000);

  it("offers nothing recent, because a browser has nothing it could reopen", async () => {
    // Not an oversight to be filled in later: a picker handle is not a path,
    // and the one the page could keep needs the user's permission again on
    // every visit. The menu section is drawn only when this is non-empty, so
    // returning [] is what keeps it out of the browser build.
    expect(await webBackend.recentFiles()).toEqual([]);
    expect(await webBackend.openRecent(0, "en")).toBeNull();
  });
});

describe("zoom", () => {
  it("scales the page with CSS, a browser having no webview of its own to ask", async () => {
    await webBackend.setZoom(1.5);
    expect(document.documentElement.style.getPropertyValue("zoom")).toBe("1.5");
    await webBackend.setZoom(1);
    expect(document.documentElement.style.getPropertyValue("zoom")).toBe("1");
  });
});
