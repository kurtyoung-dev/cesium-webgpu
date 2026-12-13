/**
 * Globe-material pipeline factory plus UBO and texture wiring. Bridges the
 * parallel WGSL fabric API (`material.wgslShaderSource` emitted by
 * `MaterialHelpers.createWGSLMethodDefinition`) into the WebGPU globe
 * renderer.
 *
 * Flow per `globe.material` instance:
 *
 *   1. **Source assembly** — concatenate a WGSL prelude (MaterialUniforms
 *      struct + uniform-name aliases for the material's uniforms) with
 *      the material's WGSL function body and the base GlobeTerrain.wgsl
 *      source. Cache the result keyed on `material.type`.
 *   2. **Module + pipeline** — create one shader module per unique
 *      material and production define set (the module replaces the
 *      production module, so it carries that module's LOG_DEPTH and
 *      geometry defines); the pipeline reuses the regular `_pipelineLayout`
 *      from {@link WebGPUGlobeSurfaceLayouts} (material slots live in
 *      Group 2 alongside water-mask / ocean-normal, so the total
 *      bind-group count stays at the WebGPU spec floor of 4).
 *   3. **Per-frame UBO pack** — pack the material's scalar/vec uniform
 *      values into the cached `GPUBuffer`. The bind group is built
 *      per-tile alongside water/ocean (see `_createWaterOceanMaterial
 *      BindGroup` on the renderer).
 *
 * Limitations:
 *   - Single-pipeline material support, i.e. one `globe.material` at a
 *     time. Switching materials invalidates the cache, so demos with
 *     toolbar-driven material changes pay a one-time rebuild cost.
 *   - Texture support limited to the two slots declared in
 *     `_bindGroupLayout2` (binding 5 / binding 7). The in-tree globe
 *     materials (ElevationRamp, SlopeRamp, AspectRamp, DiffuseMap,
 *     ElevationBand, WaterMask) all fit within this. ElevationBand uses
 *     both slots; the others use the first slot only.
 *   - The slots are named positionally in the WGSL
 *     (`materialTexture0`/`materialSampler0`, `materialTexture1`/
 *     `materialSampler1`) because the bind is positional: slot `i` receives
 *     `textureNames[i]`. `rewriteMaterialBody` maps each fabric's own texture
 *     uniform name — and its `<name>Sampler` companion — onto the slot it is
 *     bound to, so a fabric's uniform names never have to match the shader's.
 *   - No support for compound/composite fabric trees; only the
 *     single-material cases resolve.
 *
 * @private
 * @module WebGPUGlobeMaterial
 */
/// <reference types="@webgpu/types" />

import {
  warnWebGPUFallbackOnce,
  type FallbackLogContext,
} from "./WebGPUFallbackWarning.js";

/**
 * The subset of the Cesium Material class this module depends on. Locally
 * declared because the Cesium core types aren't exposed through the WebGPU
 * renderer's type surface; only the consumed fields are listed.
 */
interface CesiumMaterial {
  type: string;
  uniforms: Record<string, unknown>;
  wgslShaderSource: string;
  shaderSource?: string;
}

export interface MaterialPipelineHost {
  readonly _device: GPUDevice | null;
  _placeholderView: GPUTextureView | null;
  _sampler: GPUSampler | null;
}

