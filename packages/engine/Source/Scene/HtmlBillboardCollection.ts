import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Color,
  defined,
  destroyObject,
} from "@cesium/core";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import {
  updateWebGLHtmlBillboardCollection,
  destroyWebGLHtmlBillboardCollectionResources,
  getWebGLHtmlBillboardCollectionStatistics,
} from "../Renderer/WebGLHtmlBillboardRenderer.js";

function ensureWebGLHtmlBillboardRenderer(context: {
  getFeatureRenderer: (key: number) => unknown;
  registerFeatureRenderer: (key: number, impl: unknown) => void;
}) {
  let fr = context.getFeatureRenderer(
    FeatureRendererKey.HTML_BILLBOARD_COLLECTION,
  );
  if (!fr) {
    context.registerFeatureRenderer(
      FeatureRendererKey.HTML_BILLBOARD_COLLECTION,
      {
        update: updateWebGLHtmlBillboardCollection,
        destroy: destroyWebGLHtmlBillboardCollectionResources,
        getStatistics: getWebGLHtmlBillboardCollectionStatistics,
      },
    );
    fr = context.getFeatureRenderer(
      FeatureRendererKey.HTML_BILLBOARD_COLLECTION,
    );
  }
  return fr as {
    update: (primitive: HtmlBillboardCollection, frameState: unknown) => void;
    destroy: (primitive: HtmlBillboardCollection) => void;
    getStatistics?: (primitive: HtmlBillboardCollection) => unknown;
  };
}

export interface HtmlBillboardOptions {
  id?: string;
  position: Cartesian3;
  text?: string;
  html?: string;
  element?: unknown;
  width?: number;
  height?: number;
  backgroundColor?: Color;
  textColor?: Color;
  borderColor?: Color;
  scale?: number;
  pixelOffset?: Cartesian2;
  show?: boolean;
}

export interface HtmlBillboardEntry {
  readonly id: string;
  position: Cartesian3;
  text: string;
  html: string;
  element: unknown;
  width: number;
  height: number;
  backgroundColor: Color;
  textColor: Color;
  borderColor: Color;
  scale: number;
  pixelOffset: Cartesian2;
  show: boolean;
  _dirty: boolean;
}

