import { useEffect, useRef } from "react";

import { useGlassMode } from "../lib/glass-mode.js";
import { isDarkTheme, type ResolvedTheme } from "../lib/theme.js";
import { contentFragment } from "./content-glass-shader.js";
import { inactiveLight } from "./glass-optics.js";
import { glassProgram } from "./glass-program.js";

const landscape = new URL("../assets/winter-dawn.webp", import.meta.url).href;

// Only outer panes participate. In particular, never track individual rows, editor
// blocks or the contents of an embedded application.
const panes = [
  ".today-groups > .section", ".today-reminders .reminder-banner",
  ".tasks-queue", ".tasks-metrics", ".topics-grid", ".memory-items",
  ".search-filters", ".search-stage", ".settings-nav", ".settings-main .card:not(.card .card)",
  ".status-stack .card", ".status-hero", ".knowledge-main", ".knowledge-sidebar",
  ".mail-sidebar", ".mail-list", ".mail-reader",
].join(", ");

const scrollPanes = ".today-reminders-list.is-open, .today-reminders, .portrait-main, .portrait-side";

type Bounds = Pick<DOMRectReadOnly, "top" | "left" | "right" | "bottom">;
type Quad = [number, number, number, number];
interface Region {
  panel: Quad;
  scissor: Quad;
  radius: number;
}

// Match Retina pixels through a 4K drawing buffer. Only the optical layer
// uses this budget. Text and controls remain at the display's native density.
export function glassPixelScale(width: number, height: number, density: number) {
  return Math.min(density, 2, Math.sqrt((3840 * 2160) / (width * height)));
}

/** Keep the original lens shape when partially visible. Only its drawing area is
 * clipped, including by nested scroll containers. WebGL counts y from below. */
export function paneRegion(
  view: Bounds, rect: Bounds, radius: number, pixels: { width: number; height: number }, clips: Bounds[],
): Region | null {
  let left = Math.max(view.left, rect.left), right = Math.min(view.right, rect.right);
  let top = Math.max(view.top, rect.top), bottom = Math.min(view.bottom, rect.bottom);
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    right = Math.min(right, clip.right);
    top = Math.max(top, clip.top);
    bottom = Math.min(bottom, clip.bottom);
  }
  const sx = pixels.width / (view.right - view.left);
  const sy = pixels.height / (view.bottom - view.top);
  const x0 = Math.round((left - view.left) * sx), x1 = Math.round((right - view.left) * sx);
  const y0 = Math.round((top - view.top) * sy), y1 = Math.round((bottom - view.top) * sy);
  if (x1 <= x0 || y1 <= y0) return null;
  const width = rect.right - rect.left, height = rect.bottom - rect.top;
  return {
    panel: [rect.left - view.left, rect.top - view.top, width, height],
    scissor: [x0, pixels.height - y1, x1 - x0, y1 - y0],
    radius: Math.min(radius, width / 2, height / 2),
  };
}

