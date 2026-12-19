import { useEffect, useState } from "react";

/**
 * Showing a phosphor's light above the display's white, on an HDR screen. WebGL can hold such
 * values (`Phosphor.setCeiling`) but has no way to show them; a WebGPU canvas has. So the picture
 * stays the phosphor's, and a second canvas over it shows a copy, made on the GPU every frame:
 * ~0.6 ms of CPU time a frame (measured 2026-12-19, WebView2 159, 2055 px square at 240 Hz, no frame
 * missed).
 */

// The little of WebGPU used here; TypeScript's DOM types don't have it yet.
type GpuTexture = object;
type GpuDevice = {
  readonly queue: { copyExternalImageToTexture(source: object, destination: object, size: readonly [number, number]): void };
  readonly lost: Promise<{ reason: string; message: string }>;
};
type GpuContext = { configure(config: object): void; unconfigure(): void; getCurrentTexture(): GpuTexture };
type Gpu = { requestAdapter(): Promise<{ requestDevice(): Promise<GpuDevice> } | null> };
const COPY_DST = 0x02;
const RENDER_ATTACHMENT = 0x10;

// One device for the window, kept: making one takes far longer than a view switch may.
let device: Promise<GpuDevice | null> | null = null;
const lostListeners = new Set<() => void>();
/** How long after losing the device (a driver reset) the views may ask for a new one, ms. */
const LOST_RETRY_MS = 1000;

async function makeDevice(): Promise<GpuDevice | null> {
  try {
    const adapter = await (navigator as Navigator & { gpu?: Gpu }).gpu?.requestAdapter();
    const made = await adapter?.requestDevice();
    if (!made) return null;
    void made.lost.then((info) => {
      console.warn("[hdrCanvas] lost the WebGPU device:", info.reason, info.message);
      device = null;
      setTimeout(() => lostListeners.forEach((f) => f()), LOST_RETRY_MS);
    });
    return made;
  } catch (e) {
    console.warn("[hdrCanvas] no WebGPU device", e);
    return null;
  }
}

export type HdrCanvas = {
  /** Copy `source` onto the HDR canvas, in the frame `source` was drawn in. */
  show(source: HTMLCanvasElement): void;
  dispose(): void;
};

/** An HDR canvas on `target` (which must have no other context), or null where there's no WebGPU. */
export async function createHdrCanvas(target: HTMLCanvasElement): Promise<HdrCanvas | null> {
  const dev = await (device ??= makeDevice());
  const ctx = dev && (target.getContext("webgpu") as unknown as GpuContext | null);
  if (!dev || !ctx) return null;
  try {
    ctx.configure({
      device: dev,
      format: "rgba16float",
      usage: COPY_DST | RENDER_ATTACHMENT, // both are what a copy from a canvas needs
      alphaMode: "premultiplied",
      colorSpace: "srgb",
      toneMapping: { mode: "extended" }, // values above 1 are brighter than white
    });
  } catch (e) {
    console.warn("[hdrCanvas] can't configure the canvas", e);
    return null;
  }
  return {
    show(source) {
      if (source.width === 0 || source.height === 0) return; // mid-layout
      if (target.width !== source.width) target.width = source.width;
      if (target.height !== source.height) target.height = source.height;
      dev.queue.copyExternalImageToTexture(
        { source },
        { texture: ctx.getCurrentTexture(), colorSpace: "srgb", premultipliedAlpha: true },
        [source.width, source.height],
      );
    },
    dispose: () => ctx.unconfigure(),
  };
}

/** Counts up when the WebGPU device is gone and every HDR canvas has to be made anew. */
export function useHdrDeviceEpoch(): number {
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setEpoch((n) => n + 1);
    lostListeners.add(bump);
    return () => void lostListeners.delete(bump);
  }, []);
  return epoch;
}

/** Whether the window is on a screen with HDR turned on in Windows. Follows it: it's also false for
 *  a moment after the app starts, until the browser has asked the screen. */
export function useHdrScreen(): boolean {
  const [query] = useState(() => window.matchMedia("(dynamic-range: high)"));
  const [hdr, setHdr] = useState(query.matches);
  useEffect(() => {
    const update = () => setHdr(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return hdr;
}
