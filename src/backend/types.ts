import type { Doc } from "../types";
import type { DocumentStat } from "../externalChange";

/**
 * Payload produced by open/save-as; mirrors the Rust `NativeDocument` shape
 * so the frontend keeps a single normalization path.
 */
export type BackendDocument = Doc;

/**
 * What the front-matter says about a document, for its PDF: each field only
 * when the document names it. Mirrors the Rust `PdfMeta` in `export.rs`.
 */
export type PdfMeta = {
  author?: string;
  subject?: string;
  keywords?: string;
};

/**
 * One heading of the Document view, as a bookmark for the PDF: its level
 * (1–6), its text, its page (0 for the first) and how far down that page it
 * starts, as a fraction of the page's height. Mirrors the Rust
 * `PdfOutlineEntry` in `export.rs`.
 */
export type PdfOutlineEntry = {
  level: number;
  title: string;
  page: number;
  top: number;
};

/**
 * What the Document view knows for the PDF's bookmarks: how many sheets it
 * laid out, so they are only written into a PDF with as many, and the headings
 * on them.
 */
export type PdfOutline = {
  pages: number;
  entries: PdfOutlineEntry[];
};

/** One row of the recent-documents menu. */
export type RecentEntry = {
  /** The file's own name, which is what the row says. */
  name: string;
  /** The full path, for the tooltip that tells two `notes.md` apart. */
  path: string;
};

/** What save_session sends up; handles ride along untouched. */
export type SessionInput = {
  docs: Array<
    Pick<
      Doc,
      "id" | "name" | "path" | "content" | "dirty" | "handle" | "kind" | "stat"
    >
  >;
  activeId: string;
  split: number;
};

export type SessionRestorePayload = {
  docs: Doc[];
  activeId: string;
  split: number;
} | null;

/**
 * The native surface the app needs, nothing more.
 *
 * Two implementations exist: `tauriBackend` bridges to the Rust commands and
 * serves desktop + Android; `webBackend` reimplements the same contract with
 * browser APIs and serves the static web build. Call sites never branch on
 * platform themselves — they ask this object.
 */
