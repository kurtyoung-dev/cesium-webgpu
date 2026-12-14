/**
 * Off-thread / CPU RGBA8 baked-shadow de-lighting and vertical wall-sun
 * heuristic extractor for photogrammetry 3D Tiles textures. Lifts baked shadow
 * chrominance in RGB and packs inferred baked-sun visibility into alpha [0, 255]
 * so downstream WebGPU (`ModelPBRComplete.wgsl`) and WebGL2 (`LightingStageFS.glsl`)
 * shaders can cross-fade against live directional lighting and CSM shadows.
 *
 * @module TilesetPhotogrammetryDelighter
 */

import TaskProcessor from "../../Core/TaskProcessor.js";

export interface DelightPhotogrammetryOptions {
  shadowLiftStrength?: number;
  highlightClamp?: number;
  wallSunBias?: number;
}

const textureSourceRegistry = new WeakMap<object, unknown>();
// Owners (tilesets) with photogrammetry de-lighting enabled, held weakly so
// the list never keeps an owner alive. Decoded texture sources are retained
// only while at least one live, undestroyed owner is listed.
const activeDelighterOwners: WeakRef<object>[] = [];

function pruneDelighterOwners(): void {
  for (let i = activeDelighterOwners.length - 1; i >= 0; i--) {
    const owner = activeDelighterOwners[i].deref() as
      { isDestroyed?: () => boolean } | undefined;
    if (!owner || owner.isDestroyed?.() === true) {
      activeDelighterOwners.splice(i, 1);
    }
  }
}
const delitTextureSet = new WeakSet<object>();
const delitModelSet = new WeakSet<object>();
let sharedDelightProcessor: TaskProcessor | null = null;
let lastDelightExtractTimeMs = -1e9;
const DELIGHT_EXTRACT_MIN_INTERVAL_MS = 250.0;

function getDelightTaskProcessor(): TaskProcessor | null {
  if (typeof Worker === "undefined") {
    return null;
  }
  if (!sharedDelightProcessor) {
    sharedDelightProcessor = new TaskProcessor(
      "delightPhotogrammetryTexture",
      2,
    );
  }
  return sharedDelightProcessor;
}

/**
 * Records whether `owner` has photogrammetry de-lighting enabled. While no
 * owner is active, {@link registerDelightableTextureSource} retains nothing.
 * An owner is released when it sets `active = false`, when its
 * `isDestroyed()` returns true, or when it is garbage collected.
 */
export function setPhotogrammetryDelighterActive(
  owner: object,
  active: boolean,
): void {
  pruneDelighterOwners();
  const index = activeDelighterOwners.findIndex((ref) => ref.deref() === owner);
  if (active && index === -1) {
    activeDelighterOwners.push(new WeakRef(owner));
  } else if (!active && index !== -1) {
    activeDelighterOwners.splice(index, 1);
  }
}

/**
 * Whether any owner currently has photogrammetry de-lighting enabled.
 */
export function isPhotogrammetryDelighterActive(): boolean {
  pruneDelighterOwners();
  return activeDelighterOwners.length > 0;
}

/**
 * Associates a decoded CPU/bitmap image source with its uploaded Cesium Texture
 * so baked-shadow de-lighting can process the pixel buffer off-thread. Nothing
 * is retained unless a de-lighting owner is active when the texture is
 * created, so textures created earlier have no registered source.
 */
export function registerDelightableTextureSource(
  texture: unknown,
  imageSource: unknown,
): void {
  if (!isPhotogrammetryDelighterActive()) {
    return;
  }
  if (texture && typeof texture === "object" && imageSource) {
    textureSourceRegistry.set(texture, imageSource);
  }
}

function extractRgbaBytes(
  src: unknown,
): { width: number; height: number; rgba: Uint8Array } | null {
  if (!src || typeof src !== "object") {
    return null;
  }
  const s = src as {
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    arrayBufferView?: ArrayBufferView;
    data?: ArrayBufferView;
  };
  const width = Math.max(0, Math.round(s.naturalWidth ?? s.width ?? 0));
  const height = Math.max(0, Math.round(s.naturalHeight ?? s.height ?? 0));
  if (width <= 0 || height <= 0) {
    return null;
  }
  const view = s.arrayBufferView ?? s.data;
  if (view && view.byteLength >= width * height * 4) {
    const raw = new Uint8Array(
      view.buffer,
      view.byteOffset,
      width * height * 4,
    );
    return { width, height, rgba: new Uint8Array(raw) };
  }
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(src as CanvasImageSource, 0, 0, width, height);
      const img = ctx.getImageData(0, 0, width, height);
      return {
        width,
        height,
        rgba: new Uint8Array(
          img.data.buffer,
          img.data.byteOffset,
          img.data.byteLength,
        ),
      };
    }
  }
  return null;
}

