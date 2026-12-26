// @vitest-environment jsdom
/**
 * A file-backed document nothing is known about — a reload given up half way, a
 * session or a Save As that brought no fingerprint — is checked before it is
 * written, never written blind.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";
import { EditorView } from "@codemirror/view";

type Stat = { modifiedMs: number | null; size: number | null };

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  disk: "v1",
  stat: { modifiedMs: 1000 as number | null, size: 10 as number | null },
  sessionStat: null as { modifiedMs: number | null; size: number | null } | null,
  writes: [] as string[],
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

/** The Rust side: a write is refused when the file is not what was expected. */
function backendAnswer(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "platform":
      return "linux";
    case "cli_files":
      return [];
    case "load_session":
      return {
        docs: [
          {
            id: "doc-1",
            name: "notes.md",
            path: "/tmp/notes.md",
            content: "v1",
            dirty: false,
            handle: "h-1",
            kind: "markdown",
            stat: h.sessionStat,
          },
        ],
        activeId: "doc-1",
        split: 50,
      };
    case "document_stat":
      return { ...h.stat };
    case "read_document":
      return h.disk;
    case "save_as":
      h.disk = String(args.content);
      return {
        id: "doc-new",
        name: "other.md",
        path: "/tmp/other.md",
        content: args.content,
        dirty: false,
        handle: "h-2",
        kind: "markdown",
      };
    case "save_document": {
      const expected = args.expected as Stat | undefined;
      // `stat` is null on the Rust side when the file is gone.
      if (
        expected &&
        h.stat.modifiedMs !== null &&
        (expected.modifiedMs !== h.stat.modifiedMs || expected.size !== h.stat.size)
      ) {
        throw "CONFLICT";
      }
      h.writes.push(String(args.content));
      return { ...h.stat };
    }
    default:
      return null;
  }
}

function resetInvoke() {
  h.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) =>
    backendAnswer(cmd, args),
  );
}

/** Answer one command differently, once. */
function once(wanted: string, answer: () => Promise<unknown>) {
  const inner = h.invoke.getMockImplementation()!;
  let spent = false;
  h.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === wanted && !spent) {
      spent = true;
      return answer();
    }
    return inner(cmd, args);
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

/** "Reload from disk", with the writer typing while the file is being read. */
async function reloadGivenUp() {
  let finish: (text: string) => void = () => {};
  once("read_document", () => new Promise((resolve) => (finish = resolve)));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /more options/i }));
    await vi.advanceTimersByTimeAsync(50);
  });
  const row = [...screen.getByRole("menu").querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").includes("Reload from disk"),
  )!;
  await act(async () => {
    fireEvent.click(row);
    await vi.advanceTimersByTimeAsync(50);
  });
  type(" typed meanwhile");
  await act(async () => {
    finish(h.disk);
    await vi.advanceTimersByTimeAsync(100);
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
  h.disk = "v1";
  h.stat = { modifiedMs: 1000, size: 10 };
  h.sessionStat = { modifiedMs: 1000, size: 10 };
  h.writes = [];
  h.invoke.mockClear();
  resetInvoke();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a document with a file and no fingerprint", () => {
  it("is not written blind after a reload that was given up", async () => {
    await mountApp();
    await advance(100);
    // The bytes moved and the fingerprint did not: what the command is for.
    h.disk = "theirs";
    h.stat = { modifiedMs: 1000, size: 10 };
    await reloadGivenUp();

    await press("s");

    expect(h.writes).toEqual([]);
    expect(conflict()).toBeTruthy();
  });

  it("is not written blind when the session brought none", async () => {
    h.sessionStat = null;
    h.disk = "theirs";
    // The watch's first look hangs, so the save arrives before anything has.
    once("document_stat", () => new Promise(() => {}));
    await mountApp();
    type(" mine");

    await press("s");

    expect(h.writes).toEqual([]);
    expect(conflict()).toBeTruthy();
  });

  it("is not written blind after a Save As whose fingerprint could not be read", async () => {
    await mountApp();
    await advance(100);
    once("document_stat", () => Promise.reject(new Error("share dropped")));
    await press("s", true);
    h.disk = "theirs";
    type(" mine");

    await press("s");

    expect(h.writes).toEqual([]);
    expect(conflict()).toBeTruthy();
  });

  it("is still written when the file is gone", async () => {
    await mountApp();
    await advance(100);
    await reloadGivenUp();
    h.stat = { modifiedMs: null, size: null };

    await press("s");

    expect(h.writes).toEqual(["v1 typed meanwhile"]);
  });
});