function mount(canvas: HTMLCanvasElement, image: HTMLImageElement, night: boolean, liquid: boolean, native: boolean) {
  const main = canvas.closest("main");
  if (!main) return;
  const gl = canvas.getContext("webgl2", {
    alpha: native, antialias: false, stencil: false, depth: false, powerPreference: "low-power",
  });
  if (!gl || gl.isContextLost()) return;
  const program = glassProgram(gl, image, contentFragment);
  if (!program) return;
  const { loc } = program;
  const panel = loc("panel"), radius = loc("radius"), light = loc("light"), wave = loc("wave");
  gl.uniform1i(loc("night"), Number(night));
  gl.uniform1i(loc("liquid"), Number(liquid));
  gl.uniform1i(loc("nativeScene"), Number(native));
  // The photo pass is opaque. Fractional coverage on the rounded corners of
  // subsequent passes reveals that photo instead of a hard, aliased cutout.
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const visible = new Set<Element>();
  let view = canvas.getBoundingClientRect();
  let dirty = true;
  let frame = 0;
  let x = inactiveLight, y = inactiveLight, originX = 0, originY = 0, lastPress = -Infinity;
  const regions: Region[] = [];

  // Read layout only after a scroll or layout change. A ripple reuses these bounds.
  const measure = () => {
    dirty = false;
    view = canvas.getBoundingClientRect();
    const { width, height } = view;
    if (!width || !height) return;
    const scale = glassPixelScale(width, height, devicePixelRatio);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(loc("size"), width, height);
    const cover = Math.max(width / image.naturalWidth, height / image.naturalHeight);
    gl.uniform2f(loc("photoSize"), image.naturalWidth * cover, image.naturalHeight * cover);
    regions.length = 0;
    const clipped = new Map<Element, DOMRect>();
    for (const el of visible) {
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.position === "absolute") continue;
      const clips: DOMRect[] = [];
      let parent = el.closest(scrollPanes);
      while (parent) {
        const bounds = clipped.get(parent) ?? parent.getBoundingClientRect();
        clipped.set(parent, bounds);
        clips.push(bounds);
        parent = parent.parentElement?.closest(scrollPanes) ?? null;
      }
      const region = paneRegion(view, el.getBoundingClientRect(), parseFloat(style.borderTopLeftRadius) || 0, canvas, clips);
      if (region) regions.push(region);
    }
  };

  const draw = (now: number) => {
    frame = 0;
    if (document.hidden || gl.isContextLost()) return;
    if (dirty) measure();
    if (!view.width || !view.height) return;
    const elapsed = Math.max(0, (now - lastPress) / 1000);
    gl.uniform2f(light, x, y);
    gl.uniform3f(wave, originX, originY, Math.min(elapsed, 2));
    if (native) {
      // WKWebView 下方已有完整的原生雪景，透明画布只叠加弧面反光。
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else {
      gl.uniform1f(radius, -1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Scissor each draw to one visible rectangle. The fragment cost doesn't grow
    // with the length of the page, and independently scrolling reminders stay clipped.
    gl.enable(gl.SCISSOR_TEST);
    for (const region of regions) {
      gl.scissor(...region.scissor);
      gl.uniform4fv(panel, region.panel);
      gl.uniform1f(radius, region.radius);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.SCISSOR_TEST);
    if (!canvas.dataset.ready) canvas.dataset.ready = "webgl";
    if (elapsed < 1.8) queue();
  };
  function queue() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(draw);
  }
  function layout() {
    dirty = true;
    queue();
  }
  function clearLight() {
    if (x === inactiveLight) return;
    x = y = inactiveLight;
    queue();
  }
  function point(event: PointerEvent) {
    if (!event.isPrimary || !(event.target instanceof Element)) return;
    if (event.buttons && event.type === "pointermove") return;
    if (!event.target.closest(panes) ||
        event.target.closest("input, textarea, select, [contenteditable], .knowledge-scroll, .portrait-prose")) {
      clearLight();
      return;
    }
    x = event.clientX - view.left;
    y = event.clientY - view.top;
    if (event.type === "pointerdown") {
      originX = x;
      originY = y;
      lastPress = performance.now();
    }
    queue();
  }

  const resize = new ResizeObserver(layout);
  resize.observe(canvas);
  resize.observe(main);
  const intersection = new IntersectionObserver((entries) => {
    for (const item of entries) {
      if (item.isIntersecting && item.target.isConnected) {
        visible.add(item.target);
        resize.observe(item.target);
      } else {
        visible.delete(item.target);
        resize.unobserve(item.target);
      }
      item.target.toggleAttribute("data-refracted", visible.has(item.target));
    }
    layout();
  });
  function watch(node: Node, add: boolean) {
    if (!(node instanceof HTMLElement)) return;
    const targets = [...node.querySelectorAll(panes)];
    if (node.matches(panes) || visible.has(node)) targets.push(node);
    for (const el of targets) {
      if (add) intersection.observe(el);
      else {
        intersection.unobserve(el);
        resize.unobserve(el);
        visible.delete(el);
        el.removeAttribute("data-refracted");
      }
    }
    if (targets.length) layout();
  }
  watch(main, true);
  const changes = new MutationObserver((records) => {
    for (const record of records) {
      if (record.target instanceof Element && record.target.closest("[data-refracted], [contenteditable]")) continue;
      for (const node of record.removedNodes) watch(node, false);
      for (const node of record.addedNodes) watch(node, true);
    }
  });
  changes.observe(main, { childList: true, subtree: true });
  const events = new AbortController();
  const options = { passive: true, signal: events.signal };
  // Moving between screens can change the density without resizing the CSS box.
  function watchDensity() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => {
      watchDensity();
      layout();
    }, { once: true, signal: events.signal });
  }
  watchDensity();
  main.addEventListener("pointermove", point, options);
  main.addEventListener("pointerdown", point, options);
  main.addEventListener("pointerleave", clearLight, options);
  main.addEventListener("pointercancel", clearLight, options);
  main.addEventListener("animationend", (event) => {
    if (event.animationName === "route-in" || event.animationName === "mail-enter") layout();
  }, options);
  main.addEventListener("transitionend", (event) => {
    if (event.target instanceof Element && event.target.matches(".knowledge, .knowledge-sidebar")) layout();
  }, options);
  document.addEventListener("scroll", layout, options);
  main.addEventListener("scroll", (event) => {
    if (event.target instanceof Element && event.target.matches(scrollPanes)) layout();
  }, { ...options, capture: true });
  document.addEventListener("visibilitychange", layout, options);
  queue();
  return () => {
    events.abort();
    changes.disconnect();
    intersection.disconnect();
    resize.disconnect();
    cancelAnimationFrame(frame);
    for (const el of visible) el.removeAttribute("data-refracted");
    delete canvas.dataset.ready;
    program.dispose();
  };
}

export function ContentGlass({ theme, deck }: { theme: ResolvedTheme; deck: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const liquid = useGlassMode() === "liquid";
  useEffect(() => {
    const canvas = ref.current;
    const native = document.documentElement.hasAttribute("data-native-glass");
    if (!canvas || deck) return;
    if (native ? !liquid : theme !== "light" && theme !== "dark") return;
    const simple = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active)");
    const image = new Image();
    let dispose: (() => void) | undefined;
    const reset = () => {
      dispose?.();
      dispose = undefined;
    };
    const start = () => {
      reset();
      if (!simple.matches && !document.documentElement.hasAttribute("data-reduce-transparency") && image.naturalWidth) {
        dispose = mount(canvas, image, isDarkTheme(theme), liquid, native);
      }
    };
    const lost = (event: Event) => {
      event.preventDefault();
      reset();
    };
    simple.addEventListener("change", start);
    window.addEventListener("you-brain:transparency", start);
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", start);
    image.onload = start;
    image.src = landscape;
    return () => {
      image.onload = null;
      simple.removeEventListener("change", start);
      window.removeEventListener("you-brain:transparency", start);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", start);
      reset();
    };
  }, [theme, deck, liquid]);

  return (
    <div aria-hidden="true" className="content-backdrop">
      <div className="content-landscape"><canvas ref={ref} /></div>
    </div>
  );
}
