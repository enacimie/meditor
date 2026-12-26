// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { sanitizeSvg } from "./sanitizeSvg";

describe("sanitizeSvg", () => {
  it("preserves safe SVG content", () => {
    const output = sanitizeSvg('<svg viewBox="0 0 10 10"><path d="M0 0" /></svg>');
    expect(output).toContain("<svg");
    expect(output).toContain("<path");
    expect(output).toContain('viewBox="0 0 10 10"');
  });

  it("removes executable content and external references", () => {
    const output = sanitizeSvg(
      '<svg onclick="alert(1)"><script>alert(1)</script><foreignObject>x</foreignObject><use href="javascript:alert(1)" /></svg>',
    );
    expect(output).not.toContain("script");
    expect(output).not.toContain("foreignObject");
    expect(output).not.toContain("onclick");
    expect(output).not.toContain("javascript:");
  });

  /*
   * The other half of the mermaid label bug lives here. A blocked element
   * goes with its contents, so a diagram label written as HTML inside a
   * foreignObject — which is Mermaid's default — is deleted along with the
   * word it spells, while the same word as an SVG `<text>` walks untouched
   * through the same door. This records which side of that line Mermaid has
   * to be asked to stand on.
   */
  it("keeps a label drawn as text and loses one drawn as HTML", () => {
    const svg =
      '<svg><g class="node">' +
      '<text class="nodeLabel"><tspan>Start</tspan></text>' +
      '<foreignObject><div><span class="nodeLabel">Finish</span></div></foreignObject>' +
      "</g></svg>";
    const output = sanitizeSvg(svg);
    expect(output).toContain("<text");
    expect(output).toContain("Start");
    expect(output).not.toContain("foreignObject");
    expect(output).not.toContain("Finish");
  });

  it("strips Typst's link handlers before the parse, and keeps lookalike text", () => {
    // Typst writes onclick="; return false" on every link; under the release
    // CSP the parse itself would report the handler before any strip ran.
    const output = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
        '<a xlink:href="#" onclick="; return false"><text>link</text></a>' +
        "<text> only=1 and onload=2 stay as words</text></svg>",
    );
    expect(output).not.toContain("onclick");
    expect(output).toContain("only=1 and onload=2 stay as words");
    expect(output).toContain("<text>link</text>");
  });

  /*
   * The strip reads tags, so it has to read them as XML does: a `>` inside a
   * quoted value does not end one, and `on…=` inside a value is text.
   */
  describe("the handler strip", () => {
    const wrap = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

    /** What the parser is handed: the allowlist would hide a missed handler. */
    const parsedFrom = (markup: string): string => {
      const spy = vi.spyOn(DOMParser.prototype, "parseFromString");
      try {
        sanitizeSvg(markup);
        return String(spy.mock.calls[0][0]);
      } finally {
        spy.mockRestore();
      }
    };

    it.each([
      '<a onclick="; return false"><text>x</text></a>',
      "<a onclick='a()' onload = \"b()\"><text>x</text></a>",
      '<a data-x="a>b" onclick="a()"><text>x</text></a>',
      '<a data-x=\'">\' ONCLICK="a()"><text>x</text></a>',
      '<a\n  onclick="if (a > b) c()"\n  id="k"><text>x</text></a>',
      '<a onclick="a()"/>',
      `<!-- <a t=' --><a onclick="a()"><text>it's</text></a>`,
      `<![CDATA[ <a t=' ]]><a onclick="a()"><text>it's</text></a>`,
      `<?x <a t=' ?><a onclick="a()"><text>it's</text></a>`,
    ])("takes the handlers out before the parse: %s", (inner) => {
      expect(parsedFrom(wrap(inner))).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    });

    it.each([
      ['<text id="turn once=1 later">x</text>', 'id="turn once=1 later"'],
      ['<text class=\'say "on a=\'>x</text>', 'class="say &quot;on a="'],
      ['<text font-family="a > b on x=\'y\'">x</text>', "a &gt; b on x='y'"],
      ["<text><![CDATA[<b onx=1>]]></text>", "&lt;b onx=1&gt;"],
    ])("leaves a value or a text that only looks like one: %s", (inner, kept) => {
      expect(sanitizeSvg(wrap(inner))).toContain(kept);
    });
  });

  it("removes malformed executable helpers before strict XML parsing", () => {
    const output = sanitizeSvg(
      '<svg><script>const ready = left && right;</script><path d="M0 0" /></svg>',
    );
    expect(output).toContain("<path");
    expect(output).not.toContain("script");
    expect(output).not.toContain("&&");
  });

  it("allows internal SVG references and safe styles", () => {
    const output = sanitizeSvg(
      '<svg><style>.node { fill: #fff; }</style><defs><marker id="arrow" /></defs><path marker-end="url(#arrow)" style="stroke: #000" /></svg>',
    );
    expect(output).toContain("<style>");
    expect(output).toContain('marker-end="url(#arrow)"');
    expect(output).toContain('style="stroke: #000"');
  });

  it("removes unsafe CSS and SVG data URLs", () => {
    const output = sanitizeSvg(
      '<svg><style>@import url("https://evil.test/x.css");</style><path style="fill: url(https://evil.test/x)" /><use href="data:image/svg+xml;base64,abc" /></svg>',
    );
    expect(output).not.toContain("@import");
    expect(output).not.toContain("https://evil.test");
    expect(output).not.toContain("data:image/svg+xml");
  });

  /*
   * Typst writes a figure the document embeds as SVG as an `<image>` whose
   * source is that SVG, base64-encoded. Shown as an image it can run nothing
   * and fetch nothing; anywhere else the same URL could bring content in.
   */
  describe("an SVG as an image's source", () => {
    const SVG = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
    const wrap = (inner: string) =>
      sanitizeSvg(
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${inner}</svg>`,
      );

    it("is kept, in the shape Typst writes it and in plain href", () => {
      expect(wrap(`<image class="typst-image" width="113" height="56" xlink:href="${SVG}" />`)).toContain(
        `xlink:href="${SVG}"`,
      );
      expect(wrap(`<image width="10" height="10" href="${SVG}" />`)).toContain(`href="${SVG}"`);
    });

    it("is refused anywhere but an image's source", () => {
      expect(wrap(`<use href="${SVG}" />`)).not.toContain("data:image/svg+xml");
      expect(wrap(`<use xlink:href="${SVG}" />`)).not.toContain("data:image/svg+xml");
      expect(wrap(`<image mask="${SVG}" href="#m" />`)).not.toContain("data:image/svg+xml");
    });

    it("is refused unless it is base64, and an HTML document is refused as an image too", () => {
      expect(wrap('<image href="data:image/svg+xml,&lt;svg/&gt;" />')).not.toContain("data:image/svg+xml");
      expect(wrap('<image href="data:text/html;base64,PGgxPng8L2gxPg==" />')).not.toContain("data:text/html");
    });
  });
  /*
   * A stylesheet is what carries a diagram's colours, and it used to be
   * thrown away over two things that are ordinary CSS: the child combinator
   * and a reference to the document's own definitions. Losing it does not
   * look like an error — the shapes are still there, drawn in nothing.
   */
  describe("a stylesheet confined to one element", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>svg { fill: none; } .tsel span, .tsel { left: 0; }</style><rect /></svg>';

    it("has its selectors put under the element named", () => {
      const output = sanitizeSvg(svg, { scopeStylesTo: ".typst-svg-wrapper" });
      expect(output).toContain(".typst-svg-wrapper svg { fill: none; }");
      expect(output).toContain(".typst-svg-wrapper .tsel span, .typst-svg-wrapper .tsel { left: 0; }");
    });

    it("is left as it is when no element is named, as Mermaid's are", () => {
      expect(sanitizeSvg(svg)).toContain("<style>svg { fill: none; } .tsel span, .tsel { left: 0; }</style>");
    });

    it("is still removed when it is unsafe, rather than kept in its box", () => {
      const unsafe =
        '<svg xmlns="http://www.w3.org/2000/svg"><style>svg { background: url(https://example.com/x.png); }</style></svg>';
      expect(sanitizeSvg(unsafe, { scopeStylesTo: ".typst-svg-wrapper" })).not.toContain("<style");
    });
  });

  describe("stylesheet CSS", () => {
    const withStyle = (css: string) =>
      sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><style>${css}</style><rect /></svg>`);

    it("keeps a child combinator", () => {
      expect(withStyle(".node > rect { fill: #ccc; }")).toContain("fill: #ccc");
    });

    it("keeps a reference to this document's own marker", () => {
      expect(withStyle(".edge { marker-end: url(#arrowhead); }")).toContain("url(#arrowhead)");
    });

    it("keeps that reference however it is quoted", () => {
      expect(withStyle(`.a { fill: url('#g'); }`)).toContain("url('#g')");
      expect(withStyle('.a { fill: url("#g"); }')).toContain("#g");
    });

    it("still refuses a stylesheet that fetches from elsewhere", () => {
      for (const css of [
        ".a { background: url(https://evil.test/x); }",
        ".a { background: url(//evil.test/x); }",
        ".a { background: url(/local/x.png); }",
        ".a { background: url(x.png); }",
        `.a { background: url("https://evil.test/x"); }`,
        ".a { background: url( data:image/svg+xml;base64,abc ); }",
        "@import url(#anything);",
      ]) {
        expect(withStyle(css), css).not.toContain("background");
      }
    });

    it("refuses a url it cannot read rather than ignoring it", () => {
      // An unbalanced quote matches nothing, and a loop over matches would
      // have found none to object to and waved the whole sheet through.
      expect(withStyle(`.a { background: url('#g); }`)).not.toContain("background");
    });

    it("still refuses a stylesheet carrying markup of its own", () => {
      /*
       * The one way CSS here becomes script. A raw `</style>` cannot get this
       * far — it ends the element while the document is being parsed, and the
       * script beside it is removed as a blocked element — but an entity and
       * a CDATA section both arrive as real `<` characters in the text, and
       * the sheet is put back into the page with `innerHTML`, where text
       * becomes markup again.
       */
      const entity = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><style>.a { content: "&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;"; }</style><rect /></svg>',
      );
      expect(entity).not.toContain("alert(1)");
      expect(entity).not.toContain("<style>");

      const cdata = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[.a { content: "</style><script>alert(1)</script>"; }]]></style><rect /></svg>',
      );
      expect(cdata).not.toContain("alert(1)");
      expect(cdata).not.toContain("<style>");
    });

    it("still refuses the old suspects", () => {
      expect(withStyle("@import 'x.css';")).not.toContain("@import");
      expect(withStyle(".a { width: expression(alert(1)); }")).not.toContain("expression");
      expect(withStyle(".a { background: javascript:alert(1); }")).not.toContain("javascript");
      expect(withStyle(".a { -moz-binding: something; }")).not.toContain("moz-binding");
      expect(withStyle(".a { behavior: url(#x); }")).not.toContain("behavior");
    });
  });

  /*
   * The sanitised SVG goes back into the page through `innerHTML`, and the
   * HTML parser does not read everything the XML parser wrote the same way.
   * A processing instruction becomes a bogus comment ending at its first
   * `>`, and what follows is a foreign-content breakout tag — an `<img>` in
   * the HTML namespace, with its `onerror` alive. Comments have their own
   * abruptly-closed forms (`<!--!>`), and CDATA serializes with its brackets
   * intact. None of them is an Element, so a walk over `children` never saw
   * any of them.
   */
  describe("nodes that are not elements", () => {
    const reparse = (svg: string): HTMLElement => {
      const div = document.createElement("div");
      div.innerHTML = sanitizeSvg(svg);
      return div;
    };

    it("a processing instruction cannot smuggle a breakout tag into the HTML namespace", () => {
      const div = reparse(
        '<svg xmlns="http://www.w3.org/2000/svg"><?x > <img src=x onerror=alert(1)> ?><text>hi</text></svg>',
      );
      expect(div.querySelector("img")).toBeNull();
      expect(div.querySelector("text")?.textContent).toBe("hi");
    });

    it("an xml-stylesheet instruction is gone too", () => {
      const output = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><?xml-stylesheet href="https://evil.test/x.css"?><rect /></svg>',
      );
      expect(output).not.toContain("xml-stylesheet");
      expect(output).not.toContain("evil.test");
      expect(output).toContain("<rect");
    });

    it("a comment cannot end early and leave markup behind", () => {
      // `<!-->` is a whole comment to the HTML parser and the opening of one
      // to the XML parser.
      const div = reparse(
        '<svg xmlns="http://www.w3.org/2000/svg"><!--><img src=x onerror=alert(1)>--><rect /></svg>',
      );
      expect(div.querySelector("img")).toBeNull();
      expect(div.querySelector("rect")).toBeTruthy();
    });

    it("CDATA survives as escaped text, not as brackets the HTML parser re-reads", () => {
      const div = reparse(
        '<svg xmlns="http://www.w3.org/2000/svg"><text><![CDATA[a < b & c]]></text></svg>',
      );
      expect(div.querySelector("text")?.textContent).toBe("a < b & c");
      expect(div.innerHTML).not.toContain("CDATA");
    });
  });

  /*
   * CSS hex escapes are lexical, not semantic: `@\69mport` is `@import` and
   * `\75rl(` is `url(` to the browser, but neither matches a literal pattern.
   * The checks read the decoded text; what is stored stays the original,
   * because decoding an escape inside a string would move its closing quote.
   */
  describe("CSS written in escapes", () => {
    const withStyle = (css: string) =>
      sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><style>${css}</style><rect /></svg>`);

    it("an escaped @import is refused", () => {
      expect(withStyle('@\\69mport "https://evil.test/x.css";')).not.toContain("<style");
      expect(withStyle('@\\69 mport "https://evil.test/x.css";')).not.toContain("<style");
    });

    it("an escaped url() that fetches is refused", () => {
      expect(withStyle("text { fill:\\75rl(https://evil.test/t); }")).not.toContain("<style");
    });

    it("escaped expression and javascript are refused", () => {
      expect(withStyle(".a { width:\\65xpression(alert(1)); }")).not.toContain("<style");
      // The space ends the hex escape: 'a' is a hex digit, so `\6aa` would
      // greedily read as one code point, exactly as the browser reads it.
      expect(withStyle(".a { background:\\6a avascript:alert(1); }")).not.toContain("<style");
    });

    it("reads the hex escape greedily, as the browser does", () => {
      // `\6aa` is one code point (both digits are hex), not 'j' followed by
      // 'a' — the value is not javascript: and the sheet is harmless.
      expect(withStyle(".a { background:\\6aavascript:alert(1); }")).toContain("<style");
    });

    it("an escaped same-document reference is still kept", () => {
      expect(withStyle(".a { fill:url(\\23 g); }")).toContain("<style");
    });

    it("an ordinary escape in a string is still kept", () => {
      expect(withStyle('.a::before { content:"\\2014"; }')).toContain("<style");
    });

    it("the style attribute and the paint attributes read escapes too", () => {
      const output = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:\\75rl(https://evil.test/t)" fill="\\75rl(https://evil.test/t)" /></svg>',
      );
      expect(output).not.toContain("style=");
      expect(output).not.toContain("fill=");
    });
  });

  describe("style attributes", () => {
    it("still refuses any url() at all", () => {
      // A reference that belongs on one shape goes in `marker-end` and the
      // like, where isSafeReference checks it.
      const output = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><path style="fill: url(#g)" /></svg>',
      );
      expect(output).not.toContain("style=");
    });

    it("keeps an ordinary declaration", () => {
      const output = sanitizeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><path style="stroke: #000" /></svg>',
      );
      expect(output).toContain('style="stroke: #000"');
    });
  });

  /*
   * `fill` and `stroke` take a paint server as well as a colour, and a paint
   * server can live in another document, which some engines then fetch.
   * These went through unread, although the comment above isSafeCss said
   * they were checked.
   */
  describe("fill and stroke", () => {
    const withPath = (attributes: string) =>
      sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" ${attributes} /></svg>`);

    it("keep a colour, and a paint server of this document, with or without a fallback", () => {
      for (const attributes of [
        'fill="red"',
        'fill="#1f2328"',
        'stroke="currentColor"',
        'fill="url(#gradient)"',
        'fill="url(#gradient) red"',
        `stroke="url('#pattern')"`,
      ]) {
        expect(withPath(attributes), attributes).toContain(attributes);
      }
    });

    it("lose a paint server anywhere else", () => {
      for (const attributes of [
        'fill="url(https://evil.test/x.svg#p)"',
        'stroke="url(//evil.test/y.svg#q)"',
        'fill="url(paint.svg#p)"',
        `fill="url('https://evil.test/x.svg#p') red"`,
        'stroke="url(data:image/svg+xml;base64,abc)"',
        `fill="url('#p) red"`,
      ]) {
        const output = withPath(attributes);
        expect(output, attributes).not.toContain("fill=");
        expect(output, attributes).not.toContain("stroke=");
      }
    });
  });
});

