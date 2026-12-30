import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, MouseEvent } from 'react';
import { rasterizeArea, type AreaTool, type Stroke } from './area';
import { AreaOverlay } from './AreaOverlay';
import { ColorPanel } from './ColorPanel';
import type { Swap } from './recolor';
import type { WorkerRequest, WorkerResponse } from './recolor.worker';
import { selectSimilar } from './wand';

const MAX_EDGE = 2400;

const PRESETS = [
  { name: 'White', hex: '#ffffff' },
  { name: 'Light gray', hex: '#b9bec4' },
  { name: 'Gunmetal', hex: '#4a4f57' },
  { name: 'Black', hex: '#1c1d20' },
  { name: 'Red', hex: '#c8202f' },
  { name: 'Yellow', hex: '#f2b90f' },
  { name: 'Green', hex: '#4f7a4a' },
  { name: 'Purple', hex: '#5b3a8c' },
];

const AREA_TOOLS: { tool: AreaTool; name: string }[] = [
  { tool: 'wand', name: 'Wand' },
  { tool: 'outline', name: 'Outline' },
  { tool: 'brush', name: 'Brush' },
  { tool: 'erase', name: 'Erase' },
];

const AREA_HINTS: Record<AreaTool, string> = {
  wand: 'Click a part to select the connected area of similar color. The slider adjusts your last click.',
  outline: 'Drag around a part of the image. You can add more than one.',
  brush: 'Paint over the parts to recolor.',
  erase: 'Paint over the parts to leave out.',
};

interface SwapLayer extends Swap {
  strokes: Stroke[];
}

type PanelMode = 'from' | 'to' | 'area';

interface LoadedImage {
  id: number;
  name: string;
  width: number;
  height: number;
  resized: boolean;
}

function decodeImage(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode failed'));
    img.src = url;
  });
}

/** Averages a small square so noise or JPEG artifacts don't skew the picked color. */
function sampleColor(canvas: HTMLCanvasElement, x: number, y: number): string | null {
  const left = Math.max(0, x - 1);
  const top = Math.max(0, y - 1);
  const { data } = canvas
    .getContext('2d')!
    .getImageData(left, top, Math.min(3, canvas.width - left), Math.min(3, canvas.height - top));
  const sum = [0, 0, 0];
  let alpha = 0;
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) sum[c] += data[i + c] * data[i + 3];
    alpha += data[i + 3];
  }
  if (alpha === 0) return null;
  return '#' + sum.map((v) => Math.round(v / alpha).toString(16).padStart(2, '0')).join('');
}

