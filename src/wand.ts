import type { Region } from './area';
import { rgbToOklab } from './recolor';

// Lightness counts for less than hue, so shading on one part stays in the same selection.
const LIGHTNESS_WEIGHT = 0.5;
const DISTANCE_PER_STEP = 0.004;

/** Selects the pixels connected to (x, y) whose color is close to the color there. */
export function selectSimilar(
  { data, width, height }: ImageData,
  x: number,
  y: number,
  range: number,
): Region | null {
  const seed = [0, 0, 0];
  let samples = 0;
  for (let sy = Math.max(0, y - 1); sy <= Math.min(height - 1, y + 1); sy++) {
    for (let sx = Math.max(0, x - 1); sx <= Math.min(width - 1, x + 1); sx++) {
      const p = (sy * width + sx) * 4;
      if (data[p + 3] < 128) continue;
      const lab = rgbToOklab(data[p], data[p + 1], data[p + 2]);
      for (let c = 0; c < 3; c++) seed[c] += lab[c];
      samples++;
    }
  }
  const start = y * width + x;
  if (samples === 0 || data[start * 4 + 3] < 128) return null;
  const [L, a, b] = seed.map((v) => v / samples);
  const limit = (range * DISTANCE_PER_STEP) ** 2;

  const seen = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let tail = 1;
  queue[0] = start;
  seen[start] = 1;
  let left = x;
  let right = x;
  let top = y;
  let bottom = y;

  const visit = (n: number) => {
    if (seen[n]) return;
    seen[n] = 1;
    const p = n * 4;
    if (data[p + 3] < 128) return;
    const lab = rgbToOklab(data[p], data[p + 1], data[p + 2]);
    const dL = (lab[0] - L) * LIGHTNESS_WEIGHT;
    const da = lab[1] - a;
    const db = lab[2] - b;
    if (dL * dL + da * da + db * db <= limit) queue[tail++] = n;
  };

  for (let head = 0; head < tail; head++) {
    const n = queue[head];
    const px = n % width;
    const py = (n - px) / width;
    if (px < left) left = px;
    if (px > right) right = px;
    if (py < top) top = py;
    if (py > bottom) bottom = py;
    if (px > 0) visit(n - 1);
    if (px < width - 1) visit(n + 1);
    if (py > 0) visit(n - width);
    if (py < height - 1) visit(n + width);
  }

  const w = right - left + 1;
  const h = bottom - top + 1;
  const pixels = new ImageData(w, h);
  for (let i = 0; i < tail; i++) {
    const n = queue[i];
    const px = n % width;
    pixels.data[(((n - px) / width - top) * w + px - left) * 4 + 3] = 255;
  }
  const exact = document.createElement('canvas');
  exact.width = w;
  exact.height = h;
  exact.getContext('2d')!.putImageData(pixels, 0, 0);

  // Growing slightly covers the blended pixels along the edge, which would otherwise keep the old color.
  const grow = Math.max(1, Math.round(Math.max(width, height) / 800));
  const canvas = document.createElement('canvas');
  canvas.width = w + grow * 2;
  canvas.height = h + grow * 2;
  const ctx = canvas.getContext('2d')!;
  for (const dx of [0, grow, grow * 2]) {
    for (const dy of [0, grow, grow * 2]) ctx.drawImage(exact, dx, dy);
  }
  return { canvas, left: left - grow, top: top - grow };
}
