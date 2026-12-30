import { imageToOklab, recolor, type Swap } from './recolor';

export type WorkerRequest =
  | { type: 'load'; pixels: Uint8ClampedArray }
  | { type: 'area'; swapId: number; mask: Uint8Array }
  | { type: 'render'; imageId: number; swaps: Swap[] };

export interface WorkerResponse {
  imageId: number;
  pixels: Uint8ClampedArray;
}

const post = self.postMessage as (message: WorkerResponse, transfer: Transferable[]) => void;

let pixels = new Uint8ClampedArray();
let lab = new Float32Array();
const masks = new Map<number, Uint8Array>();

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === 'load') {
    pixels = data.pixels;
    lab = imageToOklab(pixels);
    masks.clear();
    return;
  }
  if (data.type === 'area') {
    masks.set(data.swapId, data.mask);
    return;
  }
  for (const id of masks.keys()) {
    if (!data.swaps.some((swap) => swap.id === id)) masks.delete(id);
  }
  const result = recolor(pixels, lab, data.swaps, masks);
  post({ imageId: data.imageId, pixels: result }, [result.buffer]);
};