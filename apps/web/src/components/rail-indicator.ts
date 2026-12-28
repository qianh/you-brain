import { useLayoutEffect, useRef, type RefObject } from "react";

type Box = Pick<DOMRect, "top" | "height">;

// The leading edge sets off first. The tail catches up after the leading
// edge has reached the destination. The same curve works in both directions.
const EDGE_PROGRESS = [
  [0, 0], [.13, .035], [.46, .20], [.75, .41], [.95, .57],
  [1.01, .70], [1.015, .84], [1, .97], [1, 1],
] as const;

export function railSlide(previous: Box, row: Box, origin: number) {
  const start = previous.top - origin + previous.height / 2;
  const distance = row.top - origin + row.height / 2 - start;
  // Clamp long jumps (e.g. workspace to settings) to avoid painting over the entire rail.
  const travel = Math.min(Math.abs(distance), row.height * 4);
  return EDGE_PROGRESS.map(([lead, tail]) => {
    const t = (lead + tail) / 2;
    const height = previous.height * (1 - t) + row.height * t + (lead - tail) * travel;
    return { top: start + t * distance - height / 2, height };
  });
}

function trackRail(rail: HTMLElement, plate: HTMLDivElement) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const current = () => rail.querySelector<HTMLElement>("[data-rail-key][aria-current]");
  let target: HTMLElement | null = null;
  let destination: Box | undefined;
  let slide: Animation | undefined;
  const stop = () => slide?.cancel();

  function move(next: HTMLElement | null, animate: boolean) {
    const origin = rail.getBoundingClientRect().top + rail.clientTop - rail.scrollTop;
    const rect = next?.getBoundingClientRect();
    if (!rect?.height) {
      stop();
      target?.removeAttribute("data-pointed");
      target = null;
      destination = undefined;
      plate.style.opacity = "0";
      return;
    }
    const top = rect.top - origin;
    if (target === next && destination && Math.abs(destination.top - top) < 0.5 && rect.height === destination.height) return;
    // Read the current shape before interrupting a move. A second hover can
    // arrive while the two edges are still moving in different directions.
    const previous = plate.getBoundingClientRect();
    const start = destination && animate && !reduced.matches && previous.height;
    stop();
    target?.removeAttribute("data-pointed");
    target = next;
    target?.setAttribute("data-pointed", "");
    destination = { top, height: rect.height };
    plate.style.height = rect.height + "px";
    plate.style.opacity = "1";
    plate.style.transform = `translateY(${top}px)`;
    if (!start || !plate.animate) return;
    const frames = railSlide(previous, rect, origin);
    // Animate height instead of scaleY to preserve the corner radius.
    slide = plate.animate(frames.map(frame => ({
      transform: `translateY(${frame.top}px)`,
      height: `${frame.height}px`,
    })), { duration: 267 });
  }

  const reflect = (event: PointerEvent) => {
    if (reduced.matches) return;
    const rect = rail.getBoundingClientRect();
    rail.style.setProperty("--rail-light", `${event.clientX - rect.left}px ${event.clientY - rect.top}px`);
  };
  const leave = () => {
    rail.style.removeProperty("--rail-light");
    reset();
  };
  const reset = () => move(current(), true);
  const point = (event: PointerEvent | FocusEvent) => {
    if (event instanceof PointerEvent && event.pointerType === "touch" && event.type !== "pointerdown") return;
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-rail-key]") : null;
    if (row && row !== target) move(row, true);
  };
  const onBlur = (event: FocusEvent) => {
    if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-rail-key]"))) reset();
  };
  const resize = new ResizeObserver(() => move(target?.offsetHeight ? target : current(), false));
  resize.observe(rail);
  reduced.addEventListener("change", stop);
  rail.addEventListener("pointerover", point);
  rail.addEventListener("pointerdown", point);
  rail.addEventListener("pointermove", reflect);
  rail.addEventListener("pointerleave", leave);
  rail.addEventListener("pointercancel", leave);
  rail.addEventListener("focusin", point);
  rail.addEventListener("focusout", onBlur);
  return {
    reset,
    dispose() {
      resize.disconnect();
      stop();
      reduced.removeEventListener("change", stop);
      target?.removeAttribute("data-pointed");
      rail.removeEventListener("pointerover", point);
      rail.removeEventListener("pointerdown", point);
      rail.removeEventListener("pointermove", reflect);
      rail.removeEventListener("pointerleave", leave);
      rail.removeEventListener("pointercancel", leave);
      rail.removeEventListener("focusin", point);
      rail.removeEventListener("focusout", onBlur);
    },
  };
}

export function useRailIndicator(
  railRef: RefObject<HTMLElement | null>,
  indicatorRef: RefObject<HTMLDivElement | null>,
  path: string,
  compact: boolean,
): void {
  const tracker = useRef<ReturnType<typeof trackRail> | null>(null);
  useLayoutEffect(() => {
    if (!railRef.current || !indicatorRef.current) return;
    const active = trackRail(railRef.current, indicatorRef.current);
    tracker.current = active;
    return () => {
      active.dispose();
      tracker.current = null;
    };
  }, [railRef, indicatorRef]);
  useLayoutEffect(() => tracker.current?.reset(), [path, compact]);
}
