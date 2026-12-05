/**
 * Handles WebGPU rendering of LabelCollection. Labels are composed of SDF
 * (Signed Distance Field) glyph billboards with antialiased edges and outlines.
 *
 * LabelCollection contains two BillboardCollections:
 *   - _glyphBillboardCollection — individual character glyphs (SDF text)
 *   - _backgroundBillboardCollection — solid background rectangles
 *
 * This renderer:
 *   1. Routes background billboards through the standard billboard pipeline
 *   2. Routes glyph billboards through the SDF pipeline with outline support
 *
 * SDF Settings (from SDFSettings.js):
 *   FONT_SIZE: 48px, PADDING: 10px, RADIUS: 8px, CUTOFF: 0.25
 *   SDF_EDGE = 1.0 - CUTOFF = 0.75 (distance at glyph boundary)
 *
 * @private
 * @module WebGPULabelRenderer
 */

import BoundingRectangle from "../../Core/BoundingRectangle.js";
import Cartesian2 from "../../Core/Cartesian2.js";
import Color from "../../Core/Color.js";
import defined from "../../Core/defined.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Cartesian3 from "../../Core/Cartesian3.js";
import Pass from "../Pass.js";
import Matrix4 from "../../Core/Matrix4.js";
import HeightReference from "../../Scene/HeightReference.js";
import SDFSettings from "../../Scene/SDFSettings.js";
import VerticalOrigin from "../../Scene/VerticalOrigin.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import WebGPUCollectionCameraUB from "./WebGPUCollectionCameraUB.js";
import FeatureRendererKey from "../FeatureRendererKey.js";
// Builds scene-framebuffer targets for collection color passes.
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";

// Import SDF shader source
import BillboardCollectionSDFWGSL from "../../Shaders/WebGPU/Collections/BillboardCollectionSDF.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
// Shared per-frame plumbing (per-device shader-module cache, pipeline-format
// generation
// invalidation, 2D/CV coplanar-depth flag + pipeline-key fold,
// resident-instance manager lazy create + the load-bearing capture→sync→
// consume ordering) + the three permanent collection sentinels. Label keeps
// its own SDF pack / define-scan / atlas-guid path / descriptors and the
// deliberate full-rebuild-on-ANY-dirty gate; only the duplicated scaffolding
// moved to the base.
import {
  beginCollectionFrame,
  endCollectionFrame,
  invalidatePipelinesOnSceneFormatChange,
  computeNoDepthTest,
  pipelineKeyWithDepthFlag,
  getOrCreateInstanceManager,
  syncInstancesAndConsume,
  validateInstanceSyncResult,
  validateInstancedDrawBuffer,
  makeDeviceShaderModuleCacheAccessor,
} from "./WebGPUCollectionRendererBase.js";
import SceneMode from "../../Scene/SceneMode.js";

const SDF_EDGE = 1.0 - SDFSettings.CUTOFF; // 0.75

// SDF instance data: 52 floats (208 bytes) — standard 24 floats + 8 for
// outline/SDF + 4 for perInstanceFlags (depth-test override, split direction,
// and distance display condition) +
// 12 for 3 NearFarScalars (translucencyByDistance,
// pixelOffsetScaleByDistance, and scaleByDistance) + 4 for threePointAttribs
// (depthOrigin + enableDepthCheck for clamp-to-ground terrain occlusion) + 4
// for the eye offset.
const FLOATS_PER_SDF_INSTANCE = 56;
const BYTES_PER_SDF_INSTANCE = FLOATS_PER_SDF_INSTANCE * 4;
const VERTICES_PER_QUAD = 6;
const UNIFORM_BUFFER_SIZE = 352;

/**
 * See WebGPUBillboardRenderer for the full rationale. Mirrors WebGL's
 * `BillboardCollection.js:1798-1799` Infinity → -1 sentinel encode so
 * the WGSL shader's `< 0` "always disable" branch fires correctly.
 */
function encodeDisableDepthTestDistance(value) {
  if (typeof value !== "number") {
    return 0.0;
  }
  if (value === Number.POSITIVE_INFINITY) {
    return -1.0;
  }
  if (isFinite(value) && value > 0.0) {
    return value;
  }
  return 0.0;
}

/**
 * Pack a CesiumJS NearFarScalar into 4 contiguous floats, mirroring
 * `WebGPUBillboardRenderer.packNearFarScalar`.
 * Identity-NFS written when `scalar` is undefined so the WGSL gate
 * produces the unchanged baseline for labels with no per-distance ramp
 * configured.
 */
function packNearFarScalar(out, offset, scalar, identity) {
  if (scalar) {
    out[offset + 0] = typeof scalar.near === "number" ? scalar.near : 0.0;
    out[offset + 1] =
      typeof scalar.nearValue === "number" ? scalar.nearValue : identity;
    out[offset + 2] = typeof scalar.far === "number" ? scalar.far : 1.0e8;
    out[offset + 3] =
      typeof scalar.farValue === "number" ? scalar.farValue : identity;
  } else {
    out[offset + 0] = 0.0;
    out[offset + 1] = identity;
    out[offset + 2] = 1.0e8;
    out[offset + 3] = identity;
  }
}

const scratchModelView = new Matrix4();
const scratchMVRTE = new Matrix4();
const scratchMVPRTE = new Matrix4();
const scratchEncodedCamera = new EncodedCartesian3();
const scratchInverseModel = new Matrix4();
const scratchCameraMC = new Cartesian3();
const scratchEncodedPos = new EncodedCartesian3();
const scratchPrevModelRTE = new Matrix4();
const scratchPrevMVPRTE = new Matrix4();
const scratchPrevCameraMC = new Cartesian3();
const scratchPrevEncodedCamera = new EncodedCartesian3();
const scratchEyeToModel = new Matrix4();
// Per-glyph normalized atlas sub-rect; see the matching scratch and rationale
// in WebGPUBillboardRenderer.js. Each glyph is
// a small image packed into a larger SDF atlas, so the full-`(0,0,1,1)`
// fallback shrank glyphs to ~1/4 area and sampled neighboring glyphs.
const scratchImageRect = new BoundingRectangle();

const SDF_INSTANCE_BUFFER_LAYOUT = {
  arrayStride: BYTES_PER_SDF_INSTANCE,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x4" }, // posHighAndScale
    { shaderLocation: 1, offset: 16, format: "float32x4" }, // posLowAndRotation
    { shaderLocation: 2, offset: 32, format: "float32x4" }, // compressedAttr0
    { shaderLocation: 3, offset: 48, format: "float32x4" }, // compressedAttr1
    { shaderLocation: 4, offset: 64, format: "float32x4" }, // color (fill)
    { shaderLocation: 5, offset: 80, format: "float32x4" }, // miscFlags
    { shaderLocation: 6, offset: 96, format: "float32x4" }, // outlineColor
    { shaderLocation: 7, offset: 112, format: "float32x4" }, // sdfParams
    // Depth-test override, split direction, and DDC — perInstanceFlags.
    //   x: disableDepthTestDistance, y: splitDirection,
    //   z: ddcNearSq, w: ddcFarSq.
    { shaderLocation: 8, offset: 128, format: "float32x4" },
    // Three NearFarScalars for
    // distance-aware translucency / pixel-offset / scale ramps.
    { shaderLocation: 9, offset: 144, format: "float32x4" }, // translucencyByDistance
    { shaderLocation: 10, offset: 160, format: "float32x4" }, // pixelOffsetScaleByDistance
    { shaderLocation: 11, offset: 176, format: "float32x4" }, // scaleByDistance
    // Three-point depth check — depthOrigin + enable.
    { shaderLocation: 12, offset: 192, format: "float32x4" }, // threePointAttribs
    { shaderLocation: 13, offset: 208, format: "float32x4" }, // eyeOffset
  ],
};

