// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { exportMarpToHtml } from "./exportMarpHtml";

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
});
