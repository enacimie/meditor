/**
 * The Document view's outline, read once its pages are laid out.
 *
 * Pagination starts a moment after an edit, can take seconds on a long
 * document and rebuilds the pages one by one. Read in the meantime, the
 * bookmarks would carry the old headings, or only the first pages'.
 */
import { useDeferredValue, useEffect, useState } from "react";
import type { PdfOutline } from "./backend/types";
import { pdfOutline } from "./pdfOutline";

/** How long an export waits for the pages before going without bookmarks. */
export const OUTLINE_WAIT_MS = 15000;

function createPrintedOutline(ask: (request: number) => void) {
  let repaginating = false;
  let asked = 0;
  let reached = 0;
  const waiting = new Set<() => void>();
  const lookAgain = () => {
    waiting.forEach((wake) => wake());
    waiting.clear();
  };
  return {
    /** The pages are behind the document until `settled` is called. */
    stale() {
      repaginating = true;
    },
    /** Nothing more is going to be laid out for now. */
    settled() {
      repaginating = false;
      lookAgain();
    },
    /** Every edit made before this request has got as far as the preview. */
    reach(request: number) {
      reached = request;
      lookAgain();
    },
    /** The outline of the pages in `paged`; null if they do not settle in time. */
    async read(paged: HTMLElement): Promise<PdfOutline | null> {
      const request = ++asked;
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        lookAgain();
      }, OUTLINE_WAIT_MS);
      ask(request);
      while (!late && (reached < request || repaginating)) {
        await new Promise<void>((wake) => waiting.add(wake));
      }
      clearTimeout(timer);
      return late ? null : pdfOutline(paged);
    },
  };
}

/**
 * The preview's text is a deferred value, so just after an edit nothing says
 * yet that the pages are behind. A request goes the same way, as a deferred
 * value of the same component, and so cannot arrive before the text it follows.
 */
export function usePrintedOutline() {
  const [asked, ask] = useState(0);
  const arrived = useDeferredValue(asked);
  const [printedOutline] = useState(() => createPrintedOutline(ask));
  useEffect(() => printedOutline.reach(arrived), [printedOutline, arrived]);
  return printedOutline;
}
