// PolylineDash.wgsl — Dashed polyline material for CesiumJS WebGPU
// Renders dashed lines using a 16-bit bitmask pattern.
//
// Material uniforms (at offset 112 in uniform buffer):
//   color: vec4<f32> — dash color
//   gapColor:      vec4<f32> — gap color (transparent for invisible gaps)
//   dashLength:    f32       — length of one full dash+gap cycle in pixels
//   dashPattern:   f32       — 16-bit bitmask as float (e.g., 255.0 = 0xFF)
//
// Uses screen-space fragment position and polyline angle to orient the
// dash pattern along the line direction regardless of screen orientation.

override OVR_NEAR_DEPTH_NDC: f32 = 0.0;

struct CameraUniforms {
    mvpRelativeToEye: mat4x4<f32>,
    encodedCameraHigh: vec3<f32>,
    _pad0: f32,
    encodedCameraLow: vec3<f32>,
    _pad1: f32,
    viewportSize: vec2<f32>,
    // Renderer-wide log-depth parameters. `logDepthNearFar` carries the encode
    // frustum, while `logDepthFactor` occupies the scalar lane after
    // `splitPosition`; `pixelRatio` preserves `previousViewProjection`'s 16-byte
    // alignment. Packed unconditionally so every variant shares one uniform
    // buffer layout, though only LOG_DEPTH variants read them.
    logDepthNearFar: vec2<f32>,
    minimumDisableDepthTestDistance: f32,
    splitPosition: f32,
  logDepthFactor: f32,
  // `czm_pixelRatio`. Float slot 31 of the shared 432-byte polyline camera
  // UBO, written by `WebGPUPolylineRenderer.js`; it was padding until the quad
  // expansion needed it.
  pixelRatio: f32,
  // Previous-frame twins of `mvpRelativeToEye` and the encoded camera split.
  // This shader reads neither, but the block it binds is packed by the same
  // camera packer as its colour sibling, so the declaration has to describe
  // the same bytes or every field after this point names the wrong ones.
  previousMvpRelativeToEye: mat4x4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad2: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad3: f32,
  // Near-plane clip inputs: the modelView matrix with its translation zeroed
  // and the projection whose product is `mvpRelativeToEye`, and the near-plane
  // distance of that projection. A segment end behind the near plane is moved
  // onto it in eye coordinates before the quad is expanded, as WebGL's
  // polyline vertex stages do.
  modelViewRelativeToEye: mat4x4<f32>,
  projection: mat4x4<f32>,
  clipNear: f32,
  _pad4: f32,
  _pad5: f32,
  _pad6: f32,
        previousViewProjection: mat4x4<f32>,
}

struct MaterialUniforms {
    color: vec4<f32>,
    gapColor: vec4<f32>,
    dashLength: f32,
    dashPattern: f32,
}

@group(0) @binding(0) var<uniform> camera: CameraUniforms;

@group(1) @binding(0) var<uniform> material: MaterialUniforms;

struct VertexInput {
  @builtin(vertex_index) vertexIndex: u32,
  @location(0) startPosHighAndWidth: vec4<f32>,
  @location(1) startPosLow: vec4<f32>,
  @location(2) endPosHighAndMiter: vec4<f32>,
  @location(3) endPosLow: vec4<f32>,
  @location(4) color: vec4<f32>,
  @location(5) perInstanceFlags: vec4<f32>,
  @location(6) translucencyByDistance: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) v_polylineAngle: f32,
  // Across-line coordinate, -1 to 1, written by csm_polylineWriteScreenLinear
  // and read in screen space as WebGL reads v_st.t.
  @location(1) v_distFromCenter: vec2<f32>,
  // Per-vertex translucency-by-distance factor; always present so all
  // distance-display and split variants share the same output layout.
  @location(2) v_alphaScale: f32,
  //>>ifdef SPLIT_ENABLED
  @location(3) splitDirection: f32,
  //>>endif
  //>>ifdef LOG_DEPTH
  // Interpolated linear depthFromNearPlusOne; FS converts to frag_depth.
  @location(4) v_logDepth: f32,
  //>>endif
};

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

fn translateRelativeToEye(posHigh: vec3<f32>, posLow: vec3<f32>,
                          camHigh: vec3<f32>, camLow: vec3<f32>) -> vec3<f32> {
  return (posHigh - camHigh) + (posLow - camLow);
}

fn toScreenSpace(clipPos: vec4<f32>, viewportSize: vec2<f32>) -> vec2<f32> {
  let ndc = clipPos.xy / clipPos.w;
  return (ndc * 0.5 + 0.5) * viewportSize;
}

