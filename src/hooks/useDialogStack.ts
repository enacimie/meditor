import { useCallback, useEffect, useRef, type RefObject } from "react";

/**
 * Where the stack starts. Above the z-index of the slideshow, the highest of
 * the stylesheet's own, so a question can be asked over it too.
 */
const BASE_Z_INDEX = 3000;

/** The modals on screen, in the order they arrived: the last one is on top. */
const stack: HTMLElement[] = [];

/**
 * One modal owns the keyboard at a time: the latest to arrive.
 *
 * Closing the window can ask its question over a dialog that is already up,
 * and each dialog takes the focus as it mounts. This puts the newcomer on top
 * of the others on screen as well — the order of the elements in the page
 * would not — and answers whether this one is it.
 *
 * `ref` points at the modal's surface, or at anything inside it.
 */
export function useDialogStack(
  ref: RefObject<HTMLElement | null>,
): () => boolean {
  const selfRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const overlay = ref.current?.closest<HTMLElement>(
      '[role="dialog"], [role="alertdialog"]',
    );
    if (!overlay) return;
    const top = stack[stack.length - 1];
    overlay.style.zIndex = String(
      (top ? Number(top.style.zIndex) : BASE_Z_INDEX) + 1,
    );
    stack.push(overlay);
    selfRef.current = overlay;
    return () => {
      stack.splice(stack.indexOf(overlay), 1);
    };
  }, [ref]);

  return useCallback(() => stack[stack.length - 1] === selfRef.current, []);
}
