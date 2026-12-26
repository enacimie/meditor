import { scopeCss } from "./scopeCss";

const ALLOWED_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "style",
  // Typst's links: removing the element took its label with it. The href is
  // checked like every reference (a fragment or nothing), and `target` is
  // not an allowed attribute, so the link cannot open anything by itself.
  "a",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "use",
  "symbol",
  "marker",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "filter",
  "fegaussianblur",
  "feoffset",
  "femerge",
  "femergenode",
  "fecolormatrix",
  "feblend",
  "image",
]);

const ALLOWED_ATTRIBUTES = new Set([
  "id",
  "class",
  "x",
  "y",
  "x1",
  "x2",
  "y1",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "width",
  "height",
  "viewbox",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "opacity",
  "transform",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  "preserveaspectratio",
  "marker-end",
  "marker-start",
  "markerwidth",
  "markerheight",
  "refx",
  "refy",
  "orient",
  "offset",
  "stop-color",
  "stop-opacity",
  "clip-path",
  "clip-rule",
  "mask",
  "filter",
  "flood-color",
  "flood-opacity",
  "result",
  "in",
  "in2",
  "mode",
  "values",
  "type",
  "color-interpolation-filters",
  "style",
  "xmlns",
  "xmlns:xlink",
  "href",
  "xlink:href",
]);

const BLOCKED_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "audio",
  "video",
]);

const REFERENCE_ATTRIBUTES = new Set([
  "href",
  "xlink:href",
  "marker-end",
  "marker-start",
  "clip-path",
  "mask",
  "filter",
]);

/**
 * What a shape is painted with: a colour, or a paint server, `url(#gradient)`,
 * with a colour after it to fall back on. Held to the rule a stylesheet is
 * (`isSafeStylesheetCss`): its `url()` may name this document's own
 * definitions and nothing else. Chromium loads a paint server from another
 * document, and that is a request the page never meant to make.
 */
const PAINT_ATTRIBUTES = new Set(["fill", "stroke"]);

/*
 * What may never appear in CSS, in an attribute or in a stylesheet.
 *
 * `<` is on the list because the sanitised SVG goes back into the page through
 * `innerHTML`: a stylesheet reading `</style><script>...` is text to the
 * parser that checks it and markup to the parser that inserts it, which is the
 * one way CSS here can become script. `>` on its own opens nothing, and it is
 * the CSS child combinator, so it is not on the list -- blocking it threw away
 * whole stylesheets over an ordinary selector.
 *
 * `image-set()` is on it because it fetches a bare string, `image-set("x.png"
 * 1x)`, or one a `var()` hands it, and neither is a `url()` the checks below
 * would see. No diagram or Typst page is drawn with it.
 */
