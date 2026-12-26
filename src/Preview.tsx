import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import type { Previewer } from "pagedjs";
import { useTranslation } from "./i18n/I18nProvider";
import { mermaidThemeFor, prefersDarkScheme } from "./mermaidTheme";
import pagedCss from "./paged.css?inline";
import latexHighlightCss from "./latex-highlight.css?inline";
import {
  clearMermaidResources,
  findAnchorTarget,
  renderContent,
  splitLongFencedBlocks,
} from "./previewRenderer";
import { isPaginatable } from "./pagedLifecycle";
import { openExternal } from "./externalLinks";
import { fitWideTables, keepHeadingsWithContent } from "./previewRenderer";
import { DEFAULT_PAGE, buildPagedCss, type PageMetrics } from "./pageSetup";
import { isMarpDocument } from "./marpDetect";
import { LATEX_ENABLED } from "./latexSupport";
import { blockForLine, markLines } from "./previewSync";
import type { LineRange } from "./editorSelection";
import type { PdfOutline } from "./backend/types";
import { createPrintedOutline } from "./printedOutline";
import { footnotesToCalls } from "./pagedFootnotes";
import { limitFootnotePages } from "./pagedFootnotePages";
import { useSetAsideWhileHidden } from "./hooks/useSetAsideWhileHidden";

import type { DocumentLanguage } from "./documentLanguage";
import type { DocKind } from "./types";
import type { Theme } from "./components/types";
import "./Preview.css";

const TypstPreview = lazy(() => import("./TypstPreview"));
const LatexPreview = lazy(() => import("./LatexPreview"));
const MarpPreview = lazy(() => import("./MarpPreview"));

/*
 * The stylesheets paged.js is handed, one set per paper.
 *
 * Cached because the string rewrite is not free and the paper changes about
 * as often as a preference does, while this runs on every repagination.
 */
const pagedStyleCache = new Map<string, Array<Record<string, string>>>();

function collectStyles(metrics: PageMetrics): Array<Record<string, string>> {
  const key = `${metrics.paper.id}:${metrics.marginMm}`;
  const cached = pagedStyleCache.get(key);
  if (cached) return cached;
  const styles: Array<Record<string, string>> = [
    { "meditor-paged.css": buildPagedCss(pagedCss, metrics) },
    { "meditor-latex-highlight.css": latexHighlightCss },
  ];
  pagedStyleCache.set(key, styles);
  return styles;
}


export type PreviewHandle = {
  scrollToLine: (line: number) => void;
  getTargetLine: () => number;
  clearMark: () => void;
  /**
   * Mark the blocks the editor's selection covers, or none for null. Only the
   * Markdown preview marks them; the others draw their own kind of page.
   */
  showEditorSelection: (lines: LineRange | null) => void;
  /**
   * The Document view's headings with the pages they landed on, for the PDF's
   * bookmarks, once those are laid out; null anywhere else, where there are no
   * pages to name, and null if they never settle.
   */
  outline: () => Promise<PdfOutline | null> | null;
};

type Props = {
  value: string;
  docView: boolean;
  kind: DocKind;
  /** Allow tables too wide for portrait to claim a landscape page. */
  landscapeTables?: boolean;
  /** The sheet the Document view lays out on, and prints to. */
  pageMetrics?: PageMetrics;
  /**
   * The language the document declares, and its direction. Null for one that
   * declares none, which inherits the interface's from <html>.
   */
  language?: DocumentLanguage | null;
  /**
   * The open document, so `![](assets/shot.png)` can be found beside it.
   * Null for a document that has never been saved, and for every document on
   * a platform where there is no directory to look in.
   */
  docHandle?: string | null;
  /**
   * Where the open document is saved, whose name a Typst document needs:
   * the files it reads are found relative to it.
   */
  docPath?: string | null;
  /** The interface theme, which the diagrams on screen follow. */
  theme?: Theme;
  /**
   * A task checkbox was clicked, with the source line it stands for. Absent
   * for a preview that has no document to edit.
   */
  onToggleTask?: (line: number) => void;
  onReverseSync: (line: number) => void;
};

