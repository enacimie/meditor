// @vitest-environment jsdom
/**
 * The preview orchestrator itself, which every App test mocks away.
 *
 * The markdown pipeline runs for real (markdown-it in jsdom); paged.js is a
 * stand-in with the lifecycle surface Preview touches, so the Document view's
 * construction and teardown are asserted without a layout engine. The
 * visibility gate is mocked true because jsdom has no layout to ask.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { I18nProvider } from "./i18n/I18nProvider";
import Preview from "./Preview";

const h = vi.hoisted(() => ({
  previewers: [] as Array<{
    preview: ReturnType<typeof vi.fn>;
    chunker: { stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
    polisher: { destroy: ReturnType<typeof vi.fn> };
  }>,
}));

vi.mock("pagedjs", () => {
  class Handler {
    constructor(..._args: unknown[]) {}
  }
  return {
    Handler,
    registerHandlers: vi.fn(),
    Previewer: class {
      preview = vi.fn(async () => {});
      chunker = { stop: vi.fn(), destroy: vi.fn(), pages: [] };
      polisher = { destroy: vi.fn() };
      constructor() {
        h.previewers.push(this as never);
      }
    },
  };
});

vi.mock("./pagedLifecycle", () => ({
  isPaginatable: () => true,
}));

vi.mock("./TypstPreview", () => ({
  default: () => <div data-testid="typst-child" />,
}));

beforeAll(() => {
  if (!("getClientRects" in (document.createTextNode("") as Node))) {
    (Range.prototype as unknown as Record<string, unknown>).getClientRects = function () {
      return [] as unknown as DOMRectList;
    };
  }
  // jsdom ships no FontFaceSet; every browser the app targets has one, and
  // the Document view waits on its fonts before measuring.
  if (!document.fonts) {
    Object.defineProperty(document, "fonts", {
      value: { ready: Promise.resolve() },
      configurable: true,
    });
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
  h.previewers.length = 0;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderPreview(props: Partial<Parameters<typeof Preview>[0]> = {}) {
  const onReverseSync = vi.fn();
  const onToggleTask = vi.fn();
  const utils = render(
    <I18nProvider>
      <Preview
        value={"# Title\n\nA paragraph.\n\n- [x] a task"}
        docView={false}
        kind="markdown"
        onReverseSync={onReverseSync}
        onToggleTask={onToggleTask}
        {...props}
      />
    </I18nProvider>,
  );
  return { ...utils, onReverseSync, onToggleTask };
}

describe("Preview web view", () => {
  it("renders the markdown with source lines and marks a clicked block", async () => {
    const { onReverseSync } = renderPreview();
    const para = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".markdown-body:not(.doc) p[data-line]");
      if (!el) throw new Error("no rendered paragraph yet");
      return el;
    });
    fireEvent.click(para);
    const line = Number(para.getAttribute("data-line"));
    expect(onReverseSync).toHaveBeenCalledWith(line);
    expect(para.className).toContain("sync-marked");
  });

  it("a double click jumps to the source line too", async () => {
    const { onReverseSync } = renderPreview();
    const para = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".markdown-body:not(.doc) p[data-line]");
      if (!el) throw new Error("no rendered paragraph yet");
      return el;
    });
    fireEvent.doubleClick(para);
    expect(onReverseSync).toHaveBeenCalledWith(Number(para.getAttribute("data-line")));
  });

  it("a task checkbox reports its source line without waiting for the repaint", async () => {
    const { onToggleTask } = renderPreview();
    const box = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>("input.task-list-item-checkbox");
      if (!el) throw new Error("no task checkbox yet");
      return el;
    });
    fireEvent.click(box);
    const item = box.closest("[data-line]");
    expect(onToggleTask).toHaveBeenCalledWith(Number(item?.getAttribute("data-line")));
  });
});

describe("Preview document view", () => {
  it("paginates through paged.js and stops the render before destroying it", async () => {
    const { unmount } = renderPreview({ docView: true });
    await waitFor(() => expect(h.previewers.length).toBeGreaterThan(0));
    const previewer = h.previewers[0];
    await waitFor(() => expect(previewer.preview).toHaveBeenCalled());
    const html = previewer.preview.mock.calls[0][0] as string;
    expect(html).toContain("markdown-body doc");
    expect(html).toContain("A paragraph.");

    unmount();
    expect(previewer.chunker.stop).toHaveBeenCalled();
    expect(previewer.polisher.destroy).toHaveBeenCalled();
    expect(previewer.chunker.destroy).toHaveBeenCalled();
    // Stop is what makes a pagination in flight finish early; destroy only
    // unhooks the containers. The order is the fix, not an implementation detail.
    expect(previewer.chunker.stop.mock.invocationCallOrder[0]).toBeLessThan(
      previewer.polisher.destroy.mock.invocationCallOrder[0],
    );
  });
});

describe("Preview for other kinds", () => {
  it("hands Typst to its own component and runs no markdown pipeline", async () => {
    renderPreview({ kind: "typst", value: "= typst" });
    await waitFor(() => expect(document.querySelector('[data-testid="typst-child"]')).toBeTruthy());
    expect(document.querySelector(".markdown-body:not(.doc) p[data-line]")).toBeNull();
    expect(h.previewers.length).toBe(0);
  });
});