export interface RasterizedHtmlBillboardSurface {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly mode: "html-in-canvas" | "canvas2d" | "software-vector";
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

/**
 * Rasterizes an HTML billboard via Chromium's experimental `drawElementImage`
 * when available on a 2D canvas, falling back deterministically to taint-free
 * Canvas2D rounded badge + crisp text drawing or pure Uint8Array vector shading.
 */
export function rasterizeHtmlBillboardSurface(
  entry: HtmlBillboardEntry,
): RasterizedHtmlBillboardSurface {
  const w = Math.max(32, Math.min(1024, Math.round(entry.width)));
  const h = Math.max(16, Math.min(512, Math.round(entry.height)));
  const bgR = clampByte(entry.backgroundColor.red * 255);
  const bgG = clampByte(entry.backgroundColor.green * 255);
  const bgB = clampByte(entry.backgroundColor.blue * 255);
  const bgA = entry.backgroundColor.alpha;
  const bdR = clampByte(entry.borderColor.red * 255);
  const bdG = clampByte(entry.borderColor.green * 255);
  const bdB = clampByte(entry.borderColor.blue * 255);
  const txR = clampByte(entry.textColor.red * 255);
  const txG = clampByte(entry.textColor.green * 255);
  const txB = clampByte(entry.textColor.blue * 255);

  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function"
  ) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d") as
        | (CanvasRenderingContext2D & {
            drawElementImage?: (
              el: unknown,
              x: number,
              y: number,
              w?: number,
              h?: number,
            ) => void;
          })
        | null;
      if (ctx) {
        let mode: "html-in-canvas" | "canvas2d" = "canvas2d";
        if (entry.element && typeof ctx.drawElementImage === "function") {
          try {
            ctx.drawElementImage(entry.element, 0, 0, w, h);
            mode = "html-in-canvas";
          } catch {
            mode = "canvas2d";
          }
        }
        if (mode === "canvas2d") {
          ctx.clearRect(0, 0, w, h);
          const radius = Math.min(10, Math.floor(Math.min(w, h) * 0.25));
          ctx.fillStyle = `rgba(${bgR},${bgG},${bgB},${bgA})`;
          ctx.beginPath();
          ctx.roundRect(2, 2, w - 4, h - 4, radius);
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = `rgba(${bdR},${bdG},${bdB},${entry.borderColor.alpha})`;
          ctx.stroke();
          ctx.fillStyle = `rgba(${txR},${txG},${txB},${entry.textColor.alpha})`;
          ctx.font = `600 ${Math.max(12, Math.floor(h * 0.38))}px system-ui, sans-serif`;
          ctx.textBaseline = "middle";
          ctx.textAlign = "center";
          ctx.fillText(entry.text || "HTML", w * 0.5, h * 0.5, w - 16);
        }
        const img = ctx.getImageData(0, 0, w, h);
        const out = new Uint8Array(img.data.length);
        // Premultiply RGB by alpha so WebGPU and WebGL2 share identical blend behavior.
        for (let i = 0; i < img.data.length; i += 4) {
          const a = img.data[i + 3] / 255.0;
          out[i] = clampByte(img.data[i] * a);
          out[i + 1] = clampByte(img.data[i + 1] * a);
          out[i + 2] = clampByte(img.data[i + 2] * a);
          out[i + 3] = img.data[i + 3];
        }
        return { width: w, height: h, data: out, mode };
      }
    } catch {
      // Fall through cleanly to pure software rasterization when canvas2d is unavailable/tainted.
    }
  }

  // Deterministic Node/headless software rounded-badge rasterizer (premultiplied RGBA8).
  const data = new Uint8Array(w * h * 4);
  const aByte = clampByte(bgA * 255);
  const prBgR = clampByte(bgR * bgA);
  const prBgG = clampByte(bgG * bgA);
  const prBgB = clampByte(bgB * bgA);
  const glyphStartX = Math.max(8, Math.floor(w * 0.16));
  const glyphEndX = Math.min(w - 8, Math.floor(w * 0.84));
  const glyphY0 = Math.floor(h * 0.42);
  const glyphY1 = Math.ceil(h * 0.58);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const border = x < 2 || y < 2 || x >= w - 2 || y >= h - 2;
      const glyphBar =
        entry.text.length > 0 &&
        x >= glyphStartX &&
        x < glyphEndX &&
        y >= glyphY0 &&
        y < glyphY1 &&
        (x - glyphStartX) % 6 < 4;
      if (border) {
        data[idx] = bdR;
        data[idx + 1] = bdG;
        data[idx + 2] = bdB;
        data[idx + 3] = 255;
      } else if (glyphBar) {
        data[idx] = txR;
        data[idx + 1] = txG;
        data[idx + 2] = txB;
        data[idx + 3] = 255;
      } else {
        data[idx] = prBgR;
        data[idx + 1] = prBgG;
        data[idx + 2] = prBgB;
        data[idx + 3] = aByte;
      }
    }
  }
  return { width: w, height: h, data, mode: "software-vector" };
}

/**
 * Backend-agnostic double-precision ECEF HTML/Canvas2D vector billboard
 * collection routed through `FeatureRendererKey.HTML_BILLBOARD_COLLECTION`
 * across WebGPU and WebGL2.
 */
export class HtmlBillboardCollection {
  show: boolean;
  private readonly _billboards: HtmlBillboardEntry[] = [];
  private _idCounter = 0;
  _dirty = true;
  _boundingSphere: BoundingSphere | undefined = undefined;
  _webgpuState: unknown = undefined;
  _webglCache: unknown = undefined;
  private _isDestroyed = false;

  constructor(options?: { show?: boolean }) {
    this.show = options?.show ?? true;
  }

  get length(): number {
    return this._billboards.length;
  }

  get billboards(): readonly HtmlBillboardEntry[] {
    return this._billboards;
  }

