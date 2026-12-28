import type { GlassKind } from "./glass.js";

// Precompute the crest and the following ripples at half-pixel intervals.
// Only the expanding annulus needs to be sampled on each frame.
const wave = Float32Array.from({ length: 196 }, (_, i) => {
  const d = i / 2 - 74;
  return 16 * Math.cos(d * (0.267 - 0.00086 * d)) * Math.exp(-(((d + 12) / 31) ** 2));
});

function refract(original: ImageData, next: ImageData, marks: Float32Array) {
  const { width: w, height: h, data } = original;
  const result = next.data;
  result.set(data);
  for (let i = 0; i < marks.length; i += 4) {
    const cx = marks[i]!, cy = marks[i + 1]!, age = marks[i + 2]!, power = marks[i + 3]!;
    if (!power || age > 2) continue;
    const amplitude = power * Math.exp(-1.52 * age);
    const radius = age * 162;
    const outside = radius + 24;
    const inside = Math.max(radius - 74, 0);
    const left = Math.max(0, Math.floor(cx - outside));
    const right = Math.min(w, cx + outside);
    for (let y = Math.max(0, Math.floor(cy - outside)); y < Math.min(h, cy + outside); y++) {
      const dy = y - cy;
      for (let x = left; x < right; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 >= outside * outside || d2 <= inside * inside) continue;
        const distance = Math.sqrt(d2);
        const slope = wave[Math.floor((distance - radius + 74) * 2)]! * amplitude;
        const offset = slope / Math.max(distance, 9);
        const sx = Math.round(x + offset * dx), sy = Math.round(y + offset * dy);
        if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
        const from = 4 * (sy * w + sx), to = 4 * (y * w + x);
        const light = 0.35 * slope * slope - (dx + dy) * offset * 1.9;
        for (let c = 0; c < 3; c++) result[to + c] = data[from + c]! + light;
      }
    }
  }
}

// A small 1x surface for WebViews with hardware acceleration or WebGL disabled.
// Sample the same crop as the shader and move only the wet parts of the pane.
export function canvasGlass(canvas: HTMLCanvasElement, image: HTMLImageElement, kind: GlassKind) {
  const ctx = canvas.getContext("2d");
  const base = document.createElement("canvas").getContext("2d");
  const mist = document.createElement("canvas").getContext("2d");
  if (!ctx || !base || !mist) return;
  const rain = kind === "rain";
  let original: ImageData, next: ImageData;

  const bead = (layer: CanvasRenderingContext2D, x: number, y: number, r: number) => {
    layer.save();
    layer.translate(x, y);
    layer.scale(1, 1.2);
    layer.beginPath();
    layer.arc(0, 0, r, 0, Math.PI * 2);
    layer.clip();
    layer.rotate(Math.PI);
    layer.drawImage(base.canvas, -r, -r, 2 * r, 2 * r);
    const tint = layer.createRadialGradient(0, -r * 0.37, 0, 0, 0, r);
    tint.addColorStop(0, "#e7f5ffd4");
    tint.addColorStop(0.78, "#00051d44");
    tint.addColorStop(1, "#ffffff8f");
    layer.fillStyle = tint;
    layer.fill();
    layer.fillStyle = "white";
    layer.fillRect(r * 0.07, r * 0.26, r * 0.42, r * 0.36);
    layer.restore();
  };

  return {
    resize(w: number, h: number, _radius: number, photo: { width: number; height: number; shift: number }) {
      for (const el of [canvas, base.canvas, mist.canvas]) {
        el.width = w;
        el.height = h;
      }
      base.drawImage(image, (w - photo.width) / 2 + photo.shift, (h - photo.height) / 2, photo.width, photo.height);
      if (!rain) {
        original = base.getImageData(0, 0, w, h);
        next = ctx.createImageData(w, h);
        return;
      }
      mist.filter = "blur(3px)";
      mist.drawImage(base.canvas, -3, -3, w + 6, h + 6);
      mist.filter = "none";
      mist.fillStyle = "#b3c8f433";
      mist.fillRect(0, 0, w, h);
      // A stable distribution prevents flashing when a sidebar resize re-crops the image.
      let seed = 23;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let i = 0; i < w * h / 215; i++) {
        bead(mist, random() * w, random() * h * 0.57, 0.25 + 2.52 * random() ** 4);
      }
    },
    draw(time: number, marks: Float32Array) {
      const { width: w, height: h } = canvas;
      if (rain) {
        ctx.drawImage(mist.canvas, 0, 0);
        for (let i = 0; i < 4; i++) {
          const y = (time * (14 + i * 4) + h * i * 0.28) % h;
          if (y < h * 0.6) bead(ctx, w * (0.14 + i * 0.236) + Math.cos(y / 12), y, 2.6 + i * 0.58);
        }
        ctx.save();
        ctx.globalCompositeOperation = "destination-out";
        for (let i = 0; i < marks.length; i += 4) {
          if (!marks[i + 3]) continue;
          const x = marks[i]!, y = marks[i + 1]!, age = marks[i + 2]!;
          const brush = ctx.createRadialGradient(x, y, 12, x, y, 40);
          brush.addColorStop(0, "white");
          brush.addColorStop(1, "transparent");
          ctx.fillStyle = brush;
          ctx.globalAlpha = Math.min(1, (3.2 - age) / 2.5);
          ctx.fillRect(x - 40, y - 40, 80, 80);
        }
        ctx.restore();
      } else {
        refract(original, next, marks);
        ctx.putImageData(next, 0, 0);
      }
      if (!canvas.dataset.ready) canvas.dataset.ready = "canvas";
    },
    dispose() { base.canvas.width = mist.canvas.width = 0; },
  };
}
