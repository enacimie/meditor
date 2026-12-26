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
import { act, render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createRef, useState } from "react";
import { flushSync } from "react-dom";
import { I18nProvider } from "./i18n/I18nProvider";
import Preview, { type PreviewHandle } from "./Preview";
import type { PdfOutline } from "./backend/types";
import { OUTLINE_WAIT_MS } from "./printedOutline";

const h = vi.hoisted(() => ({
  previewers: [] as Array<{
    preview: ReturnType<typeof vi.fn>;
    chunker: { stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
    polisher: { destroy: ReturnType<typeof vi.fn> };
  }>,
  /** While set, paginating waits for it and then lays the document on one page. */
  laying: undefined as Promise<void> | undefined,
  hidden: false,
}));

vi.mock("pagedjs", () => {
  class Handler {
    constructor(..._args: unknown[]) {}
  }
  return {
    Handler,
    registerHandlers: vi.fn(),
    Previewer: class {
      preview = vi.fn(async (html: string, _styles: unknown, into: HTMLElement) => {
        if (!h.laying) return;
        await h.laying;
        into.innerHTML = `<div class="pagedjs_page"><div class="pagedjs_page_content">${html}</div></div>`;
      });
      chunker = { stop: vi.fn(), destroy: vi.fn(), pages: [] };
      polisher = { destroy: vi.fn() };
      constructor() {
        h.previewers.push(this as never);
      }
    },
  };
});

vi.mock("./pagedLifecycle", () => ({
  isPaginatable: () => !h.hidden,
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
  h.laying = undefined;
  h.hidden = false;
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

describe("Preview outline for the PDF", () => {
  /** Paginating held back until the returned function is called. */
  function holdPagination() {
    let release!: () => void;
    h.laying = new Promise<void>((resolve) => (release = resolve));
    return release;
  }

  const titles = (outline: PdfOutline | null) => outline?.entries.map((entry) => entry.title);

  const view = (value: string, ref: React.Ref<PreviewHandle>) => (
    <I18nProvider>
      <Preview ref={ref} value={value} docView kind="markdown" onReverseSync={vi.fn()} />
    </I18nProvider>
  );

  const started = (times: number) =>
    waitFor(() => expect(h.previewers.filter((p) => p.preview.mock.calls.length).length).toBe(times));

  it("waits for the pages being laid out before it reads the headings", async () => {
    const release = holdPagination();
    const ref = createRef<PreviewHandle>();
    render(view("# Uno", ref));
    await started(1);
    const read = vi.fn();
    const reading = Promise.resolve(ref.current!.outline()).then(read);
    await act(async () => {});
    expect(read).not.toHaveBeenCalled();
    await act(async () => release());
    await reading;
    expect(titles(read.mock.calls[0][0])).toEqual(["Uno"]);
  });

  it("waits out an edit not yet paginated, rather than reading the old pages", async () => {
    holdPagination()();
    const ref = createRef<PreviewHandle>();
    const { rerender } = render(view("# Antes", ref));
    await waitFor(() => expect(document.querySelector(".pagedjs_page h1")).toBeTruthy());
    rerender(view("# Después", ref));
    expect(titles(await ref.current!.outline())).toEqual(["Después"]);
  });

  /*
   * The preview takes the text in deferred, so an edit is not on its way to the
   * pages the moment it is made, nor even once React has drawn it. Outside
   * `act`, which would run all of that before the outline is asked for.
   */
  it.each([
    ["not drawn yet", (edit: () => void) => edit()],
    ["drawn, its deferred half still to come", (edit: () => void) => flushSync(edit)],
  ])("waits out an edit made a moment before: %s", async (_when, make) => {
    holdPagination()();
    const ref = createRef<PreviewHandle>();
    let setText!: (text: string) => void;
    function Typing() {
      const [text, set] = useState("# Antes");
      setText = set;
      return view(text, ref);
    }
    render(<Typing />);
    await waitFor(() => expect(document.querySelector(".pagedjs_page h1")).toBeTruthy());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    try {
      make(() => setText("# Después"));
      expect(titles(await ref.current!.outline())).toEqual(["Después"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("answers at once when there is nothing to wait for", async () => {
    holdPagination()();
    const ref = createRef<PreviewHandle>();
    render(view("# Uno", ref));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    try {
      // The first answer comes with the pages; the second finds them there, and
      // would outlast this test if it were left to the time limit.
      await ref.current!.outline();
      expect(titles(await ref.current!.outline())).toEqual(["Uno"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives up on pages that never come, with no outline", async () => {
    holdPagination();
    const ref = createRef<PreviewHandle>();
    render(view("# Uno", ref));
    await started(1);
    vi.useFakeTimers();
    try {
      const reading = Promise.resolve(ref.current!.outline());
      await vi.advanceTimersByTimeAsync(OUTLINE_WAIT_MS);
      expect(await reading).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait for a hidden pane, which will not be laid out", async () => {
    h.hidden = true;
    const ref = createRef<PreviewHandle>();
    render(view("# Uno", ref));
    expect(await ref.current!.outline()).toEqual({ pages: 0, entries: [] });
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