/**
 * Slot-presence predicate for the glyph resident-instance stream. Matches
 * the historical pack-loop skip (`!defined(bb) || !bb.show`): spare glyph
 * billboards parked by `LabelCollection.rebindAllGlyphs` are hidden via
 * `billboard.show = false`, so they hold no slot.
 * @private
 */
function isGlyphVisible(bb) {
  return defined(bb) && bb.show;
}

/**
 * Pack ONE glyph billboard's 56-float SDF instance record at `offset`
 * floats into `out`. Extracted from the former whole-collection
 * `buildSDFInstanceData` loop so
 * the resident-instance manager owns the resident array + upload policy.
 * Extends the standard billboard record with outline color and SDF params.
 * @private
 */
function packSDFGlyphInstance(out, offset, bb) {
  const position = bb._actualPosition || bb._position || bb.position;
  EncodedCartesian3.fromCartesian(position, scratchEncodedPos);

  // posHighAndScale
  out[offset + 0] = scratchEncodedPos.high.x;
  out[offset + 1] = scratchEncodedPos.high.y;
  out[offset + 2] = scratchEncodedPos.high.z;
  // A scale of zero collapses the quad, as on WebGL.
  out[offset + 3] = typeof bb.scale === "number" ? bb.scale : 1.0;

  // posLowAndRotation
  out[offset + 4] = scratchEncodedPos.low.x;
  out[offset + 5] = scratchEncodedPos.low.y;
  out[offset + 6] = scratchEncodedPos.low.z;
  out[offset + 7] = bb.rotation || 0.0;

  // compressedAttr0: pixelOffset.xy, translate.xy.
  // Each glyph's per-character horizontal advance + vertical baseline is
  // stored in the glyph billboard's `_translate` (set by
  // LabelCollection.repositionAllGlyphs via `_setTranslate`), SEPARATE from
  // the label's `_pixelOffset`. WebGL adds both
  // (`(translate + pixelOffset) * mpp`, BillboardCollectionVS.glsl), with the
  // pixel offset's y flipped (the API's y runs down the screen) and only the
  // translate scaled by `scaleByDistance`, so the two are packed apart and
  // combined in the shader.
  const pixelOffset = bb.pixelOffset || Cartesian2.ZERO;
  const translate = bb._translate || Cartesian2.ZERO;
  out[offset + 8] = pixelOffset.x;
  out[offset + 9] = pixelOffset.y;
  out[offset + 10] = translate.x;
  out[offset + 11] = translate.y;

  // compressedAttr1: imageRect (x,y,w,h in atlas, normalized).
  // Pull the real per-glyph atlas sub-rect via
  // `computeTextureCoordinates` (same as WebGL). The old `(0,0,1,1)`
  // fallback sampled the whole SDF atlas, so each glyph rendered at ~1/4
  // area and bled into adjacent glyphs.
  let imageRectValid = false;
  if (bb.ready && typeof bb.computeTextureCoordinates === "function") {
    const rect = bb.computeTextureCoordinates(scratchImageRect);
    if (defined(rect)) {
      out[offset + 12] = rect.x;
      out[offset + 13] = rect.y;
      out[offset + 14] = rect.width;
      out[offset + 15] = rect.height;
      imageRectValid = true;
    }
  }
  if (!imageRectValid) {
    out[offset + 12] = 0.0;
    out[offset + 13] = 0.0;
    out[offset + 14] = 1.0;
    out[offset + 15] = 1.0;
  }

  // Fill color
  const color = bb.color || Color.WHITE;
  out[offset + 16] = color.red;
  out[offset + 17] = color.green;
  out[offset + 18] = color.blue;
  out[offset + 19] = color.alpha;

  // miscFlags: show, sizeInMeters, width, height
  out[offset + 20] = 1.0;
  out[offset + 21] = bb.sizeInMeters ? 1.0 : 0.0;
  out[offset + 22] = bb.width || 32.0;
  out[offset + 23] = bb.height || 32.0;

  // Outline color — from the billboard's label parent
  const outlineColor = bb.outlineColor || Color.BLACK;
  out[offset + 24] = outlineColor.red;
  out[offset + 25] = outlineColor.green;
  out[offset + 26] = outlineColor.blue;
  out[offset + 27] = outlineColor.alpha;

  // SDF params: outlineWidth, sdfEdge, horizontalOrigin, verticalOrigin.
  // `LabelCollection` gives each glyph billboard a LEFT horizontal origin and
  // the label's vertical origin; BASELINE is placed as BOTTOM, as
  // `BillboardCollection` packs it.
  const horizontalOrigin = bb._horizontalOrigin ?? 0;
  const verticalOrigin =
    bb._verticalOrigin === VerticalOrigin.BASELINE
      ? VerticalOrigin.BOTTOM
      : (bb._verticalOrigin ?? 0);
  out[offset + 28] = bb.outlineWidth || 0.0;
  out[offset + 29] = SDF_EDGE;
  out[offset + 30] = horizontalOrigin;
  out[offset + 31] = verticalOrigin;

  // Depth-test override, split direction, and DDC — perInstanceFlags. Labels inherit
  // `disableDepthTestDistance`, `splitDirection`, and
  // `distanceDisplayCondition` from the parent Label; the glyph
  // billboards have these fields propagated from the label via
  // `Label.set distanceDisplayCondition` → `glyph.billboard.distanceDisplayCondition`.
  //   x: disableDepthTestDistance (raw meters; squared in shader)
  //   y: splitDirection
  //   z: distanceDisplayCondition.near^2
  //   w: distanceDisplayCondition.far^2
  out[offset + 32] = encodeDisableDepthTestDistance(
    bb._disableDepthTestDistance,
  );
  out[offset + 33] = bb._splitDirection ?? 0.0;
  const ddc = bb._distanceDisplayCondition;
  if (ddc) {
    const ddcNear = typeof ddc.near === "number" ? ddc.near : 0.0;
    const ddcFar =
      typeof ddc.far === "number" ? ddc.far : Number.POSITIVE_INFINITY;
    out[offset + 34] = ddcNear * ddcNear;
    out[offset + 35] = isFinite(ddcFar) ? ddcFar * ddcFar : Number.MAX_VALUE;
  } else {
    out[offset + 34] = 0.0;
    out[offset + 35] = Number.MAX_VALUE;
  }

  // Three NearFarScalar gates
  // packed into vec4 slots 9/10/11. Identity = 1.0 for all (each is
  // multiplicative onto alpha / pixel-offset / scale). The labels
  // propagate their parent's properties to glyph billboards via
  // `Label.set translucencyByDistance` etc., so reading from the
  // billboard's `_translucencyByDistance` etc. gives the right value.
  packNearFarScalar(out, offset + 36, bb._translucencyByDistance, 1.0);
  packNearFarScalar(out, offset + 40, bb._pixelOffsetScaleByDistance, 1.0);
  packNearFarScalar(out, offset + 44, bb._scaleByDistance, 1.0);

  // Three-point depth check — threePointAttribs.
  //   .x: depthOrigin.x — the label's horizontal origin
  //        (`_labelHorizontalOrigin`, set by
  //        `LabelCollection.repositionAllGlyphs`), else the glyph's own, as
  //        BillboardCollectionVS.glsl chooses it.
  //   .y: depthOrigin.y — the glyph's vertical origin.
  //   .z: enableDepthCheck — 1.0 by default. WebGL can disable this for a
  //        label below the ellipsoid using scene-mode + intersection data;
  //        that edge case is not represented here yet.
  //   .w: reserved.
  const labelHorizontalOrigin = bb._labelHorizontalOrigin;
  out[offset + 48] =
    typeof labelHorizontalOrigin === "number"
      ? labelHorizontalOrigin
      : horizontalOrigin;
  out[offset + 49] = verticalOrigin;
  out[offset + 50] = 1.0;
  out[offset + 51] = 0.0;

  // Eye offset in meters; its z grows by 0.5 percent for a height-referenced
  // label, as `BillboardCollection` writes it.
  const eyeOffset = bb._eyeOffset;
  const heightReferenced =
    defined(bb._heightReference) &&
    bb._heightReference !== HeightReference.NONE;
  out[offset + 52] = eyeOffset ? eyeOffset.x : 0.0;
  out[offset + 53] = eyeOffset ? eyeOffset.y : 0.0;
  out[offset + 54] = eyeOffset
    ? heightReferenced
      ? eyeOffset.z * 1.005
      : eyeOffset.z
    : 0.0;
  out[offset + 55] = 0.0;
}