/*
 * A `<style>` used to be kept as it came once its text had passed, and
 * `textContent` does not read a comment or an instruction: the check saw an
 * empty sheet and the rest went out verbatim, attributes included.
 */
describe("sanitizeSvg, inside a <style>", () => {
  const wrap = (inner: string) =>
    sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg">${inner}<rect /></svg>`);
  const reparsed = (inner: string) => {
    const div = document.createElement("div");
    div.innerHTML = wrap(inner);
    return div;
  };

  it.each([
    ["a comment", "<style><!--><img src=x onerror=alert(1)>--></style>"],
    ["an instruction", "<style><?x > <img src=x onerror=alert(1)> ?></style>"],
    ["a comment beside rules", "<style>rect{fill:red}<!--><img src=x onerror=alert(1)>--></style>"],
    ["a child element", '<style>rect{fill:red}<image href="x" data-evil="1" /></style>'],
  ])("keeps nothing but text: %s", (_what, inner) => {
    const div = reparsed(inner);
    expect(div.querySelector("img")).toBeNull();
    expect(div.querySelector("style *")).toBeNull();
    expect(div.innerHTML).not.toContain("onerror");
    expect(div.innerHTML).not.toContain("data-evil");
  });

  it("keeps the rules that were around what it dropped", () => {
    expect(wrap("<style>rect{fill:red}<!--x-->g{fill:blue}</style>")).toContain(
      "<style>rect{fill:red}g{fill:blue}</style>",
    );
  });

  it("filters the element's own attributes like any other's", () => {
    const output = wrap('<style type="text/css" data-evil="1" nonce="n">rect{fill:red}</style>');
    expect(output).toContain('<style type="text/css">rect{fill:red}</style>');
  });

  it.each(["<style />", "<style></style>", "<style>  </style>", "<style><!--x--></style>"])(
    "removes a sheet with nothing in it: %s",
    (inner) => {
      expect(wrap(inner)).not.toContain("style");
    },
  );
});

