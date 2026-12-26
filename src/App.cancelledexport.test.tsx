// @vitest-environment jsdom
/**
 * A save dialog closed without a name leaves no PDF behind, and the
 * application must not say it made one. Every road to a PDF is checked: the
 * two that print the webview and the two that compile bytes first.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  doc: { name: "notes.md", kind: "markdown", content: "# Notes\n" },
  /** What the export command answers: whether a file was written. */
  written: false,
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: h.invoke }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: () => Promise.resolve(() => {}) }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock("./Preview", () => ({ default: () => <div data-testid="preview-mock" /> }));

// The compilers are not the subject, and LaTeX is switched off in this build:
// its road is opened here so that it cannot come back reporting a success.
const PDF = new TextEncoder().encode("%PDF-1.7\n%stand-in\n");
vi.mock("./typstEngine", () => ({ getTypst: async () => ({ $typst: { pdf: async () => PDF } }) }));
vi.mock("./latexSupport", () => ({ LATEX_ENABLED: true }));
vi.mock("./latexEngine", () => ({ compileLatexToPdf: async () => PDF }));

beforeAll(async () => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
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
  h.written = false;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case "platform":
        return "linux";
      case "cli_files":
        return [];
      case "load_session":
        return {
          docs: [{ id: "doc-1", ...h.doc, path: null, dirty: false, handle: null }],
          activeId: "doc-1",
          split: 50,
        };
      case "export_pdf":
      case "write_pdf_bytes":
        return h.written;
      default:
        return null;
    }
  });
});

afterEach(() => cleanup());

const notice = () => document.querySelector(".app-notice")?.textContent ?? null;
const calls = (cmd: string) => h.invoke.mock.calls.filter(([name]) => name === cmd).length;

async function start() {
  render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
  await screen.findByRole("tab", { name: new RegExp(h.doc.name.replace(".", "\\.")) });
  await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
  await waitFor(() => expect(calls("save_session")).toBeGreaterThan(0));
}

const pressExport = () => fireEvent.keyDown(window, { key: "e", ctrlKey: true });

describe.each([
  ["Markdown", "notes.md", "markdown", "# Notes\n", "export_pdf"],
  ["a Marp deck", "deck.md", "markdown", "---\nmarp: true\n---\n\n# Slide\n", "export_pdf"],
  ["Typst", "notes.typ", "typst", "= Notes\n", "write_pdf_bytes"],
  ["LaTeX", "notes.tex", "latex", "\\documentclass{article}\n", "write_pdf_bytes"],
])("exporting %s to PDF", (_what, name, kind, content, command) => {
  beforeEach(() => {
    h.doc = { name, kind, content };
  });

  it("claims nothing when the save dialog is cancelled", async () => {
    await start();
    pressExport();
    await waitFor(() => expect(calls(command)).toBe(1));
    // The progress notice goes with the operation, and nothing replaces it.
    await waitFor(() => expect(notice()).toBeNull());
    // And the lock was given back: a second try reaches the backend too.
    pressExport();
    await waitFor(() => expect(calls(command)).toBe(2));
  });

  it("says so when the file was written", async () => {
    h.written = true;
    await start();
    pressExport();
    await waitFor(() => expect(notice()).toBe("PDF exported"));
  });
});
