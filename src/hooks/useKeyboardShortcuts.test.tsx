// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, cleanup, fireEvent } from "@testing-library/react";
import { useKeyboardShortcuts, type ShortcutHandlers } from "./useKeyboardShortcuts";

const NAMES = [
  "save", "saveAs", "openFiles", "newTab", "newTypst", "newLatex", "reopenTab",
  "quit", "exportPdf", "print", "closeTab", "toggleZen", "rename",
  "openShortcuts", "find", "openPreferences", "setLayout", "zoomIn", "zoomOut",
  "zoomReset", "nextTab", "prevTab",
] as const;

const ctrl = (key: string, more: KeyboardEventInit = {}) => ({ key, ctrlKey: true, ...more });
const shift = { shiftKey: true };

/** Every binding of the app, and the handler it reaches. */
const BINDINGS: [KeyboardEventInit, (typeof NAMES)[number]][] = [
  [ctrl("s"), "save"],
  [ctrl("S", shift), "saveAs"],
  [ctrl("o"), "openFiles"],
  [ctrl("f"), "find"],
  [ctrl("n"), "newTab"],
  [ctrl("N", shift), "newTypst"],
  [ctrl("t"), "newTab"],
  [ctrl("T", shift), "reopenTab"],
  [ctrl("q"), "quit"],
  [ctrl("e"), "exportPdf"],
  [ctrl("p"), "print"],
  [ctrl("w"), "closeTab"],
  [ctrl(","), "openPreferences"],
  [ctrl("1"), "setLayout"],
  [ctrl("2"), "setLayout"],
  [ctrl("3"), "setLayout"],
  [ctrl("Tab"), "nextTab"],
  [ctrl("Tab", shift), "prevTab"],
  [{ key: "s", metaKey: true }, "save"],
  [{ key: "F11" }, "toggleZen"],
  [{ key: "F2" }, "rename"],
  [{ key: "F1" }, "openShortcuts"],
];

const ZOOM: [KeyboardEventInit, "zoomIn" | "zoomOut" | "zoomReset"][] = [
  [ctrl("="), "zoomIn"],
  [ctrl("+", shift), "zoomIn"],
  [ctrl("-"), "zoomOut"],
  [ctrl("_", shift), "zoomOut"],
  [ctrl("0"), "zoomReset"],
];

/** What a text field does with the keyboard by itself. */
const EDITING: KeyboardEventInit[] = [
  ctrl("a"), ctrl("c"), ctrl("v"), ctrl("x"), ctrl("z"), ctrl("y"),
  ctrl("Z", shift), ctrl("V", shift), ctrl("ArrowLeft"), ctrl("ArrowRight", shift),
  ctrl("Backspace"), ctrl("Delete"), ctrl("Home"), { key: "v", metaKey: true },
];

function mount() {
  const handlers = Object.fromEntries(
    NAMES.map((name) => [name, vi.fn()]),
  ) as unknown as ShortcutHandlers & Record<(typeof NAMES)[number], ReturnType<typeof vi.fn>>;
  renderHook(() => useKeyboardShortcuts(true, handlers));
  return handlers;
}

/** True when the app left the key to the browser. */
const press = (init: KeyboardEventInit, target: Element | Window = window) =>
  fireEvent.keyDown(target, init);

const openDialog = () => {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const input = document.createElement("input");
  dialog.append(input);
  document.body.append(dialog);
  return input;
};

const called = (handlers: ReturnType<typeof mount>) =>
  NAMES.filter((name) => handlers[name].mock.calls.length > 0);

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useKeyboardShortcuts", () => {
  it.each([...BINDINGS, ...ZOOM])("%j reaches its handler", (init, name) => {
    const handlers = mount();
    expect(press(init)).toBe(false);
    expect(called(handlers)).toEqual([name]);
  });

  it.each(BINDINGS)("%j is swallowed over a dialog", (init) => {
    const handlers = mount();
    const input = openDialog();
    expect(press(init, input)).toBe(false);
    expect(called(handlers)).toEqual([]);
  });

  it.each(ZOOM)("%j still zooms over a dialog", (init, name) => {
    const handlers = mount();
    const input = openDialog();
    expect(press(init, input)).toBe(false);
    expect(called(handlers)).toEqual([name]);
  });

  it.each(EDITING)("%j is left to the text field of a dialog", (init) => {
    const handlers = mount();
    const input = openDialog();
    expect(press(init, input)).toBe(true);
    expect(called(handlers)).toEqual([]);
  });
});