export type Backend = {
  /** OS name ("linux", "windows", ...) or "web"; never rejects. */
  platform(): Promise<string | null>;
  /** Documents named on the command line; always empty outside desktop. */
  cliFiles(locale: string): Promise<Doc[]>;
  loadSession(locale: string): Promise<SessionRestorePayload>;
  saveSession(input: SessionInput, locale: string): Promise<void>;
  /** Native picker; empty array when cancelled. */
  openFiles(locale: string): Promise<Doc[]>;
  /**
   * The documents opened lately, freshest first, for the menu to draw.
   *
   * Empty wherever there is nothing to reopen: the web build, and Android,
   * where a document arrives as a permission that does not outlive the
   * process it was granted to.
   */
  recentFiles(): Promise<RecentEntry[]>;
  /**
   * Reopen the recent document at `index` in the list `recentFiles` returned.
   *
   * By position and not by path on purpose: a command that opened a path the
   * web layer named would be a command that reads any file the user can.
   * Null when that position is no longer there.
   */
  openRecent(index: number, locale: string): Promise<Doc | null>;
  /**
   * Write a document, and hand back the file's fingerprint as it now is.
   *
   * Returned rather than fetched afterwards, and that is the whole point of
   * it: between a write and a separate `documentStat` another process can
   * write the same file, and adopting *that* fingerprint would leave the
   * watcher believing the disk matched a buffer it no longer does — quietly,
   * and until the file moves again. A backend that cannot vouch for the
   * fingerprint says `null`; a caller that knows the bytes it wrote then
   * adopts nothing and lets the watch classify, and only a caller with no
   * bytes to compare (Save As) falls back to asking.
   */
  /**
   * `expected` is the fingerprint the buffer was last known to match. When it
   * is given and the file has moved since, the write is refused with the
   * sentinel error `"CONFLICT"` — a code the caller intercepts to raise the
   * three-way dialog, never prose for a notice. Without it, the old contract.
   */
  saveDocument(
    handle: string,
    content: string,
    locale: string,
    expected?: DocumentStat,
  ): Promise<DocumentStat>;
  /** Native picker; null when cancelled. */
  saveAs(
    content: string,
    defaultName: string,
    locale: string,
  ): Promise<Doc | null>;
  documentStat(handle: string, locale: string): Promise<DocumentStat>;
  readDocument(handle: string, locale: string): Promise<string>;
  /**
   * Fingerprint of an image beside a document, or null when there is none to
   * read. Null is also the answer wherever relative images cannot work at all
   * — an Android content URI has no directory around it, and a web file
   * handle has no parent — so a caller never has to ask which platform it is
   * on.
   */
  imageStat(handle: string, relPath: string, locale: string): Promise<DocumentStat>;
  /** The bytes of an image beside a document; null when there are none. */
  readImage(handle: string, relPath: string, locale: string): Promise<Uint8Array | null>;
  /**
   * Whether a file beside a Typst document can be read, and its fingerprint.
   * `unavailable` wherever there is no folder around the document: an
   * Android content URI, a web file handle.
   */
  typstFileStat(handle: string, relPath: string, locale: string): Promise<TypstFileStat>;
  /** The bytes of a file beside a Typst document. */
  readTypstFile(handle: string, relPath: string, locale: string): Promise<Uint8Array>;
  /**
   * Write an image into `assets/` beside a document, and say what to link to.
   *
   * `name` is a proposal, not a path: the backend decides the final name and
   * refuses anything that is not an image. Null where there is nowhere to
   * write — a document that has never been saved, an Android content URI, the
   * web build — and the caller falls back to embedding the image instead.
   */
  writeImage(
    handle: string,
    name: string,
    bytes: Uint8Array,
    locale: string,
  ): Promise<{ relPath: string } | null>;
  /**
   * False when the save dialog was closed without a file, which the caller
   * must not report as a success. The web build cannot tell and says true.
   */
  exportPdf(
    defaultName: string,
    locale: string,
    paged: boolean,
    /** Exact page size in inches — Marp slides — instead of the chosen paper. */
    pageWidthIn?: number,
    pageHeightIn?: number,
    /**
     * The sheet to print on, by id (`a4`, `letter`).
     *
     * The one thing that must not disagree with the layout: a document
     * composed for one paper and printed on another does not shift, it
     * spills, and every page takes two.
     */
    paper?: string,
    /**
     * The front-matter's author, subject and keywords, which the desktop
     * backend writes into the PDF after the engine has printed it. The web
     * build hands the page to the browser's print dialog and cannot.
     */
    meta?: PdfMeta,
    /**
     * The Document view's headings, for the desktop backend to write as the
     * PDF's bookmarks where the engine wrote none.
     */
    outline?: PdfOutline,
  ): Promise<boolean>;
  /**
   * Print what is on screen.
   *
   * `paged` says whether the view already draws its own pages — the paginated
   * Document view and a Marp deck do — so the printer must not add margins of
   * its own on top. Same signal `exportPdf` takes, for the same reason.
   */
  printDocument(locale: string, paged: boolean, paper?: string): Promise<void>;
  /** False when cancelled, as `exportPdf`. */
  writePdfBytes(
    pdfBytes: Uint8Array,
    defaultName: string,
    locale: string,
  ): Promise<boolean>;
  writeHtmlFile(html: string, defaultName: string, locale: string): Promise<boolean>;
  alert(message: string, locale: string): Promise<void>;
  exitApp(): Promise<void>;
  /**
   * Scale the whole window by `factor` (1 is natural size).
   *
   * The desktop backend asks the webview for its own zoom, which re-renders
   * the page at the new scale — crisp text at every level. The web build has
   * no webview to ask and scales the document with CSS instead. Android's
   * webview accepts the call and does nothing with it: pinch zoom belongs to
   * the system there.
   */
  setZoom(factor: number): Promise<void>;
};

export type { DocumentStat };

/** What the backend says about a file beside a Typst document (typst_files.rs). */
export type TypstFileStat =
  | { state: "found"; stat: DocumentStat }
  | { state: "missing" }
  | { state: "refused"; reason: "invalid" | "outside" | "unsupported" | "tooLarge" }
  | { state: "unavailable" };
