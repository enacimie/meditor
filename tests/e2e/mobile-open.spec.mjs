/**
 * E2E spec — opening a file on a phone browser.
 *
 * The report this pins: "on mobile the open-file control is not there". The
 * toolbar drops its labels under 760px and grows 44px targets for a coarse
 * pointer, so the control must survive both as an icon a finger can hit, and
 * the one-shot fallback (no File System Access API, no Tauri) must actually
 * open the picker and load what it hands back. Real layout and a real file
 * chooser: jsdom answers neither.
 */
import { connect, assert } from "./cdp.mjs";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:1420";
const CDP_PORT = Number(process.env.CDP_PORT);
if (!CDP_PORT) throw new Error("CDP_PORT env var is required");

const TOUCH_MIN = 44;
const dir = mkdtempSync(join(tmpdir(), "meditor-mobile-open-"));
const mdPath = join(dir, "probe.md");
writeFileSync(mdPath, "# opened from the picker\n");

const page = await connect(CDP_PORT);
try {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 740,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await page.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "pointer", value: "coarse" },
      { name: "any-pointer", value: "coarse" },
      { name: "hover", value: "none" },
    ],
  });
  // A phone browser: no Tauri runtime, and no File System Access API, so
  // opening goes through the one-shot input fallback.
  await page.addInitScript(`(() => {
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  })()`);
  await page.freshPage(BASE_URL);
  await page.waitFor("!!document.querySelector('.cm-content')", { timeout: 20000 });

  const open = await page.evaluate(`(() => {
    const b = document.querySelector('button[aria-label*="Open"], button[aria-label*="Abrir"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { w: r.width, h: r.height, right: r.right, innerWidth: window.innerWidth };
  })()`);
  assert(open, "the open-file control must be on the phone toolbar");
  assert(
    open.w >= TOUCH_MIN && open.h >= TOUCH_MIN,
    `the open control is a finger target: ${JSON.stringify(open)}`,
  );
  assert(
    open.right <= open.innerWidth,
    `the open control must not run off the side: ${JSON.stringify(open)}`,
  );

  await page.send("Page.setInterceptFileChooserDialog", { enabled: true });
  let chooser = null;
  page.onMessage((msg) => {
    if (msg.method === "Page.fileChooserOpened") chooser = msg.params;
  });
  await page.send("Runtime.evaluate", {
    expression: `document.querySelector('button[aria-label*="Open"], button[aria-label*="Abrir"]').click()`,
    userGesture: true,
  });
  for (let i = 0; i < 20 && !chooser; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(chooser, "tapping open must raise the file picker");
  await page.send("DOM.setFileInputFiles", {
    files: [mdPath],
    backendNodeId: chooser.backendNodeId,
  });
  await page.waitFor(
    `[...document.querySelectorAll('[role="tab"]')].some(t => t.textContent.includes('probe'))`,
    { timeout: 8000, message: "the picked file should open as a tab" },
  );
  const content = await page.evaluate("document.querySelector('.cm-content').textContent");
  assert(
    content.includes("opened from the picker"),
    `the editor should hold the picked file, got: ${JSON.stringify(content.slice(0, 40))}`,
  );
  console.log("mobile-open.spec ok — open control present at 44px, fallback picker opens and loads");
} finally {
  await page.close();
  rmSync(dir, { recursive: true, force: true });
}