export interface MaterialPipelineCacheEntry {
  // Combined WGSL source (material prelude + material body + base shader).
  // Kept around for diagnostics / pipeline rebuilds after device-loss.
  wgslSource: string;
  // The compiled shader modules, keyed by the lo define mask each was
  // preprocessed under: the production module's defines (LOG_DEPTH,
  // GEODETIC_NORMAL, GLOBE_IMAGERY_REDUCED) plus MATERIAL_APPLY. A single
  // module per material compiled without LOG_DEPTH wrote hyperbolic depth into
  // the log-depth frame, and tile skirts then tied their neighbours' surfaces.
  // Filled by `getMaterialShaderModule` (WebGPUGlobeSurfaceShaders.ts).
  shaderModules: Map<number, GPUShaderModule>;
  // Per-uniform name → byte offset map for the material UBO. Used by
  // {@link writeMaterialUBO} to pack the JS Material.uniforms into the
  // GPU buffer each frame.
  uboLayout: Map<string, MaterialUniformSlot>;
  // Total UBO size in bytes, rounded up to a 16-byte multiple (WebGPU
  // uniform buffer requirement).
  uboSize: number;
  // Texture-uniform names this material binds, in declared order. The bind is
  // positional: entry `i` is bound to group(2) slot `i` — binding 5/6 for
  // `i === 0`, binding 7/8 for `i === 1` — and the WGSL refers to those slots
  // by their positional names, never by the fabric's own uniform names.
  textureNames: string[];
  // Reusable GPU buffer for the material UBO — recreated when the
  // material changes (different uboSize).
  ubo: GPUBuffer;
  // Per-pipeline-variant cache. Material-keyed caches still need to
  // multiplex over geometry variants (quantized vs uncompressed,
  // hasNormals, hasWebMercatorT, strideBytes, etc.) — same key shape
  // as the base pipeline cache, just on a separate per-material map.
  pipelines: Map<string, GPURenderPipeline>;
}

export interface MaterialUniformSlot {
  offset: number; // byte offset
  size: number; // byte size (4=f32, 8=vec2, 12=vec3, 16=vec4, 64=mat4)
  componentType: "f32" | "vec2" | "vec3" | "vec4" | "mat4" | "i32" | "bool";
}

// Detect the component type from a Cesium uniform default value.
// Mirrors the layout decisions in `MaterialUniformBuffer` (Cesium-side).
function inferComponentType(
  value: unknown,
): MaterialUniformSlot["componentType"] {
  if (typeof value === "number") return "f32";
  if (typeof value === "boolean") return "bool";
  const v = value as {
    red?: number;
    x?: number | boolean;
    y?: number | boolean;
    z?: number;
    w?: number;
  };
  if (v && typeof v.red === "number") return "vec4"; // Color
  if (v && typeof v.w === "number") return "vec4"; // Cartesian4
  if (v && typeof v.z === "number") return "vec3"; // Cartesian3
  if (
    v &&
    (typeof v.y === "number" ||
      (typeof v.x === "boolean" && typeof v.y === "boolean"))
  ) {
    return "vec2"; // Cartesian2 or boolean { x, y }
  }
  return "f32"; // fallback
}

function componentTypeSize(t: MaterialUniformSlot["componentType"]): number {
  switch (t) {
    case "f32":
    case "i32":
    case "bool":
      return 4;
    case "vec2":
      return 8;
    case "vec3":
      return 16; // vec3 in WGSL uniform takes 16 bytes (alignment)
    case "vec4":
      return 16;
    case "mat4":
      return 64;
  }
}

function componentTypeAlign(t: MaterialUniformSlot["componentType"]): number {
  switch (t) {
    case "f32":
    case "i32":
    case "bool":
      return 4;
    case "vec2":
      return 8;
    case "vec3":
    case "vec4":
    case "mat4":
      return 16;
  }
}

/**
 * Unwrap the backend handle a Cesium `Renderer/Texture.js` instance carries.
 *
 * A `Texture` is not itself the resource: it holds the WebGL-shaped handle at
 * `texture._texture`, and under WebGPU that handle is the compatibility stub
 * (`_isPlaceholder`, `_webgpuTexture.view`). Both the classifier and the
 * resolver below have to look one level deeper, or a live `Texture` handed to
 * a fabric uniform — which is exactly what `createElevationBandMaterial` does
 * for `heights` and `colors` — is neither recognised as a texture nor
 * resolvable to a view.
 *
 * Duck-typed rather than `instanceof Texture`: the WebGPU renderer must not
 * take a static dependency on a Scene/Renderer WebGL class.
 */
function unwrapTextureHandle(value: unknown): object | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const handle = (value as { _texture?: unknown })._texture;
  if (handle && typeof handle === "object") {
    return handle as object;
  }
  return null;
}