function applyDelitBufferToTexture(
  modelObj: { _delitTextureCount?: number },
  texObj: {
    isDestroyed?: () => boolean;
    copyFrom?: (opts: {
      source: { width: number; height: number; arrayBufferView: Uint8Array };
      skipColorSpaceConversion?: boolean;
    }) => void;
  },
  width: number,
  height: number,
  rgba: Uint8Array,
): void {
  if (texObj.isDestroyed?.() || typeof texObj.copyFrom !== "function") {
    return;
  }
  texObj.copyFrom({
    source: { width, height, arrayBufferView: rgba },
    skipColorSpaceConversion: true,
  });
  modelObj._delitTextureCount = (modelObj._delitTextureCount ?? 0) + 1;
}

/**
 * In-place or copied RGBA8 photogrammetry texture de-lighting kernel.
 * Returns normalized mean estimated shadow fraction in [0, 1].
 */
export function delightPhotogrammetryRgba8(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: DelightPhotogrammetryOptions,
): number {
  const count = Math.min(
    Math.floor(rgba.length / 4),
    Math.max(0, width * height),
  );
  if (count <= 0) {
    return 0.0;
  }
  const liftStrength = Math.max(
    0.0,
    Math.min(1.0, options?.shadowLiftStrength ?? 0.65),
  );
  const highlightClamp = Math.max(
    0.5,
    Math.min(2.0, options?.highlightClamp ?? 1.15),
  );
  let shadowSum = 0.0;

  for (let i = 0; i < count; i++) {
    const off = i * 4;
    const r = rgba[off] / 255.0;
    const g = rgba[off + 1] / 255.0;
    const b = rgba[off + 2] / 255.0;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // Ambient skylight fills shadows with higher blue/red ratio than sunlit neutrals
    const skyBlueBias = Math.max(0.0, b - 0.5 * (r + g));
    const darkScore = Math.max(
      0.0,
      Math.min(1.0, (0.38 - luma) * 2.4 + skyBlueBias * 1.4),
    );
    const liftGain = 1.0 + liftStrength * darkScore * 0.85;
    // Subtle neutral warmth counter-shift for shadowed sky-blue tint
    const nr = Math.min(
      1.0,
      r * liftGain * (1.0 + darkScore * 0.08 * liftStrength),
    );
    const ng = Math.min(
      1.0,
      g * liftGain * (1.0 + darkScore * 0.03 * liftStrength),
    );
    const nb = Math.min(
      1.0,
      b * liftGain * (1.0 - darkScore * 0.05 * liftStrength),
    );
    const scaleClamp = Math.min(
      highlightClamp,
      1.0 / Math.max(0.001, Math.max(nr, ng, nb, 1.0)),
    );

    rgba[off] = Math.min(255, Math.round(nr * scaleClamp * 255.0));
    rgba[off + 1] = Math.min(255, Math.round(ng * scaleClamp * 255.0));
    rgba[off + 2] = Math.min(255, Math.round(nb * scaleClamp * 255.0));
    // Alpha packs baked sunlit visibility in [0, 255]
    const bakedSunVis = 1.0 - darkScore * 0.85;
    rgba[off + 3] = Math.max(0, Math.min(255, Math.round(bakedSunVis * 255.0)));
    shadowSum += darkScore;
  }
  return shadowSum / count;
}

/**
 * Computes MaterialFlags bitfield extensions for a photogrammetry tileset model.
 */
export function resolvePhotogrammetryMaterialFlags(
  delightPhotogrammetry: boolean,
  wallSunRelight: boolean,
  nightCityEmission: boolean,
): number {
  let bits = 0;
  if (delightPhotogrammetry) {
    bits |= 1 << 26;
  }
  if (wallSunRelight) {
    bits |= 1 << 27;
  }
  if (nightCityEmission) {
    bits |= 1 << 28;
  }
  return bits;
}

/**
 * Dispatches baked-shadow de-lighting via `Workers/delightPhotogrammetryTexture.js`
 * (or inline fallback when Workers are unavailable) on un-processed albedo textures
 * of a `delightPhotogrammetry` model or 3D Tile content.
 */