const CSS_DANGEROUS_RE =
  /(?:@import|expression\s*\(|javascript\s*:|-moz-binding|behavior\s*:|image-set\s*\(|<)/i;

/** Any `url()` at all, for the places where none is allowed. */
const CSS_ANY_URL_RE = /url\s*\(/i;

/**
 * Every `url()` in a stylesheet, with whatever it points at.
 *
 * The quote is captured so that the same one has to close it, and the target
 * is read without it: `url(#a)`, `url('#a')` and `url("#a")` are one thing
 * written three ways, and a check that understood only the bare form would
 * wave the other two through unread.
 */
const CSS_URL_RE = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
const SAME_DOCUMENT_REFERENCE_RE = /^#[A-Za-z0-9_:.-]+$/;
const BLOCKED_ELEMENT_RE = /script|foreignobject|iframe|object|embed|link|audio|video/i;
const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i;

/**
 * An SVG, as what an `<image>` shows: how Typst writes a figure the document
 * embeds as SVG. Loaded as an image, an SVG runs no script and fetches
 * nothing, so that is where it may go, and only there: the same URL in a
 * `<use>` would bring its content into this document instead.
 */
const SVG_DATA_URI_RE = /^data:image\/svg\+xml;base64,[a-z0-9+/=]+$/i;
const HREF_ATTRIBUTES = new Set(["href", "xlink:href"]);

function isSafeReference(value: string, tag: string, name: string): boolean {
  const normalized = value.trim();
  // A link is followed when clicked, so it may only lead within the page.
  if (tag === "a" && HREF_ATTRIBUTES.has(name)) return normalized.startsWith("#");
  return (
    normalized.startsWith("#") ||
    /^url\(\s*#[^)\s]+\s*\)$/i.test(normalized) ||
    RASTER_DATA_URI_RE.test(normalized) ||
    (tag === "image" && HREF_ATTRIBUTES.has(name) && SVG_DATA_URI_RE.test(normalized))
  );
}

/**
 * CSS for a `style` attribute, where nothing may reach outside the element.
 *
 * No `url()` of any kind: an attribute on one shape has no business pointing
 * anywhere, and the attributes that legitimately do are checked on their own:
 * `marker-end` and the rest by `isSafeReference`, `fill` and `stroke` by the
 * stylesheet's rule (`PAINT_ATTRIBUTES`).
 */
/**
 * CSS escapes, decoded for the checks only.
 *
 * `@\69mport` is `@import` and `\75rl(` is `url(` to the browser's CSS parser,
 * but neither matches a literal pattern — a stylesheet written in escapes
 * walked straight past the allowlist. The checks therefore read the decoded
 * text; what is stored stays the original, because decoding an escape inside
 * a string (`"\22"`) would change where the string ends.
 */
function decodeCssEscapes(text: string): string {
  // CSS reads CR, CR LF and FF as one newline before anything else, so the
  // pair is the single space that may end a hex escape.
  const lines = text.replace(/\r\n?|\f/g, "\n");
  return lines.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n]?|([^\n]))/g, (_, hex, ch) =>
    hex ? codePoint(parseInt(hex, 16)) : ch,
  );
}

/** As CSS has it: an escape that names no character is U+FFFD. */
function codePoint(code: number): string {
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
    ? "\uFFFD"
    : String.fromCodePoint(code);
}

function isSafeCss(value: string): boolean {
  const css = decodeCssEscapes(value);
  return !CSS_DANGEROUS_RE.test(css) && !CSS_ANY_URL_RE.test(css);
}

/**
 * CSS for a `<style>` element.
 *
 * The same rules, with one opening: a stylesheet may point at this document's
 * own definitions, because `marker-end: url(#arrowhead)` is how an SVG draws
 * an arrow and every diagram with one is written that way. Each `url()` is
 * read on its own and has to be a bare `#id`; a path, a scheme, a
 * protocol-relative host or a data URI fails, so a stylesheet still cannot
 * make the page fetch anything.
 *
 * A `url()` this pattern cannot parse at all — an unbalanced quote, say —
 * matches nothing and would slip through the loop, so anything containing
 * `url(` must also match the strict form exactly as many times as it appears.
 */
function isSafeStylesheetCss(raw: string): boolean {
  const text = decodeCssEscapes(raw);
  if (CSS_DANGEROUS_RE.test(text)) return false;
  if (!CSS_ANY_URL_RE.test(text)) return true;

  const parsed = [...text.matchAll(CSS_URL_RE)];
  const written = text.match(new RegExp(CSS_ANY_URL_RE.source, "gi")) ?? [];
  if (parsed.length !== written.length) return false;

  return parsed.every((match) => SAME_DOCUMENT_REFERENCE_RE.test(match[2].trim()));
}

function sanitizeElement(element: Element, options: SanitizeSvgOptions): void {
  const tag = element.tagName.toLowerCase();
  if (BLOCKED_ELEMENTS.has(tag) || !ALLOWED_ELEMENTS.has(tag)) {
    element.remove();
    return;
  }

  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase();
    const value = attribute.value;
    const unsafeReference = REFERENCE_ATTRIBUTES.has(name) && !isSafeReference(value, tag, name);
    if (
      name.startsWith("on") ||
      !ALLOWED_ATTRIBUTES.has(name) ||
      unsafeReference ||
      (PAINT_ATTRIBUTES.has(name) && !isSafeStylesheetCss(value)) ||
      (name === "style" && !isSafeCss(value))
    ) {
      element.removeAttribute(attribute.name);
    }
  }

  if (tag === "style") {
    /*
     * What is checked is what is kept: `textContent` does not read a comment
     * or a processing instruction, so the element is left with one text node
     * holding what was read, and nothing that was not.
     */
    const css = element.textContent ?? "";
    if (!css.trim() || !isSafeStylesheetCss(css)) element.remove();
    else element.textContent = options.scopeStylesTo ? scopeCss(css, options.scopeStylesTo) : css;
    return;
  }

  if (tag === "title" || tag === "desc") {
    /*
     * The HTML parser goes back to reading HTML inside these two, where a
     * `<style/>` never closes and takes what follows as its stylesheet. They
     * hold words, so words are what they keep.
     */
    const words = element.textContent ?? "";
    element.textContent = words;
    return;
  }

  /*
   * childNodes, not children: comments and processing instructions are not
   * Elements, and `outerHTML` serializes them verbatim. The HTML parser that
   * receives the result turns a processing instruction into a bogus comment
   * ending at its first `>`, and what follows — `<img onerror=…>` — is a
   * foreign-content breakout tag: markup in the HTML namespace, alive.
   * CDATA is kept as ordinary text, which serializes escaped; everything
   * else that is neither element nor text goes.
   */
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 1) {
      sanitizeElement(child as Element, options);
    } else if (child.nodeType === 4) {
      element.replaceChild(element.ownerDocument.createTextNode(child.nodeValue ?? ""), child);
    } else if (child.nodeType !== 3) {
      child.remove();
    }
  }
}

