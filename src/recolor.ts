export interface Swap {
  id: number;
  from: string;
  to: string;
  /** Hue range in degrees for colors; lightness range for white/gray/black. */
  tolerance: number;
  /** Percentage of the original light and shadow to keep. */
  shading: number;
  /** When true, only the drawn area is recolored; otherwise the whole image is. */
  areaOn: boolean;
}

type Triple = [number, number, number];

const NEUTRAL_CHROMA = 0.04;
// Leaves room above a pure white target so highlights stay visible.
const MAX_TARGET_LIGHTNESS = 0.96;

const TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

const SRGB_STEPS = 8192;
const TO_SRGB = Uint8Array.from({ length: SRGB_STEPS + 1 }, (_, i) => {
  const c = i / SRGB_STEPS;
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));
});

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

function smoothstep(lo: number, hi: number, v: number) {
  const t = clamp01((v - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
}

export function rgbToOklab(r: number, g: number, b: number): Triple {
  const lr = TO_LINEAR[r];
  const lg = TO_LINEAR[g];
  const lb = TO_LINEAR[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToLinear(L: number, a: number, b: number): Triple {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (rgb: Triple) => rgb.every((v) => v >= -0.002 && v <= 1.002);

/** Reduces chroma, not hue, when a shaded color cannot be shown on screen. */
function oklabToRgb(L: number, a: number, b: number): Triple {
  let rgb = oklabToLinear(L, a, b);
  for (let i = 0; i < 8 && !inGamut(rgb); i++) {
    a *= 0.85;
    b *= 0.85;
    rgb = oklabToLinear(L, a, b);
  }
  return [
    TO_SRGB[Math.round(clamp01(rgb[0]) * SRGB_STEPS)],
    TO_SRGB[Math.round(clamp01(rgb[1]) * SRGB_STEPS)],
    TO_SRGB[Math.round(clamp01(rgb[2]) * SRGB_STEPS)],
  ];
}

function hexToOklab(hex: string): Triple {
  const n = parseInt(hex.slice(1), 16);
  return rgbToOklab((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

export function imageToOklab(pixels: Uint8ClampedArray): Float32Array {
  const lab = new Float32Array((pixels.length / 4) * 3);
  for (let p = 0, i = 0; p < pixels.length; p += 4, i += 3) {
    const [L, a, b] = rgbToOklab(pixels[p], pixels[p + 1], pixels[p + 2]);
    lab[i] = L;
    lab[i + 1] = a;
    lab[i + 2] = b;
  }
  return lab;
}

function matchWeight(L: number, a: number, b: number, from: Triple, tolerance: number) {
  const chroma = Math.hypot(a, b);
  const fromChroma = Math.hypot(from[1], from[2]);

  if (fromChroma < NEUTRAL_CHROMA) {
    const range = tolerance / 150;
    const distance = Math.hypot(L - from[0], chroma * 3);
    return 1 - smoothstep(range * 0.7, range * 1.15, distance);
  }

  const gate = Math.min(0.06, fromChroma * 0.4);
  if (chroma <= gate * 0.4) return 0;
  // White parts reflecting a nearby color are tinted only slightly for how bright they are.
  const tintGate = Math.min(0.07, (fromChroma / from[0]) * 0.6);
  // Near-black pixels carry random hue noise rather than a real color.
  const darkGate = Math.min(0.2, from[0] * 0.7);
  const colored =
    smoothstep(tintGate * 0.55, tintGate, chroma / L) * smoothstep(darkGate * 0.5, darkGate, L);
  if (colored === 0) return 0;
  const cos = (a * from[1] + b * from[2]) / (chroma * fromChroma);
  const degrees = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
  return (
    (1 - smoothstep(tolerance * 0.7, tolerance * 1.15, degrees)) *
    smoothstep(gate * 0.4, gate, chroma) *
    colored
  );
}

/** Median lightness and mean chroma of the matched area, so results don't depend on the exact pixel clicked. */
function measureArea(lab: Float32Array, pixels: Uint8ClampedArray, weights: Float32Array) {
  const histogram = new Float64Array(256);
  let total = 0;
  let chromaSum = 0;
  for (let n = 0; n < weights.length; n++) {
    const w = weights[n] * pixels[n * 4 + 3];
    if (w === 0) continue;
    histogram[Math.round(clamp01(lab[n * 3]) * 255)] += w;
    chromaSum += Math.hypot(lab[n * 3 + 1], lab[n * 3 + 2]) * w;
    total += w;
  }
  if (total === 0) return null;
  let seen = 0;
  let bin = 0;
  while (bin < 255 && (seen += histogram[bin]) < total / 2) bin++;
  return { lightness: Math.max(bin / 255, 0.01), chroma: chromaSum / total };
}

export function recolor(
  pixels: Uint8ClampedArray,
  lab: Float32Array,
  swaps: Swap[],
  masks: Map<number, Uint8Array>,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels);
  const weights = new Float32Array(pixels.length / 4);

  for (const swap of swaps) {
    const mask = swap.areaOn ? masks.get(swap.id) : undefined;
    if (swap.areaOn && !mask) continue;
    const from = hexToOklab(swap.from);
    const to = hexToOklab(swap.to);
    const neutralSource = Math.hypot(from[1], from[2]) < NEUTRAL_CHROMA;

    for (let n = 0, i = 0; n < weights.length; n++, i += 3) {
      const coverage = mask ? mask[n] / 255 : 1;
      weights[n] =
        coverage === 0
          ? 0
          : coverage * matchWeight(lab[i], lab[i + 1], lab[i + 2], from, swap.tolerance);
    }
    const area = measureArea(lab, pixels, weights);
    if (!area) continue;

    const targetL = Math.min(to[0], MAX_TARGET_LIGHTNESS);
    const shading = swap.shading / 100;
    // Slopes are capped at 1 so image noise is never amplified, and fit the remaining range to avoid clipping.
    const shadowSlope = Math.min(1, targetL / area.lightness) * shading;
    const highlightSlope = Math.min(1, (1 - targetL) / Math.max(1 - area.lightness, 0.01)) * shading;

    for (let n = 0, i = 0, p = 0; n < weights.length; n++, i += 3, p += 4) {
      const w = weights[n];
      if (w === 0) continue;
      const delta = lab[i] - area.lightness;
      const L = clamp01(targetL + delta * (delta < 0 ? shadowSlope : highlightSlope));
      const saturation = neutralSource
        ? 1
        : Math.min(1.2, Math.hypot(lab[i + 1], lab[i + 2]) / area.chroma);
      const rgb = oklabToRgb(L, to[1] * saturation, to[2] * saturation);
      out[p] += (rgb[0] - out[p]) * w;
      out[p + 1] += (rgb[1] - out[p + 1]) * w;
      out[p + 2] += (rgb[2] - out[p + 2]) * w;
    }
  }
  return out;
}