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

      /*
       * The keyboard belongs to the modal. A question on screen is answered
       * first: a save behind its back writes what it is asking about, a close
       * stacks a second alertdialog whose sibling listener answers the same
       * Escape, and a tab cycle under it prints the wrong document. The keys
       * are swallowed rather than left to the browser — Ctrl+W in the web
       * build would close the browser tab itself. AltGr (Ctrl+Alt) is not a
       * shortcut but the next character, in a dialog's text field as much as
       * in the editor, and passes through untouched.
       */
      if (modalOpen()) {
        if (e.key === "F11" || e.key === "F1" || e.key === "F2" || ((e.ctrlKey || e.metaKey) && !e.altKey)) {
          e.preventDefault();
        }
        return;
      }

      if (e.key === "F11") {
        e.preventDefault();
        h.toggleZen();
        return;
      }

      if (e.key === "F2") {
        e.preventDefault();
        h.rename();
        return;
      }

      if (e.key === "F1") {
        e.preventDefault();
        h.openShortcuts();
        return;
      }

      if (!(e.ctrlKey || e.metaKey)) return;

      /*
       * AltGr arrives as Ctrl+Alt, and on Spanish and other European layouts
       * it is the way to type half the keyboard: AltGr+O is nothing, but
       * without this guard it is "open files" for anybody who reaches past
       * Ctrl for a character. No shortcut in this app wants Alt held, so one
       * global gate replaces the per-branch checks that used to protect only
       * the digits and the letters that had complained.
       */
      if (e.altKey) return;

      // Ctrl+Tab cycles tabs, matching the arrow-key behaviour of the tab bar.
      if (e.key === "Tab") {
        e.preventDefault();
        if (e.shiftKey) h.prevTab();
        else h.nextTab();
        return;
      }

      const k = e.key.toLowerCase();

      if (k === "s") {
        e.preventDefault();
        if (e.shiftKey) h.saveAs();
        else h.save();
      } else if (k === "o") {
        e.preventDefault();
        h.openFiles();
      } else if (k === "f" && !e.shiftKey) {
        // Inside the editor the key is CodeMirror's: its Mod-f opens the panel
        // there, and on macOS Ctrl+F is its Emacs-style "caret right", even at
        // the end of the text where the caret has nowhere to go. Answering it
        // here as well would pull the caret into the find field.
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest(".cm-editor")) return;
        e.preventDefault();
        h.find();
      } else if (k === "n") {
        e.preventDefault();
        if (e.shiftKey) h.newTypst();
        else h.newTab();
      } else if (k === "t") {
        e.preventDefault();
        if (e.shiftKey) h.reopenTab();
        else h.newTab();
      } else if (k === "q") {
        e.preventDefault();
        h.quit();
      } else if (k === "l" && e.shiftKey) {
        e.preventDefault();
        if (LATEX_ENABLED) h.newLatex();
      } else if (k === "e") {
        e.preventDefault();
        h.exportPdf();
      } else if (k === "p") {
        e.preventDefault();
        h.print();
      } else if (k === "w") {
        e.preventDefault();
        h.closeTab();
      } else if (k === ",") {
        e.preventDefault();
        h.openPreferences();
      } else if (!e.shiftKey && (k === "1" || k === "2" || k === "3")) {
        e.preventDefault();
        h.setLayout(k === "1" ? "editor" : k === "2" ? "split" : "preview");
      } else if (k === "+" || k === "=") {
        // Both keys: `=` is where the plus sign lives unshifted on a US
        // keyboard, and every browser takes either for zooming in. The
        // numpad's plus arrives as "+" on its own.
        e.preventDefault();
        h.zoomIn();
      } else if (k === "-" || k === "_") {
        // "_" is "-" with Shift on a US keyboard, and browsers honour that
        // combination for zooming out too.
        e.preventDefault();
        h.zoomOut();
      } else if (!e.shiftKey && k === "0") {
        e.preventDefault();
        h.zoomReset();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ready]);
}