/**
 * A start tag, its quoted values taken whole, so that a `>` inside one does not
 * end it; or a comment, CDATA section or processing instruction, matched only
 * to be passed over: a lone quote in one would otherwise run on into the tags
 * after it.
 */
const TAG_OR_SECTION_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<[A-Za-z_:](?:[^>"']|"[^"]*"|'[^']*')*>/g;
const ATTRIBUTE_RE = /\s+([^\s=/>"']+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g;

/**
 * The markup without its event handler attributes. One attribute at a time, so
 * that `on…=` written inside another's value stays the text it is.
 */
function stripHandlers(svg: string): string {
  return svg.replace(TAG_OR_SECTION_RE, (tag) =>
    tag.startsWith("<!") || tag.startsWith("<?")
      ? tag
      : tag.replace(ATTRIBUTE_RE, (written, name: string) => (/^on[a-z]+$/i.test(name) ? "" : written)),
  );
}

export type SanitizeSvgOptions = {
  /**
   * A selector to confine the SVG's stylesheets to.
   *
   * A `<style>` in an SVG that sits in an HTML page is a stylesheet of the
   * page, and its rules reach everything on it. With this, each of its
   * selectors is put under this one (scopeCss.ts), once the stylesheet has
   * been found safe.
   */
  scopeStylesTo?: string;
};

/**
 * Return safe SVG markup, or an empty string when parsing fails.
 *
 * Typst emits a helper `<script>` in complex documents. Its JavaScript can
 * contain XML-invalid text such as `&&`, so remove blocked elements before
 * strict XML parsing; otherwise a safe document would be rejected before the
 * sanitizer had a chance to remove the executable content.
 */
export function sanitizeSvg(svg: string, options: SanitizeSvgOptions = {}): string {
  if (!svg || typeof DOMParser === "undefined") return "";
  const blocked = BLOCKED_ELEMENT_RE.source;
  /*
   * Event handler attributes go before the parse, not after: Chrome compiles
   * an inline handler as the parser sets it, even in a detached DOMParser
   * document, and a page under a CSP without 'unsafe-inline' reports a
   * violation for that compilation — the attribute never survives to the
   * allowlist below, but the report already failed the page. Typst's renderer
   * writes `onclick="; return false"` on every link it emits, so this is the
   * common case, not an attack. Only attributes: text between tags is content,
   * and a word like "only=1" in a paragraph must survive.
   */
  const withoutBlockedElements = stripHandlers(svg)
    .replace(
      new RegExp(`<\\s*(${blocked})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, "gi"),
      "",
    )
    .replace(new RegExp(`<\\s*(?:${blocked})\\b[^>]*\\/\\s*>`, "gi"), "");
  const document = new DOMParser().parseFromString(
    withoutBlockedElements,
    "image/svg+xml",
  );
  if (document.querySelector("parsererror")) return "";
  const root = document.documentElement;
  sanitizeElement(root, options);
  return root.tagName.toLowerCase() === "svg" ? root.outerHTML : "";
}