/**
 * Safely destroy a paged.js Previewer instance.
 * Uses duck-typing instead of casting to internal types, so it doesn't
 * break when paged.js updates its internals.
 */
function destroyPreviewer(previewer: Previewer | undefined): void {
  if (!previewer) return;
  const p = previewer as unknown as Record<string, unknown>;
  const polisher = p["polisher"] as { destroy?: () => void } | undefined;
  const chunker = p["chunker"] as
    | { stop?: () => void; destroy?: () => void }
    | undefined;
  /*
   * Stop before destroy. `destroy()` only unhooks the page containers; the
   * pagination in flight keeps running its layout generator over nodes that
   * are no longer in the document, and with a 250 ms debounce between
   * keystrokes and a long document, those stack up by the dozen — the
   * Document view grinding to a halt while typing is this, not the layout
   * itself. `stop()` is what makes the running render finish early.
   *
   * One try per part, not one around all of them: `polisher.destroy()`
   * throws for a Previewer that was created but never paginated (its style
   * element does not exist yet), and that throw used to skip the chunker's
   * cleanup — "best-effort" that stopped at the first effort.
   */
  try {
    chunker?.stop?.();
  } catch {
    // Best-effort cleanup
  }
  try {
    polisher?.destroy?.();
  } catch {
    // Best-effort cleanup
  }
  try {
    chunker?.destroy?.();
  } catch {
    // Best-effort cleanup
  }
}

/** Shared handle shape so we can proxy between the MD implementation
 *  and the Typst/LaTeX child components transparently. */
interface ChildPreviewHandle {
  scrollToLine(line: number): void;
  getTargetLine(): number;
  clearMark(): void;
}