// Reserved uniform names that don't get packed (textures, string tokens,
// URLs, etc.). Anything matching these is excluded from the UBO and
// either handled as a texture or ignored at pack time.
//
// The DOM constructors are `typeof`-guarded because this module is exercised
// under `node --test` by the globe-material behaviour spec, where
// `HTMLImageElement` and friends are not defined and a bare `instanceof`
// throws a ReferenceError.
//
// This predicate MUST agree with {@link resolveMaterialTextureView} /
// `_resolveOrUploadMaterialTexture`: a value classified as a texture that the
// resolver cannot turn into a view binds the 1x1 placeholder, and a value the
// resolver could bind but the classifier misses is packed into the UBO as a
// scalar and then referenced by the emitted WGSL as if it were a texture,
// which is what made the ElevationBand globe module uncompilable.
function isTextureUniform(name: string, value: unknown): boolean {
  if (typeof value === "string") return true;
  if (
    (typeof HTMLImageElement !== "undefined" &&
      value instanceof HTMLImageElement) ||
    (typeof HTMLCanvasElement !== "undefined" &&
      value instanceof HTMLCanvasElement) ||
    (typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap)
  ) {
    return true;
  }
  if (typeof value === "object" && value !== null) {
    const v = value as { _isPlaceholder?: boolean; image?: unknown };
    if (v._isPlaceholder) return true;
    // A Cesium `Texture` wrapper: the placeholder flag and the WebGPU
    // resource both live on `texture._texture`.
    const handle = unwrapTextureHandle(value) as {
      _isPlaceholder?: boolean;
    } | null;
    if (handle && (handle._isPlaceholder || "_webgpuTexture" in handle)) {
      return true;
    }
  }
  return false;
}

// Reserved names that aren't real WGSL identifiers (channel selector
// like "rgb" or "a"). These come from the Cesium fabric and are
// referenced as string-literals inside the GLSL/WGSL component
// expressions rather than as uniforms. Skip at UBO-pack time.
function isStringTokenUniform(value: unknown): boolean {
  return (
    typeof value === "string" && !value.startsWith("http") && value.length <= 4
  );
}

/**
 * Walk a material + its sub-materials, returning a flat map of uniform
 * name → value. Sub-material uniforms get included so composite WGSL
 * fabrics (e.g., Bathymetry's `ElevationColorContour` fusing
 * `ElevationContour` + `ElevationRamp`) can resolve their nested
 * uniform references against a single aggregate UBO. Parent uniforms
 * take precedence on name collision, matching the GLSL semantics where
 * the composite's own uniform overrides any sub-material's same-named
 * one.
 */
export function aggregateCompositeUniforms(
  material: CesiumMaterial,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const subMaterials = (
    material as unknown as { materials?: Record<string, CesiumMaterial> }
  ).materials;
  if (subMaterials) {
    for (const subId of Object.keys(subMaterials)) {
      const subUniforms = aggregateCompositeUniforms(subMaterials[subId]);
      for (const [k, v] of Object.entries(subUniforms)) {
        // Skip internal back-references emitted by the MaterialUniformBuffer
        // facade (e.g., `_buffer` points back at the buffer itself).
        // These aren't real uniform values and would pollute the UBO
        // layout with a phantom field.
        if (k.startsWith("_")) continue;
        result[k] = v;
      }
    }
  }
  const ownUniforms = (
    material as unknown as { uniforms?: Record<string, unknown> }
  ).uniforms;
  if (ownUniforms) {
    for (const [k, v] of Object.entries(ownUniforms)) {
      if (k.startsWith("_")) continue;
      result[k] = v;
    }
  }
  return result;
}

/**
 * Build the WGSL prelude for a material — declares a `MaterialUniforms`
 * struct mirroring the material's uniforms, binds it at
 * `@group(2) @binding(4)`, and emits `let`-aliases at the top of
 * `czm_getMaterial` so the material's component expressions reference
 * bare uniform names just like GLSL does.
 *
 * The texture slots are already declared in GlobeTerrain.wgsl at
 * `@group(2) @binding(5)` (`materialTexture0`) and `@group(2) @binding(7)`
 * (`materialTexture1`); the prelude doesn't redeclare them.
 *
 * Returns `null` if the material has no useful uniforms, in which case
 * the caller should skip the material pipeline path.
 */
