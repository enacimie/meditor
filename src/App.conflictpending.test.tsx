// @vitest-environment jsdom
/**
 * A "changed on disk" question that has not been answered yet: the new version
 * of the file is not taken as known until it is, so closing the app with the
 * dialog up asks again, and a second question never replaces the one on screen.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";
import { EditorView } from "@codemirror/view";

type Stat = { modifiedMs: number; size: number };
type SessionDoc = {
  id: string;
  name: string;
  path: string;
  content: string;
  dirty: boolean;
  handle: string;
  kind: "markdown";
  stat: Stat | null;
};

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  /** What each handle's file holds, and its fingerprint. */
  files: {} as Record<string, { text: string; stat: { modifiedMs: number; size: number } }>,
  /** The session on disk: what the next launch restores. */
  session: [] as unknown[],
  writes: [] as string[],
  /** Set to make h-1's next write be refused and its read-back hang. */
  holdRead: false,
  releaseRead: null as null | (() => void),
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

function sessionDoc(n: number, dirty = true): SessionDoc {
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

/** Another program writes the file behind the app's back. */
function writeElsewhere(handle: string, text: string) {
  const file = h.files[handle];
  h.files[handle] = {
    text,
    stat: { modifiedMs: file.stat.modifiedMs + 1000, size: text.length },
  };
}

function resetInvoke() {
  h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    const handle = args?.handle as string;
    switch (cmd) {
      case "platform":
        return "linux";
      case "cli_files":
        return [];
      case "load_session":
        return { docs: h.session, activeId: "doc-1", split: 50 };
      case "save_session":
        h.session = (args?.input as { docs: unknown[] }).docs;
        return null;
      case "document_stat":
        return { ...h.files[handle].stat };
      case "read_document": {
        if (handle === "h-1" && h.holdRead) {
          h.holdRead = false;
          return new Promise((resolve) => {
            h.releaseRead = () => resolve(h.files[handle].text);
          });
        }
        return h.files[handle].text;
      }
      case "save_document": {
        const expected = args?.expected as Stat | undefined;
        const { stat } = h.files[handle];
        // The Rust side's rule, plus a refusal the test can ask for.
        if (
          (handle === "h-1" && h.holdRead) ||
          (expected &&
            (expected.modifiedMs !== stat.modifiedMs || expected.size !== stat.size))
        ) {
          throw "CONFLICT";
        }
        writeElsewhere(handle, String(args?.content));
        h.writes.push(`${handle}:${String(args?.content)}`);
        return { ...h.files[handle].stat };
      }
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

async function tick() {
  await advance(3100);
}

async function press(key: string) {
  await act(async () => {
    fireEvent.keyDown(window, { key, ctrlKey: true });
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function answer(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function mountApp() {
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
  await tick();
}

/** Close the app as it stands, question and all, and start it again. */
async function restart() {
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(50);
  });
  cleanup();
  await mountApp();
}

/** Through the Preferences dialog, as a person does. */
async function enableAutosave() {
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

function dialogText(): string {
  return document.querySelector(".conflict-overlay")?.textContent ?? "";
}

function type(text: string) {
  const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement);
  if (!view) throw new Error("no EditorView mounted");
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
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
  h.files = { "h-1": { text: "v1", stat: { modifiedMs: 1000, size: 10 } } };
  h.session = [sessionDoc(1)];
  h.writes = [];
  h.holdRead = false;
  h.releaseRead = null;
  h.invoke.mockClear();
  resetInvoke();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a conflict nobody has answered", () => {
  it("is asked again after a restart, when the watch raised it", async () => {
    await mountApp();
    writeElsewhere("h-1", "their edit");
    await tick();
    expect(dialogText()).toContain("notes1.md");

    await restart();

    expect(dialogText(), "closing the app is not an answer").toContain("notes1.md");
    expect(h.writes).toEqual([]);
  });

  it("is asked again after a restart, when the save raised it", async () => {
    await mountApp();
    writeElsewhere("h-1", "their edit");
    await press("s");
    expect(dialogText()).toContain("notes1.md");

    await restart();

    expect(dialogText(), "closing the app is not an answer").toContain("notes1.md");
    expect(h.writes).toEqual([]);
  });

  it.each(["the watch", "the save"])(
    "takes the new version as known once 'Keep mine' answers it (%s)",
    async (raisedBy) => {
      await mountApp();
      writeElsewhere("h-1", "their edit");
      if (raisedBy === "the watch") await tick();
      else await press("s");

      await answer("Keep mine");
      await press("s");

      expect(dialogText(), "already answered").toBe("");
      expect(h.writes).toEqual(["h-1:my edit"]);
    },
  );

  it("takes the new version as known once 'Reload' answers it", async () => {
    await mountApp();
    writeElsewhere("h-1", "their edit");
    await tick();

    await answer("Reload from disk");
    type(" and more");
    await tick();

    expect(dialogText(), "the reloaded version is not news").toBe("");
  });
});

describe("a save refused while something else has come up", () => {
  /** Autosave's write of h-1 is refused, and its read of the disk hangs. */
  async function autosaveRefusedMidRead() {
    await mountApp();
    h.holdRead = true;
    await enableAutosave();
    await advance(2100);
    expect(h.releaseRead, "autosave should be reading the file back").toBeTruthy();
  }

  async function finishRead() {
    await act(async () => {
      h.releaseRead!();
      await vi.advanceTimersByTimeAsync(300);
    });
  }

  it("does not replace the question already on screen", async () => {
    h.files["h-2"] = { text: "v1", stat: { modifiedMs: 1000, size: 10 } };
    h.session = [sessionDoc(1), sessionDoc(2)];
    await autosaveRefusedMidRead();
    writeElsewhere("h-2", "their edit");
    await tick();
    expect(dialogText()).toContain("notes2.md");

    await finishRead();

    expect(dialogText()).toContain("notes2.md");
  });

  it("does not ask on top of 'discard unsaved work?'", async () => {
    await autosaveRefusedMidRead();
    await press("w");

    await finishRead();

    expect(dialogText()).toBe("");
  });

  it("does not ask on top of an open file dialog", async () => {
    await autosaveRefusedMidRead();
    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) =>
      cmd === "open_files" ? new Promise(() => {}) : inner(cmd, args),
    );
    await press("o");

    await finishRead();

    expect(dialogText()).toBe("");
  });
});
