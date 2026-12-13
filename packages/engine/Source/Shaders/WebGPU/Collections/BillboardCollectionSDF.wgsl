// BillboardCollectionSDF.wgsl — Billboard rendering with SDF text support
// Extends BillboardCollection.wgsl with signed distance field rendering
// for antialiased text with outlines (used by LabelCollection).
//
// Instance data layout (224 bytes per glyph, 14 x vec4):
//   @location(0)  posHighAndScale:           vec4<f32>
//   @location(1)  posLowAndRotation:         vec4<f32>
//   @location(2)  compressedAttr0:           vec4<f32> — pixelOffset.xy (y down, as the API
//                                              takes it), translate.xy (glyph layout, y up)
//   @location(3)  compressedAttr1:           vec4<f32> — imageRect (x,y,w,h normalized)
//   @location(4)  color:                     vec4<f32> — fill color rgba
//   @location(5)  miscFlags:                 vec4<f32> — show, sizeInMeters, width, height
//   @location(6)  outlineColor:              vec4<f32> — outline color rgba
//   @location(7)  sdfParams:                 vec4<f32> — outlineWidth, sdfEdge,
//                                              horizontalOrigin, verticalOrigin (BASELINE
//                                              packed as BOTTOM)
//   @location(8)  perInstanceFlags:          vec4<f32> — disableDepthTestDistance,
//                                              splitDirection,
//                                              distanceDisplayConditionNearSq,
//                                              distanceDisplayConditionFarSq
//   @location(9)  translucencyByDistance:    vec4<f32> — near, nearAlpha, far, farAlpha
//   @location(10) pixelOffsetScaleByDistance: vec4<f32> — near, nearScale, far, farScale
//   @location(11) scaleByDistance:           vec4<f32> — near, nearScale, far, farScale
//   @location(12) threePointAttribs:         vec4<f32> — depth-check origin.xy, enable, reserved
//   @location(13) eyeOffset:                 vec4<f32> — eyeOffset.xyz in meters, .w reserved
//
// `perInstanceFlags` carries disable-depth, split, and DDC values at
// location 8; three NearFarScalars occupy locations 9/10/11. Gates are read
// only inside `//>>ifdef` blocks, so disabled variants execute no gate logic.

override OVR_NEAR_DEPTH_NDC: f32 = 0.0;

struct CameraUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  // Inverse of the relative-to-eye model-view matrix; see BillboardCollection.wgsl.
  eyeToModel: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  // Former `_pad0` / `_pad1` lanes carry the log-depth near/far values, while
  // formerly implicit float 46 carries the factor. This preserves the base
  // Billboard UBO layout; see WebGPULogDepth.ts.
  logDepthNear: f32,
  encodedCameraLow: vec3<f32>,
  logDepthFar: f32,
  viewportSize: vec2<f32>,
  highResMultiplier: f32,
  // `_threePointDepthTestDistance` in meters; squared in the shader. It uses
  // the same UBO position as the base Billboard shader (slot 43).
  threePointDepthTestDistance: f32,
  minimumDisableDepthTestDistance: f32,
  splitPosition: f32,
  logDepthFactor: f32,
  _padLog: f32,
  // Previous-frame twins of `mvpRelativeToEye` and the encoded camera split.
  // The velocity stage builds the previous clip position with the same
  // relative-to-eye expression as the current one, so neither frame sums a
  // high/low pair into an absolute world position in f32.
  previousMvpRelativeToEye: mat4x4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad2: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad3: f32,
      previousViewProjection: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(0) @binding(1) var atlasTexture: texture_2d<f32>;
@group(0) @binding(2) var atlasSampler: sampler;
// Packed RGBA globe depth and sampler for terrain occlusion of
// clamp-to-ground labels.
@group(0) @binding(3) var globeDepthTex: texture_2d<f32>;
@group(0) @binding(4) var globeDepthSampler: sampler;

//>>ifdef LOG_DEPTH
// Canonical inline log-depth helpers; see BillboardCollection.wgsl and
// chunks/functions/csm_*.wgsl.
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  var coords = clipPosition;
  coords.z = clamp(coords.z / coords.w, 0.0, 1.0) * coords.w;
  return coords;
}
fn csm_writeLogDepth(depthFromNearPlusOne: f32, oneOverLog2FarDepthFromNearPlusOne: f32) -> f32 {
  return log2(depthFromNearPlusOne) * oneOverLog2FarDepthFromNearPlusOne;
}
//>>endif