/**
 * Walk the glyph collection and compute the active defines for this
 * frame. Mirrors BillboardCollection's defines path — any glyph with a
 * per-instance override or a non-zero split direction activates the
 * matching feature. When all labels are default the baseline (0)
 * pipeline stays the hot path.
 * @private
 */
function computeLabelDefinesForFrame(glyphCollection, frameState) {
  let defines = 0;
  // Renderer-wide log depth — OR the LOG_DEPTH
  // bit when the master switch + per-frame flag are on. The bit keys the
  // shader-module cache AND the pipeline maps/names, so the flip rebuilds
  // through the normal keyed-miss path. Inert while the switch defaults
  // FALSE (defines unchanged, byte-identical shaders).
  if (isWebGPULogDepthActive(frameState?.context, frameState)) {
    defines |= ShaderDefine.LOG_DEPTH;
  }
  const frameMin =
    typeof frameState?.minimumDisableDepthTestDistance === "number"
      ? frameState.minimumDisableDepthTestDistance
      : 0.0;
  if (frameMin !== 0.0) {
    defines |= ShaderDefine.DISABLE_DEPTH_DISTANCE;
  }
  // Three-point depth checks use `_shaderClampToGround`, which
  // lives on the underlying glyph BillboardCollection (Label
  // delegates clamp-to-ground propagation through the billboard
  // collection it owns).
  if (glyphCollection._shaderClampToGround === true) {
    defines |= ShaderDefine.VS_THREE_POINT_DEPTH_CHECK;
  }
  const billboards = glyphCollection._billboards;
  const length = glyphCollection.length;
  // Labels participate in all six
  // distance-related defines (Billboard's full set, since labels render
  // through the SDF Billboard variant).
  const all =
    ShaderDefine.DISABLE_DEPTH_DISTANCE |
    ShaderDefine.SPLIT_ENABLED |
    ShaderDefine.DISTANCE_DISPLAY_CONDITION |
    ShaderDefine.EYE_DISTANCE_TRANSLUCENCY |
    ShaderDefine.EYE_DISTANCE_PIXEL_OFFSET |
    ShaderDefine.EYE_DISTANCE_SCALING;
  for (let i = 0; i < length; i++) {
    if ((defines & all) === all) {
      break;
    }
    const bb = billboards[i];
    if (!defined(bb) || !bb.show) {
      continue;
    }
    if (
      (defines & ShaderDefine.DISABLE_DEPTH_DISTANCE) === 0 &&
      typeof bb._disableDepthTestDistance === "number" &&
      bb._disableDepthTestDistance !== 0.0
    ) {
      defines |= ShaderDefine.DISABLE_DEPTH_DISTANCE;
    }
    if (
      (defines & ShaderDefine.SPLIT_ENABLED) === 0 &&
      bb._splitDirection !== undefined &&
      bb._splitDirection !== 0.0
    ) {
      defines |= ShaderDefine.SPLIT_ENABLED;
    }
    // DDC + three NearFarScalar gates.
    if (
      (defines & ShaderDefine.DISTANCE_DISPLAY_CONDITION) === 0 &&
      defined(bb._distanceDisplayCondition)
    ) {
      defines |= ShaderDefine.DISTANCE_DISPLAY_CONDITION;
    }
    if (
      (defines & ShaderDefine.EYE_DISTANCE_TRANSLUCENCY) === 0 &&
      defined(bb._translucencyByDistance)
    ) {
      defines |= ShaderDefine.EYE_DISTANCE_TRANSLUCENCY;
    }
    if (
      (defines & ShaderDefine.EYE_DISTANCE_PIXEL_OFFSET) === 0 &&
      defined(bb._pixelOffsetScaleByDistance)
    ) {
      defines |= ShaderDefine.EYE_DISTANCE_PIXEL_OFFSET;
    }
    if (
      (defines & ShaderDefine.EYE_DISTANCE_SCALING) === 0 &&
      defined(bb._scaleByDistance)
    ) {
      defines |= ShaderDefine.EYE_DISTANCE_SCALING;
    }
  }
  return defines;
}

// Module-level shader-module cache keyed by GPUDevice (same pattern as
// WebGPUBillboardRenderer). Shared across every LabelCollection.
// The per-`GPUDevice` cache WeakMap and lazy getter come from the shared
// accessor factory, keeping the Billboard/Point/Polyline behavior identical.
const getSDFShaderModuleCache = makeDeviceShaderModuleCacheAccessor();

/**
 * Prewarm the SDF shader module for every define set the first 30
 * frames are likely to touch. Idempotent per device.
 * @private
 */
function prewarmLabelShaders(device) {
  const cache = getSDFShaderModuleCache(device);
  if (cache._labelPrewarmed) {
    return;
  }
  const D = ShaderDefine;
  // Prewarm the four distance gates. Most KML / GeoJSON labels combine DDC +
  // translucency; some additionally use scale-by-distance for
  // zoom-aware UI labels.
  const D_KML = D.DISTANCE_DISPLAY_CONDITION | D.EYE_DISTANCE_TRANSLUCENCY;
  const ALL_DDC_GATES =
    D.DISTANCE_DISPLAY_CONDITION |
    D.EYE_DISTANCE_TRANSLUCENCY |
    D.EYE_DISTANCE_PIXEL_OFFSET |
    D.EYE_DISTANCE_SCALING;
  const D_PROD = D.DISABLE_DEPTH_DISTANCE | D.SPLIT_ENABLED | ALL_DDC_GATES;
  cache.prewarm(
    ShaderSourceId.BILLBOARD_COLLECTION_SDF,
    BillboardCollectionSDFWGSL,
    [
      0,
      D.DISABLE_DEPTH_DISTANCE,
      D.SPLIT_ENABLED,
      D.DISTANCE_DISPLAY_CONDITION,
      D.EYE_DISTANCE_TRANSLUCENCY,
      D.DISABLE_DEPTH_DISTANCE | D.SPLIT_ENABLED,
      D_KML,
      ALL_DDC_GATES,
      D_PROD,
      // Clamp-to-ground labels are very common (KML/GeoJSON), so warm the
      // 3-point-only and 3-point + KML combos.
      D.VS_THREE_POINT_DEPTH_CHECK,
      D.VS_THREE_POINT_DEPTH_CHECK | D_KML,
      D_PROD | D.VS_THREE_POINT_DEPTH_CHECK,
    ],
    "Label SDF shader",
  );
  cache._labelPrewarmed = true;
}

