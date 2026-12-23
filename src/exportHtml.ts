/**
 * Standalone HTML export.
 *
 * Produces a single self-contained file: the same HTML the Document preview
 * renders (Mermaid diagrams already inlined as sanitized SVG, KaTeX already
 * expanded, images kept as they appear in the document), plus the stylesheets
 * embedded in a <style> block, so the result opens in any browser with no
 * network access and no companion files.
 */
import pagedCss from "./paged.css?inline";
import { documentLanguage } from "./documentLanguage";
import { frontMatterValue } from "./frontMatter";
import { DEFAULT_PAGE, buildPagedCss, type PageMetrics } from "./pageSetup";
import latexHighlightCss from "./latex-highlight.css?inline";
import type { TranslationFn } from "./i18n/translations";
import { renderContent } from "./previewRenderer";
// Vite emits KaTeX's stylesheet as an asset of its own; `?url` gives its
// address so the text can be fetched and embedded. Importing it as a module
// would only register it as a stylesheet of this chunk, which is why the
// earlier `?inline`/`?raw` attempts resolved to an empty string.
import katexCssUrl from "katex/dist/katex.min.css?url";

/**
 * The CSP the exported file carries, as defence in depth.
 *
 * The export is opened in a browser, outside the packaged app's own CSP, and
 * its only shield is the sanitizer chain that produced the body. Should any
 * link of that chain regress, `script-src 'none'` still refuses every inline
 * handler and every script element. Styles are inline by construction; the
 * images and fonts are the document's own (`data:` embedded, `https:` for a
 * picture the writer linked), and nothing else may load or be reached.
 */
export const EXPORT_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; base-uri 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; worker-src 'none'";

/** Escape a string for use in HTML text nodes and quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Title for the exported document: what the front-matter calls it, else its
 * first heading, else the file name.
 *
 * The front-matter comes first because it is the one place a document says its
 * own name rather than being read for one. A report whose first heading is
 * "Introduction" is not called Introduction.
 *
 * Fenced blocks are skipped, so a shell comment like `# Install dependencies`
 * inside a ```bash block does not end up as the document's title.
 */
export function documentTitle(markdown: string, fallback: string): string {
  const declared = frontMatterValue(markdown, "title");
  if (declared) return declared;

  let inFence = false;
  let fence = "";
  for (const line of markdown.split("\n")) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fence = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fence) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    const title = heading?.[1]?.trim();
    if (title) return title;
  }
  return fallback;
}

type BuildOptions = {
  title: string;
  bodyHtml: string;
  lang: string;
  dir: "ltr" | "rtl";
  /** Extra stylesheets to embed (KaTeX is only pulled in when it is used). */
  extraCss?: string[];
  /** The sheet the file describes, so it prints as the Document view did. */
  metrics?: PageMetrics;
};

/** Wrap rendered markdown in a complete, self-contained HTML document. */
export function buildStandaloneHtml({
  title,
  bodyHtml,
  lang,
  dir,
  extraCss = [],
  metrics = DEFAULT_PAGE,
}: BuildOptions): string {
  const styles = [pageFrameCss(metrics), buildPagedCss(pagedCss, metrics), latexHighlightCss, ...extraCss]
    .filter((css) => css.trim().length > 0)
    .join("\n");
  return `<!doctype html>
<html lang="${escapeHtml(lang)}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="meditor">
<title>${escapeHtml(title)}</title>
<style>
${styles}
</style>
</head>
<body>
<main class="markdown-body doc">
${bodyHtml}
</main>
</body>
</html>
`;
}

/**
 * Page frame for the exported file. paged.css styles the document itself but
 * assumes a paginated container, so the export supplies the page around it.
 */
function pageFrameCss(metrics: PageMetrics): string {
  // A hair wider than the sheet: past that the frame is pointless and the
  // page should just be the screen.
  const narrow = `${Math.round(metrics.paper.widthMm) + 10}mm`;
  return `
body {
  margin: 0;
  background: #f5f5f5;
  color: #000;
}
main.markdown-body.doc {
  box-sizing: border-box;
  max-width: ${metrics.widthCss};
  min-height: ${metrics.heightCss};
  margin: 1.5rem auto;
  padding: ${metrics.marginCss};
  background: #fff;
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.18);
}
main.markdown-body.doc img { max-width: 100%; height: auto; }
main.markdown-body.doc svg { max-width: 100%; }
main.markdown-body.doc pre { overflow-x: auto; }
main.markdown-body.doc table { max-width: 100%; }
@media print {
  body { background: #fff; }
  main.markdown-body.doc {
    max-width: none;
    min-height: 0;
    margin: 0;
    padding: 0;
    box-shadow: none;
  }
}
@media (max-width: ${narrow}) {
  main.markdown-body.doc {
    margin: 0;
    padding: 1.25cm 1rem;
    min-height: 0;
  }
}
`;
}