struct VertexInput {
  @builtin(vertex_index) vertexIndex: u32,
  @location(0) posHighAndScale: vec4<f32>,
  @location(1) posLowAndRotation: vec4<f32>,
  @location(2) compressedAttr0: vec4<f32>,
  @location(3) compressedAttr1: vec4<f32>,
  @location(4) color: vec4<f32>,
  @location(5) miscFlags: vec4<f32>,
  @location(6) outlineColor: vec4<f32>,
  @location(7) sdfParams: vec4<f32>,
  @location(8) perInstanceFlags: vec4<f32>,
  @location(9) translucencyByDistance: vec4<f32>,
  @location(10) pixelOffsetScaleByDistance: vec4<f32>,
  @location(11) scaleByDistance: vec4<f32>,
  // Depth origin and enable flag for the three-point depth check.
  @location(12) threePointAttribs: vec4<f32>,
  @location(13) eyeOffset: vec4<f32>,
};

// `czm_nearFarScalar` for the SDF/label path. Its implementation matches the
// base Billboard shader so labels behave consistently with point/billboard primitives
// under camera-distance ramps.
fn czm_nearFarScalar(scalar: vec4<f32>, distSq: f32) -> f32 {
  let nearDistSq = scalar.x * scalar.x;
  let farDistSq = scalar.z * scalar.z;
  let denom = farDistSq - nearDistSq;
  if (denom <= 0.0) {
    return scalar.y;
  }
  let t = clamp((distSq - nearDistSq) / denom, 0.0, 1.0);
  return mix(scalar.y, scalar.w, t);
}

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) texCoord: vec2<f32>,
  @location(1) fillColor: vec4<f32>,
  @location(2) outlineColor: vec4<f32>,
  @location(3) sdfParams: vec2<f32>, // outlineWidth, sdfEdge
  //>>ifdef SPLIT_ENABLED
  @location(4) splitDirection: f32,
  //>>endif
  //>>ifdef LOG_DEPTH
  // Interpolated linear depthFromNearPlusOne; FS converts to frag_depth.
  @location(5) v_logDepth: f32,
  //>>endif
};

fn translateRelativeToEye(posHigh: vec3<f32>, posLow: vec3<f32>, camHigh: vec3<f32>, camLow: vec3<f32>) -> vec3<f32> {
  return (posHigh - camHigh) + (posLow - camLow);
}

// This matches BillboardCollection.wgsl's depth unpacking. The implementation
// is duplicated because WGSL files do not share helpers.
fn czm_unpackDepth(packedDepth: vec4<f32>) -> f32 {
  return dot(
    packedDepth,
    vec4<f32>(1.0, 1.0 / 255.0, 1.0 / 65025.0, 1.0 / 16581375.0),
  );
}

// Return terrain NDC z for the three-point check; BillboardCollection.wgsl
// documents the depth-space contract shared with addScreenSpaceOffsetClip.
fn getGlobeNdcDepth(clipPos: vec4<f32>) -> f32 {
  if (clipPos.w <= 0.0) {
    return 0.0;
  }
  let ndc = clipPos.xy / clipPos.w;
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return 0.0;
  }
  let packed = textureSampleLevel(globeDepthTex, globeDepthSampler, uv, 0.0);
  return czm_unpackDepth(packed);
}

// Candidate depth for the three-point check in the same space as the
// possibly log-encoded globe depth texture. See
// BillboardCollection.wgsl::candidateGlobeCompareDepth.
fn candidateGlobeCompareDepth(clipPos: vec4<f32>) -> f32 {
  //>>ifdef LOG_DEPTH
  return log2(max((clipPos.w - camera.logDepthNear) + 1.0, 1e-9)) *
    camera.logDepthFactor;
  //>>else
  return clipPos.z / clipPos.w;
  //>>endif
}

