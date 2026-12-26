/**
 * The Document view's outline, read once its pages are laid out.
 *
 * Pagination starts a moment after an edit, can take seconds on a long
 * document and rebuilds the pages one by one. Read in the meantime, the
 * bookmarks would carry the old headings, or only the first pages'.
 */
import type { PdfOutline } from "./backend/types";
import { pdfOutline } from "./pdfOutline";

/** How long an export waits for the pages before going without bookmarks. */
export const OUTLINE_WAIT_MS = 15000;

export function createPrintedOutline() {
  let repaginating = false;
  const waiting = new Set<() => void>();
  return {
    /** The pages are behind the document until `settled` is called. */
    stale() {
      repaginating = true;
    },
    /** Nothing more is going to be laid out for now. */
    settled() {
      repaginating = false;
      waiting.forEach((resolve) => resolve());
      waiting.clear();
    },
    /** The outline of the pages in `paged`; null if they do not settle in time. */
    async read(paged: HTMLElement): Promise<PdfOutline | null> {
      if (repaginating) {
        const laidOut = await new Promise<boolean>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            waiting.delete(done);
            resolve(false);
          }, OUTLINE_WAIT_MS);
          waiting.add(done);
        });
        if (!laidOut) return null;
      }
      return pdfOutline(paged);
    },
  };
}
