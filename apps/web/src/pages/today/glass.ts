import { inactiveLight } from "../../components/glass-optics.js";
import { glassProgram } from "../../components/glass-program.js";
import { canvasGlass } from "./glass-fallback.js";
import { rainFragment, waterFragment } from "./glass-shaders.js";

export type GlassKind = "water" | "rain";

/** Match the centred cover crop and the stone garden's reframe in today-glass.css. */
export function photoFrame(kind: GlassKind, width: number, height: number, imageWidth: number, imageHeight: number) {
  const zoom = kind === "water" ? 1.16 : 1;
  const scale = Math.max(width / imageWidth, height / imageHeight) * zoom;
  return { width: scale * imageWidth, height: scale * imageHeight, shift: kind === "water" ? width * 0.07 : 0 };
}

function surface(canvas: HTMLCanvasElement, image: HTMLImageElement, kind: GlassKind) {
  const gl = canvas.getContext("webgl2", {
    alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power",
  });
  if (!gl) return canvasGlass(canvas, image, kind);
  const program = glassProgram(gl, image, kind === "water" ? waterFragment : rainFragment);
  if (!program) return;
  const { loc } = program;
  const clock = loc("clock"), input = loc("marks[0]"), light = loc("light");
  return {
    resize(width: number, height: number, radius: number, photo: ReturnType<typeof photoFrame>) {
      const dpr = Math.min(window.devicePixelRatio, 2);
      const w = Math.max(1, Math.round(width * dpr));
      const h = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(loc("size"), width, height);
      gl.uniform1f(loc("radius"), radius);
      gl.uniform2f(loc("texel"), 1 / photo.width, 1 / photo.height);
      gl.uniform2f(loc("offsetPx"), photo.shift, 0);
    },
    draw(time: number, marks: Float32Array, x: number, y: number) {
      gl.uniform1f(clock, time);
      gl.uniform2f(light, x, y);
      gl.uniform4fv(input, marks);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!canvas.dataset.ready) canvas.dataset.ready = "webgl";
    },
    dispose: program.dispose,
  };
}

