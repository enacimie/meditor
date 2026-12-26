// @vitest-environment jsdom
/**
 * Files the desktop hands over while the application is running, or still
 * starting: "Open with" on a second file, a multiple selection in the file
 * manager. They arrive whenever they like, and must neither be lost nor undo
 * what was happening when they did.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  /** The `open-documents` listener the app registers. */
  hand: null as ((e: { payload: unknown[] }) => void) | null,
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: h.invoke,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: () => Promise.resolve(() => {}),
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (_event: string, listener: (e: { payload: unknown[] }) => void) => {
    h.hand = listener;
    return Promise.resolve(() => {});
  },
}));

vi.mock("./Preview", () => ({
  default: () => <div data-testid="preview-mock" />,
}));

const STAT = { modifiedMs: 1000, size: 5 };

const file = (name: string, handle: string) => ({
  id: handle,
  name,
  path: `/tmp/${name}`,
  content: `text of ${name}`,
  dirty: false,
  handle,
  kind: "markdown",
  stat: STAT,
});

const session = () => ({
  docs: [{ ...file("notes.md", "h-1"), dirty: true }],
  activeId: "h-1",
  split: 50,
});

/** Answers the Save As picker, or the session read, when the test says so. */
let answer: (value: unknown) => void = () => {};
const held = () => new Promise((resolve) => (answer = resolve));
let holdSession = false;

beforeAll(async () => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
  // App reaches the editor through `React.lazy`; resolved here so no test
  // waits on a dynamic import in the middle of an assertion.
  await import("./Editor");
});

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  h.hand = null;
  holdSession = false;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case "platform":
        return "linux";
      case "cli_files":
        return [];
      case "load_session":
        return holdSession ? held() : session();
      case "document_stat":
        return STAT;
      case "save_as":
        return held();
      default:
        return null;
    }
  });
});

afterEach(() => cleanup());

function mount() {
  render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
}

const tabs = () => screen.queryAllByRole("tab").map((tab) => tab.textContent);
const activeTab = () => screen.getByRole("tab", { selected: true }).textContent;
const called = (cmd: string) => h.invoke.mock.calls.some(([name]) => name === cmd);

async function startSaveAs() {
  mount();
  await screen.findByRole("tab", { name: /notes\.md/ });
  // Up and listening: a shortcut pressed any earlier can reach no handler.
  await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
  await waitFor(() => expect(called("save_session")).toBe(true));
  fireEvent.keyDown(window, { key: "S", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(called("save_as")).toBe(true));
}

describe("a file handed over while another operation is up", () => {
  it("is opened afterwards without undoing what the operation did", async () => {
    await startSaveAs();
    act(() => h.hand!({ payload: [file("other.md", "h-2")] }));
    await act(async () => answer({ ...file("renamed.md", "h-3"), content: "" }));

    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(tabs()[0]).toContain("renamed.md");
    expect(tabs()[1]).toContain("other.md");
    expect(activeTab()).toContain("other.md");
    // Written and named, so nothing is left unsaved on it.
    expect(tabs()[0]).not.toContain("•");
  });

  it("finds the tab the operation just made that file", async () => {
    await startSaveAs();
    act(() => h.hand!({ payload: [file("renamed.md", "h-4")] }));
    await act(async () => answer({ ...file("renamed.md", "h-3"), content: "" }));

    await waitFor(() => expect(activeTab()).toContain("renamed.md"));
    expect(tabs()).toHaveLength(1);
  });
});

describe("a file handed over before the session is back", () => {
  it("is still there once it is", async () => {
    holdSession = true;
    mount();
    await waitFor(() => expect(called("load_session")).toBe(true));
    expect(h.hand).not.toBeNull();
    await act(async () => h.hand!({ payload: [file("other.md", "h-2")] }));
    await act(async () => answer(session()));

    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(tabs()[0]).toContain("notes.md");
    expect(activeTab()).toContain("other.md");
  });
});