const Preview = forwardRef<PreviewHandle, Props>(function Preview(
  {
    value,
    docView,
    kind,
    landscapeTables = false,
    pageMetrics: metrics = DEFAULT_PAGE,
    language = null,
    docHandle = null,
    docPath = null,
    theme = "system",
    onToggleTask,
    onReverseSync,
  },
  ref,
) {
  const { t, lang } = useTranslation();
  // Rebuilt only when the document or the language changes, so the render
  // effect below does not restart on every keystroke. A Typst document reads
  // the files beside it through the same.
  const imageSource = useMemo(
    () => (docHandle ? { handle: docHandle, locale: lang } : undefined),
    [docHandle, lang],
  );
  // Only the web preview follows the interface. A page, a PDF, an exported
  // file and a slide are paper, and paper is light whatever the app is
  // wearing — hence the literal "default" at the paginated call below rather
  // than this value.
  const screenDiagramTheme = useMemo(
    () => mermaidThemeFor(theme, "screen", prefersDarkScheme()),
    [theme],
  );
  const sourceRef = useRef<HTMLDivElement>(null);
  const webRef = useRef<HTMLDivElement>(null);
  const pagedRef = useRef<HTMLDivElement>(null);
  const markedLineRef = useRef<number | null>(null);
  const markedElRef = useRef<HTMLElement | null>(null);
  // When kind is typst/latex, the child component writes its imperative
  // handle here so the PreviewHandle proxy delegates to it.
  const childHandleRef = useRef<ChildPreviewHandle | null>(null);
  const docViewRef = useRef(docView);
  docViewRef.current = docView;
  const onReverseSyncRef = useRef(onReverseSync);
  onReverseSyncRef.current = onReverseSync;
  // Read at click time: the handler below is built once and would otherwise
  // hold the document that was open when it was.
  const onToggleTaskRef = useRef(onToggleTask);
  onToggleTaskRef.current = onToggleTask;

  const seqRef = useRef(0);
  const tokenRef = useRef(0);
  /** A pagination was skipped or interrupted because the pane was hidden. */
  const [printedOutline] = useState(createPrintedOutline);
  const pendingRef = useRef(false);
  /** Line a sync asked for while the pane had nothing rendered in it. */
  const pendingScrollRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  /** The lines selected in the editor, marked here until the selection goes. */
  const editorSelectionRef = useRef<LineRange | null>(null);
  const activePreviewerRef = useRef<Previewer | undefined>(undefined);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  // Defer preview updates during fast typing to keep the UI responsive
  const deferredValue = useDeferredValue(value);

  // A Markdown deck that opts into Marp renders as slides, not a document.
  const isMarp = kind === "markdown" && isMarpDocument(value);

  async function getPreviewer(): Promise<Previewer> {
    destroyPreviewer(activePreviewerRef.current);
    const paged = await import("pagedjs");
    limitFootnotePages(paged);
    const previewer = new paged.Previewer();
    activePreviewerRef.current = previewer;
    return previewer;
  }

  /**
   * Wrap each line inside <pre><code> blocks in <span class="doc-line">
   * so CSS counters can generate line numbers for the Document view.
   */
  function wrapCodeLines(el: HTMLElement): void {
    const pres = Array.from(el.querySelectorAll("pre"));
    for (const pre of pres) {
      const code = pre.querySelector("code");
      if (!code) continue;
      const text = code.innerHTML;
      if (!text.includes("\n")) continue;
      const lines = text.split("\n");
      // Remove trailing empty line from final \n
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      const wrapped = lines
        .map((ln) => `<span class="doc-line"><span class="doc-ln"></span>${ln || " "}</span>`)
        .join("\n");
      code.innerHTML = wrapped;
    }
  }


  function activeContainer(): HTMLElement | null {
    return docViewRef.current ? pagedRef.current : webRef.current;
  }

  /**
   * Scroll to the block covering `line`. Returns false when there is nothing
   * to scroll to yet, which happens while the pane is hidden: rendering into
   * it is deferred, so it holds no [data-line] nodes at all.
   */
  const scrollToLineNow = useCallback((line: number): boolean => {
    // Reads refs only, so this stays stable and the effects below can depend
    // on it without re-running every render.
    const container = docViewRef.current ? pagedRef.current : webRef.current;
    if (!container) return false;
    const target = blockForLine(
      Array.from(container.querySelectorAll<HTMLElement>("[data-line]")),
      line,
    );
    if (!target) return false;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.remove("sync-flash");
    void target.offsetWidth;
    target.classList.add("sync-flash");
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = undefined;
      target?.classList.remove("sync-flash");
    }, 1300);
    return true;
  }, []);

  /**
   * Mark the blocks the editor's selection covers, with the outline a click
   * here gives a block, and bring the first into view when none of them is.
   *
   * Kept apart from the click's mark: a click moves the editor's caret, the
   * selection that goes with it is empty, and clearing the editor's marks
   * must not take the one just clicked. Scrolls only when asked: after a
   * render the marks are put back where the reader already is.
   */
  const markEditorSelection = useCallback((scroll: boolean) => {
    markLines({
      clearFrom: [webRef.current, pagedRef.current],
      container: docViewRef.current ? pagedRef.current : webRef.current,
      lines: editorSelectionRef.current,
      className: "sync-selected",
      scroll,
    });
  }, []);

  useImperativeHandle(ref, () => ({
    scrollToLine(line: number) {
      if (childHandleRef.current) {
        childHandleRef.current.scrollToLine(line);
        return;
      }
      // Coming from an editor-only layout the pane has just been revealed and
      // pagination has not run yet, so there is no target to scroll to. Hold
      // the request and let the render apply it, instead of doing nothing and
      // looking like a dead button.
      if (!scrollToLineNow(line)) pendingScrollRef.current = line;
    },
    getTargetLine() {
      if (childHandleRef.current) return childHandleRef.current.getTargetLine();
      if (markedLineRef.current !== null) return markedLineRef.current;
      const container = activeContainer();
      if (!container) return 0;
      const scroller = container.closest(".preview-scroll") as HTMLElement | null;
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const nodes = Array.from(
        container.querySelectorAll<HTMLElement>("[data-line]"),
      );
      for (const n of nodes) {
        if (n.getBoundingClientRect().bottom >= top) {
          return parseInt(n.getAttribute("data-line") || "0", 10);
        }
      }
      return 0;
    },
    clearMark() {
      if (childHandleRef.current) {
        childHandleRef.current.clearMark();
        return;
      }
      clearMark();
    },
    showEditorSelection(lines: LineRange | null) {
      editorSelectionRef.current = lines;
      if (childHandleRef.current) return;
      markEditorSelection(true);
    },
    outline() {
      if (childHandleRef.current || !docView || !pagedRef.current) return null;
      return printedOutline.read(pagedRef.current);
    },
  }),
  [scrollToLineNow, markEditorSelection, docView, printedOutline]);

  function clearMark() {
    if (markedElRef.current) markedElRef.current.classList.remove("sync-marked");
    markedElRef.current = null;
    markedLineRef.current = null;
  }

  // Callback ref that captures the child's imperative handle when
  // kind === "typst" or "latex".
  const setChildHandle = useCallback((h: ChildPreviewHandle | null) => {
    childHandleRef.current = h;
  }, []);

  function markElement(el: HTMLElement) {
    if (markedElRef.current && markedElRef.current !== el) {
      markedElRef.current.classList.remove("sync-marked");
    }
    el.classList.add("sync-marked");
    markedElRef.current = el;
    markedLineRef.current = parseInt(el.getAttribute("data-line") || "0", 10);
  }

  function handleClick(e: MouseEvent) {
    /*
     * A task checkbox is a real, enabled input, and its own tick is exactly
     * the state the document is about to be in — so the default action is
     * deliberately left alone. Refusing it and waiting for the render instead
     * would leave the box unticked for the 250 ms debounce plus however long
     * paged.js takes to lay the document out again, which on anything long is
     * a click that appears to have done nothing.
     *
     * What was missing was the other half: writing it into the Markdown, so
     * the next repaint agrees with the box rather than putting it back.
     */
    const checkbox = (e.target as HTMLElement).closest<HTMLInputElement>(
      "input.task-list-item-checkbox",
    );
    if (checkbox) {
      const item = checkbox.closest<HTMLElement>("[data-line]");
      const line = item ? Number(item.getAttribute("data-line")) : NaN;
      if (Number.isInteger(line)) onToggleTaskRef.current?.(line);
      return;
    }

    const link = (e.target as HTMLElement).closest("a[href]");
    if (link) {
      const href = link.getAttribute("href") || "";
      if (href.startsWith("#")) {
        e.preventDefault();
        const target = findAnchorTarget(activeContainer(), href);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        return;
      }
      e.preventDefault();
      void openExternal(href);
      return;
    }
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-line]");
    if (el) {
      markElement(el);
      if (markedLineRef.current !== null) {
        onReverseSyncRef.current(markedLineRef.current);
      }
    } else clearMark();
  }

  function handleDblClick(e: MouseEvent) {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-line]");
    if (!el) return;
    markElement(el);
    if (markedLineRef.current !== null) {
      onReverseSyncRef.current(markedLineRef.current);
    }
  }

  useEffect(() => {
    // Typst, LaTeX and Marp previews are handled by their own components —
    // don't fire the markdown/paged.js rendering pipeline for them.
    if (kind === "typst" || kind === "latex" || isMarp) {
      printedOutline.settled();
      return;
    }

    let cancelled = false;
    let debounceTimer: number | undefined;
    const measuring = sourceRef.current;

    const run = async () => {
      markedLineRef.current = null;
      markedElRef.current = null;
      setRenderError(null);
      tokenRef.current++;
      const myToken = tokenRef.current;
      const isStale = () => cancelled || myToken !== tokenRef.current;
      if (docView) {
        const source = sourceRef.current;
        const paged = pagedRef.current;
        if (!source || !paged) return;
        // paged.js cannot measure a hidden or detached container (zen mode
        // hides the whole pane). Defer until it is on screen again.
        if (!isPaginatable(paged)) {
          pendingRef.current = true;
          return;
        }
        const docValue = splitLongFencedBlocks(deferredValue);
        await renderContent(source, docValue, seqRef, isStale, t, imageSource, "default");
        if (cancelled || myToken !== tokenRef.current) return;
        /*
         * Measuring tables against a fallback font picks the wrong fit step —
         * or the wrong page orientation — once the real one arrives wider or
         * narrower. The document fonts are declared with @font-face, so this
         * settles as soon as they load and resolves instantly when they are
         * already in.
         */
        await document.fonts.ready;
        if (cancelled || myToken !== tokenRef.current) return;
        wrapCodeLines(source);
        // Before the headings are kept with what follows them: a note lifted
        // into its paragraph changes how tall that paragraph is.
        footnotesToCalls(source);
        keepHeadingsWithContent(source, undefined, metrics);
        // Last chance to measure: everything below this is a serialised string.
        fitWideTables(source, undefined, landscapeTables, t("preview.landscapeNote"), metrics);
        paged.innerHTML = "";
        let previewer: Previewer;
        try {
          previewer = await getPreviewer();
          if (cancelled || myToken !== tokenRef.current) return;
          const html = `<div class="markdown-body doc">${source.innerHTML}</div>`;
          /*
           * Serialised, the copy has done its work, and goes before the pages
           * arrive. Hidden is not gone: a browser resolves an id to the first
           * element that has it, so the copy's ids took the contents' links
           * and the diagrams' arrowheads from the pages.
           */
          source.replaceChildren();
          await previewer.preview(html, collectStyles(metrics), paged);
          if (cancelled || myToken !== tokenRef.current) {
            if (activePreviewerRef.current === previewer) {
              activePreviewerRef.current = undefined;
            }
            destroyPreviewer(previewer);
          }
        } catch (e) {
          // Losing the container mid-pagination is not a failure: the user
          // entered zen mode or switched the tab away from Markdown. Retry
          // once it is measurable again instead of reporting an error.
          if (isStale() || !isPaginatable(paged)) {
            pendingRef.current = true;
            return;
          }
          const message = e instanceof Error ? e.message : String(e);
          setRenderError(`${t("preview.pagedError")} ${message}`);
          console.error("paged.js:", e);
        }
      } else {
        const web = webRef.current;
        if (!web) return;
        // Same deferral as the paginated branch: with the pane hidden (zen, or
        // an editor-only layout) rendering into it is work nobody sees. The
        // observer below picks it up when the pane comes back.
        if (!isPaginatable(web)) {
          pendingRef.current = true;
          return;
        }
        await renderContent(
          web,
          deferredValue,
          seqRef,
          isStale,
          t,
          imageSource,
          screenDiagramTheme,
        );
      }
      flushPendingScroll();
      // The render replaced the blocks the editor's selection had marked.
      markEditorSelection(false);
    };

    /**
     * Apply a scroll that was asked for while the pane was empty. Called after
     * a render so the nodes it needs exist by now.
     */
    const flushPendingScroll = () => {
      const line = pendingScrollRef.current;
      if (line === null) return;
      pendingScrollRef.current = null;
      // One frame so the browser has laid the new content out.
      requestAnimationFrame(() => {
        if (!scrollToLineNow(line)) pendingScrollRef.current = line;
      });
    };

    const schedule = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        void run().catch((e) => {
          if (!cancelled) {
            const message = e instanceof Error ? e.message : String(e);
            setRenderError(`${t("preview.renderError")} ${message}`);
          }
          console.error("preview:", e);
        }).finally(() => {
          // A render given up for a newer one leaves that one to say so.
          if (!cancelled) printedOutline.settled();
        });
      }, docView ? 250 : 50);
    };

    printedOutline.stale();
    schedule();
    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      // A render given up before it serialised would leave its measuring
      // copy full, ids and all, ahead of whichever view shows next.
      measuring?.replaceChildren();
    };
  }, [
    deferredValue,
    docView,
    landscapeTables,
    metrics,
    retryToken,
    t,
    kind,
    isMarp,
    scrollToLineNow,
    markEditorSelection,
    imageSource,
    printedOutline,
    // Switching the interface theme redraws the diagrams on screen: without
    // this the preview keeps the ones it made for the other theme.
    screenDiagramTheme,
  ]);

  // While the Document view shows, the Web view's last render is out of the
  // page, as the measuring copy is: hidden, its ids would still come first.
  useSetAsideWhileHidden(webRef, docView);

  // Re-run whatever render was skipped while the pane was hidden, as soon as
  // it has a box again — leaving zen mode, switching the layout back, or the
  // tab returning to Markdown. ResizeObserver covers every way it can reappear.
  useEffect(() => {
    const target = docView ? pagedRef.current : webRef.current;
    if (!target || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pendingRef.current && isPaginatable(target)) {
        pendingRef.current = false;
        setRetryToken((token) => token + 1);
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [kind, docView]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
      destroyPreviewer(activePreviewerRef.current);
      activePreviewerRef.current = undefined;
      void clearMermaidResources();
    };
  }, []);

  if (isMarp) {
    return (
      <Suspense fallback={<div className="typst-loading" role="status"><span className="typst-spinner" aria-hidden="true" />{t("app.loading")}</div>}>
        <MarpPreview ref={setChildHandle} value={value} t={t} onReverseSync={onReverseSync} />
      </Suspense>
    );
  }

  if (kind === "typst") {
    return (
      <Suspense fallback={<div className="typst-loading" role="status"><span className="typst-spinner" aria-hidden="true" />{t("preview.typstCompiling")}</div>}>
        <TypstPreview
          ref={setChildHandle}
          value={value}
          t={t}
          fileSource={imageSource}
          docPath={docPath}
        />
      </Suspense>
    );
  }

  if (kind === "latex") {
    if (!LATEX_ENABLED) {
      return (
        <div className="latex-notice">
          <span className="latex-notice-icon" aria-hidden="true">📄</span>
          <span>{t("preview.latexDisabled")}</span>
        </div>
      );
    }
    return (
      <Suspense fallback={<div className="typst-loading" role="status"><span className="typst-spinner" aria-hidden="true" />{t("app.loading")}</div>}>
        <LatexPreview ref={setChildHandle} value={value} t={t} onReverseSync={onReverseSync} />
      </Suspense>
    );
  }

  /*
   * On the containers, not on the markup handed to paged.js: the pages, their
   * margin boxes and the footnote area are built outside that markup, and
   * they are the document too. The measuring copy carries it as well, so it
   * is measured in the language the pages are laid out in.
   */
  const languageAttributes = language ? { lang: language.tag, dir: language.dir } : {};

  return (
    <>
      <div
        ref={sourceRef}
        className="markdown-body doc preview-source"
        {...languageAttributes}
        style={
          {
            "--doc-sheet-width": metrics.widthCss,
            "--doc-sheet-margin": metrics.marginCss,
          } as React.CSSProperties
        }
      />
      <div
        ref={webRef}
        className="markdown-body"
        {...languageAttributes}
        style={{ display: docView ? "none" : "block" }}
        onClick={handleClick}
        onDoubleClick={handleDblClick}
      />
      <div
        ref={pagedRef}
        className="paged-view"
        {...languageAttributes}
        style={{ display: docView ? "block" : "none" }}
        onClick={handleClick}
        onDoubleClick={handleDblClick}
      />
      {renderError && (
        <div className="preview-error" role="alert" aria-live="assertive">
          <strong>{t("preview.unavailable")}</strong>
          <span>{renderError}</span>
          <button type="button" onClick={() => setRetryToken((token) => token + 1)}>
            {t("preview.retry")}
          </button>
        </div>
      )}
    </>
  );
});

export default Preview;