/**
 * KaTeX's stylesheet points at its fonts with paths that only resolve next to
 * the application (`url(fonts/KaTeX_Main-Regular.woff2)`), so an exported file
 * opened from another folder loses them: the formulas fall back to a generic
 * font and the large delimiters, integrals and radicals break.
 *
 * Each font is imported as a data URI so the stylesheet can be rewritten to
 * carry them inside.
 */
const KATEX_FONTS = import.meta.glob("/node_modules/katex/dist/fonts/*.woff2", {
  query: "?inline",
  import: "default",
  eager: true,
}) as Record<string, string>;

/**
 * Replace KaTeX's font URLs with the embedded data URIs.
 *
 * Matches on the file name, so it works both with the stylesheet as shipped
 * (`url(fonts/KaTeX_Main-Regular.woff2)`) and with the one Vite rewrites for
 * the bundle (`url(/assets/KaTeX_Main-Regular-a1b2c3.woff2)`).
 */
export function inlineKatexFonts(css: string): string {
  const byName = new Map<string, string>();
  for (const [path, dataUri] of Object.entries(KATEX_FONTS)) {
    const name = path.split("/").pop()?.replace(/\.woff2$/, "");
    if (name) byName.set(name, dataUri);
  }
  /** Embedded font whose name matches this URL, bundle hash included or not. */
  const lookup = (url: string): string | undefined => {
    const file = (url.split("/").pop() ?? "").replace(/\.woff2.*$/, "");
    const exact = byName.get(file);
    if (exact) return exact;
    // The bundler appends a hash: KaTeX_Main-Regular-BwdEyMDf.woff2
    for (const [name, dataUri] of byName) {
      if (file.startsWith(`${name}-`)) return dataUri;
    }
    return undefined;
  };

  // Rewrite whole `src:` declarations so the woff/ttf fallbacks disappear with
  // them: every current browser takes the woff2, and carrying three copies of
  // each font would triple the size of the exported file for nothing.
  return css.replace(/src:[^;}]*/g, (declaration) => {
    const sources: string[] = [];
    const urlRe = /url\(\s*["']?([^)"']+?\.woff2[^)"']*)["']?\s*\)/g;
    let match: RegExpExecArray | null;
    while ((match = urlRe.exec(declaration)) !== null) {
      const dataUri = lookup(match[1]);
      if (dataUri) sources.push(`url(${dataUri}) format("woff2")`);
    }
    // Leave it untouched when nothing matched, so an unexpected KaTeX layout
    // degrades instead of losing the rule entirely.
    return sources.length ? `src:${sources.join(",")}` : declaration;
  });
}

/**
 * Load KaTeX's stylesheet only when the rendered document contains math.
 *
 * The stylesheet is fetched from the asset Vite emits for it. Importing it as
 * a module does not work: because it lives in node_modules, Vite registers it
 * as a stylesheet of this chunk and both `?inline` and `?raw` resolve to an
 * empty string — which is why nothing was being embedded at all.
 */
export async function katexCssIfNeeded(bodyHtml: string): Promise<string[]> {
  if (!bodyHtml.includes("katex")) return [];
  try {
    const response = await fetch(katexCssUrl);
    if (!response.ok) return [];
    return [inlineKatexFonts(await response.text())];
  } catch {
    // Without it the formulas still read, just unstyled.
    return [];
  }
}

/**
 * Render `markdown` and return a self-contained HTML document.
 *
 * Rendering needs a live DOM because Mermaid and the sanitizer work on real
 * nodes, so the markdown is rendered into a detached element first.
 */
export async function exportMarkdownToHtml(
  markdown: string,
  {
    fileName,
    lang,
    rtl,
    t,
    docHandle,
    metrics = DEFAULT_PAGE,
  }: {
    fileName: string;
    /**
     * The interface language: the backend's messages are in it, and so is a
     * document that does not declare its own.
     */
    lang: string;
    rtl: boolean;
    t: TranslationFn;
    /** The open document, so images beside it travel inside the export. */
    docHandle?: string | null;
    /** The sheet, so the file prints as the Document view showed it. */
    metrics?: PageMetrics;
  },
): Promise<string> {
  const host = document.createElement("div");
  const seqRef = { current: 0 };
  // `data` rather than `blob`: a blob URL lives only in the session that made
  // it, and this file has to open on another machine with no network. An
  // image beside the document therefore goes in whole, as the Mermaid
  // diagrams and the KaTeX fonts already do.
  await renderContent(
    host,
    markdown,
    seqRef,
    () => false,
    t,
    docHandle ? { handle: docHandle, locale: lang, format: "data" } : undefined,
  );
  const bodyHtml = host.innerHTML;
  // The file is the document, so it is in the language the document says it
  // is in (`lang:`); the interface's is only the fallback, as the preview's is.
  const language = documentLanguage(frontMatterValue(markdown, "lang"));

  return buildStandaloneHtml({
    title: documentTitle(markdown, fileName),
    bodyHtml,
    lang: language?.tag ?? lang,
    dir: language?.dir ?? (rtl ? "rtl" : "ltr"),
    extraCss: await katexCssIfNeeded(bodyHtml),
    metrics,
  });
}
