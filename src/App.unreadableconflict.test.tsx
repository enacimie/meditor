// @vitest-environment jsdom
/**
 * A save refused because the file moved, over a file that can no longer be
 * read: replaced by something that is not text, or grown past the limit. There
 * is no version of it to put in front of the person, so they are told what
 * happened and how to keep their own text.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));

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
  listen: () => Promise.resolve(() => {}),
}));

vi.mock("./Preview", () => ({
  default: () => <div data-testid="preview-mock" />,
}));

const KNOWN = { modifiedMs: 1000, size: 5 };
const MOVED = { modifiedMs: 2000, size: 9 };

/** The fingerprint the disk reports; it moves when the save is refused. */
let disk = KNOWN;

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
  disk = KNOWN;
  h.invoke.mockReset();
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
              content: "notes",
              dirty: true,
              handle: "h-1",
              kind: "markdown",
              stat: KNOWN,
            },
          ],
          activeId: "doc-1",
          split: 50,
        };
      case "document_stat":
        return disk;
      case "save_document":
        disk = MOVED;
        throw "CONFLICT";
      case "read_document":
        throw "stream did not contain valid UTF-8";
      default:
        return null;
    }
  });
});

afterEach(() => cleanup());

const callsTo = (cmd: string) =>
  h.invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args);

async function saveAndReadTheAlert(nth: number): Promise<string> {
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await waitFor(() => expect(callsTo("alert")).toHaveLength(nth));
  return (callsTo("alert")[nth - 1] as { message: string }).message;
}

describe("saving over a file that moved and cannot be read", () => {
  it("says what happened and how to keep the text, and never writes unasked", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await screen.findByRole("tab", { name: /notes\.md/ });
    // Up and listening: a shortcut pressed any earlier can reach no handler.
    await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
    await waitFor(() => expect(callsTo("save_session")).not.toHaveLength(0));

    const message = await saveAndReadTheAlert(1);
    expect(message).not.toContain("CONFLICT");
    expect(message).toContain('"notes.md" was changed by another program');
    expect(message).toContain("Save as…");

    // Still refused the second time: the version nobody has seen is not taken
    // as the known one, so every write carries the fingerprint from before.
    await saveAndReadTheAlert(2);
    expect(callsTo("save_document")).toEqual([
      expect.objectContaining({ expected: KNOWN }),
      expect.objectContaining({ expected: KNOWN }),
    ]);

    // And the way out it names is open.
    fireEvent.keyDown(window, { key: "S", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(callsTo("save_as")).toHaveLength(1));
  });
});