// The quad placement helpers match BillboardCollection.wgsl, which documents
// them; WGSL files do not share helpers, so they are repeated here.
fn billboardImageOffset(
  direction: vec2<f32>,
  origin: vec2<f32>,
  size: vec2<f32>,
  rotation: f32,
) -> vec2<f32> {
  let halfSize = size * 0.5;
  let corner = halfSize * (direction * 2.0 - 1.0);
  let originTranslate = origin * abs(halfSize);
  if (abs(rotation) <= 0.001) {
    return corner + originTranslate;
  }
  let cosR = cos(rotation);
  let sinR = sin(rotation);
  return vec2<f32>(
    corner.x * cosR - corner.y * sinR,
    corner.x * sinR + corner.y * cosR
  ) + originTranslate;
}

fn billboardMetersToClip(
  offsetMeters: vec2<f32>,
  mvpRelativeToEye: mat4x4<f32>,
  eyeToModel: mat4x4<f32>,
) -> vec4<f32> {
  return mvpRelativeToEye * (eyeToModel * vec4<f32>(offsetMeters.x, offsetMeters.y, 0.0, 0.0));
}

fn billboardEyeOffset(
  positionRTE: vec3<f32>,
  eyeOffset: vec3<f32>,
  eyeToModel: mat4x4<f32>,
) -> vec3<f32> {
  if (eyeOffset.x == 0.0 && eyeOffset.y == 0.0 && eyeOffset.z == 0.0) {
    return positionRTE;
  }
  let lateral = eyeToModel * vec4<f32>(eyeOffset.x, eyeOffset.y, 0.0, 0.0);
  let along = eyeOffset.z / sqrt(dot(positionRTE, positionRTE) + 1.0);
  return positionRTE + vec3<f32>(lateral.x, lateral.y, lateral.z) + positionRTE * along;
}

// Three-point depth-check sample point; see BillboardCollection.wgsl.
fn addScreenSpaceOffsetClip(
  anchorClip: vec4<f32>,
  direction: vec2<f32>,
  origin: vec2<f32>,
  size: vec2<f32>,
  pixelOffset: vec2<f32>,
  rotation: f32,
  pixelToClip: vec2<f32>,
) -> vec4<f32> {
  let totalOffset = billboardImageOffset(direction, origin, size, rotation) + pixelOffset;
  var clipPos = anchorClip;
  clipPos.x = clipPos.x + totalOffset.x * pixelToClip.x * clipPos.w;
  clipPos.y = clipPos.y + totalOffset.y * pixelToClip.y * clipPos.w;
  return clipPos;
}

