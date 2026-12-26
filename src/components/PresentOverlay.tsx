import { useCallback, useEffect, useRef, useState } from "react";
import { useDialogStack } from "../hooks/useDialogStack";
import "../marpPolyfill";
import { browser } from "@marp-team/marp-core/browser";
import { renderMarp } from "../marpEngine";
import { parseSlidePresents, type SlidePresent } from "../marpPresent";
import { renderMermaidBlocks } from "../previewRenderer";
import type { TranslationFn } from "../i18n/translations";
import "./PresentOverlay.css";

type Props = {
  content: string;
  t: TranslationFn;
  onExit: () => void;
};

type ViewTransition = { finished: Promise<void>; ready: Promise<void> };
type ViewTransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => ViewTransition;
};

function tryStartViewTransition(callback: () => void): boolean {
  const doc = document as ViewTransitionDocument;
  if (typeof doc.startViewTransition !== "function") {
    callback();
    return false;
  }
  let transition: ViewTransition | undefined;
  try {
    transition = doc.startViewTransition(callback);
  } catch {
    // Not the "one already in flight" case — that skips the running
    // transition rather than throwing. This is for an implementation that
    // offers the method and then refuses the call: apply the change directly
    // rather than strand the deck on the old slide.
    callback();
    return false;
  }
  /*
   * `ready` rejects when a transition is skipped, and starting a second one
   * while this is in flight is exactly what skips it — which a held arrow key
   * does, repeating far faster than a 0.45s transition. Nothing here needs to
   * know, but an unhandled rejection reaches the console, and the E2E suite
   * fails on console errors. Attached outside the `try` so a throw from here
   * could never run `callback` a second time.
   */
  void transition?.ready?.catch(() => {});
  return true;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Collect the elements of a slide that reveal one step at a time, in the order
 * they appear. Marpit already marks every native fragment step with a
 * `data-marpit-fragment` attribute — by default the items of `*` and `)`
 * lists, the same steps Marp Bespoke paces through (and reflects in its `?f=`
 * URL). On top of that, the `fragment` class opts any element in, and
 * `fragment-list` opts in each of a list/row's children.
 */
function collectFragments(slide: SVGElement): Element[] {
  const native = Array.from(slide.querySelectorAll("[data-marpit-fragment]"));
  const custom: Element[] = [
    ...Array.from(slide.querySelectorAll(".fragment")),
    ...Array.from(slide.querySelectorAll(".fragment-list")).flatMap((list) =>
      Array.from(list.children),
    ),
  ];
  const all = [...native, ...custom].filter((el, i, arr) => arr.indexOf(el) === i);
  all.sort((a, b) => {
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });
  return all;
}

type AnimPair = { out: string; in: string };
type TransitionAnim = { fwd: AnimPair; back: AnimPair };

const FADE: TransitionAnim = {
  fwd: { out: "present-vt-fade-out", in: "present-vt-fade-in" },
  back: { out: "present-vt-fade-out", in: "present-vt-fade-in" },
};
const ZOOM: TransitionAnim = {
  fwd: { out: "present-vt-zoom-out", in: "present-vt-zoom-in" },
  back: { out: "present-vt-zoom-out", in: "present-vt-zoom-in" },
};
const SLIDE: TransitionAnim = {
  fwd: { out: "present-vt-slide-out-left", in: "present-vt-slide-in-right" },
  back: { out: "present-vt-slide-out-right", in: "present-vt-slide-in-left" },
};
const WIPE: TransitionAnim = {
  fwd: { out: "present-vt-none", in: "present-vt-wipe-in-ltr" },
  back: { out: "present-vt-none", in: "present-vt-wipe-in-rtl" },
};

const TRANSITION_ANIMATIONS: Record<string, TransitionAnim> = {
  fade: FADE,
  smooth: FADE,
  cover: FADE,
  zoom: ZOOM,
  iris: ZOOM,
  slide: SLIDE,
  pull: SLIDE,
  wipe: WIPE,
  drip: WIPE,
};

function setTransitionVars(type: string, duration: string | null, direction: number) {
  const root = document.documentElement;
  const anim = TRANSITION_ANIMATIONS[type] ?? FADE;
  const pair = direction < 0 ? anim.back : anim.fwd;
  root.style.setProperty("--present-vt-old", pair.out);
  root.style.setProperty("--present-vt-new", pair.in);
  root.style.setProperty("--present-vt-duration", duration ?? "0.45s");
}

/**
 * Full-screen presentation of a Marp deck: one slide at a time, scaled to fill
 * the window (letterboxed, never distorted). Arrow keys and space advance,
 * Escape returns to editing.
 *
 * Slides change through the View Transitions API using the deck's `transition`
 * directive, and elements marked as fragments reveal one step at a time before
 * the deck moves on — both reproduced from Marp Bespoke, the runtime Marp CLI
 * ships in its HTML export.
 */
export default function PresentOverlay({ content, t, onExit }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const helperRef = useRef<ReturnType<typeof browser> | null>(null);
  const seqRef = useRef(0);
  const genRef = useRef(0);
  const [current, setCurrent] = useState(0);
  const [count, setCount] = useState(0);

  // Navigation state lives in refs so the keyboard handler never goes stale.
  const currentRef = useRef(0);
  const fragIndexRef = useRef(0);
  const countRef = useRef(0);
  const fragmentsRef = useRef<Element[][]>([]);
  const presentsRef = useRef<SlidePresent[]>([]);

  useEffect(() => {
    void import("katex/dist/katex.min.css");
  }, []);

  /*
   * The transition variables have to live on <html>, because that is where the
   * ::view-transition pseudo-elements look for them — so leaving the overlay
   * has to take them down again. Pressing Escape during a slide change
   * otherwise animated the editor back in with whatever that change had armed.
   */
  useEffect(
    () => () => {
      const root = document.documentElement;
      root.style.removeProperty("--present-vt-old");
      root.style.removeProperty("--present-vt-new");
      root.style.removeProperty("--present-vt-duration");
    },
    [],
  );

  const applyActive = useCallback((el: HTMLElement, index: number) => {
    const slides = el.querySelectorAll("svg[data-marpit-svg]");
    slides.forEach((slide, i) => slide.classList.toggle("present-active", i === index));
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let cancelled = false;
    // genRef, not seqRef, decides staleness: renderMermaidBlocks advances
    // seqRef per diagram, and comparing against it would abort the very render
    // that started it.
    genRef.current++;
    const myGen = genRef.current;
    const isStale = () => cancelled || myGen !== genRef.current;
    const { html, css } = renderMarp(content);
    helperRef.current?.cleanup();
    el.innerHTML = `<style>${css}</style>${html}`;

    const slides = Array.from(el.querySelectorAll<SVGElement>("svg[data-marpit-svg]"));
    const presents = parseSlidePresents(content);
    presentsRef.current = presents;
    fragmentsRef.current = slides.map((slide) => {
      const frags = collectFragments(slide);
      for (const frag of frags) frag.classList.add("present-frag");
      return frags;
    });
    countRef.current = slides.length;
    setCount(slides.length);
    helperRef.current = browser(el);
    void renderMermaidBlocks(el, seqRef, isStale, t).catch(() => {});

    // Land on the first slide with its fragments held back.
    currentRef.current = 0;
    fragIndexRef.current = 0;
    setCurrent(0);
    applyActive(el, 0);
    for (const frag of fragmentsRef.current[0] ?? []) {
      frag.classList.add("present-frag-hidden");
    }

    return () => {
      cancelled = true;
      helperRef.current?.cleanup();
      helperRef.current = null;
    };
  }, [content, t, applyActive]);

  const changeSlide = useCallback(
    (dest: number, direction: number) => {
      const el = containerRef.current;
      if (!el) return;
      const frags = fragmentsRef.current[dest] ?? [];

      /*
       * Settle where we are here, synchronously, instead of inside the
       * callback below.
       *
       * `startViewTransition` runs its callback at the next rendering
       * opportunity, not on the spot. With these written in there, a second
       * key press arriving in the same frame — a held arrow key repeats far
       * faster than a 0.45s transition — still read the previous slide and
       * recomputed the same destination. Two presses, one slide.
       */
      currentRef.current = dest;
      fragIndexRef.current = direction > 0 ? 0 : frags.length;

      /*
       * Only the DOM belongs in the callback, and only while the deck it was
       * measured against is still the one on screen. Ctrl+Tab is not disabled
       * while presenting, so switching documents mid-flight re-runs the render
       * effect against a different deck; the pending callback would then
       * activate an index that need not exist in it, and since only the active
       * slide is displayed, the screen went black with the counter reading
       * past the end.
       */
      const myGen = genRef.current;
      const apply = () => {
        if (myGen !== genRef.current) return;
        applyActive(el, dest);
        // The counter stays here, with the slide it counts: moved out with the
        // refs it would announce the new number while the old slide was still
        // animating away. The refs are navigation, this is display.
        setCurrent(dest);
        if (direction > 0) {
          for (const frag of frags) frag.classList.add("present-frag-hidden");
        } else {
          for (const frag of frags) frag.classList.remove("present-frag-hidden");
        }
      };

      const present = presentsRef.current[dest];
      const type = present?.transition ?? "fade";
      if (type === "none" || prefersReducedMotion()) {
        apply();
        return;
      }
      setTransitionVars(type, present?.duration ?? null, direction);
      tryStartViewTransition(apply);
    },
    [applyActive],
  );

  const goNext = useCallback(() => {
    const idx = currentRef.current;
    const frags = fragmentsRef.current[idx] ?? [];
    if (fragIndexRef.current < frags.length) {
      frags[fragIndexRef.current].classList.remove("present-frag-hidden");
      fragIndexRef.current++;
      return;
    }
    if (idx < countRef.current - 1) changeSlide(idx + 1, 1);
  }, [changeSlide]);

  const goPrev = useCallback(() => {
    const idx = currentRef.current;
    const frags = fragmentsRef.current[idx] ?? [];
    if (fragIndexRef.current > 0) {
      fragIndexRef.current--;
      frags[fragIndexRef.current].classList.add("present-frag-hidden");
      return;
    }
    if (idx > 0) changeSlide(idx - 1, -1);
  }, [changeSlide]);

  const jumpTo = useCallback(
    (dest: number) => {
      const clamped = Math.min(Math.max(dest, 0), Math.max(countRef.current - 1, 0));
      if (clamped === currentRef.current) return;
      changeSlide(clamped, clamped > currentRef.current ? 1 : -1);
    },
    [changeSlide],
  );

  // A question can be asked over the slideshow, and its keys are then its own.
  const isTop = useDialogStack(containerRef);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!isTop()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onExit();
      } else if (
        e.key === "ArrowRight" ||
        e.key === "ArrowDown" ||
        e.key === "PageDown" ||
        e.key === " "
      ) {
        e.preventDefault();
        goNext();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "Home") {
        e.preventDefault();
        jumpTo(0);
      } else if (e.key === "End") {
        e.preventDefault();
        jumpTo(countRef.current - 1);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goNext, goPrev, jumpTo, onExit, isTop]);

  return (
    <div className="present-overlay" role="dialog" aria-modal="true" aria-label={t("present.aria")}>
      <div ref={containerRef} className="present-slides" />
      <div className="present-hud">
        {count > 0 && (
          <span className="present-counter" aria-live="polite">
            {current + 1} / {count}
          </span>
        )}
        <button type="button" className="present-exit" onClick={onExit}>
          {t("present.exit")}
        </button>
      </div>
    </div>
  );
}
