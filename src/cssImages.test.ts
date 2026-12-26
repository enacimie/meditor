// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { inlineCssImages } from "./cssImages";

const h = vi.hoisted(() => ({ readImage: vi.fn() }));
vi.mock("./backend", () => ({ backend: { readImage: h.readImage } }));

const IMAGES = { handle: "doc", locale: "en", format: "data" as const };
/** What a one-byte picture becomes. */
const PNG = 'url("data:image/png;base64,AQ==")';

beforeEach(() => {
  h.readImage.mockReset();
  h.readImage.mockImplementation(async (_handle: string, path: string) => {
    if (path.includes("gone")) throw new Error("not there");
    return new Uint8Array([1]);
  });
});

const asked = () => h.readImage.mock.calls.map((call) => call[1]);

function elements(...styles: string[]): HTMLElement {
  const root = document.createElement("div");
  for (const style of styles) {
    const child = document.createElement("figure");
    child.setAttribute("style", style);
    root.appendChild(child);
  }
  return root;
}

const styleOf = (root: Element) => root.firstElementChild!.getAttribute("style");

describe("inlineCssImages", () => {
  it.each([
    ["url(a.png)", "a.png"],
    ['url("a.png")', "a.png"],
    ["url( 'a.png' )", "a.png"],
    ["URL(a.png)", "a.png"],
    ["url(mi%20foto.png)", "mi foto.png"],
    ['url("a \\"b\\".png")', 'a "b".png'],
    ["url(\"a (1).png\")", "a (1).png"],
  ])("embeds %s, in a sheet and in an attribute", async (written, path) => {
    const root = elements(`background-image:${written};color:red`);
    const css = await inlineCssImages(root, `section{background:${written} no-repeat}`, IMAGES);
    expect(css).toBe(`section{background:${PNG} no-repeat}`);
    expect(styleOf(root)).toBe(`background-image:${PNG};color:red`);
    expect(asked()).toEqual([path]);
  });

  it.each([
    "url(https://example.invalid/a.png)",
    "url(//example.invalid/a.png)",
    "url(data:image/png;base64,AQ==)",
    "url(#arrow)",
    "url(/abs/a.png)",
    'content:"url(a.png)"',
    "content:'url(a.png)'",
    "/* url(a.png) */",
    "url(gone.png)",
  ])("leaves %s as written", async (text) => {
    const root = elements(text);
    expect(await inlineCssImages(root, `p{${text}}`, IMAGES)).toBe(`p{${text}}`);
    expect(styleOf(root)).toBe(text);
  });

  it("does not let an apostrophe in a comment hide what follows", async () => {
    const css = "/* don't */ p{background:url(a.png)}";
    expect(await inlineCssImages(elements(), css, IMAGES)).toBe(`/* don't */ p{background:${PNG}}`);
  });

  it("reads a file once, however many places show it", async () => {
    const root = elements("background:url(a.png)", "background:url(a.png)");
    await inlineCssImages(root, "p{background:url(a.png)}", IMAGES);
    expect(asked()).toEqual(["a.png"]);
    expect(root.lastElementChild!.getAttribute("style")).toBe(`background:${PNG}`);
  });

  it("skips the copies of a directive that nothing reads", async () => {
    const mirrored = "--style:p { color: red; background: url(b.png); }\n;--background-image:url('c.png');";
    const root = elements(`${mirrored}background-image:url('c.png');`);
    await inlineCssImages(root, "", IMAGES);
    expect(styleOf(root)).toBe(`${mirrored}background-image:${PNG};`);
    expect(asked()).toEqual(["c.png"]);
  });

  it("embeds a custom property that a var() reads", async () => {
    const root = elements("--logo:url(a.png);color:red");
    const css = "p{background:var( --logo, none)}";
    expect(await inlineCssImages(root, css, IMAGES)).toBe(css);
    expect(styleOf(root)).toBe(`--logo:${PNG};color:red`);
  });

  it("reads nothing for a deck with no folder", async () => {
    const root = elements("background:url(a.png)");
    expect(await inlineCssImages(root, "p{background:url(a.png)}", undefined)).toBe(
      "p{background:url(a.png)}",
    );
    expect(h.readImage).not.toHaveBeenCalled();
  });
});