function packUniforms(uniformData, frameState, modelMatrix, labelCollection) {
  const context = frameState.context;
  const uniformState = context.uniformState;
  const canvas = context.canvas;

  Matrix4.multiply(uniformState.view, modelMatrix, scratchModelView);
  Matrix4.clone(scratchModelView, scratchMVRTE);
  scratchMVRTE[12] = 0.0;
  scratchMVRTE[13] = 0.0;
  scratchMVRTE[14] = 0.0;
  Matrix4.multiply(uniformState.projection, scratchMVRTE, scratchMVPRTE);
  Matrix4.pack(scratchMVPRTE, uniformData, 0);

  // eyeToModel: the inverse of the relative-to-eye model-view matrix, which
  // takes an eye-space eye offset into the frame the glyph positions are
  // encoded in.
  Matrix4.inverse(scratchMVRTE, scratchEyeToModel);
  Matrix4.pack(scratchEyeToModel, uniformData, 16);

  // Encode camera in model frame to match per-vertex RTE encoding (C-P5).
  Matrix4.inverse(modelMatrix, scratchInverseModel);
  Matrix4.multiplyByPoint(
    scratchInverseModel,
    frameState.camera.positionWC,
    scratchCameraMC,
  );
  EncodedCartesian3.fromCartesian(scratchCameraMC, scratchEncodedCamera);
  // Renderer-wide log depth — encode frustum
  // (near, far) + oneOverLog2FarDepthFromNearPlusOne packed into the
  // reserved lanes. Same source every producer uses
  // (uniformState.currentFrustum at scene-update time); unconditional —
  // only the LOG_DEPTH shader variant reads them.
  //
  // Prefer the stashed full-frustum encode (`_logDepthEncodeNearFar`) over the live
  // per-slice `currentFrustum` so a per-slice REPACK (2D/CV) keeps the label's
  // log depth on the same curve as the globe's. See the same fix in
  // WebGPUPointPrimitiveRenderer.packUniforms.
  const ldEncode = uniformState._logDepthEncodeNearFar;
  const ldFrustum = uniformState.currentFrustum;
  let ldNear = ldFrustum ? ldFrustum.x : 0.0;
  let ldFar = ldFrustum ? ldFrustum.y : 0.0;
  let ldFactor =
    typeof uniformState.oneOverLog2FarDepthFromNearPlusOne === "number"
      ? uniformState.oneOverLog2FarDepthFromNearPlusOne
      : 0.0;
  if (ldEncode && ldEncode[1] > ldEncode[0]) {
    ldNear = ldEncode[0];
    ldFar = ldEncode[1];
    const ldLog2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = ldLog2Far > 0.0 ? 1.0 / ldLog2Far : 0.0;
  } else if (!(ldFactor > 0.0) && ldFar > ldNear) {
    const ldLog2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = ldLog2Far > 0.0 ? 1.0 / ldLog2Far : 0.0;
  }
  uniformData[32] = scratchEncodedCamera.high.x;
  uniformData[33] = scratchEncodedCamera.high.y;
  uniformData[34] = scratchEncodedCamera.high.z;
  uniformData[35] = ldNear;
  uniformData[36] = scratchEncodedCamera.low.x;
  uniformData[37] = scratchEncodedCamera.low.y;
  uniformData[38] = scratchEncodedCamera.low.z;
  uniformData[39] = ldFar;

  uniformData[40] = canvas.width;
  uniformData[41] = canvas.height;
  // `highResMultiplier` = devicePixelRatio so the
  // WGSL converts CSS-pixel glyph sizes to device pixels (the viewport is in
  // device pixels). Was 1.0, which rendered labels at 1/pixelRatio the linear
  // size (1/4 area at DPR 2). See WebGPUBillboardRenderer.packUniforms.
  uniformData[42] =
    typeof frameState.pixelRatio === "number" ? frameState.pixelRatio : 1.0;
  // Pull threePointDepthTestDistance
  // from the parent LabelCollection's underlying glyph BillboardCollection.
  // Labels delegate to BillboardCollection internally, so the value
  // lives on the glyph collection.
  let threePointDist = 0.0;
  const glyphCollection = labelCollection?._glyphBillboardCollection;
  if (typeof glyphCollection?._threePointDepthTestDistance === "number") {
    threePointDist = glyphCollection._threePointDepthTestDistance;
  }
  uniformData[43] = threePointDist;

  // Frame-wide fallback threshold (meters).
  uniformData[44] =
    typeof frameState?.minimumDisableDepthTestDistance === "number"
      ? frameState.minimumDisableDepthTestDistance
      : 0.0;
  // Split cutoff in framebuffer pixels.
  const splitFraction =
    typeof frameState?.splitPosition === "number"
      ? frameState.splitPosition
      : 0.0;
  const drawingBufferWidth = context?.drawingBufferWidth ?? canvas.width ?? 0.0;
  uniformData[45] = splitFraction * drawingBufferWidth;
  // Log-depth factor at float 46 (previously implicit padding).
  uniformData[46] = ldFactor;
  uniformData[47] = 0.0;

  // Previous-frame twin of `mvpRelativeToEye` at slots 48..63.
  // `previousViewProjectionRelativeToEye` is already the previous projection
  // times the previous view with its translation column zeroed, so composing
  // it with the model matrix (translation zeroed too) is the whole model step.
  const prevVPRTE = uniformState.previousViewProjectionRelativeToEye;
  if (prevVPRTE) {
    Matrix4.clone(modelMatrix, scratchPrevModelRTE);
    scratchPrevModelRTE[12] = 0.0;
    scratchPrevModelRTE[13] = 0.0;
    scratchPrevModelRTE[14] = 0.0;
    Matrix4.multiply(prevVPRTE, scratchPrevModelRTE, scratchPrevMVPRTE);
    Matrix4.pack(scratchPrevMVPRTE, uniformData, 48);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 48);
  }

  // Previous encoded camera split at slots 64..66 and 68..70. It has to be the
  // camera of the SAME frame as the matrix above and be encoded in the frame
  // the previous positions are in, so it reuses `scratchInverseModel`.
  const prevCameraPositionWC = uniformState.previousCameraPosition;
  if (prevCameraPositionWC) {
    Matrix4.multiplyByPoint(
      scratchInverseModel,
      prevCameraPositionWC,
      scratchPrevCameraMC,
    );
    EncodedCartesian3.fromCartesian(
      scratchPrevCameraMC,
      scratchPrevEncodedCamera,
    );
    uniformData[64] = scratchPrevEncodedCamera.high.x;
    uniformData[65] = scratchPrevEncodedCamera.high.y;
    uniformData[66] = scratchPrevEncodedCamera.high.z;
    uniformData[68] = scratchPrevEncodedCamera.low.x;
    uniformData[69] = scratchPrevEncodedCamera.low.y;
    uniformData[70] = scratchPrevEncodedCamera.low.z;
  } else {
    uniformData[64] = 0.0;
    uniformData[65] = 0.0;
    uniformData[66] = 0.0;
    uniformData[68] = 0.0;
    uniformData[69] = 0.0;
    uniformData[70] = 0.0;
  }
  uniformData[67] = 0.0;
  uniformData[71] = 0.0;

  // previousViewProjection at slots 72..87 (16 floats, 64 bytes).
  // `UniformState.update()` caches last frame's viewProjection. It is kept at
  // the struct tail for the camera-uniform layout rule; the velocity stage
  // reads the relative-to-eye pair above instead.
  const prevVP = uniformState.previousViewProjection;
  if (prevVP) {
    Matrix4.pack(prevVP, uniformData, 72);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 72);
  }
}

