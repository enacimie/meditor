// @vitest-environment jsdom
/**
 * Integration tests for keyboard shortcuts.
 *
 * - The F1 shortcuts overlay: previously dead code, this pins the wiring.
 * - The tab and quit shortcuts (Ctrl+T, Ctrl+Shift+T, Ctrl+Q).
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";
import { invoke } from "@tauri-apps/api/core";

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "cli_files") return [];
    if (cmd === "load_session") {
      return {
        docs: [
          {
            id: "shortcuts-1",
            name: "Doc",
            path: null,
            content: "# hello",
            dirty: false,
            handle: null,
          },
        ],
        activeId: "shortcuts-1",
        split: 50,
      };
    }
    return null;
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: () => Promise.resolve(() => {}) }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

// The zoom lives in the webview itself on the desktop, reached through
// Tauri's webview API; this is the spy standing in for the real glass.
const { webviewSetZoom } = vi.hoisted(() => ({
  webviewSetZoom: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: webviewSetZoom }),
}));

vi.mock("./Preview", () => ({
  default: () => <div data-testid="preview-mock" />,
}));

beforeAll(() => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects =
      function () {
        return [] as unknown as DOMRectList;
      };
  }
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
  invokeMock.mockClear();
  webviewSetZoom.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const tabNames = () =>
  [...document.querySelectorAll('[role="tab"]')].map((el) =>
    (el.textContent ?? "").replace(/[•×\s]+/g, " ").trim(),
  );

describe("shortcuts overlay (F1)", () => {
  it("F1 opens the overlay and Esc closes it", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    // The overlay is dead code unless wired — assert it starts closed.
    expect(document.querySelector(".shortcuts-overlay")).toBeNull();

    fireEvent.keyDown(window, { key: "F1" });
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeTruthy(),
    );

    // It lists the shortcuts (F2 row proves the content renders).
    expect(
      Array.from(document.querySelectorAll(".shortcuts-row")).some((row) =>
        row.textContent?.includes("F2"),
      ),
    ).toBe(true);

    fireEvent.keyDown(document.querySelector(".shortcuts-overlay")!, {
      key: "Escape",
    });
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeNull(),
    );
  });

  it("Ctrl+K in the editor writes a link, and opens no find panel", async () => {
    // Ctrl+K used to be a window-wide "focus the find field". It is the
    // editor's link key now, and nothing above the editor may answer it too.
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
    view.dispatch({ selection: { anchor: 2, head: 7 } });

    fireEvent.keyDown(view.contentDOM, { key: "k", ctrlKey: true });

    expect(view.state.doc.toString()).toBe("# [hello]()");
    expect(document.querySelector(".cm-search")).toBeNull();
  });

  it("Ctrl+Shift+K stays the editor's delete-line: no link, and no find panel", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;

    // As a keyboard delivers it: Shift makes the key "K", and the key code is
    // still the letter's, which is how CodeMirror finds Shift-Mod-k.
    fireEvent.keyDown(view.contentDOM, { key: "K", keyCode: 75, ctrlKey: true, shiftKey: true });

    expect(view.state.doc.toString()).toBe("");
    expect(document.querySelector(".cm-search")).toBeNull();
  });

  it("Escape exits Zen mode and exposes a visible exit control", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    fireEvent.keyDown(window, { key: "F11" });
    await waitFor(() => expect(document.querySelector(".app.zen")).toBeTruthy());
    expect(document.querySelector(".zen-exit")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".app.zen")).toBeNull());
  });

  it("F1 is open-only: it re-opens after an animated close but never closes", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    fireEvent.keyDown(window, { key: "F1" });
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeTruthy(),
    );

    // F1 while open must NOT close (closing routes through Esc/backdrop/✕).
    fireEvent.keyDown(window, { key: "F1" });
    expect(document.querySelector(".shortcuts-overlay")).not.toBeNull();

    // Close via the backdrop click (targets the overlay, not the panel).
    fireEvent.click(document.querySelector(".shortcuts-overlay")!);
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeNull(),
    );

    // Open again with F1.
    fireEvent.keyDown(window, { key: "F1" });
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeTruthy(),
    );
  });
});

describe("tab and quit shortcuts", () => {
  it("Ctrl+T opens a new tab, like Ctrl+N", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy(), {
      timeout: 8000,
    });
    await waitFor(() => expect(tabNames()).toHaveLength(1));

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(tabNames()).toHaveLength(2));
    expect(tabNames()).toEqual(["Doc", "Doc 1"]);
  });

  it("Ctrl+Shift+T reopens the most recently closed tab", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy(), {
      timeout: 8000,
    });
    await waitFor(() => expect(tabNames()).toHaveLength(1));

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(tabNames()).toHaveLength(2));

    // Back to Doc, the one with text, and close it, leaving only Doc 1.
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    await waitFor(() => expect(tabNames()).toEqual(["Doc 1"]));

    // Doc 1 is an empty placeholder by now, so Doc takes its place.
    fireEvent.keyDown(window, { key: "t", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(tabNames()).toEqual(["Doc"]));
  });

  it("Ctrl+Shift+T replaces the empty tab left after closing the last one", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy(), {
      timeout: 8000,
    });
    await waitFor(() => expect(tabNames()).toHaveLength(1));

    // Close the only tab: the app leaves an empty "Doc 1" placeholder behind.
    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    await waitFor(() => expect(tabNames()).toHaveLength(1));

    fireEvent.keyDown(window, { key: "t", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(tabNames()).toHaveLength(1));
    // The placeholder is replaced by the reopened tab, not duplicated next to it.
    expect(tabNames()).toEqual(["Doc"]);
  });

  it("Ctrl+Q quits the app", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy(), {
      timeout: 8000,
    });

    fireEvent.keyDown(window, { key: "q", ctrlKey: true });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("exit_app"));
  });

  it("Ctrl+P opens the native print dialog, saying the view is paginated", async () => {
    // `paged` is not decoration: on Linux it decides whether the printer adds
    // 25 mm around pages that already carry their own. The Document view is
    // the default, so the flag that reaches the backend must say so.
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(() => expect(document.querySelector(".cm-editor")).toBeTruthy(), {
      timeout: 8000,
    });

    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "print_document",
        expect.objectContaining({ paged: true }),
      ),
    );
  });
});

describe("window zoom", () => {
  it("Ctrl+= and Ctrl+- walk the ladder, and Ctrl+0 returns to natural size", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    // The zoom readout only appears in the status bar while off natural size.
    expect(document.querySelector(".statusbar-zoom")).toBeNull();

    fireEvent.keyDown(window, { key: "=", ctrlKey: true });
    await waitFor(() =>
      expect(document.querySelector(".statusbar-zoom")?.textContent).toBe(
        "110%",
      ),
    );
    expect(webviewSetZoom).toHaveBeenCalledWith(1.1);

    fireEvent.keyDown(window, { key: "-", ctrlKey: true });
    await waitFor(() =>
      expect(document.querySelector(".statusbar-zoom")).toBeNull(),
    );

    fireEvent.keyDown(window, { key: "+", ctrlKey: true });
    fireEvent.keyDown(window, { key: "0", ctrlKey: true });
    await waitFor(() =>
      expect(webviewSetZoom).toHaveBeenLastCalledWith(1),
    );
    expect(document.querySelector(".statusbar-zoom")).toBeNull();
  });

  it("Ctrl+wheel zooms from anywhere in the window", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    act(() => {
      window.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -120,
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    await waitFor(() =>
      expect(document.querySelector(".statusbar-zoom")?.textContent).toBe(
        "110%",
      ),
    );
  });
});

describe("shortcuts that must not answer over a modal", () => {
  it("F2 does not stack a rename over an open overlay", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    fireEvent.keyDown(window, { key: "F1" });
    await waitFor(() =>
      expect(document.querySelector(".shortcuts-overlay")).toBeTruthy(),
    );

    fireEvent.keyDown(window, { key: "F2" });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      document.querySelector(".rename-overlay"),
      "two aria-modal surfaces at once trap the focus in whichever mounted last",
    ).toBeNull();
    expect(document.querySelector(".shortcuts-overlay")).toBeTruthy();
  });

  it("Ctrl+W and Ctrl+S do not answer over an open confirm", async () => {
    // A dirty tab puts the unsaved-close question on screen. Behind its back
    // Ctrl+W used to stack a second alertdialog — one Escape answered both —
    // and Ctrl+S wrote the very buffer the question was about.
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "cli_files") return [];
      if (cmd === "load_session") {
        return {
          docs: [
            {
              id: "modal-1",
              name: "Saved",
              path: "/work/saved.md",
              content: "# saved",
              dirty: false,
              handle: "h-modal-1",
            },
          ],
          activeId: "modal-1",
          split: 50,
        };
      }
      return null;
    });
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
    view.dispatch({ changes: { from: 0, insert: "typed" } });
    await waitFor(() => expect(view.state.doc.toString()).toContain("typed"));
    invokeMock.mockClear();

    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    await waitFor(() =>
      expect(document.querySelector('[role="alertdialog"]')).toBeTruthy(),
    );
    const question = document.querySelector('[role="alertdialog"]');

    // A second Ctrl+W must not ask again, nor reach the browser. A new
    // question would replace this one, so it is the node that tells.
    expect(fireEvent.keyDown(window, { key: "w", ctrlKey: true })).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('[role="alertdialog"]')).toBe(question);
    expect(tabNames()).toHaveLength(1);

    // Nor may a save write behind the question's back.
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(invokeMock).not.toHaveBeenCalledWith("save_document", expect.anything());

    // Escape answers the one question, and the tab is still there.
    fireEvent.keyDown(document.querySelector('[role="alertdialog"]')!, {
      key: "Escape",
    });
    await waitFor(() =>
      expect(document.querySelector('[role="alertdialog"]')).toBeNull(),
    );
    expect(tabNames()).toHaveLength(1);
  });

  it("leaves paste, undo and select all to the rename field", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );

    fireEvent.keyDown(window, { key: "F2" });
    await waitFor(() =>
      expect(document.querySelector(".rename-overlay input")).toBeTruthy(),
    );
    const field = document.querySelector(".rename-overlay input")!;

    for (const key of ["v", "c", "x", "z", "a"]) {
      expect(
        fireEvent.keyDown(field, { key, ctrlKey: true }),
        `Ctrl+${key}`,
      ).toBe(true);
    }
  });

  it("leaves AltGr combinations to the keyboard layout", async () => {
    // AltGr arrives as Ctrl+Alt. On a Spanish layout it is the way to type
    // half the keyboard, so Ctrl+Alt+S belongs to the writer's next
    // character, not to "save".
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await waitFor(
      () => expect(document.querySelector(".cm-editor")).toBeTruthy(),
      { timeout: 8000 },
    );
    invokeMock.mockClear();

    fireEvent.keyDown(window, { key: "s", ctrlKey: true, altKey: true });
    await act(async () => {
      await Promise.resolve();
    });

    expect(invokeMock).not.toHaveBeenCalledWith(
      "save_document",
      expect.anything(),
    );
  });
});