  add(options: HtmlBillboardOptions): HtmlBillboardEntry {
    const id = options.id ?? `html_bb_${this._idCounter++}`;
    const entry: HtmlBillboardEntry = {
      id,
      position: Cartesian3.clone(options.position),
      text: options.text ?? "",
      html: options.html ?? "",
      element: options.element ?? null,
      width: options.width ?? 220,
      height: options.height ?? 56,
      backgroundColor: options.backgroundColor
        ? Color.clone(options.backgroundColor)
        : new Color(0.08, 0.14, 0.24, 0.88),
      textColor: options.textColor
        ? Color.clone(options.textColor)
        : Color.clone(Color.WHITE),
      borderColor: options.borderColor
        ? Color.clone(options.borderColor)
        : new Color(0.32, 0.72, 1.0, 0.95),
      scale: options.scale ?? 1.0,
      pixelOffset: options.pixelOffset
        ? Cartesian2.clone(options.pixelOffset)
        : new Cartesian2(0, 0),
      show: options.show ?? true,
      _dirty: true,
    };
    this._billboards.push(entry);
    this._dirty = true;
    return entry;
  }

  get(index: number): HtmlBillboardEntry | undefined {
    return this._billboards[index];
  }

  remove(entry: HtmlBillboardEntry): boolean {
    const idx = this._billboards.indexOf(entry);
    if (idx < 0) {
      return false;
    }
    this._billboards.splice(idx, 1);
    this._dirty = true;
    return true;
  }

  removeAll(): void {
    this._billboards.length = 0;
    this._dirty = true;
  }

  computeBoundingSphere(): BoundingSphere | undefined {
    const pts = this._billboards.filter((b) => b.show).map((b) => b.position);
    if (pts.length === 0) {
      this._boundingSphere = undefined;
      return undefined;
    }
    this._boundingSphere = BoundingSphere.fromPoints(
      pts,
      this._boundingSphere ?? new BoundingSphere(),
    );
    this._boundingSphere.radius = Math.max(this._boundingSphere.radius, 50.0);
    return this._boundingSphere;
  }

  update(frameState: {
    context?: {
      updateFeatureRenderer?: (
        key: number,
        prim: HtmlBillboardCollection,
        fs: unknown,
      ) => boolean;
      getFeatureRenderer?: (key: number) => unknown;
      registerFeatureRenderer?: (key: number, impl: unknown) => void;
    };
  }): void {
    if (this._isDestroyed || !this.show || this._billboards.length === 0) {
      return;
    }
    this.computeBoundingSphere();
    const ctx = frameState?.context;
    if (!ctx) {
      return;
    }
    if (typeof ctx.updateFeatureRenderer === "function") {
      if (
        !ctx.updateFeatureRenderer(
          FeatureRendererKey.HTML_BILLBOARD_COLLECTION,
          this,
          frameState,
        ) &&
        typeof ctx.getFeatureRenderer === "function" &&
        typeof ctx.registerFeatureRenderer === "function"
      ) {
        ensureWebGLHtmlBillboardRenderer({
          getFeatureRenderer: ctx.getFeatureRenderer.bind(ctx),
          registerFeatureRenderer: ctx.registerFeatureRenderer.bind(ctx),
        }).update(this, frameState);
      }
      return;
    }
    if (
      typeof ctx.getFeatureRenderer === "function" &&
      typeof ctx.registerFeatureRenderer === "function"
    ) {
      ensureWebGLHtmlBillboardRenderer({
        getFeatureRenderer: ctx.getFeatureRenderer.bind(ctx),
        registerFeatureRenderer: ctx.registerFeatureRenderer.bind(ctx),
      }).update(this, frameState);
    }
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._isDestroyed = true;
    const wgState = this._webgpuState as
      { destroy?: (p: HtmlBillboardCollection) => void } | undefined;
    if (wgState && typeof wgState.destroy === "function") {
      wgState.destroy(this);
    }
    if (defined(this._webglCache)) {
      destroyWebGLHtmlBillboardCollectionResources(this);
    }
    return destroyObject(this);
  }
}

export default HtmlBillboardCollection;