/*
 * `<title>` and `<desc>` are where the HTML parser goes back to reading HTML.
 * An element inside one is an HTML element: a `<style/>` there never closes,
 * and everything after it, text nodes included, is its stylesheet.
 */
describe("sanitizeSvg, inside <title> and <desc>", () => {
  const reparsed = (inner: string) => {
    const div = document.createElement("div");
    div.innerHTML = sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`);
    return div;
  };

  it.each(["title", "desc"])("lets no element into <%s>, and keeps its words", (tag) => {
    const div = reparsed(
      `<${tag}>A <style></style><g><a href="#x">chart</a></g></${tag}>` +
        "<text>*{display:none}</text>",
    );
    expect(div.querySelector("style")).toBeNull();
    expect(div.querySelector(`${tag} *`)).toBeNull();
    expect(div.querySelector(tag)?.textContent).toBe("A chart");
    expect(div.querySelector("text")?.textContent).toBe("*{display:none}");
  });
});

describe("sanitizeSvg, CSS read as the browser reads it", () => {
  const withStyle = (css: string) =>
    sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><style>${css}</style><rect /></svg>`);

  // A literal CR LF is folded by the XML parser; written as references it
  // arrives whole, and CSS still reads the pair as the one space that ends a
  // hex escape.
  it.each([
    [".a{background:u\\72&#13;&#10;l(https://evil.test/x)}"],
    ["@\\69&#13;&#10;mport 'https://evil.test/x.css';"],
    [".a{background:u\\72&#13;l(https://evil.test/x)}"],
    [".a{background:u\\72&#12;l(https://evil.test/x)}"],
  ])("takes CR LF, CR and FF for one space: %s", (css) => {
    expect(withStyle(css)).not.toContain("<style");
  });

  it.each(["\\110000 ", "\\ffffff", "\\0 ", "\\d800 "])(
    "reads the escape %s, which names no character, without failing",
    (escape) => {
      expect(withStyle(`.a::before{content:"${escape}"}`)).toContain("<style");
      expect(
        sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><path fill="${escape}" /></svg>`),
      ).toContain("<path");
    },
  );

  it.each([
    '.a{background-image:image-set("https://evil.test/x.png" 1x)}',
    ".a{background-image:-webkit-image-set('//evil.test/x.png' 1x)}",
    '.a{--u:"https://evil.test/x.png";background-image:image-set(var(--u) 1x)}',
    '.a{background-image:image\\2d set("https://evil.test/x.png" 1x)}',
  ])("refuses image-set(), which fetches a bare string: %s", (css) => {
    expect(withStyle(css)).not.toContain("<style");
    expect(
      sanitizeSvg(
        `<svg xmlns="http://www.w3.org/2000/svg"><path style='${css.slice(3, -1).replace(/'/g, "&apos;")}' /></svg>`,
      ),
    ).not.toContain("style=");
  });
});

// An `<a>` is followed when clicked, so what another element may point at is
// not for it: only a place in the same document.
describe("sanitizeSvg, where a link may lead", () => {
  const wrap = (inner: string) =>
    sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${inner}</svg>`,
    );

  it.each(["url(#x)", "data:image/png;base64,AAAA", "page.html", "https://evil.test/"])(
    "drops %s and keeps the label",
    (href) => {
      for (const name of ["href", "xlink:href"]) {
        const output = wrap(`<a ${name}="${href}"><text>label</text></a>`);
        expect(output).not.toContain("href");
        expect(output).toContain("<a><text>label</text></a>");
      }
    },
  );

  it("keeps a fragment", () => {
    expect(wrap('<a href="#note"><text>n</text></a>')).toContain('href="#note"');
    expect(wrap('<a xlink:href="#"><text>n</text></a>')).toContain('xlink:href="#"');
  });
});