export function scheduleModelPhotogrammetryDelighting(
  model: unknown,
  options?: DelightPhotogrammetryOptions,
): number {
  if (!model || typeof model !== "object") {
    return 0;
  }
  const m = model as {
    delightPhotogrammetry?: boolean;
    delightPhotogrammetryThrottle?: boolean;
    _delitTextureCount?: number;
    _delightableTextures?: unknown[];
    _sceneGraph?: {
      components?: {
        nodes?: Array<{
          primitives?: Array<{
            material?: {
              metallicRoughness?: {
                baseColorTexture?: { texture?: unknown };
              };
              specularGlossiness?: {
                diffuseTexture?: { texture?: unknown };
              };
            };
          }>;
        }>;
      };
    };
  };
  // With model.delightPhotogrammetryThrottle, at most one texture is handed to
  // the worker pool per call, extractions are spaced by
  // DELIGHT_EXTRACT_MIN_INTERVAL_MS, a texture the pool cannot take yet is
  // offered again later, and a model whose textures are all scheduled is
  // skipped. Without it every texture not yet seen is offered in this call.
  const throttled = m.delightPhotogrammetryThrottle === true;
  if (m.delightPhotogrammetry !== true) {
    return 0;
  }
  if (throttled && delitModelSet.has(m)) {
    return 0;
  }

  const textures = new Set<object>();
  const nodes = m._sceneGraph?.components?.nodes;
  if (Array.isArray(nodes)) {
    for (let ni = 0; ni < nodes.length; ni++) {
      const prims = nodes[ni]?.primitives;
      if (!Array.isArray(prims)) {
        continue;
      }
      for (let pi = 0; pi < prims.length; pi++) {
        const mat = prims[pi]?.material;
        const bc = mat?.metallicRoughness?.baseColorTexture?.texture;
        const df = mat?.specularGlossiness?.diffuseTexture?.texture;
        if (bc && typeof bc === "object") {
          textures.add(bc);
        }
        if (df && typeof df === "object") {
          textures.add(df);
        }
      }
    }
  }
  if (Array.isArray(m._delightableTextures)) {
    for (let ti = 0; ti < m._delightableTextures.length; ti++) {
      const t = m._delightableTextures[ti];
      if (t && typeof t === "object") {
        textures.add(t);
      }
    }
  }

  let scheduled = 0;
  let remainingUnprocessed = 0;
  const processor = getDelightTaskProcessor();
  const procState = processor as unknown as {
    _activeTasks?: number;
    _maximumActiveTasks?: number;
  } | null;
  for (const texObj of textures) {
    if (delitTextureSet.has(texObj)) {
      continue;
    }
    if (throttled && processor) {
      const active = procState?._activeTasks ?? 0;
      const maxActive = procState?._maximumActiveTasks ?? 2;
      const nowMs =
        typeof performance !== "undefined" &&
        typeof performance.now === "function"
          ? performance.now()
          : 0;
      if (
        active >= maxActive ||
        scheduled >= 1 ||
        nowMs - lastDelightExtractTimeMs < DELIGHT_EXTRACT_MIN_INTERVAL_MS
      ) {
        remainingUnprocessed++;
        break;
      }
    }
    const tRec = texObj as {
      _source?: unknown;
      source?: unknown;
      _image?: unknown;
      isDestroyed?: () => boolean;
      copyFrom?: (opts: {
        source: { width: number; height: number; arrayBufferView: Uint8Array };
        skipColorSpaceConversion?: boolean;
      }) => void;
    };
    const src =
      textureSourceRegistry.get(texObj) ??
      tRec._source ??
      tRec.source ??
      tRec._image;
    const pixels = extractRgbaBytes(src);
    if (!pixels) {
      continue;
    }
    if (!throttled) {
      delitTextureSet.add(texObj);
      scheduled++;
    }
    if (processor) {
      if (
        throttled &&
        typeof performance !== "undefined" &&
        typeof performance.now === "function"
      ) {
        lastDelightExtractTimeMs = performance.now();
      }
      const taskPromise = processor.scheduleTask(
        {
          width: pixels.width,
          height: pixels.height,
          buffer: pixels.rgba.buffer,
          options,
        },
        [pixels.rgba.buffer],
      );
      if (throttled) {
        if (!taskPromise) {
          remainingUnprocessed++;
          break;
        }
        delitTextureSet.add(texObj);
        scheduled++;
      }
      Promise.resolve(taskPromise)
        .then((res) => {
          const out = res as
            | { width?: number; height?: number; buffer?: ArrayBuffer }
            | undefined;
          if (out?.buffer) {
            applyDelitBufferToTexture(
              m,
              tRec,
              out.width ?? pixels.width,
              out.height ?? pixels.height,
              new Uint8Array(out.buffer),
            );
          }
        })
        .catch(() => {
          // Ignore worker shutdown race on model destruction.
        });
    } else {
      if (throttled) {
        delitTextureSet.add(texObj);
        scheduled++;
      }
      delightPhotogrammetryRgba8(
        pixels.rgba,
        pixels.width,
        pixels.height,
        options,
      );
      applyDelitBufferToTexture(
        m,
        tRec,
        pixels.width,
        pixels.height,
        pixels.rgba,
      );
    }
  }
  if (throttled && remainingUnprocessed === 0) {
    delitModelSet.add(m);
  }
  return scheduled;
}

export default {
  delightPhotogrammetryRgba8,
  resolvePhotogrammetryMaterialFlags,
  registerDelightableTextureSource,
  scheduleModelPhotogrammetryDelighting,
  setPhotogrammetryDelighterActive,
  isPhotogrammetryDelighterActive,
};