export function collectCompositeTextureUniformKeys(
  material: CesiumMaterial,
  out: Set<string> = new Set(),
): Set<string> {
  const m = material as unknown as {
    _textures?: Record<string, unknown>;
    _template?: { uniforms?: Record<string, unknown> };
    materials?: Record<string, CesiumMaterial>;
  };
  if (m._textures && typeof m._textures === "object") {
    for (const k of Object.keys(m._textures)) {
      out.add(k);
    }
  }
  const tplUniforms = m._template?.uniforms;
  if (tplUniforms && typeof tplUniforms === "object") {
    for (const [k, v] of Object.entries(tplUniforms)) {
      if (isTextureUniform(k, v)) {
        out.add(k);
      }
    }
  }
  if (m.materials && typeof m.materials === "object") {
    for (const sub of Object.values(m.materials)) {
      if (sub && typeof sub === "object") {
        collectCompositeTextureUniformKeys(sub, out);
      }
    }
  }
  return out;
}

export function buildMaterialPrelude(material: CesiumMaterial): {
  prelude: string;
  uboLayout: Map<string, MaterialUniformSlot>;
  uboSize: number;
  textureNames: string[];
} | null {
  const uniforms = aggregateCompositeUniforms(material);
  const knownTextureKeys = collectCompositeTextureUniformKeys(material);

  const layout = new Map<string, MaterialUniformSlot>();
  const textureNames: string[] = [];
  const fields: { name: string; type: MaterialUniformSlot["componentType"] }[] =
    [];

  for (const [name, value] of Object.entries(uniforms)) {
    if (isStringTokenUniform(value)) {
      // Channel selectors (`"rgb"`, `"a"`) live as compile-time strings
      // in the fabric expressions. Not packable. Must run before
      // isTextureUniform (which classifies generic strings as textures).
      continue;
    }
    if (knownTextureKeys.has(name) || isTextureUniform(name, value)) {
      textureNames.push(name);
      continue;
    }
    const t = inferComponentType(value);
    fields.push({ name, type: t });
  }

  if (fields.length === 0 && textureNames.length === 0) return null;

  // Pack UBO fields with WGSL alignment rules.
  let offset = 0;
  for (const f of fields) {
    const align = componentTypeAlign(f.type);
    offset = Math.ceil(offset / align) * align;
    layout.set(f.name, {
      offset,
      size: componentTypeSize(f.type),
      componentType: f.type,
    });
    offset += componentTypeSize(f.type);
  }
  // Round UBO size up to 16-byte multiple.
  const uboSize = Math.max(16, Math.ceil(offset / 16) * 16);

  // Emit WGSL struct + binding + aliases.
  let prelude = "struct MaterialUniforms {\n";
  for (const f of fields) {
    const wgslType =
      f.type === "f32" || f.type === "i32" || f.type === "bool"
        ? "f32"
        : f.type === "vec2"
          ? "vec2<f32>"
          : f.type === "vec3"
            ? "vec3<f32>"
            : f.type === "vec4"
              ? "vec4<f32>"
              : "mat4x4<f32>";
    prelude += `  ${f.name}: ${wgslType},\n`;
  }
  prelude += "};\n";
  // Material UBO lives at @group(2) @binding(4) — merged into the
  // water/ocean/material group to stay within WebGPU's `maxBindGroups: 4`
  // spec floor (some implementations report exactly 4).
  prelude +=
    "@group(2) @binding(4) var<uniform> materialUniforms: MaterialUniforms;\n" +
    "fn czm_antialias(c1: vec4<f32>, c2: vec4<f32>, currentColor: vec4<f32>, dist: f32, fuzzFactor: f32) -> vec4<f32> {\n" +
    "  let fuzz = max(fuzzFactor, 1.0e-5);\n" +
    "  var val1 = clamp(dist / fuzz, 0.0, 1.0);\n" +
    "  let val2 = clamp((dist - 0.5) / fuzz, 0.0, 1.0);\n" +
    "  val1 = val1 * (1.0 - val2);\n" +
    "  val1 = val1 * val1 * (3.0 - (2.0 * val1));\n" +
    "  val1 = sqrt(max(val1, 0.0));\n" +
    "  let midColor = (c1 + c2) * 0.5;\n" +
    "  return mix(midColor, currentColor, val1);\n" +
    "}\n" +
    "fn czm_getWaterNoise(normalMapTex: texture_2d<f32>, normalMapSamp: sampler, uv: vec2<f32>, time: f32, angleInRadians: f32) -> vec4<f32> {\n" +
    "  let cosAngle = cos(angleInRadians);\n" +
    "  let sinAngle = sin(angleInRadians);\n" +
    "  let r0 = vec2<f32>(1.0 / 17.0, 0.0);\n" +
    "  let r1 = vec2<f32>(-1.0 / 29.0, 0.0);\n" +
    "  let r2 = vec2<f32>(1.0 / 101.0, 1.0 / 59.0);\n" +
    "  let r3 = vec2<f32>(-1.0 / 109.0, -1.0 / 57.0);\n" +
    "  let s0 = vec2<f32>(cosAngle * r0.x - sinAngle * r0.y, sinAngle * r0.x + cosAngle * r0.y);\n" +
    "  let s1 = vec2<f32>(cosAngle * r1.x - sinAngle * r1.y, sinAngle * r1.x + cosAngle * r1.y);\n" +
    "  let s2 = vec2<f32>(cosAngle * r2.x - sinAngle * r2.y, sinAngle * r2.x + cosAngle * r2.y);\n" +
    "  let s3 = vec2<f32>(cosAngle * r3.x - sinAngle * r3.y, sinAngle * r3.x + cosAngle * r3.y);\n" +
    "  let uv0 = fract((uv / 103.0) + (time * s0));\n" +
    "  let uv1 = fract((uv / 107.0) + (time * s1) + vec2<f32>(0.23));\n" +
    "  let uv2 = fract((uv / vec2<f32>(897.0, 983.0)) + (time * s2) + vec2<f32>(0.51));\n" +
    "  let uv3 = fract((uv / vec2<f32>(991.0, 877.0)) + (time * s3) + vec2<f32>(0.71));\n" +
    "  let noise = textureSample(normalMapTex, normalMapSamp, uv0) +\n" +
    "              textureSample(normalMapTex, normalMapSamp, uv1) +\n" +
    "              textureSample(normalMapTex, normalMapSamp, uv2) +\n" +
    "              textureSample(normalMapTex, normalMapSamp, uv3);\n" +
    "  return ((noise * 0.25) - vec4<f32>(0.5)) * 2.0;\n" +
    "}\n";

  return { prelude, uboLayout: layout, uboSize, textureNames };
}