// The quad vertices as WebGL's `direction` attribute (corner and texture
// coordinate selector). The SDF glyph atlas uses the same `flipY=true` upload and WebGL bottom-left
// texture-coordinate convention as image billboards, so screen-bottom must
// sample minimum v. Reversing the mapping renders glyphs upside down; see
// `BillboardCollection.wgsl` for the coordinate derivation.
const QUAD_UVS = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0),
);

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  _ = OVR_NEAR_DEPTH_NDC;
  var output: VertexOutput;

  let show = input.miscFlags.x;
  if (show < 0.5) {
    output.position = vec4<f32>(0.0, 0.0, -2.0, 1.0);
    output.texCoord = vec2<f32>(0.0);
    output.fillColor = vec4<f32>(0.0);
    output.outlineColor = vec4<f32>(0.0);
    output.sdfParams = vec2<f32>(0.0);
    //>>ifdef SPLIT_ENABLED
    // Struct init guard so WGSL doesn't flag the hidden-branch return as
    // leaving `splitDirection` uninitialised.
    output.splitDirection = 0.0;
    //>>endif
    return output;
  }

  let posHigh = input.posHighAndScale.xyz;
  let posLow = input.posLowAndRotation.xyz;
  let baseScale = input.posHighAndScale.w;
  let rotation = input.posLowAndRotation.w;
  // The pixel offset is packed y down; flip it to clip-space y up as
  // BillboardCollectionVS.glsl does.
  let basePixelOffset = vec2<f32>(input.compressedAttr0.x, -input.compressedAttr0.y);
  let imageRect = input.compressedAttr1;
  let billboardWidth = input.miscFlags.z;
  let billboardHeight = input.miscFlags.w;

  let positionRTE = billboardEyeOffset(translateRelativeToEye(posHigh, posLow, camera.encodedCameraHigh, camera.encodedCameraLow), input.eyeOffset.xyz, camera.eyeToModel);
  var clipPos = camera.mvpRelativeToEye * vec4<f32>(positionRTE, 1.0);

  // Hoist the squared eye distance because the distance-aware gates below
  // reuse it.
  let camDistSq = dot(positionRTE, positionRTE);

  // Apply EYE_DISTANCE_SCALING before the corner expansion so the label glyph
  // collapses cleanly when the user's `label.scaleByDistance.farValue=0`.
  // This mirrors the base BillboardCollection.wgsl path.
  // The glyph's translate (its place in the label) scales with the glyph,
  // as in WebGL.
  var effectiveScale: f32 = baseScale;
  var translate = input.compressedAttr0.zw;
  //>>ifdef EYE_DISTANCE_SCALING
  let distScale = czm_nearFarScalar(input.scaleByDistance, camDistSq);
  effectiveScale = effectiveScale * distScale;
  translate = translate * distScale;
  if (distScale == 0.0) {
    clipPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif

  // Apply EYE_DISTANCE_PIXEL_OFFSET
  // before the offset is added to clip space.
  var effectivePixelOffset: vec2<f32> = basePixelOffset;
  //>>ifdef EYE_DISTANCE_PIXEL_OFFSET
  let pxScale = czm_nearFarScalar(input.pixelOffsetScaleByDistance, camDistSq);
  effectivePixelOffset = effectivePixelOffset * pxScale;
  //>>endif

  let size = vec2<f32>(billboardWidth, billboardHeight) * effectiveScale;
  // Corner offset: the glyph image shifted by its origin, plus its translate
  // and the label's pixel offset (BillboardCollectionVS.glsl
  // addScreenSpaceOffset).
  let cornerIndex = input.vertexIndex % 6u;
  let direction = QUAD_UVS[cornerIndex];
  let imageOffset = billboardImageOffset(direction, input.sdfParams.zw, size, rotation);
  let screenOffset = translate + effectivePixelOffset;
  // Include pixelRatio (highResMultiplier) in the CSS-px to device-px
  // conversion; see BillboardCollection.wgsl for the
  // full rationale.
  let pixelToClip = (2.0 * camera.highResMultiplier) / camera.viewportSize;
  if (input.miscFlags.y > 0.5) {
    clipPos = clipPos + billboardMetersToClip(imageOffset, camera.mvpRelativeToEye, camera.eyeToModel);
    clipPos.x += screenOffset.x * pixelToClip.x * clipPos.w;
    clipPos.y += screenOffset.y * pixelToClip.y * clipPos.w;
  } else {
    clipPos.x += (imageOffset.x + screenOffset.x) * pixelToClip.x * clipPos.w;
    clipPos.y += (imageOffset.y + screenOffset.y) * pixelToClip.y * clipPos.w;
  }

  //>>ifdef DISTANCE_DISPLAY_CONDITION
  // Out-of-window labels collapse to a degenerate clip position so KML labels
  // disappear at far zoom.
  let nearSqDDC = input.perInstanceFlags.z;
  let farSqDDC = input.perInstanceFlags.w;
  if (camDistSq < nearSqDDC || camDistSq > farSqDDC) {
    clipPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif

  //>>ifdef DISABLE_DEPTH_DISTANCE
  // Match BillboardCollection.wgsl's raw-sentinel handling. Inspect the signed
  // value before squaring so the negative infinity sentinel remains
  // detectable. "Render on top" means the WebGPU near plane (NDC z = 0 with
  // a [0,1] depth range and
  // less-equal comparison); z = w is the far plane and would push the label
  // behind closer geometry.
  //
  // WebGL-parity clip guard (BillboardCollectionVS.glsl:340-344). The override
  // is a WRITE, not a test: `clipPos.z = 0.0` pulls a vertex whose z was
  // outside [0, w] — nearer than the near plane, or past the far plane, at
  // positive w — back INSIDE the clip volume, so the API rasterizes a fragment
  // WebGL leaves clipped. Guarding on the pre-override z is what stops that.
  // A w <= 0 vertex is clipped on both backends whatever z the block writes;
  // the w test is upstream's own, because z/w is not a valid comparison at
  // non-positive w. WebGL spells the same test in its [-1, 1] convention as
  // `zclip < -1.0 || zclip > 1.0`; WebGPU clip z is [0, w], so the low bound
  // is 0.0. `select` yields the out-of-volume sentinel so a w <= 0 divide
  // never reaches the comparison.
  let zclipDP = select(-1.0, clipPos.z / clipPos.w, clipPos.w > 0.0);
  if (zclipDP >= 0.0 && zclipDP <= 1.0) {
    let disableRawDP = input.perInstanceFlags.x;
    if (disableRawDP < 0.0) {
      clipPos.z = clipPos.w * OVR_NEAR_DEPTH_NDC;
    } else if (disableRawDP != 0.0) {
      let disableDepthSqDP = disableRawDP * disableRawDP;
      if (camDistSq < disableDepthSqDP) {
        clipPos.z = clipPos.w * OVR_NEAR_DEPTH_NDC;
      }
    } else if (camera.minimumDisableDepthTestDistance != 0.0) {
      let frameMinSqDP =
        camera.minimumDisableDepthTestDistance *
        camera.minimumDisableDepthTestDistance;
      if (camDistSq < frameMinSqDP) {
        clipPos.z = clipPos.w * OVR_NEAR_DEPTH_NDC;
      }
    }
  }
  //>>endif

  //>>ifdef VS_THREE_POINT_DEPTH_CHECK
  // Full three-point depth check for clamp-to-ground labels. It mirrors
  // BillboardCollection.wgsl and allows
  // KML/GeoJSON labels with `heightReference: CLAMP_TO_GROUND` to hide
  // behind hills.
  let threshSqLabel =
    camera.threePointDepthTestDistance *
    camera.threePointDepthTestDistance;
  // Apply the same disable-depth-distance escape hatch as Billboard. Check the
  // raw sentinel before squaring, because squaring erases the sign and would
  // make the `< 0` branch unreachable.
  var enableDepthCheckLabel = input.threePointAttribs.z;
  let disableRawLabel = input.perInstanceFlags.x;
  if (disableRawLabel < 0.0) {
    enableDepthCheckLabel = 0.0;
  } else if (disableRawLabel != 0.0) {
    let disableDepthSqLabel = disableRawLabel * disableRawLabel;
    if (camDistSq < disableDepthSqLabel) {
      enableDepthCheckLabel = 0.0;
    }
  } else if (camera.minimumDisableDepthTestDistance != 0.0) {
    let frameMinSqLabel =
      camera.minimumDisableDepthTestDistance *
      camera.minimumDisableDepthTestDistance;
    if (camDistSq < frameMinSqLabel) {
      enableDepthCheckLabel = 0.0;
    }
  }
  if (
    threshSqLabel > 0.0 &&
    camDistSq < threshSqLabel &&
    enableDepthCheckLabel > 0.5
  ) {
    let depthOriginLabel = input.threePointAttribs.xy;
    let anchorClipLabel = camera.mvpRelativeToEye * vec4<f32>(positionRTE, 1.0);
    let labelSize3PD =
      vec2<f32>(billboardWidth, billboardHeight) * effectiveScale;
    let ndcBias = 0.0001;

    // Sample-point directions: BL / TL / TR. depthOrigin is the
    // label's horizontal origin and the glyph's vertical origin.
    let pClip1 = addScreenSpaceOffsetClip(
      anchorClipLabel,
      vec2<f32>(0.0, 0.0),
      depthOriginLabel,
      labelSize3PD,
      effectivePixelOffset,
      rotation,
      pixelToClip,
    );
    let depth1 = getGlobeNdcDepth(pClip1);
    let labelNdcZ1 = candidateGlobeCompareDepth(pClip1);
    let occluded1 = select(
      depth1 != 0.0 && (labelNdcZ1 > depth1 + ndcBias),
      depth1 > 0.0 && (labelNdcZ1 < depth1 * 0.99),
      (OVR_NEAR_DEPTH_NDC > 0.5),
    );
    if (occluded1) {
      let pClip2 = addScreenSpaceOffsetClip(
        anchorClipLabel,
        vec2<f32>(0.0, 1.0),
        depthOriginLabel,
        labelSize3PD,
        effectivePixelOffset,
        rotation,
        pixelToClip,
      );
      let depth2 = getGlobeNdcDepth(pClip2);
      let labelNdcZ2 = candidateGlobeCompareDepth(pClip2);
      let occluded2 = select(
        depth2 != 0.0 && (labelNdcZ2 > depth2 + ndcBias),
        depth2 > 0.0 && (labelNdcZ2 < depth2 * 0.99),
        (OVR_NEAR_DEPTH_NDC > 0.5),
      );
      if (occluded2) {
        let pClip3 = addScreenSpaceOffsetClip(
          anchorClipLabel,
          vec2<f32>(1.0, 1.0),
          depthOriginLabel,
          labelSize3PD,
          effectivePixelOffset,
          rotation,
          pixelToClip,
        );
        let depth3 = getGlobeNdcDepth(pClip3);
        let labelNdcZ3 = candidateGlobeCompareDepth(pClip3);
        let occluded3 = select(
          depth3 != 0.0 && (labelNdcZ3 > depth3 + ndcBias),
          depth3 > 0.0 && (labelNdcZ3 < depth3 * 0.99),
          (OVR_NEAR_DEPTH_NDC > 0.5),
        );
        if (occluded3) {
          clipPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
        }
      }
    }
  }
  //>>endif

  output.position = clipPos;

  //>>ifdef SPLIT_ENABLED
  output.splitDirection = input.perInstanceFlags.y;
  //>>endif

  let baseUV = QUAD_UVS[cornerIndex];
  output.texCoord = vec2<f32>(
    imageRect.x + baseUV.x * imageRect.z,
    imageRect.y + baseUV.y * imageRect.w
  );

  // Apply the translucencyByDistance ramp to both fill and outline alpha so
  // the label fades coherently. A zero factor collapses the quad before
  // rasterization, matching WebGL, while the FS also receives zero alpha.
  var alphaMultiplier: f32 = 1.0;
  //>>ifdef EYE_DISTANCE_TRANSLUCENCY
  let translucency = czm_nearFarScalar(input.translucencyByDistance, camDistSq);
  alphaMultiplier = translucency;
  if (translucency == 0.0) {
    output.position = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif
  output.fillColor = vec4<f32>(input.color.rgb, input.color.a * alphaMultiplier);
  output.outlineColor = vec4<f32>(
    input.outlineColor.rgb,
    input.outlineColor.a * alphaMultiplier,
  );
  output.sdfParams = input.sdfParams.xy; // outlineWidth, sdfEdge

  //>>ifdef LOG_DEPTH
  // Computed AFTER every clipPos override above; forced z == 0 (disable-
  // depth near-plane trick / hide collapse) maps to v_logDepth = 1.0 ->
  // frag_depth 0, mirroring WebGL's v_depthFromNearPlusOne = 1.0.
  if (output.position.z == 0.0) {
    output.v_logDepth = 1.0;
  } else {
    output.v_logDepth = csm_vertexLogDepth(output.position, camera.logDepthNear);
  }
  output.position = csm_updatePositionDepth(output.position);
  //>>endif
  return output;
}

// SDF rendering: distance field is stored in the red channel of the atlas
// SDF_EDGE is the distance value at the glyph boundary (1.0 - CUTOFF = 0.75)
fn getSDFColor(
  texCoord: vec2<f32>,
  fillColor: vec4<f32>,
  outlineColor: vec4<f32>,
  outlineWidth: f32,
  sdfEdge: f32,
  smoothing: f32,
) -> vec4<f32> {
  let distance = textureSample(atlasTexture, atlasSampler, texCoord).r;

  if (outlineWidth > 0.0) {
    // Outline edge: move inward from the glyph edge
    let outlineEdge = clamp(sdfEdge - outlineWidth, 0.0, sdfEdge);
    // Transition from outline to fill at the SDF edge
    let outlineFactor = smoothstep(sdfEdge - smoothing, sdfEdge + smoothing, distance);
    let sdfColor = mix(outlineColor, fillColor, outlineFactor);
    // Alpha: glyph visible from outline edge outward
    let alpha = smoothstep(outlineEdge - smoothing, outlineEdge + smoothing, distance);
    return vec4<f32>(sdfColor.rgb, sdfColor.a * alpha);
  } else {
    // No outline — simple fill with antialiased edge
    let alpha = smoothstep(sdfEdge - smoothing, sdfEdge + smoothing, distance);
    return vec4<f32>(fillColor.rgb, fillColor.a * alpha);
  }
}

struct FragOutput {
  @location(0) color: vec4<f32>,
  //>>ifdef LOG_DEPTH
  // Written for the depth TEST as well (frag_depth replaces rasterized z),
  // so the translucent label pass tests correctly against log scene depth.
  @builtin(frag_depth) depth: f32,
  //>>endif
};

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
  //>>ifdef SPLIT_ENABLED
  // Discard pixels on the wrong side of the split cutoff before
  // doing any SDF math. Same convention as BillboardCollection.wgsl.
  if (input.splitDirection < 0.0 && input.position.x > camera.splitPosition) {
    discard;
  }
  if (input.splitDirection > 0.0 && input.position.x < camera.splitPosition) {
    discard;
  }
  //>>endif

  let outlineWidth = input.sdfParams.x;
  let sdfEdge = input.sdfParams.y;

  // Smoothing based on screen-space distance derivatives (matches BillboardCollectionFS.glsl)
  let dx = dpdx(input.texCoord);
  let dy = dpdy(input.texCoord);
  let centerDistance = textureSample(atlasTexture, atlasSampler, input.texCoord).r;
  let smoothing = fwidth(centerDistance);

  // 5-tap supersampling: center + 4 diagonal neighbors
  let sampleOffset = 0.354 * (dx + dy);

  let center = getSDFColor(input.texCoord, input.fillColor, input.outlineColor, outlineWidth, sdfEdge, smoothing);
  let c1 = getSDFColor(input.texCoord + vec2<f32>(sampleOffset.x, sampleOffset.y), input.fillColor, input.outlineColor, outlineWidth, sdfEdge, smoothing);
  let c2 = getSDFColor(input.texCoord + vec2<f32>(-sampleOffset.x, sampleOffset.y), input.fillColor, input.outlineColor, outlineWidth, sdfEdge, smoothing);
  let c3 = getSDFColor(input.texCoord + vec2<f32>(-sampleOffset.x, -sampleOffset.y), input.fillColor, input.outlineColor, outlineWidth, sdfEdge, smoothing);
  let c4 = getSDFColor(input.texCoord + vec2<f32>(sampleOffset.x, -sampleOffset.y), input.fillColor, input.outlineColor, outlineWidth, sdfEdge, smoothing);

  var color = (center + c1 + c2 + c3 + c4) * 0.2;

  if (color.a < 0.005) {
    discard;
  }

  var out: FragOutput;
  out.color = color;
  //>>ifdef LOG_DEPTH
  out.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>endif
  return out;
}

// Per-pixel velocity emission for animated labels. It mirrors the
// billboard pattern; see `BillboardCollection.wgsl`
// for the full design notes (center-only delta, prev-instance VB at
// slot 1, w<=0 fallback).
//
// Label SDF instance buffer uses locations 0-13 for current data, so
// prev-position locations start at 14 / 15.

struct VelocityVertexInput {
  @builtin(vertex_index) vertexIndex: u32,
  // Slot 0: current instance data (mirrors regular VertexInput).
  @location(0) posHighAndScale: vec4<f32>,
  @location(1) posLowAndRotation: vec4<f32>,
  @location(2) compressedAttr0: vec4<f32>,
  @location(3) compressedAttr1: vec4<f32>,
  @location(4) color: vec4<f32>,
  @location(5) miscFlags: vec4<f32>,
  @location(6) outlineColor: vec4<f32>,
  @location(7) sdfParams: vec4<f32>,
  @location(8) perInstanceFlags: vec4<f32>,
  @location(9) translucencyByDistance: vec4<f32>,
  @location(10) pixelOffsetScaleByDistance: vec4<f32>,
  @location(11) scaleByDistance: vec4<f32>,
  @location(12) threePointAttribs: vec4<f32>,
  @location(13) eyeOffset: vec4<f32>,
  // Slot 1: prev-frame instance data — only positions matter for
  // center-delta velocity. The renderer binds the prev-instance buffer
  // (one frame of lag on the same SDF instance stride) at this slot.
  @location(14) prevPosHighAndScale: vec4<f32>,
  @location(15) prevPosLowAndRotation: vec4<f32>,
};

struct VelocityVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) currentCenterClip: vec4<f32>,
  @location(1) prevCenterClip: vec4<f32>,
  //>>ifdef LOG_DEPTH
  // Velocity pass shares scene depth read-only — test in log space.
  @location(2) v_logDepth: f32,
  //>>endif
};