// The UI and the photograph stay in the DOM. Only the small inset pane needs a renderer.
export function mountGlass(root: HTMLElement, kind: GlassKind) {
  const canvas = root.querySelector("canvas")!;
  const image = root.querySelector("img")!;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const marks = new Float32Array(12 * 4);
  const times = new Float64Array(12);
  const rain = kind === "rain";
  let renderer: ReturnType<typeof surface>;
  let width = 0, height = 0, x = inactiveLight, y = inactiveLight;
  let visible = false, frame = 0, last = 0, elapsed = 0;
  let next = 0, previous = -Infinity, recentX = 0, recentY = 0;
  function splash(px: number, py: number, strength: number, age = 0) {
    recentX = px;
    recentY = py;
    previous = elapsed - age;
    times[next] = previous;
    marks.set([px, py, age, strength], next * 4);
    next = (next + 1) % times.length;
  }
  function request() {
    if (renderer && visible && !document.hidden && !frame) frame = requestAnimationFrame(draw);
  }
  function draw(now: number) {
    frame = 0;
    if (!renderer || !visible || document.hidden || !width || !height) return;
    const moving = !motion.matches;
    if (rain && moving && now - last < 1000 / 30 - 1) {
      request();
      return;
    }
    if (moving && last) elapsed += Math.min(0.08, (now - last) / 1000);
    last = now;
    let active = false;
    for (let i = 0; i < times.length; i++) {
      const age = elapsed - times[i]!;
      marks[i * 4 + 2] = age;
      if (age > (rain ? 3.2 : 2.45)) marks[i * 4 + 3] = 0;
      if (marks[i * 4 + 3]) active = true;
    }
    renderer.draw(elapsed, marks, x, y);
    if (moving && (rain || active)) request();
    else last = 0;
  }
  function resize() {
    if (!renderer) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h || !image.clientWidth) return;
    if (width && height) {
      // Preserve existing waves while the sidebar changes the available space.
      if (x !== inactiveLight) {
        x *= w / width;
        y *= h / height;
      }
      recentX *= w / width;
      recentY *= h / height;
      for (let i = 0; i < marks.length; i += 4) {
        marks[i] = marks[i]! * w / width;
        marks[i + 1] = marks[i + 1]! * h / height;
      }
    } else {
      x = y = inactiveLight;
      if (!rain && !motion.matches) splash(w * 0.70, h * 0.52, 1.12, 0.29);
    }
    width = w;
    height = h;
    const radius = parseFloat(getComputedStyle(canvas.parentElement!).borderTopLeftRadius);
    const photo = photoFrame(kind, image.clientWidth, image.clientHeight, image.naturalWidth, image.naturalHeight);
    renderer.resize(width, height, radius, photo);
    // Resizing clears the backing store. Paint before the ResizeObserver callback
    // returns, including when reduced motion has stopped the animation loop.
    renderer.draw(elapsed, marks, x, y);
    request();
  }
  function motionChanged() {
    last = 0;
    marks.fill(0);
    previous = -Infinity;
    width = height = 0;
    resize();
  }
  let pressAt: PointerEvent | null = null;
  let dragged = false;
  function allowTap(event: MouseEvent) {
    // Keep keyboard activation (detail 0) and normal stat clicks intact.
    if (dragged && event.detail > 0) {
      event.preventDefault();
      event.stopPropagation();
    }
    pressAt = null;
    dragged = false;
  }
  function pointer(event: PointerEvent) {
    if (event.type === "pointerdown") {
      pressAt = event;
      dragged = false;
    }
    if (!event.isPrimary || motion.matches || !renderer) return;
    if (pressAt && event.buttons && Math.hypot(event.clientX - pressAt.clientX, event.clientY - pressAt.clientY) > 7) {
      dragged = true;
    }
    const rect = canvas.getBoundingClientRect();
    x = (event.clientX - rect.left) * width / rect.width;
    y = (event.clientY - rect.top) * height / rect.height;
    const press = event.type === "pointerdown";
    const distance = Math.hypot(x - recentX, y - recentY);
    if (rain && !press && distance > 26 && distance < 150 && elapsed - previous < 0.15) {
      splash((x + recentX) / 2, (y + recentY) / 2, 1);
      splash(x, y, 1);
    }
    if (press || (distance >= (rain ? 7 : 16) && elapsed - previous >= (rain ? 0.018 : 0.055))) {
      splash(x, y, press ? 1.35 : rain ? 1 : 0.71);
    }
    request();
  }
  function clearLight() {
    if (x === inactiveLight) return;
    x = y = inactiveLight;
    request();
  }
  function start() {
    if (!visible || document.hidden || !image.naturalWidth) {
      last = 0;
      return;
    }
    if (!renderer) {
      renderer = surface(canvas, image, kind);
      resize();
    } else request();
  }
  function lost(event: Event) {
    event.preventDefault();
    delete canvas.dataset.ready;
    renderer = undefined;
  }
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting === true;
    start();
  });
  visibility.observe(root);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  observer.observe(image);
  root.addEventListener("click", allowTap, true);
  root.addEventListener("pointermove", pointer);
  root.addEventListener("pointerdown", pointer);
  root.addEventListener("pointerleave", clearLight);
  root.addEventListener("pointercancel", clearLight);
  image.addEventListener("load", start);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", start);
  document.addEventListener("visibilitychange", start);
  motion.addEventListener("change", motionChanged);
  return () => {
    cancelAnimationFrame(frame);
    visibility.disconnect();
    observer.disconnect();
    root.removeEventListener("click", allowTap, true);
    root.removeEventListener("pointermove", pointer);
    root.removeEventListener("pointerdown", pointer);
    root.removeEventListener("pointerleave", clearLight);
    root.removeEventListener("pointercancel", clearLight);
    image.removeEventListener("load", start);
    canvas.removeEventListener("webglcontextlost", lost);
    canvas.removeEventListener("webglcontextrestored", start);
    document.removeEventListener("visibilitychange", start);
    motion.removeEventListener("change", motionChanged);
    renderer?.dispose();
  };
}
