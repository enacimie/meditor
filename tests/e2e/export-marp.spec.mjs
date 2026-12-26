/**
 * E2E spec — an exported deck carries its own pictures.
 *
 * The exported file has a CSP of its own, `img-src data: https:`, so a picture
 * beside the deck reaches it only if the export put it inside. A jsdom test can
 * read the markup but cannot say whether anything is painted, and a `![bg]`
 * background is not even an `<img>`. So this exports through the menu, opens
 * the very file the app would have written, under its own policy, and looks at
 * the pixels.
 *
 * The document here is the shim's, not the user's, so there is nothing to
 * restore before closing.
 */
import { connect, assert } from "./cdp.mjs";
import { TAURI_SHIM } from "./tauri-shim.mjs";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:1420";
const CDP_PORT = Number(process.env.CDP_PORT);
if (!CDP_PORT) throw new Error("CDP_PORT env var is required");

/** Solid 2x2 PNGs, so a single pixel says which picture was painted. */
const RED = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=";
const GREEN = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNg+M8AQhAKABvyA/1tVLjHAAAAAElFTkSuQmCC";
const BLUE = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgYPgPRmAKABf2A/1+6zfzAAAAAElFTkSuQmCC";

/** One slide for each way a deck points at a picture. */
const DECK = [
  "---",
  "marp: true",
  "---",
  "",
  "![w:400 h:400](assets/red.png)",
  "",
  "---",
  "",
  "![bg](assets/blue.png)",
  "",
  "---",
  "",
  "<!-- _backgroundImage: url('assets/green.png') -->",
  "",
  "---",
  "",
  "<!-- _class: styled -->",
  "<style>section.styled { background: url(assets/red.png); }</style>",
  "",
].join("\n");

const CONFIG = `window.__meditorShimConfig = ${JSON.stringify({
  docHandle: "e2e-deck-handle",
  docPath: "/home/e2e/deck/deck.md",
  docContent: DECK,
  images: { "assets/red.png": RED, "assets/blue.png": BLUE, "assets/green.png": GREEN },
})};`;

/** The colour in the middle of each element, as the browser painted it. */
async function coloursOf(page, selector) {
  const count = await page.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const colours = [];
  for (let i = 0; i < count; i++) {
    const at = await page.evaluate(`(() => {
      const el = document.querySelectorAll(${JSON.stringify(selector)})[${i}];
      el.scrollIntoView({ block: "center" });
      const box = el.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    })()`);
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    colours.push(
      await page.evaluate(`new Promise((resolve, reject) => {
        const image = new Image();
        image.onerror = () => reject(new Error("the screenshot did not decode"));
        image.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const context = canvas.getContext("2d");
          const scale = image.width / innerWidth;
          context.drawImage(image, ${at.x} * scale, ${at.y} * scale, 1, 1, 0, 0, 1, 1);
          const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
          resolve(r + "," + g + "," + b);
        };
        image.src = "data:image/png;base64,${shot.result.data}";
      })`),
    );
  }
  return colours;
}

const page = await connect(CDP_PORT);
let configId;
let shimId;
try {
  configId = await page.addInitScript(CONFIG);
  shimId = await page.addInitScript(TAURI_SHIM);
  await page.freshPage(BASE_URL);
  await page.waitFor("!!document.querySelector('.marp-slides svg')", { timeout: 20000 });

  await page.click(".menu-toggle");
  await page.waitFor("!!document.querySelector('#app-menu [role=\"menuitem\"]')");
  await page.evaluate(
    `[...document.querySelectorAll('#app-menu [role="menuitem"]')]
       .find((item) => /HTML/.test(item.textContent)).click()`,
  );
  await page.waitFor("window.__meditorInvoked('write_html_file')", {
    timeout: 60000,
    message: "the menu entry should have produced the exported file",
  });
  const html = await page.evaluate(
    "window.__meditorInvokes.find((call) => call.cmd === 'write_html_file').args.html",
  );

  await page.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await page.waitFor(
    "document.readyState === 'complete' && document.querySelectorAll('svg[data-marpit-svg]').length === 4",
    { timeout: 20000, message: "the exported file should open with its four slides" },
  );

  const [inline] = await coloursOf(page, "img");
  assert(inline === "255,0,0", `an image in a slide should be painted, got rgb(${inline})`);

  // The advanced background gives a slide three layers, each an `<svg>` child,
  // so the slides are taken whole.
  const [, background, directive, styled] = await coloursOf(page, "svg[data-marpit-svg]");
  assert(background === "0,0,255", `![bg] should be painted, got rgb(${background})`);
  assert(directive === "0,255,0", `backgroundImage should be painted, got rgb(${directive})`);
  assert(styled === "255,0,0", `a url() in the deck's own style should be painted, got rgb(${styled})`);

  console.log("PASS: export-marp.spec — image, ![bg], backgroundImage and style url() painted under the file's CSP");
} finally {
  await page.removeInitScript(shimId).catch(() => {});
  await page.removeInitScript(configId).catch(() => {});
  await page.close();
}
