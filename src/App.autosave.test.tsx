// @vitest-environment jsdom
/**
 * Autosave: off unless asked for, and once asked for, careful.
 *
 * The interesting assertions here are the negative ones. Writing a file on a
 * timer is easy; not writing it at the wrong moment is the part that can lose
 * somebody's work — over a conflict they have not answered, or over a document
 * that has no file and would be saved somewhere they never chose.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  /** Every `save_document` the app has asked for, in order. */
  writes: [] as Array<{ handle: string; content: string }>,
  stat: { modifiedMs: 1000, size: 2 },
  disk: "v1",
  /** The document the session restores: with a file, or one never saved. */
  handle: "h-1" as string | null,
  /**
   * A second document, already dirty, behind the first.
   *
   * Off for every test that is about one document, so their write counts stay
   * about the thing they name.
   */
  secondDoc: false,
  /** The second document's file, so the watcher finds it in agreement. */
  stat2: { modifiedMs: 1000, size: 2 },
  disk2: "w1",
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

function resetInvoke() {
  h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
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
              path: h.handle ? "/tmp/notes.md" : null,
              content: "v1",
              dirty: h.secondDoc,
              handle: h.handle,
              kind: "markdown",
            },
            ...(h.secondDoc
              ? [
                  {
                    id: "doc-2",
                    name: "other.md",
                    path: "/tmp/other.md",
                    content: "w1",
                    dirty: true,
                    handle: "h-2",
                    kind: "markdown",
                  },
                ]
              : []),
          ],
          activeId: "doc-1",
          split: 50,
        };
      case "document_stat":
        return args?.handle === "h-2" ? h.stat2 : h.stat;
      case "read_document":
        // The second document has a file of its own. Answering the first
        // one's bytes for both would make the watcher find a difference it
        // has to ask about, and a conflict dialog stops autosave dead —
        // which is a fixture raising the very guard the test is not about.
        return args?.handle === "h-2" ? h.disk2 : h.disk;
      case "save_document":
        h.writes.push({
          handle: String(args?.handle ?? ""),
          content: String(args?.content ?? ""),
        });
        if (args?.handle === "h-2") {
          h.disk2 = String(args?.content ?? "");
          h.stat2 = { modifiedMs: h.stat2.modifiedMs + 500, size: h.disk2.length };
        } else {
          h.disk = String(args?.content ?? "");
          h.stat = { modifiedMs: h.stat.modifiedMs + 500, size: h.disk.length };
        }
        return null;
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

/** Past the autosave delay, with room to spare. */
const settle = () => advance(2500);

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
  await advance(3100);
  h.writes.length = 0;
}

/**
 * Advance until the external-change watch has just polled, and stop there.
 *
 * The watch runs on its own three-second interval, started when the app
 * mounted, and nothing in a test knows its phase: `mountApp` and
 * `enableAutosave` both advance the clock by amounts that depend on how many
 * turns their loops needed. A test that wants to place an event between two
 * polls has to find one first, and a poll is visible — it asks the backend for
 * `document_stat`.
 *
 * Advancing in small steps rather than one jump so that the return is as close
 * behind the poll as the resolution allows, leaving nearly the full interval
 * ahead.
 */
async function alignAfterPoll() {
  const polled = () => h.invoke.mock.calls.some(([cmd]) => cmd === "document_stat");
  h.invoke.mockClear();
  for (let i = 0; i < 100 && !polled(); i += 1) {
    await advance(50);
  }
  expect(polled(), "the external-change watch should be polling").toBe(true);
  h.writes.length = 0;
}

/** Type into the live editor, through the view rather than the DOM. */
function type(text: string) {
  const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement);
  if (!view) throw new Error("no EditorView mounted");
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
}

/**
 * Turn autosave on the way a person does: through the Preferences dialog.
 *
 * Not by seeding localStorage, which does nothing here — `INITIAL_PREFERENCES`
 * is read once when App.tsx is first imported, long before any test body runs,
 * so a value written in `beforeEach` arrives far too late.
 */
