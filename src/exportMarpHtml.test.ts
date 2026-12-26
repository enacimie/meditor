// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { exportMarpToHtml } from "./exportMarpHtml";

const h = vi.hoisted(() => ({ readImage: vi.fn() }));
vi.mock("./backend", () => ({ backend: { readImage: h.readImage } }));

const DECK = "---\nmarp: true\n---\n\n# One\n\n---\n\n# Two\n";

describe("exportMarpToHtml", () => {
  it("wraps the deck in a self-contained page with the export CSP", async () => {
    const html = await exportMarpToHtml(DECK, {
      fileName: "deck.md",
      lang: "en",
      rtl: false,
      t: (key: string) => key,
    });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<title>One</title>");
    expect(html).not.toMatch(/<script\b/);
    expect(html).not.toMatch(/<link\b/);
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(html).toContain("script-src 'none'");
    expect(html).toContain("style-src 'unsafe-inline'");
  });

  const PICTURES = [
    "---",
    "marp: true",
    "---",
    "",
    "![beside](beside.png) ![lost](gone.png)",
    "",
    "---",
    "",
    "![bg](back.png)",
    "",
  ].join("\n");
  const options = { fileName: "deck.md", lang: "en", rtl: false, t: (key: string) => key };

  it("carries the pictures beside the deck, and keeps the path of one it cannot read", async () => {
    h.readImage.mockImplementation(async (_handle: string, path: string) => {
      if (path === "gone.png") throw new Error("not there");
      return new Uint8Array([1]);
    });
    const html = await exportMarpToHtml(PICTURES, { ...options, docHandle: "doc-handle" });
    const file = new DOMParser().parseFromString(html, "text/html");
    const src = (alt: string) => file.querySelector(`img[alt="${alt}"]`)!.getAttribute("src");
    expect(src("beside")).toBe("data:image/png;base64,AQ==");
    expect(src("lost")).toBe("gone.png");
    expect(file.querySelector("figure")!.getAttribute("style")).toContain(
      'url("data:image/png;base64,AQ==")',
    );
    expect(h.readImage).toHaveBeenCalledWith("doc-handle", "back.png", "en");
  });
});
