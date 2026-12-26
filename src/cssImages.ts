/**
 * Pictures a stylesheet names with `url()`, for a file that has to carry them.
 *
 * A Marp deck puts its backgrounds there rather than in an `<img>`: `![bg]`
 * and `backgroundImage` become a `style` attribute, and a `style:` directive or
 * `<style>` block a rule of its own. `resolveRelativeImages` sees none of them.
 */
import { isDocumentRelative, resolveDocumentImage, type ImageSource } from "./documentImages";

/**
 * A `url()`, quoted either way or bare; or a comment or a string, matched only
 * so that it is consumed whole and a `url(` written inside one is left alone.
 */
const URL_OR_QUOTED =
  /url\(\s*(?:"((?:\\[\s\S]|[^"\\\n])*)"|'((?:\\[\s\S]|[^'\\\n])*)'|((?:\\[\s\S]|[^\\\s"'()])*))\s*\)|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/gi;

/** The same, with the brackets and the semicolon that say where a declaration ends. */
const DECLARATION_PARTS = new RegExp(`${URL_OR_QUOTED.source}|[;(){}]`, "gi");

/** A `style` attribute's declarations; a custom property may hold `;` of its own. */
function declarations(style: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (const { 0: part, index } of style.matchAll(DECLARATION_PARTS)) {
    if (part === "(" || part === "{") depth++;
    else if (part === ")" || part === "}") depth--;
    else if (part === ";" && depth === 0) {
      out.push(style.slice(from, index + 1));
      from = index + 1;
    }
  }
  out.push(style.slice(from));
  return out;
}

/** `css` with every document-relative `url()` that `load` can read replaced. */
async function embed(css: string, load: (src: string) => Promise<string | null>): Promise<string> {
  const found = [...css.matchAll(URL_OR_QUOTED)];
  const urls = await Promise.all(
    found.map((match) => {
      const written = match[1] ?? match[2] ?? match[3];
      // A comment or a string has none of the three.
      return written === undefined ? null : load(written.replace(/\\(.)/g, "$1"));
    }),
  );
  let out = "";
  let from = 0;
  found.forEach((match, i) => {
    if (!urls[i]) return;
    out += `${css.slice(from, match.index)}url("${urls[i]}")`;
    from = match.index + match[0].length;
  });
  return out + css.slice(from);
}

/**
 * Embed the pictures that `css` and the `style` attributes under `root` name by
 * a relative path. Rewrites those attributes in place and returns the
 * stylesheet. What cannot be read keeps the path it had.
 */
export async function inlineCssImages(
  root: Element,
  css: string,
  images: ImageSource | undefined,
): Promise<string> {
  if (!images?.handle) return css;
  const { handle, locale } = images;
  // Once per file, however many slides show it.
  const reads = new Map<string, Promise<string | null>>();
  const load = (src: string) => {
    if (!isDocumentRelative(src)) return Promise.resolve(null);
    let read = reads.get(src);
    if (!read) reads.set(src, (read = resolveDocumentImage(handle, src, locale, "data")));
    return read;
  };

  const styled = [...root.querySelectorAll('[style*="url(" i]')];
  const sheets = [css, ...styled.map((element) => element.getAttribute("style"))].join("\n");
  /*
   * Marp copies each directive into a custom property of the slide, beside
   * the declaration that paints it. A picture inside one that nothing reads
   * through `var()` would only make the file twice as heavy.
   */
  const unread = (declaration: string) => {
    const name = /^\s*(--[\w-]+)\s*:/.exec(declaration)?.[1];
    return !!name && !new RegExp(`var\\(\\s*${name}\\s*[,)]`).test(sheets);
  };

  await Promise.all(
    styled.map(async (element) => {
      const parts = await Promise.all(
        declarations(element.getAttribute("style") ?? "").map((declaration) =>
          unread(declaration) ? declaration : embed(declaration, load),
        ),
      );
      element.setAttribute("style", parts.join(""));
    }),
  );
  return embed(css, load);
}