/**
 * The WGSL identifier of material texture slot `index`, as declared in
 * `GlobeTerrain.wgsl` under `//>>ifdef MATERIAL_APPLY`. Positional, because
 * the bind is positional.
 * @private
 */
export function materialTextureSlotName(index: number): string {
  return `materialTexture${index}`;
}

/**
 * The WGSL identifier of the sampler paired with material texture slot
 * `index`.
 * @private
 */
export function materialSamplerSlotName(index: number): string {
  return `materialSampler${index}`;
}

/**
 * Rewrite the material's WGSL body so every identifier it inherits from the
 * fabric resolves against something the assembled module actually declares:
 *
 *  - scalar/vector uniforms become `materialUniforms.<name>`;
 *  - the `i`-th texture uniform becomes `materialTexture<i>`, and its
 *    `<name>Sampler` companion becomes `materialSampler<i>`.
 *
 * The texture mapping is by POSITION, not by name. `textureNames[i]` is what
 * the renderer binds to slot `i`, so a fabric whose uniform is called
 * `colors` reads the slot its own `colors` texture was bound to, and one that
 * calls the same slot `image` reads that same slot. Leaving the fabric's
 * names bare — the previous behaviour — only compiled while a fabric happened
 * to name its uniforms after the shader's slots, and mis-bound the ones that
 * did not: `ElevationBand`'s `colors` / `colorsSampler` were unresolved
 * identifiers, which is what made its module invalid.
 *
 * Whole-word match only (word boundaries via lookahead/behind) so
 * `color.rgb` becomes `materialUniforms.color.rgb` cleanly without
 * mangling `colors` or `colorTexture`.
 */
