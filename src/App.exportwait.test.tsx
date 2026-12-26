// @vitest-environment jsdom
/**
 * Ctrl+E on a Document view still being laid out: the export waits for the
 * pages before handing their headings to the backend.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { I18nProvider } from "./i18n/I18nProvider";
import App from "./App";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  outline: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: h.invoke }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: () => Promise.resolve(() => {}) }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock("./Preview", () => ({
  default: forwardRef(function PreviewMock(_props, ref) {
    useImperativeHandle(ref, () => ({
      scrollToLine: () => {},
      getTargetLine: () => 0,
      clearMark: () => {},
      showEditorSelection: () => {},
      outline: h.outline,
    }));
    return <div data-testid="preview-mock" />;
  }),
}));

const PAGES = { pages: 1, entries: [{ level: 1, title: "one", page: 0, top: 0 }] };
let laidOut: () => void;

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
  h.outline.mockReset();
  h.outline.mockImplementation(
    () => new Promise((resolve) => (laidOut = () => resolve(PAGES))),
  );
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case "platform":
        return "linux";
      case "cli_files":
        return [];
      case "load_session":
        return {
          docs: ["one"].map((name) => ({
            id: name,
            name: `${name}.md`,
            path: null,
            content: `# ${name}`,
            dirty: false,
            handle: null,
          })),
          activeId: "one",
          split: 50,
        };
      case "export_pdf":
        return true;
      default:
        return null;
    }
  });
});

afterEach(() => cleanup());

const exports = () => h.invoke.mock.calls.filter(([name]) => name === "export_pdf");
async function pressExport() {
  render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
  await screen.findByRole("tab", { name: /one\.md/ });
  await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
  await waitFor(() => expect(h.invoke.mock.calls.some(([cmd]) => cmd === "save_session")).toBe(true));
  fireEvent.keyDown(window, { key: "e", ctrlKey: true });
  await waitFor(() => expect(h.outline).toHaveBeenCalled());
}

describe("exporting to PDF while the pages are being laid out", () => {
  it("prints once they are, with their headings", async () => {
    await pressExport();
    expect(exports()).toEqual([]);
    await act(async () => laidOut());
    await waitFor(() => expect(exports()).toHaveLength(1));
    expect(exports()[0][1]).toMatchObject({ outline: PAGES });
  });
});
