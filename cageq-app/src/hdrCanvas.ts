import type { Phosphor } from "./phosphor";

/**
 * Showing a phosphor's light above the display's white, on an HDR screen. WebGL can hold such
 * values (`Phosphor.setCeiling`) but has no way to show them; a WebGPU canvas has. So the picture
 * stays the phosphor's, and a second canvas over it shows a copy, made on the GPU every frame:
 * ~0.6 ms of CPU time a frame (measured 2026-12-19, WebView2 159, 2055 px square at 240 Hz, no frame
 * missed). The phosphor's own canvas is emptied once it's copied, and the HDR one is empty while
 * it's not in use, so both can stay on the page: nothing has to be shown or hidden, which a render
 * worker couldn't do in step with its drawing.
 *
 * Nothing of the page's here: TimeScope's render worker uses it too. Whether the screen is an HDR
 * one only the page can tell (hdrScreen.ts).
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
/** How long after not getting a device to ask again, ms. */
const RETRY_MS = 1000;
/** How long after losing one to leave the GPU alone, ms: asked for a new one at once after a crash of
 *  the GPU process, a render worker never got its WebGL back, and its scope stayed blank. */
const LOST_WAIT_MS = 3000;
/** How many times in a row it may fail before it's taken as not to be had: the driver can need a few
 *  seconds to come back. */
const MAX_TRIES = 10;

// One device for the page (and one for the worker), kept: making one takes far longer than a view
// switch may.
let device: Promise<GpuDevice | null> | null = null;

function getDevice(): Promise<GpuDevice | null> {
  if (!device) {
    const asked = (device = makeDevice());
    // Not kept if it failed: the next one to ask tries again.
    void asked.then((d) => {
      if (!d && device === asked) device = null;
    });
  }
  return device;
}

async function makeDevice(): Promise<GpuDevice | null> {
  try {
    const adapter = await (navigator as Navigator & { gpu?: Gpu }).gpu?.requestAdapter();
    const made = await adapter?.requestDevice();
    if (!made) return null;
    void made.lost.then((info) => {
      console.warn("[hdrCanvas] lost the WebGPU device:", info.reason, info.message);
      device = null;
    });
    return made;
  } catch (e) {
    console.warn("[hdrCanvas] no WebGPU device", e);
    return null;
  }
}

/** Makes the page's device ahead of time. The first one in the app holds up every window's drawing
 *  for ~450 ms (measured 2026-12-19: all of it in `requestAdapter`), so the main window asks for it
 *  at the start, not the first view that needs it. While the page keeps it, others take ~25 ms and
 *  hold nothing up, a render worker's and a pop-out's too. */
export function warmUpHdr(): void {
  void getDevice();
}

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export type HdrOutput = {
  /** Before the phosphor's `commit`: sets its ceiling, to `peak` (times white) if the frame goes to
   *  the HDR canvas, to white if not — it's turned off (`want`), isn't ready yet, or can't be had.
   *  `screen`: whether the screen is an HDR one at all. `backdrop`: the colour behind the canvases,
   *  0..255; on an HDR screen the phosphor needs it either way, for another view's HDR canvas on the
   *  page changes how this one's is blended (phosphor.ts's `shown`). */
  begin(phos: Phosphor, screen: boolean, want: boolean, peak: number, backdrop: readonly [number, number, number]): void;
  /** After it: moves the picture from the phosphor's canvas, `source`, to the HDR one. */
  end(source: AnyCanvas): void;
  /** What a resting loop has to draw again for (restLoop.ts's `inputs`). */
  state(): unknown;
  dispose(): void;
};

/** HDR output onto `target`, a canvas over the phosphor's with no other context. */
export function hdrOutput(target: AnyCanvas): HdrOutput {
  let made: { dev: GpuDevice; ctx: GpuContext } | null = null;
  let pending = false;
  let failed = false; // not to be had here: no more tries
  let retryAt = 0;
  let tries = 0;
  let disposed = false;
  let on = false;

  const make = async () => {
    pending = true;
    const dev = await getDevice();
    pending = false;
    if (disposed) return;
    if (!dev) {
      failed = ++tries >= MAX_TRIES;
      retryAt = performance.now() + RETRY_MS;
      return;
    }
    tries = 0;
    const ctx = target.getContext("webgpu" as "webgl") as unknown as GpuContext | null;
    if (!ctx) return void (failed = true);
    const configure = (d: GpuDevice) =>
      ctx.configure({
        device: d,
        format: "rgba16float",
        usage: COPY_DST | RENDER_ATTACHMENT, // both are what a copy from a canvas needs
        alphaMode: "premultiplied",
        colorSpace: "srgb",
        toneMapping: { mode: "extended" }, // values above 1 are brighter than white
      });
    try {
      configure(dev);
    } catch (e) {
      console.warn("[hdrCanvas] can't configure the canvas", e);
      return void (failed = true);
    }
    made = { dev, ctx };
    // A driver reset, mostly, and the browser's GPU process goes with it. After that this canvas never
    // shows anything again, whatever device it's given (tried: both scopes stayed blank), so it goes on
    // without HDR until the view is opened again, with a new canvas.
    void dev.lost.then(async () => {
      made = null;
      failed = true;
      // If only the device went, the last frame stays over the normal picture, and from a worker
      // nothing but a frame of another device empties it.
      await new Promise((r) => setTimeout(r, LOST_WAIT_MS));
      const next = disposed ? null : await getDevice();
      if (!next || disposed) return;
      configure(next);
      ctx.getCurrentTexture();
    });
  };
  // An empty frame: a texture not drawn to. (`unconfigure` empties the canvas too, but from a worker
  // that never reached the page, and the last HDR frame stayed over the normal picture.)
  const blank = () => void made?.ctx.getCurrentTexture();

  return {
    begin(phos, screen, want, peak, backdrop) {
      const behind = screen ? backdrop : null;
      const wasOn = on;
      on = screen && want && !failed;
      if (on && !made && !pending && performance.now() >= retryAt) void make();
      on &&= made !== null;
      if (phos.setCeiling?.(on ? peak : 1, behind) !== true && on) {
        failed = true;
        on = false;
        phos.setCeiling?.(1, behind);
      }
      if (wasOn && !on) blank();
    },
    end(source) {
      if (!on || !made || source.width === 0 || source.height === 0) return; // mid-layout
      if (target.width !== source.width) target.width = source.width;
      if (target.height !== source.height) target.height = source.height;
      made.dev.queue.copyExternalImageToTexture(
        { source },
        { texture: made.ctx.getCurrentTexture(), colorSpace: "srgb", premultipliedAlpha: true },
        [source.width, source.height],
      );
      const gl = source.getContext("webgl") as WebGLRenderingContext;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    state: () => made,
    dispose() {
      disposed = true;
      made?.ctx.unconfigure();
      made = null;
    },
  };
}
