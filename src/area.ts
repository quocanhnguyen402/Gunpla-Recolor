export type AreaTool = 'wand' | 'outline' | 'brush' | 'erase';

/** Part of the image, with selected pixels opaque. */
export interface Region {
  canvas: HTMLCanvasElement;
  left: number;
  top: number;
}

export interface WandStroke {
  tool: 'wand';
  x: number;
  y: number;
  region: Region;
}

export interface PathStroke {
  tool: Exclude<AreaTool, 'wand'>;
  /** Brush diameter in image pixels. */
  size: number;
  /** Flat x, y pairs in image pixels. */
  points: number[];
}

export type Stroke = WandStroke | PathStroke;

type Context = CanvasRenderingContext2D;

export function drawStrokes(ctx: Context, strokes: Stroke[]) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const stroke of strokes) {
    if (stroke.tool === 'wand') {
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(stroke.region.canvas, stroke.region.left, stroke.region.top);
      continue;
    }
    const { tool, size, points } = stroke;
    ctx.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    ctx.beginPath();
    ctx.moveTo(points[0], points[1]);
    // The tiny offset makes a single click leave a dot; browsers may skip zero-length lines.
    if (points.length === 2) ctx.lineTo(points[0] + 0.01, points[1]);
    for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
    if (tool === 'outline') {
      ctx.fill();
    } else {
      ctx.lineWidth = size;
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'source-over';
}

/** One coverage byte per image pixel: 0 is outside the area, 255 is fully inside. */
export function rasterizeArea(strokes: Stroke[], width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  if (strokes.length === 0) return mask;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  drawStrokes(ctx, strokes);
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let n = 0; n < mask.length; n++) mask[n] = data[n * 4 + 3];
  return mask;
}