export function rewriteMaterialBody(
  body: string,
  uboLayout: Map<string, MaterialUniformSlot>,
  textureNames: string[],
): string {
  const replacements = new Map<string, string>();
  for (const name of uboLayout.keys()) {
    replacements.set(name, `materialUniforms.${name}`);
  }
  replacements.set("czm_frameNumber", "(tile.time * 60.0)");
  // Texture and sampler slot aliases take precedence over any same-named UBO
  // field: a name that classified as a texture is never packed into the UBO.
  textureNames.forEach((name, index) => {
    replacements.set(name, materialTextureSlotName(index));
    replacements.set(`${name}Sampler`, materialSamplerSlotName(index));
  });

  // Sort names longest-first so longer names match first, which prevents
  // `color` from rewriting `colors` (and `heights` from eating
  // `heightsSampler`).
  const names = [...replacements.keys()].sort((a, b) => b.length - a.length);
  // Build a single regex with alternation; word boundaries surround
  // each name. WGSL identifier chars include letters/digits/underscore.
  if (names.length === 0) return body;
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(
    `(^|[^A-Za-z0-9_.])(${escaped.join("|")})(?![A-Za-z0-9_])`,
    "g",
  );
  return body.replace(re, (_match, pre, name) => {
    return `${pre}${replacements.get(name) ?? name}`;
  });
}

/**
 * Resolve a texture-uniform value to a `GPUTextureView`. Cesium materials
 * carry texture uniforms either as Cesium WebGL `Texture` instances (the
 * core upload path) OR as the WebGPU stub placeholder (when the WebGPU
 * stub texture stack already wraps the resource). The renderer's existing
 * imagery texture cache uploads either form to a backing `GPUTexture`, so
 * this only has to pull the WebGPU view out of whichever shape arrives.
 *
 * A `Renderer/Texture.js` instance is the wrapper, not the handle: it keeps
 * the backend resource at `texture._texture`, so the wrapper is unwrapped once
 * before the same three lookups are retried. Without that step every uniform
 * holding a live `Texture` — `createElevationBandMaterial`'s `heights` and
 * `colors`, the only in-tree fabric uniforms shaped that way — resolved to
 * `null` and bound the 1x1 placeholder view instead of the real data.
 *
 * Returns `null` when the texture isn't a recognized shape — caller binds
 * the placeholder view.
 */
export function resolveMaterialTextureView(
  value: unknown,
): GPUTextureView | null {
  if (!value || typeof value !== "object") return null;
  const v = value as {
    _webgpuTexture?: { view?: GPUTextureView };
    _webgpuReprojectedTexture?: { createView?: () => GPUTextureView };
    view?: GPUTextureView;
  };
  // The Cesium-side WebGLStubTexture stack stashes the WebGPU resource
  // under `_webgpuTexture.view`.
  if (v._webgpuTexture?.view) return v._webgpuTexture.view;
  // Imagery-reprojection path stashes a GPUTexture directly.
  if (v._webgpuReprojectedTexture?.createView) {
    return v._webgpuReprojectedTexture.createView();
  }
  if (v.view) return v.view;
  // Cesium `Texture` wrapper — retry against the handle it owns. One level
  // only: the handle itself never wraps another wrapper.
  const handle = unwrapTextureHandle(value);
  if (handle) {
    const h = handle as {
      _webgpuTexture?: { view?: GPUTextureView };
      _webgpuReprojectedTexture?: { createView?: () => GPUTextureView };
      view?: GPUTextureView;
    };
    if (h._webgpuTexture?.view) {
      return h._webgpuTexture.view;
    }
    if (h._webgpuReprojectedTexture?.createView) {
      return h._webgpuReprojectedTexture.createView();
    }
    if (h.view) {
      return h.view;
    }
  }
  return null;
}

/**
 * Assemble the full material-augmented WGSL source: prepend the
 * material's prelude + rewritten body to the base GlobeTerrain.wgsl
 * source. Caller is responsible for running the result through the
 * preprocessor with `MATERIAL_APPLY` set.
 */
