import { useEffect, useRef } from "react";
import { LATEX_ENABLED } from "../latexSupport";

export type ShortcutHandlers = {
  /** Ctrl+S / Cmd+S */
  save: () => void;
  /** Ctrl+Shift+S / Cmd+Shift+S */
  saveAs: () => void;
  /** Ctrl+O / Cmd+O */
  openFiles: () => void;
  /** Ctrl+N / Cmd+N (and Ctrl+T / Cmd+T) */
  newTab: () => void;
  /** Ctrl+Shift+N / Cmd+Shift+N */
  newTypst: () => void;
  /** Ctrl+Shift+L / Cmd+Shift+L */
  newLatex: () => void;
  /** Ctrl+Shift+T / Cmd+Shift+T — reopen the most recently closed tab. */
  reopenTab: () => void;
  /** Ctrl+Q / Cmd+Q — quit the app (same flow as closing the window). */
  quit: () => void;
  /** Ctrl+E / Cmd+E */
  exportPdf: () => void;
  /** Ctrl+P / Cmd+P — open the native print dialog. */
  print: () => void;
  /** Ctrl+W / Cmd+W */
  closeTab: () => void;
  /** F11 */
  toggleZen: () => void;
  /** F2 */
  rename: () => void;
  /** F1 */
  openShortcuts: () => void;
  /** Ctrl+F / Cmd+F pressed outside the editor, which answers it itself. */
  find: () => void;
  /** Ctrl+, / Cmd+, */
  openPreferences: () => void;
  /** Ctrl+1 / Ctrl+2 / Ctrl+3 — editor only, split, preview only */
  setLayout: (mode: "editor" | "split" | "preview") => void;
  /** Ctrl+= / Ctrl++ (and the numpad's) — one step up the zoom ladder */
  zoomIn: () => void;
  /** Ctrl+- — one step down the zoom ladder */
  zoomOut: () => void;
  /** Ctrl+0 — back to natural size */
  zoomReset: () => void;
  /** Ctrl+Tab */
  nextTab: () => void;
  /** Ctrl+Shift+Tab */
  prevTab: () => void;
  /** Escape while no modal is open */
  exitZen?: () => void;
};

/**
 * Whether a modal of the application's own is on screen.
 *
 * Read from the DOM rather than from the app's state because the state is
 * spread over half a dozen flags in App, and what matters here is the one
 * fact every dialog, overlay and slideshow shares once it is mounted: an
 * `aria-modal` surface the rest of the keyboard must not answer over.
 */
function modalOpen(): boolean {
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}

type Shortcut =
  | "toggleZen"
  | "rename"
  | "openShortcuts"
  | "nextTab"
  | "prevTab"
  | "save"
  | "saveAs"
  | "openFiles"
  | "find"
  | "newTab"
  | "newTypst"
  | "reopenTab"
  | "quit"
  | "newLatex"
  | "exportPdf"
  | "print"
  | "closeTab"
  | "openPreferences"
  | "editorOnly"
  | "split"
  | "previewOnly"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset";

/**
 * Which of the app's shortcuts a key is, or null when it is none of them.
 * What this does not name belongs to the browser, to a text field or to the
 * editor — which is why the modal guard goes by the same table.
 */
