// @vitest-environment jsdom
/**
 * Writes that have to wait their turn behind a slow one: each is measured
 * against the file as it is when it runs, so the application does not report
 * its own save as somebody else's, and nothing closed or moved in the meantime
 * is written.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";
import { EditorView } from "@codemirror/view";

type Stat = { modifiedMs: number; size: number };

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  files: {} as Record<string, { text: string; stat: { modifiedMs: number; size: number } }>,
  session: [] as unknown[],
  writes: [] as string[],
  /** Writes to hold back, and the way to let the held one through. */
  hold: 0,
  release: null as null | (() => void),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: h.invoke,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: () => Promise.resolve(() => {}) }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

vi.mock("./Preview", () => ({
  default: () => <div data-testid="preview-mock" />,
}));

function sessionDoc(n: number, dirty = false) {
  return {
    id: `doc-${n}`,
    name: `notes${n}.md`,
    path: `/tmp/notes${n}.md`,
    content: dirty ? "my edit" : "v1",
    dirty,
    handle: `h-${n}`,
    kind: "markdown",
    stat: { modifiedMs: 1000, size: 10 },
  };
}

function put(handle: string, text: string) {
  const modifiedMs = (h.files[handle]?.stat.modifiedMs ?? 0) + 1000;
  h.files[handle] = { text, stat: { modifiedMs, size: text.length } };
}

/** The Rust side's write: refused when the file is not what was expected. */
function write(args: Record<string, unknown>) {
  const handle = args.handle as string;
  const expected = args.expected as Stat | undefined;
  const { stat } = h.files[handle];
  if (
    expected &&
    (expected.modifiedMs !== stat.modifiedMs || expected.size !== stat.size)
  ) {
    throw "CONFLICT";
  }
  put(handle, String(args.content));
  h.writes.push(`${handle}:${String(args.content)}`);
  return { ...h.files[handle].stat };
}

function resetInvoke() {
  h.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    const handle = args.handle as string;
    switch (cmd) {
      case "platform":
        return "linux";
      case "cli_files":
        return [];
      case "load_session":
        return { docs: h.session, activeId: "doc-1", split: 50 };
      case "document_stat":
        return { ...h.files[handle].stat };
      case "read_document":
        return h.files[handle].text;
      case "save_as":
        put("h-9", String(args.content));
        return { ...sessionDoc(9), content: args.content, stat: undefined };
      case "save_document":
        if (h.hold > 0) {
          h.hold -= 1;
          // A slow share: the file is checked and written when it answers.
          await new Promise<void>((resolve) => {
            h.release = resolve;
          });
        }
        return write(args);
      default:
        return null;
    }
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function press(key: string, shiftKey = false) {
  await act(async () => {
    fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey });
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function release() {
  await act(async () => {
    h.release!();
    await vi.advanceTimersByTimeAsync(300);
  });
}

function type(text: string) {
  const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement);
  if (!view) throw new Error("no EditorView mounted");
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
}

function conflict(): Element | null {
  return document.querySelector(".conflict-overlay");
}

/** Mounted, with autosave switched on through the Preferences dialog. */
async function mountAutosaving() {
  vi.useFakeTimers();
  render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
  for (let i = 0; i < 200 && !document.querySelector(".cm-editor"); i += 1) {
    await advance(50);
  }
  expect(document.querySelector(".cm-editor")).toBeTruthy();
  for (let i = 0; i < 100 && !document.getElementById("prefs-autosave"); i += 1) {
    await press(",");
  }
  await act(async () => {
    fireEvent.click(document.getElementById("prefs-autosave")!);
    await vi.advanceTimersByTimeAsync(50);
  });
  await act(async () => {
    fireEvent.keyDown(document.querySelector(".prefs-overlay")!, { key: "Escape" });
    await vi.advanceTimersByTimeAsync(300);
  });
}

/** An autosave of the first document that has not come back yet. */
async function autosaveInFlight() {
  await mountAutosaving();
  h.hold = 1;
  type(" one");
  await advance(2100);
  expect(h.release, "the autosave should be writing").toBeTruthy();
}

/** A second autosave of it, waiting behind the first. */
async function autosaveQueuedBehind() {
  await autosaveInFlight();
  type(" two");
  await advance(2100);
}

beforeAll(async () => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
  // A dynamic import does not complete under fake timers.
  await import("./Editor");
  await import("./components/PreferencesDialog");
});

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  h.files = {};
  put("h-1", "v1");
  h.files["h-1"].stat.size = 10;
  put("h-2", "v1");
  h.files["h-2"].stat.size = 10;
  h.session = [sessionDoc(1)];
  h.writes = [];
  h.hold = 0;
  h.release = null;
  h.invoke.mockClear();
  resetInvoke();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a save waiting behind a slow one", () => {
  it("does not take the autosave's bytes for somebody else's (Ctrl+S)", async () => {
    await autosaveInFlight();
    type(" two");
    await press("s");

    await release();

    expect(conflict(), "both writes are this application's").toBeNull();
    expect(h.writes).toEqual(["h-1:v1 one", "h-1:v1 one two"]);
  });

  it("does not take it either when two autosave passes overlap", async () => {
    await autosaveQueuedBehind();

    await release();

    expect(conflict()).toBeNull();
    expect(h.writes).toEqual(["h-1:v1 one", "h-1:v1 one two"]);
  });

  it("writes the buffer as it is when its turn comes", async () => {
    await autosaveQueuedBehind();
    type(" three");

    await release();

    expect(h.writes[1]).toBe("h-1:v1 one two three");
  });

  it("is not written once its tab has been closed and discarded", async () => {
    await autosaveQueuedBehind();
    await press("w");
    await click("Yes");

    await release();

    expect(h.writes).toEqual(["h-1:v1 one"]);
  });

  it("is not written while 'discard unsaved work?' is on screen", async () => {
    await autosaveQueuedBehind();
    await press("w");

    await release();

    expect(h.writes).toEqual(["h-1:v1 one"]);
  });

  it("is not written to the file the tab has since left", async () => {
    await autosaveQueuedBehind();
    await press("s", true);
    type(" three");

    await release();

    expect(h.writes.filter((w) => w.startsWith("h-1"))).toEqual(["h-1:v1 one"]);
  });

  it("does not write another tab closed and discarded meanwhile", async () => {
    h.session = [sessionDoc(1), sessionDoc(2, true)];
    await autosaveInFlight();
    await click("Close notes2.md");
    await click("Yes");

    await release();

    expect(h.writes).toEqual(["h-1:v1 one"]);
  });
});

describe("a save the disk refuses", () => {
  it("asks, without reporting an autosave failure", async () => {
    await mountAutosaving();
    put("h-1", "their edit");
    type(" one");
    await advance(2100);

    expect(conflict()).toBeTruthy();
    expect(h.writes).toEqual([]);
    expect(document.querySelector(".app-notice.error")).toBeNull();
  });

  it("holds back the Ctrl+S waiting behind it, with no error over the question", async () => {
    await autosaveInFlight();
    put("h-1", "their edit");
    type(" two");
    await press("s");

    await release();

    expect(conflict()).toBeTruthy();
    expect(h.writes, "their edit must survive until the answer").toEqual([]);
    expect(document.querySelector(".app-notice.error")).toBeNull();
    expect(h.invoke.mock.calls.filter(([cmd]) => cmd === "alert")).toEqual([]);
  });
});
