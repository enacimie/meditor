// @vitest-environment jsdom
/**
 * The web build, two tabs and one file: "Save as" onto a file another tab has
 * open must leave two identities for the watch to arbitrate, as on the desktop,
 * and a file opened again must not inherit what its closed tab knew of it.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, cleanup, fireEvent, act } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";
import { EditorView } from "@codemirror/view";
import type { FsFileHandleLike } from "./backend/webBackend";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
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

type PickerWindow = Window & {
  showOpenFilePicker?: () => Promise<FsFileHandleLike[]>;
  showSaveFilePicker?: () => Promise<FsFileHandleLike>;
};

/** One file on disk, and the handles a browser would hand out for it. */
const file = { content: "", lastModified: 1000 };

function handleToFile(): FsFileHandleLike & { entry: "a.md" } {
  return {
    kind: "file",
    name: "a.md",
    entry: "a.md",
    getFile: async () => ({
      name: "a.md",
      text: async () => file.content,
      lastModified: file.lastModified,
      size: file.content.length,
    }),
    createWritable: async () => {
      let written = "";
      return {
        write: async (data) => {
          written = String(data);
        },
        close: async () => {
          file.content = written;
          file.lastModified += 1000;
        },
      };
    },
    isSameEntry: async (other) => (other as { entry?: string }).entry === "a.md",
  };
}

function writeElsewhere(text: string) {
  file.content = text;
  file.lastModified += 1000;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function tick() {
  await advance(3100);
}

async function press(key: string, shiftKey = false) {
  await act(async () => {
    fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey });
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function click(element: Element) {
  await act(async () => {
    fireEvent.click(element);
    await vi.advanceTimersByTimeAsync(300);
  });
}

function view(): EditorView {
  const found = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement);
  if (!found) throw new Error("no EditorView mounted");
  return found;
}

function editorText(): string {
  return view().state.doc.toString();
}

function type(text: string) {
  act(() => {
    view().dispatch({ changes: { from: view().state.doc.length, insert: text } });
  });
}

function tabs(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".tab .tab-main")];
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
}

beforeAll(async () => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
  // A dynamic import does not complete under fake timers.
  await import("./Editor");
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
  file.content = "original";
  file.lastModified = 1000;
  (window as PickerWindow).showOpenFilePicker = async () => [handleToFile()];
  (window as PickerWindow).showSaveFilePicker = async () => handleToFile();
});

afterEach(() => {
  cleanup();
  delete (window as PickerWindow).showOpenFilePicker;
  delete (window as PickerWindow).showSaveFilePicker;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Tab A holds a.md; a second tab is then saved over that same file. */
async function saveSecondTabOverFirst(unsavedInFirst: string) {
  await mountApp();
  await press("o");
  const first = tabs().length - 1;
  type(unsavedInFirst);
  await press("n");
  type("from the second tab");
  await press("s", true);
  expect(file.content).toBe("from the second tab");
  await click(tabs()[first]);
}

describe("web: Save as onto a file another tab has open", () => {
  it("reloads the first tab rather than leaving it on the old text", async () => {
    await saveSecondTabOverFirst("");
    await tick();

    expect(editorText()).toBe("from the second tab");
  });

  it("asks before the first tab's unsaved edits overwrite it", async () => {
    await saveSecondTabOverFirst(", edited");
    await press("s");

    expect(file.content, "nothing overwritten without asking").toBe("from the second tab");
    expect(document.querySelector(".conflict-overlay")).toBeTruthy();
  });

  it("opens the file again into the tab that saved it last", async () => {
    await mountApp();
    await press("o");
    const first = tabs().length - 1;
    await press("n");
    type("new text");
    await press("s", true);
    const count = tabs().length;
    await click(tabs()[first]);

    await press("o");

    expect(tabs().length, "no third tab for the same file").toBe(count);
    expect(tabs()[count - 1].closest(".tab")?.classList.contains("active")).toBe(true);
  });
});

describe("web: a file opened again after its tab was closed", () => {
  it("is measured against what was just read, not what the closed tab knew", async () => {
    await mountApp();
    await press("o");
    await tick();
    await press("w");
    writeElsewhere("changed while closed");

    await press("o");
    expect(editorText()).toBe("changed while closed");
    type(", and on");
    await press("s");

    expect(document.querySelector(".conflict-overlay"), "nobody else wrote since").toBeNull();
    expect(file.content).toBe("changed while closed, and on");
  });
});