fn fromScreenSpace(screen: vec2<f32>, depth: f32, w: f32,
                   viewportSize: vec2<f32>) -> vec4<f32> {
  let ndc = (screen / viewportSize) * 2.0 - 1.0;
  return vec4<f32>(ndc * w, depth, w);
}

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  _ = OVR_NEAR_DEPTH_NDC;
  var output: VertexOutput;

  let lineWidth = input.startPosHighAndWidth.w;
  // `getPolylineWindowCoordinatesEC` offsets by `expandWidth * czm_pixelRatio`
  // (PolylineCommon.glsl:166), so the quad is authored in CSS pixels and scaled
  // to device pixels here. The factor is 1.0 whenever the drawing buffer tracks
  // CSS pixels, which is every configuration this shader shipped under.
  let halfWidth = (lineWidth * 0.5 + 0.5) * camera.pixelRatio;

  let startRTE = translateRelativeToEye(
    input.startPosHighAndWidth.xyz, input.startPosLow.xyz,
    camera.encodedCameraHigh, camera.encodedCameraLow
  );
  let endRTE = translateRelativeToEye(
    input.endPosHighAndMiter.xyz, input.endPosLow.xyz,
    camera.encodedCameraHigh, camera.encodedCameraLow
  );

  let clipStart = camera.mvpRelativeToEye * vec4<f32>(startRTE, 1.0);
  let clipEnd = camera.mvpRelativeToEye * vec4<f32>(endRTE, 1.0);

  // Clip each end onto the near plane along its segment, as WebGL's
  // getPolylineWindowCoordinatesEC does, before anything divides by w: an end
  // behind the camera has a clip w at or below zero. An end in front keeps its
  // clip position exactly.
  let startEC = (camera.modelViewRelativeToEye * vec4<f32>(startRTE, 1.0)).xyz;
  let endEC = (camera.modelViewRelativeToEye * vec4<f32>(endRTE, 1.0)).xyz;
  let clipStartFinal = csm_polylineClipEnd(
    startEC, endEC, camera.clipNear, camera.projection, clipStart,
  );
  let clipEndFinal = csm_polylineClipEnd(
    endEC, startEC, camera.clipNear, camera.projection, clipEnd,
  );

  let screenStart = toScreenSpace(clipStartFinal, camera.viewportSize);
  let screenEnd = toScreenSpace(clipEndFinal, camera.viewportSize);

  let lineDir = normalize(screenEnd - screenStart);
  let lineNormal = vec2<f32>(-lineDir.y, lineDir.x);

  // Polyline angle in screen space — used to rotate fragment coords
  // so the dash pattern follows the line direction
  output.v_polylineAngle = atan2(lineDir.y, lineDir.x);

  let vertexIdx = input.vertexIndex % 6u;
  var isEnd: f32;
  var side: f32;
  switch vertexIdx {
    case 0u: { isEnd = 0.0; side = -1.0; }
    case 1u: { isEnd = 1.0; side = -1.0; }
    case 2u: { isEnd = 1.0; side = 1.0; }
    case 3u: { isEnd = 0.0; side = -1.0; }
    case 4u: { isEnd = 1.0; side = 1.0; }
    case 5u: { isEnd = 0.0; side = 1.0; }
    default: { isEnd = 0.0; side = -1.0; }
  }

  let baseClip = mix(clipStartFinal, clipEndFinal, isEnd);
  let baseScreen = mix(screenStart, screenEnd, isEnd);
  let offsetScreen = baseScreen + lineNormal * side * halfWidth;

  var finalPos = fromScreenSpace(offsetScreen, baseClip.z, baseClip.w, camera.viewportSize);

  // Squared eye distance shared by the distance-aware gates below.
  let baseRTE = mix(startRTE, endRTE, isEnd);
  let camDistSq = dot(baseRTE, baseRTE);

  //>>ifdef DISTANCE_DISPLAY_CONDITION
  let nearSqDDC = input.perInstanceFlags.z;
  let farSqDDC = input.perInstanceFlags.w;
  if (camDistSq < nearSqDDC || camDistSq > farSqDDC) {
    finalPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif

  //>>ifdef DISABLE_DEPTH_DISTANCE
  // Test the raw value before squaring so the negative "always disable"
  // sentinel remains distinguishable.
  let disableRawDP = input.perInstanceFlags.x;
  if (disableRawDP < 0.0) {
    finalPos.z = finalPos.w * OVR_NEAR_DEPTH_NDC;
  } else if (disableRawDP != 0.0) {
    let disableDepthSqDP = disableRawDP * disableRawDP;
    if (camDistSq < disableDepthSqDP) {
      finalPos.z = finalPos.w * OVR_NEAR_DEPTH_NDC;
    }
  } else if (camera.minimumDisableDepthTestDistance != 0.0) {
    let frameMinSqDP =
      camera.minimumDisableDepthTestDistance *
      camera.minimumDisableDepthTestDistance;
    if (camDistSq < frameMinSqDP) {
      finalPos.z = finalPos.w * OVR_NEAR_DEPTH_NDC;
    }
  }
  //>>endif

  // Compute the translucency-by-distance factor and collapse fully transparent
  // segments before rasterization.
  var alphaScale: f32 = 1.0;
  //>>ifdef EYE_DISTANCE_TRANSLUCENCY
  let translucency = czm_nearFarScalar(input.translucencyByDistance, camDistSq);
  alphaScale = translucency;
  if (translucency == 0.0) {
    finalPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif
  output.v_alphaScale = alphaScale;

  output.position = finalPos;
  output.v_distFromCenter =
    csm_polylineWriteScreenLinear(side, output.position.w);

  //>>ifdef SPLIT_ENABLED
  output.splitDirection = input.perInstanceFlags.y;
  //>>endif

  //>>ifdef LOG_DEPTH
  // Renderer-wide log depth — computed AFTER every position override above.
  // The pre-existing DISABLE_DEPTH_DISTANCE path pushes to the far plane
  // (z = w); map it to the log far plane (csm_writeLogDepth returns exactly
  // 1.0 when depthFromNearPlusOne = (far - near) + 1). A forced z == 0
  // (degenerate hide collapse) maps to the near plane.
  if (output.position.z == output.position.w && output.position.w != 0.0) {
    output.v_logDepth =
      (camera.logDepthNearFar.y - camera.logDepthNearFar.x) + 1.0;
  } else if (output.position.z == 0.0) {
    output.v_logDepth = 1.0;
  } else {
    output.v_logDepth =
      csm_vertexLogDepth(output.position, camera.logDepthNearFar.x);
  }
  output.position = csm_updatePositionDepth(output.position);
  //>>endif

  return output;
}

const MASK_LENGTH: f32 = 16.0;

struct FragOutput {
  @location(0) color: vec4<f32>,
  //>>ifdef LOG_DEPTH
  // Written for the depth TEST as well (frag_depth replaces rasterized z),
  // so the translucent polyline pass tests correctly against log depth.
  @builtin(frag_depth) depth: f32,
  //>>endif
};

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
  //>>ifdef SPLIT_ENABLED
  if (input.splitDirection < 0.0 && input.position.x > camera.splitPosition) {
    discard;
  }
  if (input.splitDirection > 0.0 && input.position.x < camera.splitPosition) {
    discard;
  }
  //>>endif

  // Rotate fragment position by the polyline angle so the dash pattern
  // aligns with the line direction in screen space
  let angle = input.v_polylineAngle;
  let cosA = cos(angle);
  let sinA = sin(angle);
  let fragPos = input.position.xy;
  let rotatedPos = vec2<f32>(
    cosA * fragPos.x + sinA * fragPos.y,
    -sinA * fragPos.x + cosA * fragPos.y
  );

  // Compute position within the repeating dash cycle
  // `dashLength` is authored in CSS pixels and `PolylineDashMaterial.glsl`
  // divides by `dashLength * czm_pixelRatio`; the fragment coordinate here
  // is in device pixels, so the cycle takes the same factor.
  let dashLen = max(material.dashLength * camera.pixelRatio, 1.0);
  let dashPosition = fract(rotatedPos.x / dashLen);

  // Look up the 16-bit bitmask pattern
  let maskIndex = floor(dashPosition * MASK_LENGTH);
  let maskTest = floor(material.dashPattern / pow(2.0, maskIndex));
  let isDash = select(false, true, (maskTest % 2.0) >= 1.0);

  let fragColor = select(material.gapColor, material.color, isDash);

  if (fragColor.a < 0.005) {
    discard;
  }

  // Edge anti-aliasing
  let dist = abs(csm_polylineReadScreenLinear(input.v_distFromCenter));
  let alpha = 1.0 - smoothstep(0.8, 1.0, dist);
  var outColor = fragColor;
  outColor.a *= alpha;

  // Apply the translucency-by-distance factor to the material alpha.
  outColor.a *= input.v_alphaScale;

  if (outColor.a < 0.005) {
    discard;
  }
  var fragOut: FragOutput;
  fragOut.color = outColor;
  //>>ifdef LOG_DEPTH
  fragOut.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>endif
  return fragOut;
}