function createPlaceholderTexture(device) {
  const texture = device.createTexture({
    size: [1, 1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    new Uint8Array([255, 255, 255, 255]),
    { bytesPerRow: 4 },
    [1, 1, 1],
  );
  return texture;
}

function createSDFBindGroupLayout(device) {
  return makeBindGroupLayout(device, "Label SDF bind group layout", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    texture(1, Stage.FRAGMENT),
    sampler(2, Stage.FRAGMENT),
    // Globe depth (packed RGBA) for three-point depth checks
    // + sampler. VS-only visibility; placeholder bound when the
    // feature is off so the BGL is canonical across all ifdef
    // variants.
    texture(3, Stage.VERTEX),
    sampler(4, Stage.VERTEX),
  ]);
}

/**
 * Build the cache-friendly `WebGPURenderPipelineDescriptor` for a given
 * (defines, format, depthFormat) tuple. The actual `GPURenderPipeline`
 * is materialized through `webgpuPipelineCache.getPipeline()` so two
 * LabelCollections with identical render-target shape + defines share
 * one pipeline.
 *
 * Pipeline creation is centralized through the shared cache.
 * @private
 */
function buildSDFDescriptor(
  device,
  shaderModule,
  format,
  depthFormat,
  bindGroupLayout,
  defines,
  sampleCount,
  noDepthTest,
) {
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bindGroupLayout],
  });

  return {
    name: `Label SDF pipeline [${format}/${depthFormat}/defines=0x${defines.toString(16)}/ms=${sampleCount ?? 1}${noDepthTest ? "/noDepth" : ""}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: [SDF_INSTANCE_BUFFER_LAYOUT],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // Scene-framebuffer target. Standard
      // alpha-over blend matches the helper's `translucent: true`
      // default exactly (src-alpha / one-minus-src-alpha with explicit
      // `operation: "add"`), so we use the shorthand.
      targets: makeSceneFBTargets(format, { translucent: true }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      // Disable the depth test in settled
      // 2D/CV so coplanar map-surface label glyphs draw on top of the flat map
      // instead of losing the `less-equal` test to z-fighting. See
      // WebGPUBillboardRenderer for the full rationale; mirrors the
      // PolylineCollection reference. 3D / mid-morph is unchanged.
      depthCompare: noDepthTest ? "always" : "less-equal",
    },
    // Match the scene-framebuffer MSAA sample count; see WebGPUBillboardRenderer for rationale.
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
}

/**
 * Second VB layout for the velocity pipeline. Same per-instance stride
 * as the SDF instance buffer (the renderer keeps a one-frame-lagged
 * mirror of the same data); the velocity VS only reads positions via
 * locations 14 (high) + 15 (low), the next free slots after the SDF
 * VS's existing 0-13 attribute set.
 * @private
 */
const VELOCITY_PREV_INSTANCE_BUFFER_LAYOUT = {
  arrayStride: BYTES_PER_SDF_INSTANCE,
  stepMode: "instance",
  attributes: [
    // prevPosHighAndScale at byte 0 — mirrors SDF location 0.
    { shaderLocation: 14, offset: 0, format: "float32x4" },
    // prevPosLowAndRotation at byte 16 — mirrors SDF location 1.
    { shaderLocation: 15, offset: 16, format: "float32x4" },
  ],
};

/**
 * Descriptor for the SDF velocity pipeline variant. Same VS layout /
 * shader module / pipeline layout as the regular SDF pipeline; the
 * fragment entry is `fragmentVelocityMain` and the target format is
 * `rg16float` (the scene-FB velocity texture format). Depth is read-
 * only so fragments behind opaque geometry fail the depth test.
 * Mirrors `WebGPUBillboardRenderer.buildBillboardVelocityDescriptor`.
 * @private
 */
function buildSDFVelocityDescriptor(
  device,
  shaderModule,
  depthFormat,
  bindGroupLayout,
  defines,
) {
  return {
    name: `Label SDF velocity pipeline [${depthFormat}/defines=0x${defines.toString(16)}]`,
    layout: device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    }),
    vertex: {
      module: shaderModule,
      entryPoint: "vertexVelocityMain",
      buffers: [
        SDF_INSTANCE_BUFFER_LAYOUT,
        VELOCITY_PREV_INSTANCE_BUFFER_LAYOUT,
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMain",
      targets: [{ format: "rg16float" }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
  };
}

/**
 * Convert our cache-friendly descriptor back into the WebGPU descriptor
 * shape for the fallback path (no central cache available — typically a
 * WebGL-backed graphics context). Mirrors the helper in Polyline / Cloud /
 * Voxel migrations.
 * @private
 */
function descriptorToGPU(d) {
  return {
    label: d.name,
    layout: d.layout ?? "auto",
    vertex: {
      module: d.vertex.module,
      entryPoint: d.vertex.entryPoint,
      buffers: d.vertex.buffers,
    },
    fragment: d.fragment
      ? {
          module: d.fragment.module,
          entryPoint: d.fragment.entryPoint,
          targets: d.fragment.targets,
        }
      : undefined,
    primitive: d.primitive,
    depthStencil: d.depthStencil,
    multisample: d.multisample,
  };
}

/**
 * Resolve the SDF pipeline through the central pipeline cache. Returns
 * the existing GPU pipeline if cached; otherwise kicks off async creation
 * and returns null so the caller skips the frame.
 *
 * Mirrors `tryResolvePolylinePipeline` and resolves through the shared cache.
 * @private
 */
function tryResolveLabelSDFPipeline(device, pipelineCache, entry) {
  if (entry.pipeline) {
    return entry.pipeline;
  }
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(entry.descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.pending = false;
      return sync;
    }
    if (!entry.pending) {
      entry.pending = true;
      pipelineCache
        .getPipeline(entry.descriptor)
        .then((p) => {
          entry.pipeline = p;
          entry.pending = false;
        })
        .catch(() => {
          // Errors already logged by the cache.
          entry.pending = false;
        });
    }
    return null;
  }
  // Fallback — direct synchronous creation preserves the same behavior.
  entry.pipeline = device.createRenderPipeline(
    descriptorToGPU(entry.descriptor),
  );
  entry.pending = false;
  return entry.pipeline;
}

/**
 * Updates or creates WebGPU draw commands for LabelCollection.
 * Handles both glyph (SDF) and background billboard rendering.
 *
 * @param {LabelCollection} labelCollection
 * @param {FrameState} frameState
 * @param {Array} commandList
 */
function updateWebGPULabels(labelCollection, frameState, commandList) {
  const glyphCollection = labelCollection._glyphBillboardCollection;
  if (!glyphCollection || glyphCollection.length === 0) {
    return;
  }

  if (!defined(labelCollection._webgpuLabelCache)) {
    labelCollection._webgpuLabelCache = {};
  }

  // Permanent re-entry / infinite-loop
  // guard around the whole (synchronous) label update. The inner build is
  // synchronous, so the begin/end bracket it directly; the `finally` always
  // settles the per-collection depth back to 0. Matches the Billboard /
  // Point / Cloud / Polyline pattern.
  beginCollectionFrame(labelCollection._webgpuLabelCache, "LabelCollection");
  try {
    _updateWebGPULabelsInner(labelCollection, frameState, commandList);
  } finally {
    endCollectionFrame(labelCollection._webgpuLabelCache);
  }
}

function _updateWebGPULabelsInner(labelCollection, frameState, commandList) {
  const context = frameState.context;
  const device = context.device;
  const glyphCollection = labelCollection._glyphBillboardCollection;
  const backgroundCollection = labelCollection._backgroundBillboardCollection;

  // Cache initialized by the outer `updateWebGPULabels` wrapper.
  const cache = labelCollection._webgpuLabelCache;

  // Prewarm SDF shader module variants (idempotent per device).
  prewarmLabelShaders(device);

  // Shared bind-group layout across every (defines-set) pipeline.
  if (!defined(cache.sdfBindGroupLayout)) {
    cache.sdfBindGroupLayout = createSDFBindGroupLayout(device);
  }

  // Pick the right SDF pipeline for this frame's
  // glyph state. Pipeline + shader module cache by active defines.
  // The local Map stores entry slots
  // `{ descriptor, pipeline, pending }`; the GPU pipeline is materialized
  // through the central `webgpuPipelineCache` so two LabelCollections
  // with identical (defines, render-target shape) share one
  // `GPURenderPipeline`.
  const defines = computeLabelDefinesForFrame(glyphCollection, frameState);
  if (!defined(cache.sdfPipelineEntries)) {
    cache.sdfPipelineEntries = new Map();
    // Velocity pipeline cache.
    // Same (defines) keying as the regular pipeline so a label
    // collection's color and velocity pipelines stay in lockstep.
    cache.sdfVelocityPipelineEntries = new Map();
  }
  // Invalidate cached pipeline entries on scene format change. The shared
  // guard clears the color + velocity
  // defines→entry maps when `_scenePipelineFormatGeneration` bumps.
  invalidatePipelinesOnSceneFormatChange(cache, context, [
    cache.sdfPipelineEntries,
    cache.sdfVelocityPipelineEntries,
  ]);
  // Settled 2D/CV draws coplanar label
  // glyphs on top of the flat map with the depth test disabled. Fold the flag
  // into the pipeline-cache key as its own dimension (`defines * 2 + flag`)
  // rather than consuming define bit 31, so 3D keeps its
  // `less-equal` variant byte-identical. (Shared base helpers —
  // `computeNoDepthTest` is `morphTime === 0 && mode !== SCENE3D`,
  // byte-identical to the prior inline derivation.)
  const noDepthTest = computeNoDepthTest(frameState);
  const pipelineKey = pipelineKeyWithDepthFlag(defines, noDepthTest);
  let entry = cache.sdfPipelineEntries.get(pipelineKey);
  if (!defined(entry)) {
    const format = context.scenePipelineFormat || "bgra8unorm";
    const depthFmt = context.depthFormat || "depth24plus-stencil8";
    const moduleCache = getSDFShaderModuleCache(device);
    const shaderModule = moduleCache.getOrCreate(
      ShaderSourceId.BILLBOARD_COLLECTION_SDF,
      BillboardCollectionSDFWGSL,
      defines,
      "Label SDF shader",
    );
    const sampleCount = context._msaaSamples ?? 1;
    const descriptor = buildSDFDescriptor(
      device,
      shaderModule,
      format,
      depthFmt,
      cache.sdfBindGroupLayout,
      defines,
      sampleCount,
      noDepthTest,
    );
    entry = { descriptor, pipeline: null, pending: false };
    cache.sdfPipelineEntries.set(pipelineKey, entry);
  }
  const sdfPipeline = tryResolveLabelSDFPipeline(
    device,
    context.webgpuPipelineCache ?? null,
    entry,
  );
  if (!sdfPipeline) {
    // Pipeline still materializing in the central cache; skip this frame.
    return;
  }
  cache.sdfPipeline = sdfPipeline;

  // Resolve the velocity pipeline lazily, gated on TAA being enabled
  // this frame. Static label scenes (TAA off) never construct a
  // velocity pipeline. Reuses the same shader module + bind group
  // layout as the color SDF pipeline.
  let velocityPipeline = null;
  if (frameState.taaEnabled === true) {
    let velEntry = cache.sdfVelocityPipelineEntries.get(defines);
    if (!defined(velEntry)) {
      const depthFmt2 = context.depthFormat || "depth24plus-stencil8";
      const moduleCache2 = getSDFShaderModuleCache(device);
      const shaderModule2 = moduleCache2.getOrCreate(
        ShaderSourceId.BILLBOARD_COLLECTION_SDF,
        BillboardCollectionSDFWGSL,
        defines,
        "Label SDF shader",
      );
      const velDescriptor = buildSDFVelocityDescriptor(
        device,
        shaderModule2,
        depthFmt2,
        cache.sdfBindGroupLayout,
        defines,
      );
      velEntry = { descriptor: velDescriptor, pipeline: null, pending: false };
      cache.sdfVelocityPipelineEntries.set(defines, velEntry);
    }
    velocityPipeline = tryResolveLabelSDFPipeline(
      device,
      context.webgpuPipelineCache ?? null,
      velEntry,
    );
  }
  cache.sdfVelocityPipeline = velocityPipeline;

  // Uniform buffer (once)
  if (!defined(cache.uniformBuffer)) {
    cache.uniformBuffer = WebGPUBuffer.createUniformBuffer(
      device,
      UNIFORM_BUFFER_SIZE,
      "Label uniforms",
    );
    cache.uniformData = new Float32Array(UNIFORM_BUFFER_SIZE / 4);
  }

  // Update uniforms
  const modelMatrix = labelCollection.modelMatrix || Matrix4.IDENTITY;
  packUniforms(cache.uniformData, frameState, modelMatrix, labelCollection);
  device.queue.writeBuffer(
    cache.uniformBuffer.buffer,
    0,
    cache.uniformData.buffer,
    0,
    UNIFORM_BUFFER_SIZE,
  );

  // Atlas texture \u2014 use the glyph collection's texture atlas. Re-resolve every
  // frame against the atlas's `guid` so that when the atlas rasterizes new
  // glyphs (or is resized) the bind group picks up the new GPU texture view.
  // Previously the first-frame view (usually the placeholder) was cached
  // forever and labels stayed blank for the lifetime of the collection.
  const atlas = glyphCollection._textureAtlas;
  const atlasGuid = atlas?.guid;

  let atlasTextureView;
  let atlasSampler;
  let atlasSourceTag = "placeholder";

  if (defined(atlas) && defined(atlas._webgpuTexture)) {
    atlasTextureView = atlas._webgpuTexture.view;
    atlasSampler = atlas._webgpuTexture.sampler;
    atlasSourceTag = "glyph-atlas-direct";
  } else if (defined(atlas?.texture)) {
    // CesiumJS Texture wrapping the WebGL stub \u2014 dig down to the real WebGPU
    // resource published by WebGLStubTexture.
    const tex = atlas.texture;
    const stub = tex?._texture?._webgpuTexture || tex?._webgpuTexture;
    if (stub) {
      atlasTextureView = stub.view;
      atlasSampler =
        stub.sampler ||
        cache.defaultSampler ||
        device.createSampler({ minFilter: "linear", magFilter: "linear" });
      atlasSourceTag = "glyph-atlas-stub";
    }
  }

  if (!defined(atlasTextureView)) {
    // Still waiting on the SDF rasterizer; bind the 1x1 placeholder.
    if (!defined(cache.placeholderTexture)) {
      cache.placeholderTexture = createPlaceholderTexture(device);
      cache.placeholderTextureView = cache.placeholderTexture.createView();
      cache.defaultSampler = device.createSampler({
        minFilter: "linear",
        magFilter: "linear",
      });
    }
    atlasTextureView = cache.placeholderTextureView;
    atlasSampler = cache.defaultSampler;
  }

  // Cache the resolved view + guid so callers can detect when the bind group
  // needs rebuilding. We always rebuild below since atlas view may rotate.
  cache.atlasTextureView = atlasTextureView;
  cache.atlasSampler = atlasSampler;
  cache.atlasGuid = atlasGuid;
  cache.atlasSourceTag = atlasSourceTag;

  // Globe depth view + sampler for three-point depth checks. Mirrors
  // WebGPUBillboardRenderer's plumbing. A placeholder is bound when no globe
  // depth is published this frame.
  if (!defined(cache.globeDepthPlaceholder)) {
    cache.globeDepthPlaceholder = device.createTexture({
      label: "Label globe-depth placeholder 1x1",
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: cache.globeDepthPlaceholder },
      new Uint8Array([0, 0, 0, 0]),
      { bytesPerRow: 4 },
      [1, 1, 1],
    );
    cache.globeDepthPlaceholderView = cache.globeDepthPlaceholder.createView();
    cache.globeDepthSampler = device.createSampler({
      label: "Label globe-depth sampler",
      minFilter: "nearest",
      magFilter: "nearest",
    });
  }
  // Track by underlying texture identity, not view object. The scene renderer
  // creates a fresh `GPUTextureView` every frame from a stable
  // `GPUTexture`, so view-object identity comparison rebuilds bind
  // groups every frame on globe scenes. Texture identity is stable
  // across frames (only changes on viewport resize). When the texture
  // rotates we re-create the view; otherwise we reuse our cached
  // view + bind group.
  const globeDepthTexture = context._globeDepthTexture ?? null;
  if (cache.globeDepthCachedTexture !== globeDepthTexture) {
    cache.globeDepthCachedTexture = globeDepthTexture;
    cache.globeDepthCachedView =
      globeDepthTexture !== null ? globeDepthTexture.createView() : null;
  }
  const globeDepthView =
    cache.globeDepthCachedView ?? cache.globeDepthPlaceholderView;

  // Rebuild the bind group only when a bound resource changes. Recreating it
  // unconditionally would pay the
  // `createBindGroup` cost for every Sandcastle frame even when the
  // atlas, globe depth view, and uniform buffer were all stable.
  // With texture-identity tracking above, even globe scenes hit a
  // stable cache after the first frame.
  const uniformBuffer = cache.uniformBuffer.buffer;
  const sdfBindGroupNeedsRebuild =
    !defined(cache.sdfBindGroup) ||
    cache.sdfBindGroupAtlasView !== atlasTextureView ||
    cache.sdfBindGroupAtlasSampler !== atlasSampler ||
    cache.sdfBindGroupGlobeDepthView !== globeDepthView ||
    cache.sdfBindGroupUniformBuffer !== uniformBuffer;
  if (sdfBindGroupNeedsRebuild) {
    cache.sdfBindGroup = device.createBindGroup({
      layout: cache.sdfBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: atlasTextureView },
        { binding: 2, resource: atlasSampler },
        { binding: 3, resource: globeDepthView },
        { binding: 4, resource: cache.globeDepthSampler },
      ],
    });
    cache.sdfBindGroupAtlasView = atlasTextureView;
    cache.sdfBindGroupAtlasSampler = atlasSampler;
    cache.sdfBindGroupGlobeDepthView = globeDepthView;
    cache.sdfBindGroupUniformBuffer = uniformBuffer;
  }

  // Per-slice camera UB. Label's group 0 mixes the camera buffer (binding 0)
  // with the SDF atlas
  // texture/sampler + globe-depth view/sampler (bindings 1-4); the resolver
  // rebuilds group 0 with the slice's own buffer + those same texture refs.
  // The static `cache.sdfBindGroup` is the slice-0 / single-frustum fallback.
  if (!defined(cache.cameraUB)) {
    cache.cameraUB = new WebGPUCollectionCameraUB(device, "Label");
  }
  cache.cameraUB.bindUniformState(context.uniformState);
  // Repack the camera UB per slice at draw time in 2D/CV/MORPHING so the MVP
  // uses the live
  // slice projection (WebGPU depth range). SCENE3D stays snapshot-only.
  const repackPerSlice = frameState.mode !== SceneMode.SCENE3D;
  cache.cameraResolver = cache.cameraUB.makeResolver({
    bufferSize: UNIFORM_BUFFER_SIZE,
    bindGroupLayout: cache.sdfBindGroupLayout,
    pack: (data) =>
      packUniforms(data, frameState, modelMatrix, labelCollection),
    repackPerSlice: repackPerSlice,
    extraEntries: [
      { binding: 1, resource: atlasTextureView },
      { binding: 2, resource: atlasSampler },
      { binding: 3, resource: globeDepthView },
      { binding: 4, resource: cache.globeDepthSampler },
    ],
  });

  // SDF instance data — resident-instance manager path. The manager owns the
  // resident CPU array, the GPU vertex
  // buffer, and the slot-aligned velocity prev mirror, replacing the
  // former unconditional whole-collection pack + writeBuffer every frame.
  //
  // GRANULARITY NOTE (load-bearing): unlike billboards/points, the glyph
  // stream takes the FULL-REBUILD path whenever ANY glyph is dirty
  // (`forceFullRebuild` includes `glyphDirtyCount > 0`). Label dirty
  // granularity is NOT sound for per-slot partial writes:
  //   - `LabelCollection.repositionAllGlyphs` mutates glyph layout state
  //     via direct field writes (`billboard._labelDimensions.x = ...`,
  //     `._labelHorizontalOrigin = ...`) that never call makeDirty, and
  //   - `rebindAllGlyphs` re-purposes spare billboards across labels
  //     (show toggles + image swaps), shifting the compacted slot mapping
  //     mid-frame in ways one glyph's dirty entry doesn't describe.
  // A partial write driven by that list can render stale glyphs, so this path
  // stays conservative about correctness. A settled label collection (dirty
  // list empty) still uploads nothing instead of repacking and re-uploading
  // every glyph every frame.
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  // Lazily create the shared resident instance manager. It is stored on
  // `cache.instanceManager` (the base's field); `cache.sdfInstanceManager`
  // remains a back-compat alias for any external probe that reads it.
  const instanceManager = getOrCreateInstanceManager(
    cache,
    device,
    "Label SDF instances",
  );
  cache.sdfInstanceManager = instanceManager;

  // ORDERING (load-bearing): capture the dirty state BEFORE the consume
  // call below clears it. `_createVertexArray` covers glyph add/remove/
  // mode-change; atlas-guid rotation re-shapes every packed imageRect;
  // MORPHING recomputes `_actualPosition` per frame without dirtying.
  // GRANULARITY (Label-specific, preserved): the glyph stream takes the
  // FULL-REBUILD path whenever ANY glyph is dirty (`glyphDirtyCount > 0`) —
  // unlike billboards/points it does NOT partial-write, because glyph dirty
  // granularity isn't sound for per-slot writes (see the note above).
  const glyphDirtyCount = glyphCollection._billboardsToUpdateIndex;
  const forceFullRebuild =
    glyphDirtyCount > 0 ||
    glyphCollection._createVertexArray === true ||
    cache._instanceDefines !== defines ||
    cache._instanceSceneMode !== frameState.mode ||
    cache._instanceAtlasGuid !== atlasGuid ||
    frameState.mode === SceneMode.MORPHING;

  // The capture→sync→consume ordering is enforced structurally by
  // `syncInstancesAndConsume` runs the sync
  // against the captured dirty snapshot, THEN invokes the consume. Consuming
  // before sync would clear `_billboardsToUpdateIndex` and never repack.
  //
  // The glyph collection is a BillboardCollection driven through
  // `prepareForFeatureRenderer` (updateMode + readiness loop) but rendered by
  // THIS SDF path, not the billboard FR — so without the consume its
  // `_createVertexArray` / per-glyph `textureDirty` stay set and every glyph is
  // re-dirtied every frame. The background billboards already consume via the
  // billboard feature renderer.
  const syncResult = syncInstancesAndConsume(
    instanceManager,
    {
      items: glyphCollection._billboards,
      length: glyphCollection.length,
      dirtyList: glyphCollection._billboardsToUpdate,
      dirtyCount: glyphDirtyCount,
      packInstance: packSDFGlyphInstance,
      isVisible: isGlyphVisible,
      floatsPerInstance: FLOATS_PER_SDF_INSTANCE,
      bytesPerInstance: BYTES_PER_SDF_INSTANCE,
      forceFullRebuild: forceFullRebuild,
      mirrorPrev: taaEnabledThisFrame,
    },
    () => glyphCollection._consumeDirtyState(),
  );
  cache._instanceDefines = defines;
  cache._instanceSceneMode = frameState.mode;
  cache._instanceAtlasGuid = atlasGuid;

  // A non-zero visible glyph count with a null instance buffer means the
  // resident manager produced an instanced draw with no vertex buffer (a
  // hard bug); `validateInstanceSyncResult` `console.error`s (permanent) and
  // returns false. The empty-collection case (visibleCount 0) also returns
  // false without a log, preserving the prior early-out.
  const visibleCount = syncResult.visibleCount;
  if (!validateInstanceSyncResult(syncResult, "LabelCollection")) {
    return;
  }
  cache.sdfInstanceBuffer = syncResult.buffer;

  // Clamp the glyph instanced draw to what the SDF instance buffer holds
  // (`BYTES_PER_SDF_INSTANCE`/instance). The resident manager grows the
  // buffer to the visible-glyph count, so this is inert on the happy path;
  // it guards against drift between `visibleCount` and the buffer capacity.
  const safeVisibleCount = validateInstancedDrawBuffer(
    syncResult.buffer,
    visibleCount,
    BYTES_PER_SDF_INSTANCE,
    "LabelCollection",
  );

  // Create the SDF draw command with alpha blending in its pipeline state.
  // The command still belongs in Pass.OPAQUE: LabelCollection declares no pass
  // of its own, and its glyphs follow the background BillboardCollection.
  // WebGL emits an opaque/translucent pair for OPAQUE_AND_TRANSLUCENT; this
  // renderer collapses that pair to one blended draw in the opaque bin. The
  // TRANSLUCENT blend option resolves to that same bin through WebGL's
  // `!opaqueAndTranslucent` branch. Moving the collapsed command to
  // Pass.TRANSLUCENT would change sorting and frustum publication semantics.
  // Blend-dependent choices below therefore key off BlendOption, never this
  // pass bin.
  const labelPass = Pass.OPAQUE;
  // Forward the LabelCollection's
  // background billboard render state so `applyPerEncoderState` runs the
  // dynamic stencilRef / blendConstant / scissor / viewport ops in the
  // SDF label pass. Labels themselves don't expose a `_rsOpaque` /
  // `_rsTranslucent` (only their background billboards do, via the
  // delegated BillboardRenderer call below), but the collection's
  // `_backgroundBillboardCollection` carries one. Use it as a proxy when
  // present so the SDF pass picks up custom appearance state from the
  // owning collection. Falls back to undefined (no per-encoder state)
  // when no background billboards are wired — that's the OPAQUE-blend
  // pipeline-baked default and is the historical behavior.
  const labelRS =
    labelCollection?._backgroundBillboardCollection?._rsTranslucent ??
    labelCollection?._backgroundBillboardCollection?._rsOpaque;
  const sdfCommand = new WebGPUDrawCommand({
    pipeline: cache.sdfPipeline,
    bindGroups: [cache.sdfBindGroup],
    // Per-slice camera UB at group 0; the resolver falls back to the static
    // bind group
    // when the slice index is unavailable.
    bindGroupResolvers: [cache.cameraResolver],
    vertexBuffers: [cache.sdfInstanceBuffer],
    vertexCount: VERTICES_PER_QUAD,
    instanceCount: safeVisibleCount,
    pass: labelPass,
    owner: labelCollection,
    boundingVolume: glyphCollection._boundingVolume,
    modelMatrix: modelMatrix,
    sortLayer: labelCollection._commandOrdering.sortLayer,
    sortPriority: labelCollection._commandOrdering.sortPriority,
    materialSortId: labelCollection._commandOrdering.materialSortId,
    cull: true,
    renderState: labelRS,
    // The pipeline's own depth write; the borrowed render state does not
    // describe this pipeline.
    pipelineWritesDepth: entry.descriptor.depthStencil.depthWriteEnabled,
  });

  // Attach the velocity command. The TAA pass walks the command list
  // for `cmd.velocityCommand` and dispatches it into the rg16float
  // velocity texture. It mirrors the Billboard attachment pattern and is
  // emitted only when TAA is enabled this frame and the
  // velocity pipeline resolved (it can be null on the first frame
  // after TAA enables, while async pipeline creation is in flight).
  // The prev mirror is slot-aligned with the current buffer by the
  // resident-instance manager, so the velocity VS reads matching
  // instances at locations 13/14.
  if (taaEnabledThisFrame && velocityPipeline && syncResult.prevBuffer) {
    const sdfVelocityCommand = new WebGPUDrawCommand({
      pipeline: velocityPipeline,
      bindGroups: [cache.sdfBindGroup],
      vertexBuffers: [cache.sdfInstanceBuffer, syncResult.prevBuffer],
      vertexCount: VERTICES_PER_QUAD,
      instanceCount: safeVisibleCount,
      pass: labelPass,
      owner: labelCollection,
      boundingVolume: glyphCollection._boundingVolume,
      modelMatrix: modelMatrix,
      sortLayer: labelCollection._commandOrdering.sortLayer,
      sortPriority: labelCollection._commandOrdering.sortPriority,
      materialSortId: labelCollection._commandOrdering.materialSortId,
      cull: true,
      renderState: labelRS,
    });
    sdfCommand.velocityCommand = sdfVelocityCommand;
  } else {
    sdfCommand.velocityCommand = undefined;
  }

  // Background billboards: route through standard billboard renderer (used
  // for label backgrounds; they're opaque quads the SDF pass doesn't draw).
  // They are listed before the glyph command: neither draw writes depth, so
  // list order decides which is on top, and the background belongs under the
  // glyphs, as in WebGL.
  // Use the enum constant so the registry lookup remains self-describing.
  const billboardFR = context.getFeatureRenderer(
    FeatureRendererKey.BILLBOARD_COLLECTION,
  );
  if (backgroundCollection && backgroundCollection.length > 0 && billboardFR) {
    billboardFR.update(backgroundCollection, frameState, commandList);
  }

  if (frameState.passes.render) {
    commandList.push(sdfCommand);
  }

  // Label pick path: during pick frames, also route the glyph billboards
  // through the standard billboard pipeline so it emits a pick command per
  // glyph with the label's pick color. This produces correct `scene.pick()`
  // hits on visible glyph pixels (the SDF pipeline has no pick variant, so
  // without this `scene.pick()` on any label text returns undefined).
  // The billboard FR's pick command reads `bb._pickId`, which the Label
  // system already populates when it constructs the glyph billboards.
  if (
    frameState.passes.pick &&
    glyphCollection &&
    glyphCollection.length > 0 &&
    billboardFR
  ) {
    billboardFR.update(glyphCollection, frameState, commandList);
  }
}

function destroyWebGPULabelResources(labelCollection) {
  const cache = labelCollection._webgpuLabelCache;
  if (!defined(cache)) {
    return;
  }
  // The resident-instance manager owns the current SDF instance buffer
  // AND the velocity prev mirror (cache.sdfInstanceBuffer is just an
  // alias of manager.buffer for the draw command).
  if (defined(cache.sdfInstanceManager)) {
    cache.sdfInstanceManager.destroy();
  }
  if (defined(cache.uniformBuffer)) {
    cache.uniformBuffer.destroy();
  }
  if (defined(cache.placeholderTexture)) {
    cache.placeholderTexture.destroy();
  }
  labelCollection._webgpuLabelCache = undefined;
}

export { updateWebGPULabels, destroyWebGPULabelResources };
export default { updateWebGPULabels, destroyWebGPULabelResources };