@vertex
fn vertexVelocityMain(input: VelocityVertexInput) -> VelocityVertexOutput {
  _ = OVR_NEAR_DEPTH_NDC;
  var output: VelocityVertexOutput;

  let show = input.miscFlags.x;
  if (show < 0.5) {
    output.position = vec4<f32>(0.0, 0.0, -2.0, 1.0);
    output.currentCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.prevCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    return output;
  }

  let posHigh = input.posHighAndScale.xyz;
  let posLow = input.posLowAndRotation.xyz;
  let baseScale = input.posHighAndScale.w;
  let rotation = input.posLowAndRotation.w;
  let basePixelOffset = vec2<f32>(input.compressedAttr0.x, -input.compressedAttr0.y);
  let glyphWidth = input.miscFlags.z;
  let glyphHeight = input.miscFlags.w;

  // Current-frame center clip via RTE.
  let positionRTE = translateRelativeToEye(
    posHigh, posLow, camera.encodedCameraHigh, camera.encodedCameraLow);
  let currentCenterClip = camera.mvpRelativeToEye * vec4<f32>(positionRTE, 1.0);

  // Previous-frame center clip against the previous eye. Each half is
  // differenced before the two are summed, so the planet-scale magnitudes
  // cancel and only the small residuals are added.
  let prevPosHigh = input.prevPosHighAndScale.xyz;
  let prevPosLow = input.prevPosLowAndRotation.xyz;
  let prevPositionRTE = translateRelativeToEye(
    prevPosHigh, prevPosLow,
    camera.previousEncodedCameraHigh, camera.previousEncodedCameraLow);
  let prevCenterClip =
    camera.previousMvpRelativeToEye * vec4<f32>(prevPositionRTE, 1.0);

  // Rasterize the glyph quad at the CURRENT-frame position, moved by the
  // eye offset, so the velocity texture covers the same pixels the color
  // pass touched.
  var clipPos = camera.mvpRelativeToEye * vec4<f32>(billboardEyeOffset(positionRTE, input.eyeOffset.xyz, camera.eyeToModel), 1.0);

  let cornerIndex = input.vertexIndex % 6u;
  let direction = QUAD_UVS[cornerIndex];
  let size = vec2<f32>(glyphWidth, glyphHeight) * baseScale;
  let imageOffset = billboardImageOffset(direction, input.sdfParams.zw, size, rotation);
  let screenOffset = input.compressedAttr0.zw + basePixelOffset;
  // Include pixelRatio (highResMultiplier) in the CSS-px to device-px
  // conversion; see BillboardCollection.wgsl.
  let pixelToClip = (2.0 * camera.highResMultiplier) / camera.viewportSize;
  if (input.miscFlags.y > 0.5) {
    clipPos = clipPos + billboardMetersToClip(imageOffset, camera.mvpRelativeToEye, camera.eyeToModel);
    clipPos.x += screenOffset.x * pixelToClip.x * clipPos.w;
    clipPos.y += screenOffset.y * pixelToClip.y * clipPos.w;
  } else {
    clipPos.x += (imageOffset.x + screenOffset.x) * pixelToClip.x * clipPos.w;
    clipPos.y += (imageOffset.y + screenOffset.y) * pixelToClip.y * clipPos.w;
  }

  output.position = clipPos;
  output.currentCenterClip = currentCenterClip;
  output.prevCenterClip = prevCenterClip;
  //>>ifdef LOG_DEPTH
  output.v_logDepth = csm_vertexLogDepth(output.position, camera.logDepthNear);
  output.position = csm_updatePositionDepth(output.position);
  //>>endif
  return output;
}

struct VelocityFragOutput {
  @location(0) velocity: vec2<f32>,
  //>>ifdef LOG_DEPTH
  @builtin(frag_depth) depth: f32,
  //>>endif
};

@fragment
fn fragmentVelocityMain(input: VelocityVertexOutput) -> VelocityFragOutput {
  var out: VelocityFragOutput;
  //>>ifdef LOG_DEPTH
  out.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>endif
  let curW = input.currentCenterClip.w;
  let prevW = input.prevCenterClip.w;
  if (curW <= 0.0 || prevW <= 0.0) {
    out.velocity = vec2<f32>(0.0);
    return out;
  }
  let curNdc = input.currentCenterClip.xy / curW;
  let prevNdc = input.prevCenterClip.xy / prevW;
  out.velocity = curNdc - prevNdc;
  return out;
}