async function enableAutosave() {
  /*
   * The keypress is retried, not merely waited on afterwards.
   *
   * `openPreferences` returns early until the app reports itself ready, so a
   * shortcut sent one beat too soon is not queued — it is dropped, and no
   * amount of waiting afterwards produces a dialog. Diagnosed rather than
   * guessed: the first two tests in this file found no dialog in the DOM at
   * all while the later ones, running against warm modules, found it at once.
   */
  for (let i = 0; i < 100 && !document.getElementById("prefs-autosave"); i += 1) {
    await act(async () => {
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(50);
    });
  }
  const box = document.getElementById("prefs-autosave") as HTMLInputElement | null;
  expect(box, "the Preferences dialog should offer an autosave switch").toBeTruthy();
  await act(async () => {
    fireEvent.click(box!);
    await vi.advanceTimersByTimeAsync(50);
  });
  await act(async () => {
    // On the panel, not the window: the dialog's Escape listener lives on
    // the document, and an event dispatched at the window never bubbles
    // through it. Fired at the window this silently left the dialog open.
    fireEvent.keyDown(document.querySelector(".prefs-overlay")!, { key: "Escape" });
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(document.querySelector(".prefs-overlay"), "preferences closed").toBeNull();
  h.writes.length = 0;
}

beforeAll(async () => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
  /*
   * Load the lazy modules before any fake clock exists.
   *
   * App reaches both of these through `React.lazy`, and a dynamic import does
   * not complete while timers are faked: the first two tests in this file
   * found neither the editor nor the dialog in the DOM at all, however long
   * they advanced the clock and however many times they pressed the shortcut,
   * while every test after them found both immediately. That is a module
   * resolving between tests, on the real timers of `afterEach` — not a defect
   * in the shortcut, which is what it looked like. Resolved once here, they
   * are in hand from the first test on, and the file passes run on its own
   * rather than only when its neighbours warmed the cache first.
   */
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
  h.writes.length = 0;
  h.stat = { modifiedMs: 1000, size: 2 };
  h.disk = "v1";
  h.handle = "h-1";
  h.secondDoc = false;
  h.stat2 = { modifiedMs: 1000, size: 2 };
  h.disk2 = "w1";
  /*
   * The call log too, not only the hand-rolled `writes` array.
   *
   * `vi.restoreAllMocks` undoes spies and leaves a `vi.fn()` alone, and
   * `resetInvoke` only reinstalls the implementation, so the log accumulates
   * across the file. This file reads it in two places now, and a call carried
   * over from the test before is a test passing on its neighbour's evidence.
   */
  h.invoke.mockClear();
  resetInvoke();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("autosave", () => {
  it("writes nothing at all while it is switched off", async () => {
    // The default, and the one that must never change by accident: this
    // editor's model is an explicit save.
    await mountApp();
    type(" edited");
    await settle();
    await settle();
    expect(h.writes).toEqual([]);
  });

  it("writes the document once the typing stops", async () => {
    await mountApp();
    await enableAutosave();
    type(" edited");
    await settle();
    expect(h.writes.map((w) => w.content)).toEqual(["v1 edited"]);
  });

  it("waits for the typing to stop rather than writing on every keystroke", async () => {
    await mountApp();
    await enableAutosave();
    type(" one");
    await advance(500);
    type(" two");
    await advance(500);
    type(" three");
    expect(h.writes, "nothing yet: the writer is still going").toEqual([]);
    await settle();
    expect(h.writes.map((w) => w.content)).toEqual(["v1 one two three"]);
  });

  it("does not write a document that has never been saved", async () => {
    // No file to write to. Picking one on the writer's behalf would put their
    // document somewhere they did not choose.
    h.handle = null;
    await mountApp();
    await enableAutosave();
    type(" edited");
    await settle();
    expect(h.writes).toEqual([]);
  });

  it("writes nothing more once the document is clean", async () => {
    await mountApp();
    await enableAutosave();
    type(" edited");
    await settle();
    expect(h.writes).toHaveLength(1);
    await settle();
    await settle();
    expect(h.writes, "a clean document has nothing to save").toHaveLength(1);
  });

  it("waits for an operation the writer started, and comes back after it", async () => {
    /*
     * A file dialog is open and the writer is standing at it. Autosave takes
     * the same lock every other file operation takes, and waits.
     *
     * Both halves in one test on purpose. "Waits" and "never comes back" look
     * identical from the first assertion alone, and this test used to make
     * only that one: it held a picker open forever and checked nothing was
     * written. It passed for a year of the second meaning — a skipped pass
     * changes no document, so nothing rearmed the timer, and the edits made
     * while the dialog was up were never written at all.
     */
    let answerPicker: (files: unknown[]) => void = () => {};
    await mountApp();
    await enableAutosave();

    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "open_files") {
        return new Promise((resolve) => {
          answerPicker = resolve as (files: unknown[]) => void;
        });
      }
      return inner(cmd, args);
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: "o", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(50);
    });
    type(" typed while the picker is up");
    await settle();
    await settle();
    expect(h.writes, "the writer is in a dialog; this is not the moment").toEqual([]);

    // The writer cancels: the dialog closes with nothing chosen, which is the
    // ordinary ending and the one that changes no document.
    await act(async () => {
      answerPicker([]);
      await vi.advanceTimersByTimeAsync(50);
    });
    await settle();

    expect(
      h.writes.map((w) => w.content),
      "the moment has passed, and the edit is still unsaved",
    ).toEqual(["v1 typed while the picker is up"]);
  });

  it("writes nothing while a conflict is waiting to be answered", async () => {
    /*
     * The assertion that can cost somebody their work. While the dialog is up
     * the whole question is which version wins, and a timer that answers it by
     * writing has answered it for them.
     *
     * Getting a conflict on screen with autosave running takes some doing,
     * because an autosave normally beats the watcher to the file and adopts
     * the fingerprint. A save that fails leaves the document dirty and the
     * fingerprint alone, which is exactly the state a read-only file produces,
     * and it lets the poll find a genuine outside change.
     */
    await mountApp();
    await enableAutosave();

    let failWrites = true;
    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "save_document" && failWrites) throw new Error("read-only");
      return inner(cmd, args);
    });

    type(" mine");
    await settle();
    /*
     * Counted at the boundary, not in `h.writes`.
     *
     * The wrapper above throws before the mock's own `h.writes.push`, so
     * `h.writes` is empty whether the application attempted a save, ten
     * saves, or none at all — the fixture guarantees the result, and the
     * assertion that used to be here could not fail. What is worth knowing is
     * that autosave *tried* and the disk refused it.
     */
    const attempts = h.invoke.mock.calls.filter(([cmd]) => cmd === "save_document");
    expect(attempts.length, "autosave should have tried to write").toBeGreaterThan(0);
    expect(h.writes, "and the write it tried was refused").toEqual([]);

    // Somebody else writes the file while this one is still unsaved.
    h.disk = "theirs";
    h.stat = { modifiedMs: h.stat.modifiedMs + 9999, size: 6 };
    await advance(3100);
    expect(
      document.querySelector(".conflict-overlay"),
      "the fixture should have produced a conflict to guard against",
    ).not.toBeNull();

    // Writing works again, and the writer keeps typing behind the dialog.
    failWrites = false;
    type(" more");
    await settle();
    await settle();
    expect(
      h.writes,
      "a document whose fate the writer has not decided must not be written",
    ).toEqual([]);

    /*
     * And once they have decided, it is written.
     *
     * "Keep mine" is the answer that leaves work at risk: it defends the
     * buffer and changes no document, so nothing rearmed the autosave timer
     * and the very version the writer had just chosen to keep was the one
     * that never reached the disk.
     */
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));
      await vi.advanceTimersByTimeAsync(300);
    });
    await settle();

    expect(
      h.writes.map((w) => w.content),
      "the version the writer chose to keep is the one to save",
    ).toEqual(["v1 mine more"]);
  });

  it("does not raise a conflict over its own writing", async () => {
    /*
     * The reason the fix in the previous change had to come first. An autosave
     * moves the file's fingerprint every couple of seconds; without adopting
     * it, the watcher reads each of those back as somebody else's edit and
     * asks the writer about it.
     *
     * Written against the clock rather than around it, because the obvious
     * version of this test does not fail when the guard is taken away. The
     * watch polls every three seconds and an autosave lands two seconds after
     * the typing stops, so a poll that happens to fall in between finds the
     * file and the buffer agreeing and refreshes the baseline itself — the
     * right answer, reached by luck, and the test cannot tell the two apart.
     * Confirmed by removing the fingerprint adoption and watching this pass.
     *
     * So the poll is found first, and everything after it is placed inside
     * the three seconds that follow.
     */
    await mountApp();
    await enableAutosave();
    await alignAfterPoll();

    type(" edited");
    // The write lands at 2000; the next poll is not due until 3000.
    await advance(2100);
    expect(h.writes, "the autosave should have written inside the window").toHaveLength(1);

    // The writer carries on before that poll, so it finds a file that moved
    // and a buffer that no longer matches it.
    type(" and more");
    await advance(3100);
    expect(
      document.querySelector(".conflict-overlay"),
      "the file changed because autosave wrote it; that is not a conflict",
    ).toBeNull();
  });

  it("keeps saving the other documents when one of them cannot be written", async () => {
    /*
     * The failure that costs somebody their work quietly.
     *
     * The pass used to stop at the first document it could not write. The
     * documents are walked in tab order and a failed one stays dirty and
     * stays first, so every following pass died in the same place and every
     * tab behind it went unsaved — for as long as that one file was
     * read-only, with a notice that did not even say which file it meant.
     */
    h.secondDoc = true;
    await mountApp();
    await enableAutosave();

    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "save_document" && args?.handle === "h-1") throw new Error("read-only");
      return inner(cmd, args);
    });

    // Both are dirty from the restored session; nudge the clock rather than
    // typing, so the failure is the only thing under test.
    type(" edited");
    await settle();

    expect(
      h.writes.map((w) => w.handle),
      "the second document is behind the unwritable one, not hostage to it",
    ).toContain("h-2");

    const notice = document.querySelector(".app-notice.error")?.textContent ?? "";
    expect(notice, "the writer cannot act on a message with no file in it").toContain(
      "notes.md",
    );
  });

  it("writes nothing while a question about unsaved work is on screen", async () => {
    /*
     * Closing a dirty tab asks "X has unsaved changes. Close anyway?", and
     * answering yes means losing them -- that is what the question says. But
     * autosave writes two seconds after the last edit and opening a dialog
     * changes no document, so the timer that was already running keeps
     * running. It lands while the question is still on screen, the edits
     * become the file, and the writer who answered "close anyway" keeps them
     * after all. The dialog stated one outcome and another one happened.
     *
     * The second assertion is the one that rots, exactly as it did for the
     * file picker above: a pass that stands down has to be asked for again.
     * Saying no leaves the tab dirty and changes no document, so nothing else
     * would rearm the timer and that document would never be autosaved again.
     */
    // The close button is only drawn when there is more than one tab.
    h.secondDoc = true;
    await mountApp();
    await enableAutosave();
    // Both documents start dirty so that the second one exists at all, and
    // `enableAutosave` stops well short of the delay. Let them be written, so
    // what follows is about one document.
    await settle();
    h.writes.length = 0;

    type(" mine");
    const close = screen.getByRole("button", { name: "Close notes.md" });
    await act(async () => {
      fireEvent.click(close);
      // No clock: the edit has to still be inside the autosave delay when the
      // question goes up, which is the whole situation being tested.
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.queryByText(/has unsaved changes/i),
      "closing a dirty tab should ask",
    ).not.toBeNull();

    await settle();
    await settle();
    expect(
      h.writes,
      "the writer has been asked whether to lose this; a timer must not answer",
    ).toEqual([]);

    // They keep the tab. The edits are theirs again, and autosave owns them.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No" }));
      // Past the dialog's own exit transition, which is when the answer is
      // actually delivered.
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(
      screen.queryByText(/has unsaved changes/i),
      "the question should be gone once it is answered",
    ).toBeNull();
    await settle();

    expect(
      h.writes.map((w) => w.content),
      "the moment has passed, and the edit is still unsaved",
    ).toEqual(["v1 mine"]);
  });

  it("does not save the work that \"exit anyway\" just discarded", async () => {
    /*
     * The dialog states an outcome: there are unsaved documents, and going
     * ahead loses them. Answering yes has to mean that.
     *
     * The window is `requestQuit`'s close wait. Answering also puts the
     * application back in motion -- right for "no", where the tab is still
     * dirty and nothing else would ask again -- so a write is armed two
     * seconds out while `requestQuit` spends up to five on its close tasks,
     * holding no file lock, with `docsRef` untouched. The pass lands inside
     * that window and puts on disk exactly what the reader was told they were
     * giving up.
     *
     * The session write is held open here so the wait is a real one. In the
     * application it is real for a different reason: `exitApp` ends the
     * process, so nothing after it runs at all.
     */
    await mountApp();
    await enableAutosave();
    await settle();
    h.writes.length = 0;

    // Hold the session write open, which is what `requestQuit` waits on.
    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "save_session") return new Promise(() => {});
      return inner(cmd, args);
    });

    type(" work the writer is about to give up");
    await act(async () => {
      fireEvent.keyDown(window, { key: "q", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(
      screen.queryByText(/unsaved documents/i),
      "quitting with unsaved work should ask",
    ).not.toBeNull();

    // The reader takes their time. The write armed by their last keystroke
    // comes due while the question is still up, and stands down.
    await settle();
    expect(h.writes, "nothing may be written while the question is up").toEqual([]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Yes" }));
      // Past the dialog's own exit transition, which is when the answer lands.
      await vi.advanceTimersByTimeAsync(300);
    });
    await settle();
    await settle();

    expect(
      h.writes.map((w) => w.content),
      "the dialog said this would be lost; it may not be written instead",
    ).toEqual([]);
  });

  it("takes its failure notice down once a write works again", async () => {
    /*
     * The notice has no timer and nothing else clears it, because a message
     * saying the work is not being saved should not fade away while it is
     * still true. The other half of that decision is this one: when the drive
     * comes back the message has to go, or the application spends the rest of
     * the session claiming a file it is writing every two seconds cannot be
     * written.
     */
    await mountApp();
    await enableAutosave();

    let failWrites = true;
    const inner = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "save_document" && failWrites) throw new Error("read-only");
      return inner(cmd, args);
    });

    type(" mine");
    await settle();
    expect(
      document.querySelector(".app-notice.error"),
      "a file that cannot be written has to be said out loud",
    ).not.toBeNull();

    failWrites = false;
    type(" more");
    await settle();

    expect(h.writes.length, "the retry should have reached the disk").toBeGreaterThan(0);
    expect(
      document.querySelector(".app-notice.error"),
      "the file is being written again; the warning is no longer true",
    ).toBeNull();
  });
});