export function assembleMaterialWGSLSource(
  baseSource: string,
  prelude: string,
  rewrittenBody: string,
): string {
  // Module-scope diagnostic directive suppressing WGSL's
  // `derivative_uniformity` analysis for the whole material module. The globe
  // FS has conditional `discard` / early-return branches (clipping planes,
  // clipping polygons, cartographic-rect limit, alpha-test) that make control
  // flow non-uniform from the uniformity analyser's perspective, while some
  // globe materials (`ElevationContour`, used by the Bathymetry demo) call
  // `dpdx`/`dpdy` to compute contour-line widths. The diagnostic is a false
  // positive there: fragments that should have discarded never write their
  // derivative value to any output. A module-scope diagnostic directive has to
  // be the first non-comment line in the source.
  const diagnostic = "diagnostic(off, derivative_uniformity);\n";
  return `${diagnostic}${prelude}\n${rewrittenBody}\n${baseSource}`;
}

/**
 * Logs, once per context and material type, that `globe.material` is not
 * applied and the globe draws without it. A material with no WGSL source (a
 * Fabric declared in GLSL only) is named as such; any other refusal, such as a
 * material with no uniform the material pipeline can bind, is reported as a
 * material the pipeline could not build.
 *
 * @param context The graphics context the globe draws on.
 * @param material The globe material that was not applied.
 * @returns True when this call logged the warning.
 */
export function warnGlobeMaterialFallback(
  context: FallbackLogContext | undefined,
  material: { type: string; wgslShaderSource?: string },
): boolean {
  const type = material.type;
  const hasWgsl =
    typeof material.wgslShaderSource === "string" &&
    material.wgslShaderSource.length > 0;
  return warnWebGPUFallbackOnce(context, "globe-material", type, () =>
    hasWgsl
      ? `Globe material type "${type}" could not build a WebGPU material ` +
        `pipeline; the globe is drawn without the material.`
      : `Globe material type "${type}" has no WGSL source (its Fabric ` +
        `declares GLSL only); the globe is drawn without the material on ` +
        `WebGPU. Add a "wgsl" block to the Fabric to render it here.`,
  );
}

/**
 * Write the material's uniform values into a Float32Array slice using
 * the layout produced by {@link buildMaterialPrelude}. Returns a
 * `Uint8Array` view sized for the UBO; callers pass it directly to
 * `device.queue.writeBuffer`.
 */
export function packMaterialUBO(
  material: CesiumMaterial,
  layout: Map<string, MaterialUniformSlot>,
  uboSize: number,
): Uint8Array {
  const buf = new ArrayBuffer(uboSize);
  const f32 = new Float32Array(buf);
  // Pull from the aggregated composite-uniforms view so packs of composite
  // fabrics (Bathymetry's `ElevationColorContour`) reach the nested
  // sub-material values, not just the parent's own top-level uniforms, which
  // are typically empty in the pure-fusion case.
  const uniforms = aggregateCompositeUniforms(material);
  for (const [name, slot] of layout) {
    const v = uniforms[name];
    const baseFloat = slot.offset / 4;
    if (typeof v === "number") {
      f32[baseFloat] = v;
    } else if (typeof v === "boolean") {
      f32[baseFloat] = v ? 1.0 : 0.0;
    } else if (typeof v === "object" && v !== null) {
      const c = v as {
        red?: number;
        green?: number;
        blue?: number;
        alpha?: number;
        x?: number;
        y?: number;
        z?: number;
        w?: number;
      };
      // Color: r/g/b/a → x/y/z/w
      if (typeof c.red === "number") {
        f32[baseFloat] = c.red;
        f32[baseFloat + 1] = c.green ?? 0;
        f32[baseFloat + 2] = c.blue ?? 0;
        f32[baseFloat + 3] = c.alpha ?? 1;
      } else if (typeof c.x === "number") {
        f32[baseFloat] = c.x;
        if (typeof c.y === "number") f32[baseFloat + 1] = c.y;
        if (typeof c.z === "number") f32[baseFloat + 2] = c.z;
        if (typeof c.w === "number") f32[baseFloat + 3] = c.w;
      } else if (typeof c.x === "boolean") {
        f32[baseFloat] = c.x ? 1.0 : 0.0;
        if (typeof c.y === "boolean") f32[baseFloat + 1] = c.y ? 1.0 : 0.0;
      }
    }
  }
  return new Uint8Array(buf);
}