function shortcutFor(e: KeyboardEvent): Shortcut | null {
  if (e.key === "F11") return "toggleZen";
  if (e.key === "F2") return "rename";
  if (e.key === "F1") return "openShortcuts";

  if (!(e.ctrlKey || e.metaKey)) return null;

  /*
   * AltGr arrives as Ctrl+Alt, and on Spanish and other European layouts
   * it is the way to type half the keyboard: AltGr+O is nothing, but
   * without this guard it is "open files" for anybody who reaches past
   * Ctrl for a character. No shortcut in this app wants Alt held, so one
   * global gate replaces the per-branch checks that used to protect only
   * the digits and the letters that had complained.
   */
  if (e.altKey) return null;

  // Ctrl+Tab cycles tabs, matching the arrow-key behaviour of the tab bar.
  if (e.key === "Tab") return e.shiftKey ? "prevTab" : "nextTab";

  const k = e.key.toLowerCase();

  if (k === "s") return e.shiftKey ? "saveAs" : "save";
  if (k === "o") return "openFiles";
  if (k === "f" && !e.shiftKey) return "find";
  if (k === "n") return e.shiftKey ? "newTypst" : "newTab";
  if (k === "t") return e.shiftKey ? "reopenTab" : "newTab";
  if (k === "q") return "quit";
  if (k === "l" && e.shiftKey) return "newLatex";
  if (k === "e") return "exportPdf";
  if (k === "p") return "print";
  if (k === "w") return "closeTab";
  if (k === ",") return "openPreferences";
  if (!e.shiftKey && k === "1") return "editorOnly";
  if (!e.shiftKey && k === "2") return "split";
  if (!e.shiftKey && k === "3") return "previewOnly";
  // Both keys: `=` is where the plus sign lives unshifted on a US
  // keyboard, and every browser takes either for zooming in. The
  // numpad's plus arrives as "+" on its own.
  if (k === "+" || k === "=") return "zoomIn";
  // "_" is "-" with Shift on a US keyboard, and browsers honour that
  // combination for zooming out too.
  if (k === "-" || k === "_") return "zoomOut";
  if (!e.shiftKey && k === "0") return "zoomReset";
  return null;
}

/**
 * Registers global keyboard shortcuts for the app.
 *
 * Replaces the inline `useEffect` with the `onKey` handler that was
 * previously in App.tsx (~30 lines).
 */
export function useKeyboardShortcuts(
  ready: boolean,
  handlers: ShortcutHandlers,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    // Only register once `ready` is true and we have valid handlers.
    // The `ready` guard prevents shortcuts from firing during the splash screen.
    const onKey = (e: KeyboardEvent) => {
      const h = handlersRef.current;

      // Nothing is interactive until the session has been restored, so no
      // shortcut may fire during the splash screen — including the F-keys.
      if (!ready) return;

      if (e.key === "Escape") {
        const target = e.target instanceof HTMLElement ? e.target : null;
        const secondaryUiOpen = target?.closest(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .cm-panels, .cm-tooltip',
        );
        if (h.exitZen && !secondaryUiOpen) {
          h.exitZen();
        }
        return;
      }

      const shortcut = shortcutFor(e);
      if (!shortcut) return;

      /*
       * The app's shortcuts stand down while a modal is up. A question on
       * screen is answered first: a save behind its back writes what it is
       * asking about, a close stacks a second alertdialog whose sibling
       * listener answers the same Escape, and a tab cycle under it prints the
       * wrong document. They are swallowed rather than left to the browser —
       * Ctrl+W in the web build would close the browser tab itself. Every
       * other key is not the app's to take: paste, undo or select all in a
       * dialog's text field. Zoom goes through, as Ctrl+wheel does.
       */
      if (
        modalOpen() &&
        shortcut !== "zoomIn" &&
        shortcut !== "zoomOut" &&
        shortcut !== "zoomReset"
      ) {
        e.preventDefault();
        return;
      }

      // Inside the editor the key is CodeMirror's: its Mod-f opens the panel
      // there, and on macOS Ctrl+F is its Emacs-style "caret right", even at
      // the end of the text where the caret has nowhere to go. Answering it
      // here as well would pull the caret into the find field.
      if (
        shortcut === "find" &&
        e.target instanceof Element &&
        e.target.closest(".cm-editor")
      ) {
        return;
      }

      e.preventDefault();
      switch (shortcut) {
        case "editorOnly":
          h.setLayout("editor");
          break;
        case "split":
          h.setLayout("split");
          break;
        case "previewOnly":
          h.setLayout("preview");
          break;
        case "newLatex":
          if (LATEX_ENABLED) h.newLatex();
          break;
        default:
          h[shortcut]();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ready]);
}
