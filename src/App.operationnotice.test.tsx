// @vitest-environment jsdom
/**
 * The "Saving…" kind of notice stays up as long as the operation does, and no
 * longer: an operation that ends with nothing to say takes it down, and one
 * that ends with something to say keeps what it said.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  /** What `save_document` rejects with; null writes. */
  saveError: null as string | null,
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
  listen: () => Promise.resolve(() => {}),
}));

vi.mock("./Preview", () => ({
  default: () => <div data-testid="preview-mock" />,
}));

vi.mock("./exportHtml", () => ({
  exportMarkdownToHtml: () => Promise.resolve("<p>exported</p>"),
}));

const STAT = { modifiedMs: 1000, size: 5 };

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
  h.saveError = null;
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
              stat: STAT,
            },
          ],
          activeId: "doc-1",
          split: 50,
        };
      case "document_stat":
        return STAT;
      case "read_document":
        return "somebody else's words";
      case "save_document":
        if (h.saveError) throw h.saveError;
        return STAT;
      case "write_html_file":
        // The save dialog, cancelled.
        return false;
      default:
        return null;
    }
  });
});

afterEach(() => cleanup());

async function start() {
  render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
  await screen.findByRole("tab", { name: /notes\.md/ });
  // Up and listening: a shortcut pressed any earlier can reach no handler.
  await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
  await waitFor(() => expect(called("save_session")).toBe(true));
}

const press = (key: string) => fireEvent.keyDown(window, { key, ctrlKey: true });

const notice = () => document.querySelector(".app-notice")?.textContent ?? null;

const called = (cmd: string) => h.invoke.mock.calls.some(([name]) => name === cmd);

describe("the notice of an operation in progress", () => {
  it("goes away when the save turns into the conflict question", async () => {
    h.saveError = "CONFLICT";
    await start();
    press("s");
    await screen.findByRole("alertdialog");
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("goes away when the HTML save dialog is cancelled", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: /more options/i }));
    const menu = await screen.findByRole("menu");
    fireEvent.click(
      [...menu.querySelectorAll("button")].find((b) => /html/i.test(b.textContent ?? ""))!,
    );
    await waitFor(() => expect(called("write_html_file")).toBe(true));
    await waitFor(() => expect(notice()).toBeNull());
  });

  it.each([
    [null, "Document saved"],
    ["disk full", "Could not save document"],
  ])("leaves what the operation had to say (save error: %s)", async (error, said) => {
    h.saveError = error;
    await start();
    press("s");
    await waitFor(() => expect(notice()).toBe(said));
    // Said once the operation is over: the lock is free again for the next.
    press("s");
    await waitFor(() =>
      expect(h.invoke.mock.calls.filter(([c]) => c === "save_document")).toHaveLength(2),
    );
    expect(notice()).toBe(said);
  });
});
