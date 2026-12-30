import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { PointerEvent } from 'react';
import { drawStrokes, type AreaTool, type PathStroke, type Stroke } from './area';

const MAX_OVERLAY_EDGE = 1400;

interface Props {
  width: number;
  height: number;
  strokes: Stroke[];
  tool: AreaTool;
  brushSize: number;
  onStroke: (stroke: PathStroke) => void;
  onWand: (x: number, y: number) => void;
}

/** Drawing surface over the image. Dims everything outside the area and outlines its edge. */
export function AreaOverlay({
  width,
  height,
  strokes,
  tool,
  brushSize,
  onStroke,
  onWand,
}: Props) {
  const hasBrush = tool === 'brush' || tool === 'erase';
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layersRef = useRef<{ mask: HTMLCanvasElement; edge: HTMLCanvasElement } | null>(null);
  const liveRef = useRef<PathStroke | null>(null);
  const cursorRef = useRef<[number, number] | null>(null);
  const frameRef = useRef(0);

  const scale = Math.min(1, MAX_OVERLAY_EDGE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));

  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    layersRef.current ??= {
      mask: document.createElement('canvas'),
      edge: document.createElement('canvas'),
    };
    const { mask, edge } = layersRef.current;
    for (const c of [canvas, mask, edge]) {
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
    }
    const ctx = canvas.getContext('2d')!;
    const pixel = w / (canvas.clientWidth || w);
    const all = liveRef.current ? [...strokes, liveRef.current] : strokes;
    ctx.clearRect(0, 0, w, h);

    if (all.length > 0) {
      const maskCtx = mask.getContext('2d')!;
      maskCtx.setTransform(1, 0, 0, 1, 0, 0);
      maskCtx.clearRect(0, 0, w, h);
      maskCtx.setTransform(scale, 0, 0, scale, 0, 0);
      drawStrokes(maskCtx, all);

      ctx.fillStyle = 'rgb(0 0 0 / 0.5)';
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(mask, 0, 0);
      ctx.globalCompositeOperation = 'source-over';

      const edgeCtx = edge.getContext('2d')!;
      edgeCtx.globalCompositeOperation = 'source-over';
      edgeCtx.clearRect(0, 0, w, h);
      for (let i = 0; i < 8; i++) {
        const angle = (i * Math.PI) / 4;
        edgeCtx.drawImage(mask, Math.cos(angle) * pixel * 1.5, Math.sin(angle) * pixel * 1.5);
      }
      edgeCtx.globalCompositeOperation = 'destination-out';
      edgeCtx.drawImage(mask, 0, 0);
      edgeCtx.globalCompositeOperation = 'source-in';
      edgeCtx.fillStyle = '#fff';
      edgeCtx.fillRect(0, 0, w, h);
      ctx.drawImage(edge, 0, 0);
    }

    if (cursorRef.current && hasBrush) {
      const [x, y] = cursorRef.current;
      ctx.beginPath();
      ctx.arc(x * scale, y * scale, (brushSize / 2) * scale, 0, Math.PI * 2);
      ctx.lineWidth = pixel * 3;
      ctx.strokeStyle = '#000';
      ctx.stroke();
      ctx.lineWidth = pixel * 1.5;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    }
  }, [brushSize, h, hasBrush, scale, strokes, w]);

  const paintRef = useRef(paint);
  useLayoutEffect(() => {
    paintRef.current = paint;
    paint();
  }, [paint]);

  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  const schedulePaint = () => {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = requestAnimationFrame(() => paintRef.current());
  };

  const toImage = (event: { clientX: number; clientY: number }): [number, number] => {
    const box = canvasRef.current!.getBoundingClientRect();
    return [
      ((event.clientX - box.left) / box.width) * width,
      ((event.clientY - box.top) / box.height) * height,
    ];
  };

  const start = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (tool === 'wand') {
      const [x, y] = toImage(event);
      onWand(
        Math.min(width - 1, Math.max(0, Math.floor(x))),
        Math.min(height - 1, Math.max(0, Math.floor(y))),
      );
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    cursorRef.current = toImage(event);
    liveRef.current = { tool, size: brushSize, points: toImage(event) };
    schedulePaint();
  };

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!event.isPrimary || (!hasBrush && !liveRef.current)) return;
    cursorRef.current = toImage(event);
    if (liveRef.current) {
      const steps = event.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const step of steps.length > 0 ? steps : [event]) {
        liveRef.current.points.push(...toImage(step));
      }
    }
    schedulePaint();
  };

  const finish = (event: PointerEvent<HTMLCanvasElement>) => {
    const stroke = liveRef.current;
    if (!stroke || !event.isPrimary) return;
    liveRef.current = null;
    // An outline needs at least three points to enclose anything.
    if (stroke.tool === 'outline' && stroke.points.length < 6) schedulePaint();
    else onStroke(stroke);
  };

  return (
    <canvas
      ref={canvasRef}
      className={hasBrush ? 'overlay brush' : 'overlay'}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={() => {
        liveRef.current = null;
        schedulePaint();
      }}
      onPointerLeave={() => {
        cursorRef.current = null;
        schedulePaint();
      }}
    />
  );
}
