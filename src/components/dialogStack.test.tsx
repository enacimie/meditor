// @vitest-environment jsdom
/**
 * Two modals at once. Closing the window can ask its question over whatever is
 * already open, and then only the dialog on top may answer the keyboard.
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import ConfirmDialog from "./ConfirmDialog";
import ConflictDialog from "./ConflictDialog";
import PresentOverlay from "./PresentOverlay";
import type { TranslationFn } from "../i18n/translations";

const t = ((key: string) => key) as unknown as TranslationFn;
const DECK = "---\nmarp: true\n---\n\n# One\n\n---\n\n# Two\n";

const conflict = (onKeep: () => void) => (
  <ConflictDialog
    title="Changed"
    message="Changed on disk"
    reloadLabel="Reload"
    keepLabel="Keep"
    saveAsLabel="Save as"
    onReload={() => {}}
    onKeep={onKeep}
    onSaveAs={() => {}}
  />
);

const confirm = (onCancel: () => void) => (
  <ConfirmDialog
    title="Quit?"
    message="Unsaved changes"
    confirmLabel="Yes"
    cancelLabel="No"
    onConfirm={() => {}}
    onCancel={onCancel}
  />
);

// Fixed slots, as AppDialogs has them: what stays on screen is not remounted.
const screen = (first: ReactNode, second: ReactNode) => (
  <>
    {first}
    {second}
  </>
);

const overlay = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const z = (selector: string) => Number(overlay(selector).style.zIndex);

beforeEach(() => {
  // No exit transition to wait for.
  window.matchMedia = vi.fn().mockReturnValue({ matches: true });
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("stacked dialogs", () => {
  it("Escape answers only the dialog on top, and then the one underneath", () => {
    const onKeep = vi.fn();
    const onCancel = vi.fn();
    const view = render(screen(false, conflict(onKeep)));
    view.rerender(screen(confirm(onCancel), conflict(onKeep)));

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    vi.advanceTimersByTime(200);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onKeep).not.toHaveBeenCalled();

    view.rerender(screen(false, conflict(onKeep)));
    fireEvent.keyDown(document.body, { key: "Escape" });
    vi.advanceTimersByTime(200);
    expect(onKeep).toHaveBeenCalledTimes(1);
  });

  it("paints the newcomer on top, whatever the order in the page, and traps Tab there", () => {
    const view = render(screen(false, conflict(() => {})));
    view.rerender(screen(confirm(() => {}), conflict(() => {})));
    expect(z(".confirm-overlay")).toBeGreaterThan(z(".conflict-overlay"));
    expect(overlay(".confirm-overlay").contains(document.activeElement)).toBe(true);

    for (let i = 0; i < 3; i++) {
      // jsdom moves no focus on Tab by itself, so only the trap can.
      fireEvent.keyDown(document.body, { key: "Tab" });
      expect(overlay(".confirm-overlay").contains(document.activeElement)).toBe(true);
    }
  });

  it("keeps counting up after a dialog further down has gone", () => {
    const view = render(screen(false, conflict(() => {})));
    view.rerender(screen(confirm(() => {}), conflict(() => {})));
    view.rerender(screen(confirm(() => {}), false));
    view.rerender(screen(confirm(() => {}), conflict(() => {})));
    expect(z(".conflict-overlay")).toBeGreaterThan(z(".confirm-overlay"));
  });

  it("a question over the slideshow keeps the arrows and Escape to itself", () => {
    const onExit = vi.fn();
    const onCancel = vi.fn();
    const show = <PresentOverlay content={DECK} t={t} onExit={onExit} />;
    const view = render(screen(false, show));
    view.rerender(screen(confirm(onCancel), show));
    expect(z(".confirm-overlay")).toBeGreaterThan(z(".present-overlay"));

    // Space belongs to the focused button, so the deck must not eat it.
    expect(fireEvent.keyDown(document.activeElement!, { key: " " })).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.querySelector(".present-counter")?.textContent?.trim()).toBe("1 / 2");

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    vi.advanceTimersByTime(200);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
  });
});