describe("autosave against a file that moved while meditor was closed", () => {
  it("classifies the change before the first autosave can stomp it", async () => {
    /*
     * The restart race. The session comes back dirty over a file somebody
     * else rewrote in the meantime, and autosave arms a two-second clock at
     * the very same `ready` that starts the watcher — whose first tick used
     * to be three seconds out. The poll has to look at the disk immediately,
     * or the autosave writes the restored buffer over the external change
     * and adopts the fingerprint of its own write: the conflict nobody
     * classified is now undetectable, and the other writer's work is gone.
     */
    localStorage.setItem(
      "meditor.preferences.v1",
      JSON.stringify({ autosave: true }),
    );
    h.invoke.mockImplementation(async (cmd: string) => {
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
                content: "mine",
                dirty: true,
                handle: "h-1",
                kind: "markdown",
                // What the session recorded before meditor closed.
                stat: { modifiedMs: 500, size: 4 },
              },
            ],
            activeId: "doc-1",
            split: 50,
          };
        case "document_stat":
          // The file moved after that, while the app was closed.
          return { modifiedMs: 9999, size: 7 };
        case "read_document":
          return "theirs";
        default:
          return null;
      }
    });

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
    await advance(200);

    expect(
      document.querySelector(".conflict-overlay"),
      "the change from while-closed should be caught at startup, not three seconds in",
    ).not.toBeNull();

    // Well past the autosave delay: the lock the conflict raised is what
    // has to hold the writer's own timer back.
    await advance(2500);
    const attempts = h.invoke.mock.calls.filter(
      ([cmd]) => cmd === "save_document",
    );
    expect(
      attempts,
      "an autosave must not stomp a change nobody has classified yet",
    ).toEqual([]);
  });
});