function OpenButton({ primary, onFile }: { primary?: boolean; onFile: (file?: File) => void }) {
  return (
    <label className={primary ? 'button primary' : 'button'}>
      Open image
      <input
        type="file"
        accept="image/*"
        onChange={(e) => {
          onFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </label>
  );
}

export function App() {
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [swaps, setSwaps] = useState<SwapLayer[]>([]);
  const [split, setSplit] = useState(0);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [panel, setPanel] = useState<{ id: number; mode: PanelMode } | null>(null);
  const [hoverColor, setHoverColor] = useState<string | null>(null);
  const [areaTool, setAreaTool] = useState<AreaTool>('outline');
  const [brushPercent, setBrushPercent] = useState(6);
  const [wandRange, setWandRange] = useState(30);

  const pickingId = panel?.mode === 'from' ? panel.id : null;
  const picking = pickingId !== null;
  const drawingId = panel?.mode === 'area' ? panel.id : null;
  const drawingSwap = swaps.find((s) => s.id === drawingId);
  // There is nothing to erase from an empty area.
  const activeTool = areaTool === 'erase' && !drawingSwap?.strokes.length ? 'brush' : areaTool;

  const beforeRef = useRef<HTMLCanvasElement>(null);
  const afterRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const imageIdRef = useRef(0);
  const nextSwapId = useRef(1);
  const busyRef = useRef(false);
  const queuedRef = useRef<WorkerRequest | null>(null);
  const sentAreasRef = useRef(new Map<number, Stroke[]>());
  const wandTimerRef = useRef(0);

  const requestRender = useCallback((request: WorkerRequest) => {
    // Only the newest request is kept while the worker is busy, so dragging a slider never builds a backlog.
    if (busyRef.current) {
      queuedRef.current = request;
      return;
    }
    busyRef.current = true;
    workerRef.current?.postMessage(request);
  }, []);

  const loadImage = useCallback(async (url: string, name: string) => {
    const id = ++imageIdRef.current;
    setError('');
    try {
      const img = await decodeImage(url);
      if (id !== imageIdRef.current) return;
      const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      const width = Math.max(1, Math.round(img.naturalWidth * scale));
      const height = Math.max(1, Math.round(img.naturalHeight * scale));

      for (const canvas of [beforeRef.current!, afterRef.current!]) {
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d', { willReadFrequently: true })!.drawImage(img, 0, 0, width, height);
      }
      const { data } = beforeRef.current!.getContext('2d')!.getImageData(0, 0, width, height);
      const message: WorkerRequest = { type: 'load', pixels: data };
      workerRef.current?.postMessage(message, [data.buffer]);
      sentAreasRef.current.clear();

      setSwaps([]);
      setPanel(null);
      setHoverColor(null);
      setSplit(0);
      setImage({ id, name, width, height, resized: scale < 1 });
    } catch {
      if (id === imageIdRef.current) {
        setError(`Couldn't open "${name}". Try a PNG, JPG or WebP image.`);
      }
    }
  }, []);

  useEffect(() => {
    const worker = new Worker(new URL('./recolor.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;
    busyRef.current = false;
    queuedRef.current = null;

    worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
      busyRef.current = false;
      const canvas = afterRef.current;
      if (canvas && data.imageId === imageIdRef.current) {
        canvas
          .getContext('2d')!
          .putImageData(new ImageData(data.pixels, canvas.width, canvas.height), 0, 0);
      }
      const queued = queuedRef.current;
      queuedRef.current = null;
      if (queued) requestRender(queued);
    };
    worker.onerror = () => {
      busyRef.current = false;
      setError('Something went wrong while recoloring. Reload the page and try again.');
    };

    return () => worker.terminate();
  }, [requestRender]);

  useEffect(() => {
    if (!image) return;
    for (const { id, areaOn, strokes } of swaps) {
      if (!areaOn || sentAreasRef.current.get(id) === strokes) continue;
      const mask = rasterizeArea(strokes, image.width, image.height);
      const message: WorkerRequest = { type: 'area', swapId: id, mask };
      workerRef.current?.postMessage(message, [mask.buffer]);
      sentAreasRef.current.set(id, strokes);
    }
    requestRender({
      type: 'render',
      imageId: image.id,
      swaps: swaps.map(({ strokes: _, ...swap }) => swap),
    });
  }, [image, swaps, requestRender]);

  const openFile = useCallback(
    async (file?: File) => {
      if (!file) return;
      const url = URL.createObjectURL(file);
      await loadImage(url, file.name);
      URL.revokeObjectURL(url);
    },
    [loadImage],
  );

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      const file = files.find((f) => f.type.startsWith('image/'));
      if (!file) {
        const target = event.target;
        if (target instanceof HTMLInputElement && target.type === 'text') return;
        setError("The clipboard doesn't contain an image. Copy an image, then paste again.");
        return;
      }
      event.preventDefault();
      void openFile(file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [openFile]);

  const addSwap = (from: string) =>
    setSwaps((list) => [
      ...list,
      {
        id: nextSwapId.current++,
        from,
        to: '#ffffff',
        tolerance: 30,
        shading: 100,
        areaOn: false,
        strokes: [],
      },
    ]);

  const updateSwap = (id: number, patch: Partial<SwapLayer>) =>
    setSwaps((list) => list.map((s) => (s.id === id ? { ...s, ...patch } : s)));

  const editStrokes = (id: number, edit: (strokes: Stroke[]) => Stroke[]) =>
    setSwaps((list) => list.map((s) => (s.id === id ? { ...s, strokes: edit(s.strokes) } : s)));

  const undoStroke = (id: number) =>
    editStrokes(id, (strokes) => (strokes.length > 0 ? strokes.slice(0, -1) : strokes));

  const selectWithWand = (x: number, y: number, range: number) => {
    const canvas = beforeRef.current!;
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const region = selectSimilar(pixels, x, y, range);
    return region && { tool: 'wand' as const, x, y, region };
  };

  const changeWandRange = (id: number, strokes: Stroke[], range: number) => {
    setWandRange(range);
    const last = strokes[strokes.length - 1];
    if (last?.tool !== 'wand') return;
    // Large selections take a moment, so wait for a pause instead of recalculating on every slider step.
    clearTimeout(wandTimerRef.current);
    wandTimerRef.current = window.setTimeout(() => {
      const stroke = selectWithWand(last.x, last.y, range);
      if (!stroke) return;
      editStrokes(id, (list) =>
        list[list.length - 1] === last ? [...list.slice(0, -1), stroke] : list,
      );
    }, 60);
  };

  const closePanel = () => {
    setPanel(null);
    setHoverColor(null);
  };

  const togglePanel = (id: number, mode: PanelMode) => {
    setPanel(panel?.id === id && panel.mode === mode ? null : { id, mode });
    setHoverColor(null);
  };

  const setAreaOn = (id: number, areaOn: boolean) => {
    updateSwap(id, { areaOn });
    if (areaOn) {
      setPanel({ id, mode: 'area' });
      setHoverColor(null);
    } else if (drawingId === id) {
      closePanel();
    }
  };

  const panelOpen = panel !== null;
  useEffect(() => {
    if (!panelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePanel();
      const undo = (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key === 'z';
      if (undo && drawingId !== null) {
        event.preventDefault();
        undoStroke(drawingId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [panelOpen, drawingId]);

  const colorAt = (event: MouseEvent<HTMLCanvasElement>) => {
    if (!image) return null;
    const box = event.currentTarget.getBoundingClientRect();
    const x = Math.floor(((event.clientX - box.left) / box.width) * image.width);
    const y = Math.floor(((event.clientY - box.top) / box.height) * image.height);
    return sampleColor(
      beforeRef.current!,
      Math.min(image.width - 1, Math.max(0, x)),
      Math.min(image.height - 1, Math.max(0, y)),
    );
  };

  const pickColor = (event: MouseEvent<HTMLCanvasElement>) => {
    const color = colorAt(event);
    if (!color) return;
    if (pickingId === null) {
      addSwap(color);
    } else {
      updateSwap(pickingId, { from: color });
      closePanel();
    }
  };

  const download = () => {
    afterRef.current!.toBlob((blob) => {
      if (!blob) {
        setError("Couldn't create the PNG. Try a smaller image.");
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${image!.name.replace(/\.[^.]+$/, '')}-recolor.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void openFile(event.dataTransfer.files[0]);
  };

  return (
    <div
      className={dragging ? 'app dragging' : 'app'}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <header>
        <h1>Gunpla Coloring</h1>
        <div className="actions">
          {image && <OpenButton onFile={openFile} />}
          <button className="button primary" onClick={download} disabled={!image}>
            Download PNG
          </button>
        </div>
      </header>

      <main>
        <section className="stage" aria-label="Image">
          {error && <p className="error" role="alert">{error}</p>}
          <div className="frame">
            {!image && (
              <div className="upload">
                <h2>Open an image to recolor</h2>
                <p>
                  Choose any PNG, JPG or WebP, drop it here, or paste it with Ctrl+V. It stays on
                  your device.
                </p>
                <OpenButton primary onFile={openFile} />
                <button
                  className="link"
                  onClick={() => void loadImage('./sample.svg', 'sample.svg')}
                >
                  Try the sample
                </button>
              </div>
            )}
            <div
              className="canvases"
              style={{ '--w': image?.width ?? 1, '--h': image?.height ?? 1 } as CSSProperties}
              hidden={!image}
            >
              <canvas
                ref={afterRef}
                className="after"
                onClick={pickColor}
                onMouseMove={(e) => {
                  if (picking) setHoverColor(colorAt(e));
                }}
                onMouseLeave={() => setHoverColor(null)}
              />
              <canvas
                ref={beforeRef}
                className="before"
                style={{ clipPath: `inset(0 ${picking ? 0 : 100 - split}% 0 0)` }}
              />
              {!picking && split > 0 && split < 100 && (
                <div className="divider" style={{ left: `${split}%` }} />
              )}
              {image && drawingSwap && (
                <AreaOverlay
                  key={drawingSwap.id}
                  width={image.width}
                  height={image.height}
                  strokes={drawingSwap.strokes}
                  tool={activeTool}
                  brushSize={(brushPercent / 100) * Math.max(image.width, image.height)}
                  onStroke={(stroke) => editStrokes(drawingSwap.id, (list) => [...list, stroke])}
                  onWand={(x, y) => {
                    const stroke = selectWithWand(x, y, wandRange);
                    if (stroke) editStrokes(drawingSwap.id, (list) => [...list, stroke]);
                  }}
                />
              )}
            </div>
          </div>
          <label className="compare" hidden={!image}>
            <span>Show original</span>
            <input
              type="range"
              min={0}
              max={100}
              value={split}
              onChange={(e) => setSplit(+e.target.value)}
            />
          </label>
          {image?.resized && (
            <p className="note">
              Large image: working at {image.width} × {image.height}, and the PNG will be that size.
            </p>
          )}
        </section>

        <aside aria-label="Color swaps">
          <h2>Color swaps</h2>
          {swaps.length === 0 && (
            <p className="empty">
              {image
                ? 'Click a color in the image to replace it everywhere.'
                : 'Your color swaps will appear here once an image is open.'}
            </p>
          )}
          <ul>
            {swaps.map((swap, index) => (
              <li key={swap.id}>
                <div className="pair">
                  <button
                    className="color-button"
                    aria-expanded={pickingId === swap.id}
                    title="Pick this color from the image"
                    onClick={() => togglePanel(swap.id, 'from')}
                  >
                    From
                    <span
                      className="swatch"
                      style={{
                        background: (pickingId === swap.id && hoverColor) || swap.from,
                      }}
                    />
                  </button>
                  <button
                    className="color-button"
                    aria-expanded={panel?.id === swap.id && panel.mode === 'to'}
                    title="Choose the new color"
                    onClick={() => togglePanel(swap.id, 'to')}
                  >
                    To
                    <span className="swatch" style={{ background: swap.to }} />
                  </button>
                  <button
                    className="remove"
                    aria-label={`Remove swap ${index + 1}`}
                    onClick={() => {
                      setSwaps((list) => list.filter((s) => s.id !== swap.id));
                      if (panel?.id === swap.id) closePanel();
                    }}
                  >
                    Remove
                  </button>
                </div>
                {panel?.id === swap.id && panel.mode !== 'area' && (
                  <div className="panel">
                    {panel.mode === 'from' && (
                      <p role="status">Click a color in the image, or set it here.</p>
                    )}
                    <ColorPanel
                      key={panel.mode}
                      color={swap[panel.mode]}
                      onChange={(hex) => updateSwap(swap.id, { [panel.mode]: hex })}
                    />
                  </div>
                )}
                <div className="presets">
                  {PRESETS.map((p) => (
                    <button
                      key={p.hex}
                      title={p.name}
                      aria-label={`Change to ${p.name.toLowerCase()}`}
                      aria-pressed={swap.to === p.hex}
                      style={{ background: p.hex }}
                      onClick={() => updateSwap(swap.id, { to: p.hex })}
                    />
                  ))}
                </div>
                <label className="slider">
                  <span>Color range</span>
                  <output>{swap.tolerance}</output>
                  <input
                    type="range"
                    aria-label="Color range"
                    min={5}
                    max={90}
                    value={swap.tolerance}
                    onChange={(e) => updateSwap(swap.id, { tolerance: +e.target.value })}
                  />
                </label>
                <label className="slider">
                  <span>Shading</span>
                  <output>{swap.shading}%</output>
                  <input
                    type="range"
                    aria-label="Shading"
                    min={0}
                    max={200}
                    value={swap.shading}
                    onChange={(e) => updateSwap(swap.id, { shading: +e.target.value })}
                  />
                </label>
                <div className="area-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={swap.areaOn}
                      onChange={(e) => setAreaOn(swap.id, e.target.checked)}
                    />
                    Only in a drawn area
                  </label>
                  {swap.areaOn && (
                    <button className="link" onClick={() => togglePanel(swap.id, 'area')}>
                      {drawingId === swap.id ? 'Done' : 'Edit area'}
                    </button>
                  )}
                </div>
                {swap.areaOn && swap.strokes.length === 0 && drawingId !== swap.id && (
                  <p className="area-hint">No area drawn yet, so this swap changes nothing.</p>
                )}
                {drawingId === swap.id && (
                  <div className="panel">
                    <p role="status">{AREA_HINTS[activeTool]}</p>
                    <div className="tools" role="group" aria-label="Drawing tool">
                      {AREA_TOOLS.map(({ tool, name }) => (
                        <button
                          key={tool}
                          aria-pressed={activeTool === tool}
                          disabled={tool === 'erase' && swap.strokes.length === 0}
                          onClick={() => setAreaTool(tool)}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                    {activeTool === 'wand' && (
                      <label className="slider">
                        <span>Wand range</span>
                        <output>{wandRange}</output>
                        <input
                          type="range"
                          aria-label="Wand range"
                          min={1}
                          max={100}
                          value={wandRange}
                          onChange={(e) => changeWandRange(swap.id, swap.strokes, +e.target.value)}
                        />
                      </label>
                    )}
                    {(activeTool === 'brush' || activeTool === 'erase') && (
                      <label className="slider">
                        <span>Brush size</span>
                        <output>{brushPercent}</output>
                        <input
                          type="range"
                          aria-label="Brush size"
                          min={1}
                          max={30}
                          value={brushPercent}
                          onChange={(e) => setBrushPercent(+e.target.value)}
                        />
                      </label>
                    )}
                    <div className="area-actions">
                      <button
                        className="link"
                        disabled={swap.strokes.length === 0}
                        onClick={() => undoStroke(swap.id)}
                      >
                        Undo
                      </button>
                      <button
                        className="link"
                        disabled={swap.strokes.length === 0}
                        onClick={() => editStrokes(swap.id, () => [])}
                      >
                        Clear area
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <button className="button" onClick={() => addSwap('#2457b8')} disabled={!image}>
            Add swap
          </button>
        </aside>
      </main>
    </div>
  );
}