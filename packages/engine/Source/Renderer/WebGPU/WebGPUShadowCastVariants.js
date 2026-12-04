/**
 * The shadow-cast vertex layout variant registry of
 * `WebGPUShadowMapRenderer.js`.
 *
 * @private
 * @module WebGPUShadowCastVariants
 */
import defined from "../../Core/defined.js";

const _shadowLayoutWarned = new Set();

// Shadow cast pipeline registry.
// Different vertex layouts (RTE primitives, single-position models, quantized
// terrain, instanced) can't share one shadow cast pipeline because WebGPU
// pipelines bake in the vertex buffer layout. Each entry registers:
//   - A WGSL fragment producing the vertex shader body (must declare its own
//     @vertex fn vs returning @builtin(position) and applying u.depthBias)
//   - A vertex buffer layout descriptor matching that shader's @location(s)
//
// Commands declare which key to use via `cmd._shadowCastLayout` (preferred)
// or fall back to `_inferShadowLayoutKey()` which sniffs vertexStride.
// Unknown layouts are skipped silently after a one-time warning.

/**
 * @typedef {object} ShadowCastVariant
 * @property {string} vsCode - WGSL vertex shader body. Must declare
 *   `@vertex fn vs(...) -> @builtin(position) vec4<f32>` and apply
 *   `u.depthBias` to the Z coordinate. `u.lightVP` transforms
 *   scene-camera-relative world coordinates into the light's clip space.
 *   Any additional bind group bindings beyond `u` at @group(0) @binding(0)
 *   should reference the bindings declared in `extraBindings` below.
 * @property {GPUVertexBufferLayout[]} buffers - Vertex buffer layout
 *   array exactly matching the commands this variant targets.
 * @property {GPUBindGroupLayoutEntry[]} [extraBindings] - Additional
 *   bind-group-layout entries beyond the default lightVP uniform at
 *   binding 0. Each entry describes a per-command binding (e.g., a
 *   model matrix UB at binding 1).
 * @property {string[]} [perCommandBindingFields] - Parallel array to
 *   `extraBindings`. For each extra binding, names the field on the
 *   WebGPUDrawCommand to read the GPUBuffer from. If the command
 *   doesn't have that field the command is skipped (the renderer that
 *   owns the command must provide it — see usage in
 *   WebGPUModelRenderer / WebGPUGlobeSurfaceRenderer shadow paths).
 */

const SHADOW_CAST_VARIANTS = {
  // World-space RTE geometry: positionHigh + positionLow, stride 24, two
  // float32x3 attributes. Generic Primitive geometry uses primitiveRte24
  // below because its encoded positions remain in Primitive/model space.
  rte24: {
    vsCode: `
@vertex fn vs(@location(0) pH: vec3<f32>, @location(1) pL: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rte = (pH - u.camH) + (pL - u.camL);
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
        ],
      },
    ],
  },
  // Generic Primitive RTE positions are encoded in primitive/model space, not
  // necessarily world space. Binding 1 carries the Primitive.modelMatrix
  // linear part plus the scene camera encoded in that same coordinate system.
  // Keeping the world-scale translation out of f32 makes translation,
  // rotation, and nonuniform scale follow the color path without sacrificing
  // the plain `rte24` route used by truly world-space command producers.
  primitiveRte24: {
    vsCode: `
struct PrimitiveShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> p: PrimitiveShadowUniforms;
@vertex fn vs(@location(0) pH: vec3<f32>, @location(1) pL: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rteMC = (pH - p.cameraMCHigh.xyz) + (pL - p.cameraMCLow.xyz);
  let rteWC = (p.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
        ],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: ["_shadowCastPrimitiveUB"],
  },
  // Non-RTE single-position world-space: one float32x3 at offset 0,
  // stride 12. Assumes the caller already wrote world coordinates.
  // Used by small objects near origin, debug primitives, and ad-hoc
  // world-space meshes. The position itself is not split, but it must
  // still be rebased around the scene camera before applying lightVP.
  p12: {
    vsCode: `
@vertex fn vs(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rte = (p - u.camH) - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
  },
  // Model-space positions + per-command model matrix. Targets the
  // WebGPUModelRenderer path, where glTF positions live in model space
  // (stride 12 in slot 0 of WebGPUModelPipelineCache's 7-buffer layout)
  // and a modelMatrix uniform lifts them to world space. This variant
  // adds a second UBO at binding 1 containing the model matrix; the
  // renderer owns the buffer via `cmd._shadowCastModelUB`.
  modelP12: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@vertex fn vs(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rteMC = (-m.cameraMCHigh.xyz) + (p - m.cameraMCLow.xyz);
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: ["_shadowCastModelUB"],
  },
  // Skinned model path. Matches Cesium's skinning architecture:
  // joints0 (vec4<u32>) + weights0 (vec4<f32>) per-vertex, with a
  // packed joint matrix palette in a storage buffer. The shadow
  // shader reproduces the exact skin math from ModelPBRComplete.wgsl
  // so casted shadows match the deformed geometry.
  //
  // The color pass puts joints at slot 5 and weights at slot 6 of its
  // 7-buffer layout. Shadow cast uses a compact 0/1/2 layout and the
  // render loop pulls from the command's vertex buffer array via the
  // `vertexBufferSourceSlots` map below.
  modelSkinned: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@group(0) @binding(2) var<storage, read> jointMatrices: array<mat4x4<f32>>;

@vertex fn vs(
  @location(0) p: vec3<f32>,
  @location(1) joints0: vec4<u32>,
  @location(2) weights0: vec4<f32>,
) -> @builtin(position) vec4<f32> {
  // Exactly matches ModelPBRComplete.wgsl skinning block so the
  // shadow positions track the deformed mesh:
  //   skinMatrix = w.x*J[j.x] + w.y*J[j.y] + w.z*J[j.z] + w.w*J[j.w]
  let skinMatrix = weights0.x * jointMatrices[joints0.x]
                 + weights0.y * jointMatrices[joints0.y]
                 + weights0.z * jointMatrices[joints0.z]
                 + weights0.w * jointMatrices[joints0.w];
  let skinnedPos = (skinMatrix * vec4f(p, 1.0)).xyz;
  let rteMC = (-m.cameraMCHigh.xyz)
            + (skinnedPos - m.cameraMCLow.xyz);
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
      {
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 1, offset: 0, format: "uint32x4" }],
      },
      {
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }],
      },
    ],
    // Index into the command's `vertexBuffers[]` array, parallel to
    // the `buffers` list above. Cesium's model renderer puts pos at
    // slot 0, joints at slot 5, weights at slot 6 of the 7-slot
    // ModelPipelineCache layout; shadow cast pulls those three and
    // binds them at its own compact slots 0/1/2.
    vertexBufferSourceSlots: [0, 5, 6],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "read-only-storage" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastModelUB",
      "_shadowCastJointMatricesSB",
    ],
  },
  // Storage-buffer model instancing matches Cesium's WebGPU architecture.
  // Per-instance matrices live in the color pass's group 5; shadow casting
  // rebinds that buffer at group 0 binding 2 and indexes it through
  // `@builtin(instance_index)`.
  //
  // Binding 1 carries the node base-model matrix used by `modelP12`. Binding
  // 2 carries per-instance transform storage from
  // `WebGPUModelInstancing.ensureInstancingResources`. The model renderer
  // tags instanced commands with this variant and both buffers.
  modelInstancedSB: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
// DP-H36 (Batch 325) — per-instance element matches the color pass's
// InstanceTransform layout: linear mat4x4 (rotation+scale, col3 zeroed)
// + translationHigh/Low vec4. MUST stay byte-consistent with
// FLOATS_PER_INSTANCE (WebGPUModelInstancing.js, 24 floats / 96 bytes).
struct InstanceTransform {
  linear: mat4x4<f32>,
  translationHigh: vec4<f32>,
  translationLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@group(0) @binding(2) var<storage, read> instanceMatrices: array<InstanceTransform>;

@vertex fn vs(
  @location(0) p: vec3<f32>,
  @builtin(instance_index) iidx: u32,
) -> @builtin(position) vec4<f32> {
  // Match the color path's model-space RTE exactly: keep the instance
  // translation split until it cancels the encoded model-space camera, add
  // the small local vertex afterward, then rotate/scale the relative vector
  // into camera-relative world coordinates without a translation column.
  let inst = instanceMatrices[iidx];
  let linear3 = mat3x3<f32>(inst.linear[0].xyz, inst.linear[1].xyz, inst.linear[2].xyz);
  let rteMC = (inst.translationHigh.xyz - m.cameraMCHigh.xyz)
            + (inst.translationLow.xyz - m.cameraMCLow.xyz)
            + linear3 * p;
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "read-only-storage" },
      },
    ],
    perCommandBindingFields: ["_shadowCastModelUB", "_shadowCastInstancingSB"],
  },
  // Classic per-instance vertex-buffer instancing uses the canonical glTF
  // `EXT_mesh_gpu_instancing` layout: four float32x4 values per instance with
  // a 64-byte stride. Cesium model paths use the storage-buffer variant;
  // third-party renderers with an instance vertex buffer can select this one
  // through `_shadowCastLayout = "modelInstanced"`.
  modelInstanced: {
    vsCode: `
@vertex fn vs(
  @location(0) p: vec3<f32>,
  @location(1) col0: vec4<f32>,
  @location(2) col1: vec4<f32>,
  @location(3) col2: vec4<f32>,
  @location(4) col3: vec4<f32>,
) -> @builtin(position) vec4<f32> {
  let modelMatrix = mat4x4<f32>(col0, col1, col2, col3);
  let worldPos = (modelMatrix * vec4f(p, 1.0)).xyz;
  // RTE-preserving subtraction (see modelP12 comment). At planetary
  // scale the naive 'worldPos - (camH+camL)' discards ~1 meter of
  // precision; the split subtract keeps f32 arithmetic well-conditioned.
  let rte = (worldPos - u.camH) - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
      {
        arrayStride: 64,
        stepMode: "instance",
        attributes: [
          { shaderLocation: 1, offset: 0, format: "float32x4" },
          { shaderLocation: 2, offset: 16, format: "float32x4" },
          { shaderLocation: 3, offset: 32, format: "float32x4" },
          { shaderLocation: 4, offset: 48, format: "float32x4" },
        ],
      },
    ],
  },
  // Quantized terrain (TerrainQuantization.BITS12): each vertex has
  // `compressed0: vec4<f32>` at location 0 packing (compressedXY,
  // compressedZH, compressedUV, encodedNormal). Shadow casting only
  // needs the position, so we decode xy + zh, apply scaleAndBias, add
  // the tile center, and RTE-encode. The scaleAndBias matrix + center
  // come from a per-command UB at binding 1 populated by the globe
  // surface renderer (`cmd._shadowCastTerrainUB`).
  quantized12: {
    vsCode: `
struct TerrainShadowUniforms {
  scaleAndBias: mat4x4<f32>,
  center3D: vec3<f32>,
  _pad0: f32,
  minMaxHeight: vec2<f32>,
  _pad1: vec2<f32>,
};
@group(0) @binding(1) var<uniform> t: TerrainShadowUniforms;

// Scene-wide exaggeration controls. Shared across every tile in a
// shadow cast pass so the per-tile UB can stay static (written once
// on tile load). Values mirror the color-pass convention:
//   exaggeration.x = vertical scale (1.0 = none)
//   exaggeration.y = relativeHeight reference (typically 0)
//   sceneMode: 0=MORPH, 1=COLUMBUS, 2=2D, 3=3D. Exaggeration only
//     applies in 3D (mode > 2.5) — matches GlobeTerrain.wgsl's check.
struct TerrainShadowGlobals {
  exaggeration: vec2<f32>,
  sceneMode: f32,
  _pad: f32,
};
@group(0) @binding(2) var<uniform> g: TerrainShadowGlobals;

const EARTH_RADIUS: f32 = 6378137.0;

// Matches czm_decompressTextureCoordinates — unpack a packed 24-bit
// (2×12-bit) value from a f32 into two f32s in [0,1].
fn decompressTC(c: f32) -> vec2<f32> {
  let temp = c / 256.0;
  let xFrac = floor(temp);
  let yFrac = c - 256.0 * xFrac;
  return vec2<f32>(xFrac / 255.0, yFrac / 255.0);
}

@vertex fn vs(@location(0) compressed0: vec4<f32>) -> @builtin(position) vec4<f32> {
  let xy = decompressTC(compressed0.x);
  let zh = decompressTC(compressed0.y);
  let scaledPos = vec3f(xy.x, xy.y, zh.x);
  var tileRelPos = (t.scaleAndBias * vec4f(scaledPos, 1.0)).xyz;

  // Apply vertical exaggeration — must match the color pass exactly
  // so shadows line up with the stretched terrain. The exaggeration
  // direction is the ellipsoid normal at this point's world position,
  // so we reconstruct worldPos temporarily to get that direction.
  let exagg = g.exaggeration.x;
  if (exagg != 1.0 && g.sceneMode > 2.5) {
    let position3D = tileRelPos + t.center3D;
    let ellipsoidNormal = normalize(position3D);
    let surfaceHeight = length(position3D) - EARTH_RADIUS;
    let relativeHeight = g.exaggeration.y;
    let newHeight = (surfaceHeight - relativeHeight) * exagg + relativeHeight;
    let clampedHeight = max(newHeight, -EARTH_RADIUS * 0.5);
    let offset = ellipsoidNormal * (clampedHeight - surfaceHeight);
    tileRelPos = tileRelPos + offset;
  }

  // RTE-preserving arithmetic. center3D is world-scale (~6M) and so is
  // camH; their difference is small enough to fit in f32 with good
  // precision. tileRelPos (≤10km) and camL (≤1m) are small residuals
  // that combine without loss.
  let rte = (t.center3D - u.camH) + tileRelPos - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 16,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastTerrainUB",
      "_shadowCastTerrainGlobalsUB",
    ],
  },
  // Uncompressed terrain mirrors `quantized12` structurally, but its
  // position does not use BITS12 decoding. The globe stores the float32x4
  // `position3DAndHeight` at offset 0. Texture coordinates and optional
  // normals extend the stride without moving it. Callers use `overrideStride`
  // for 24-, 28-, 32-, 36-, 40-, or 44-byte layouts.
  //
  // The `rte24` variant is not a valid fallback: its vec3 reads at offsets 0
  // and 12 would interpret `(height, u, v)` as `positionLow`, producing
  // shadow coordinates unrelated to the terrain surface.
  terrainUncompressed: {
    vsCode: `
struct TerrainShadowUniforms {
  scaleAndBias: mat4x4<f32>,
  center3D: vec3<f32>,
  _pad0: f32,
  minMaxHeight: vec2<f32>,
  _pad1: vec2<f32>,
};
@group(0) @binding(1) var<uniform> t: TerrainShadowUniforms;

struct TerrainShadowGlobals {
  exaggeration: vec2<f32>,
  sceneMode: f32,
  _pad: f32,
};
@group(0) @binding(2) var<uniform> g: TerrainShadowGlobals;

const EARTH_RADIUS: f32 = 6378137.0;

@vertex fn vs(@location(0) position3DAndHeight: vec4<f32>) -> @builtin(position) vec4<f32> {
  // Tile-relative position lives in the first 3 components. The
  // uncompressed VB stores it already in meters (no BITS12 scaling
  // needed), so we don't apply \`scaleAndBias\`; keep the UB layout
  // identical to \`quantized12\` for reuse of the tile/globals UBs
  // from the globe surface renderer, but this branch just reads xyz.
  var tileRelPos = position3DAndHeight.xyz;

  // Apply vertical exaggeration — must match the color pass exactly.
  // The exaggeration direction is the ellipsoid normal at this point's
  // world position (reconstructed temporarily for the compare).
  let exagg = g.exaggeration.x;
  if (exagg != 1.0 && g.sceneMode > 2.5) {
    let position3D = tileRelPos + t.center3D;
    let ellipsoidNormal = normalize(position3D);
    let surfaceHeight = length(position3D) - EARTH_RADIUS;
    let relativeHeight = g.exaggeration.y;
    let newHeight = (surfaceHeight - relativeHeight) * exagg + relativeHeight;
    let clampedHeight = max(newHeight, -EARTH_RADIUS * 0.5);
    let offset = ellipsoidNormal * (clampedHeight - surfaceHeight);
    tileRelPos = tileRelPos + offset;
  }

  // RTE-preserving arithmetic — same pattern as \`quantized12\`.
  let rte = (t.center3D - u.camH) + tileRelPos - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        // Default stride matches the minimum uncompressed terrain case
        // (position3DAndHeight + tex coords = 24 bytes). Larger strides
        // (with normals / webMercT / geodetic) arrive via
        // `overrideStride` at pipeline build time.
        arrayStride: 24,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastTerrainUB",
      "_shadowCastTerrainGlobalsUB",
    ],
  },
};

// Snapshot of the built-in shadow cast variant keys, captured at module
// load before any `registerShadowCastVariant` call can add to the table.
// Used by `_resetShadowCastVariantRegistryForSpec` so tests can strip
// test-added entries without clobbering the built-ins renderers depend on.
const _BUILTIN_SHADOW_CAST_VARIANT_KEYS = Object.freeze(
  Object.keys(SHADOW_CAST_VARIANTS).slice(),
);

/**
 * Maps a command's vertex configuration to a registered shadow cast layout
 * key. Returns null when no compatible cast pipeline exists for the command.
 * Logs once per unknown stride to avoid console spam.
 * @private
 */
function _inferShadowLayoutKey(cmd, vbStride) {
  // Explicit override on the command always wins.
  if (defined(cmd._shadowCastLayout)) {
    return cmd._shadowCastLayout;
  }
  // Stride-24 = canonical RTE primitive layout (positionHigh + positionLow).
  if (vbStride === 24 || !defined(vbStride)) {
    return "rte24";
  }
  // Stride-12 = single-vec3 world-space position. Second most common
  // layout after RTE — covers non-RTE models and debug primitives.
  // Renderers using `modelP12` or `modelInstanced` must set
  // `cmd._shadowCastLayout`, because stride 12 alone cannot distinguish
  // world-space from model-space positions.
  if (vbStride === 12) {
    return "p12";
  }
  // Stride-16 = BITS12 quantized terrain (compressed0 vec4). Globe
  // surface renderer wires its own UB via cmd._shadowCastTerrainUB,
  // but the inference is still useful when the caller forgets to set
  // the explicit layout override.
  if (vbStride === 16) {
    return "quantized12";
  }
  if (!_shadowLayoutWarned.has(vbStride)) {
    _shadowLayoutWarned.add(vbStride);
    //>>includeStart('debug', pragmas.debug);
    console.warn(
      `[WebGPUShadowMap] No shadow cast pipeline registered for vertex stride ${vbStride}. ` +
        `Commands with this layout will be skipped. See SHADOW-LAYOUT in the migration backlog.`,
    );
    //>>includeEnd('debug');
  }
  return null;
}

/**
 * Test-only hook — resets the "warned once" dedupe set so specs can
 * verify the warning path fires deterministically. Not exported on the
 * default object; only reachable through the named export.
 * @private
 */
function _resetShadowLayoutWarningsForSpec() {
  _shadowLayoutWarned.clear();
}

/**
 * Test-only hook that removes test-added shadow cast variants so the registry
 * returns to its module-load state. It mirrors
 * `_resetShadowLayoutWarningsForSpec`, allowing specs to isolate a fresh
 * registry in `afterEach` without leaking test keys across Jasmine blocks.
 * Built-in keys (`rte24`, `p12`, `modelP12`, and others) remain registered
 * because renderers expect them.
 * @private
 */
function _resetShadowCastVariantRegistryForSpec() {
  const builtin = new Set(_BUILTIN_SHADOW_CAST_VARIANT_KEYS);
  for (const key of Object.keys(SHADOW_CAST_VARIANTS)) {
    if (!builtin.has(key)) {
      delete SHADOW_CAST_VARIANTS[key];
    }
  }
}

/**
 * Registers an additional shadow cast variant (called from outside this
 * module by renderers that need a specialized vertex layout — e.g.,
 * quantized terrain or model PBR). Variants registered after the first
 * shadow cast pass will be picked up on the next pass.
 *
 * @param {string} key Unique layout name, also used as
 *                     `cmd._shadowCastLayout`.
 * @param {{vsCode: string, buffers: Array<GPUVertexBufferLayout>}} variant
 */
function registerShadowCastVariant(key, variant) {
  SHADOW_CAST_VARIANTS[key] = variant;
}

/**
 * Returns the list of currently-registered shadow cast layout keys.
 * Useful for diagnostics, tests, and visualizing which variants a renderer
 * has actually wired up.
 * @returns {string[]}
 */
function getRegisteredShadowCastVariantKeys() {
  return Object.keys(SHADOW_CAST_VARIANTS);
}

/**
 * Returns the registered variant descriptor for a given layout key, or
 * undefined if no such variant is registered. Exported for
 * `WebGPUCSMRenderer` so the CSM cast loop can read the same
 * `extraBindings` / `perCommandBindingFields` / `vertexBufferSourceSlots`
 * metadata as the single-shadow-map loop without duplicating the table.
 * The returned descriptor is shared by both paths and must be treated as
 * read-only.
 * @param {string} key
 * @returns {ShadowCastVariant | undefined}
 */
function getShadowCastVariant(key) {
  return SHADOW_CAST_VARIANTS[key];
}

export {
  SHADOW_CAST_VARIANTS,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
};

const WebGPUShadowCastVariants = Object.freeze({
  SHADOW_CAST_VARIANTS,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
});

export default WebGPUShadowCastVariants;
