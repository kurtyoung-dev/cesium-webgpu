// PolylineCollection.wgsl — Polyline rendering for CesiumJS WebGPU
// Renders screen-space thick lines using instanced quads per segment.
//
// Each segment is two triangles forming a screen-space quad along the line.
// Instance data per segment (112 bytes, 7 x vec4):
//   @location(0) startPosHighAndWidth:    vec4<f32> — start.high.xyz, lineWidth
//   @location(1) startPosLow:             vec4<f32> — start.low.xyz, _pad
//   @location(2) endPosHighAndMiter:      vec4<f32> — end.high.xyz, miterLimit
//   @location(3) endPosLow:               vec4<f32> — end.low.xyz, _pad
//   @location(4) color:                   vec4<f32> — rgba
//   @location(5) perInstanceFlags:        vec4<f32> — disableDepthTestDistance,
//                                          splitDirection,
//                                          distanceDisplayConditionNearSq,
//                                          distanceDisplayConditionFarSq
//   @location(6) translucencyByDistance:  vec4<f32> — near, nearAlpha, far, farAlpha
//
// Polyline has no pixelOffset or quad-scale, so EYE_DISTANCE_PIXEL_OFFSET
// and EYE_DISTANCE_SCALING gates are not consumed here. The remaining
// two gates (DISTANCE_DISPLAY_CONDITION + EYE_DISTANCE_TRANSLUCENCY)
// match the WebGL `PolylineVS.glsl` ifdef set.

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
  // `splitPosition`; `pixelRatio` fills the scalar lane that keeps the
  // following mat4 16-byte aligned. Packed unconditionally so every variant
  // shares one uniform buffer layout, though only LOG_DEPTH variants read them.
  logDepthNearFar: vec2<f32>,
  // Frame-wide fallback threshold in meters, squared in the shader.
  minimumDisableDepthTestDistance: f32,
  // Split cutoff in framebuffer pixels
  // (`frameState.splitPosition * drawingBufferWidth`).
  splitPosition: f32,
  logDepthFactor: f32,
  // `czm_pixelRatio`. Float slot 31 of the shared 432-byte polyline camera
  // UBO, written by `WebGPUPolylineRenderer.js`; it was padding until the quad
  // expansion needed it.
  pixelRatio: f32,
  // Previous-frame twins of `mvpRelativeToEye` and the encoded camera split.
  // The velocity stage builds the previous clip endpoints with the same
  // relative-to-eye expression as the current ones, so neither frame sums a
  // high/low pair into an absolute world position in f32.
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
};

@group(0) @binding(0) var<uniform> camera: CameraUniforms;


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
  @location(0) color: vec4<f32>,
  // Across-line coordinate, -1 to 1, written by csm_polylineWriteScreenLinear
  // and read in screen space as WebGL reads v_st.t.
  @location(1) distFromCenter: vec2<f32>,
  //>>ifdef SPLIT_ENABLED
  @location(2) splitDirection: f32,
  //>>endif
  //>>ifdef LOG_DEPTH
  // Interpolated linear depthFromNearPlusOne; FS converts to frag_depth.
  @location(3) v_logDepth: f32,
  //>>endif
};

fn translateRelativeToEye(posHigh: vec3<f32>, posLow: vec3<f32>, camHigh: vec3<f32>, camLow: vec3<f32>) -> vec3<f32> {
  return (posHigh - camHigh) + (posLow - camLow);
}

fn toScreenSpace(clipPos: vec4<f32>, viewportSize: vec2<f32>) -> vec2<f32> {
  let ndc = clipPos.xy / clipPos.w;
  return (ndc * 0.5 + 0.5) * viewportSize;
}

fn fromScreenSpace(screen: vec2<f32>, depth: f32, w: f32, viewportSize: vec2<f32>) -> vec4<f32> {
  let ndc = (screen / viewportSize) * 2.0 - 1.0;
  return vec4<f32>(ndc * w, depth, w);
}

// WGSL port of `czm_nearFarScalar`.
// See `BillboardCollection.wgsl` for the canonical comment block.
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

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  _ = OVR_NEAR_DEPTH_NDC;
  var output: VertexOutput;

  let lineWidth = input.startPosHighAndWidth.w;
  // `getPolylineWindowCoordinatesEC` offsets by `expandWidth * czm_pixelRatio`
  // (PolylineCommon.glsl:166), so the quad is authored in CSS pixels and scaled
  // to device pixels here. The factor is 1.0 whenever the drawing buffer tracks
  // CSS pixels, which is every configuration this shader shipped under.
  let halfWidth = (lineWidth * 0.5 + 0.5) * camera.pixelRatio; // +0.5 for AA

  // Compute clip positions for start and end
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

  // Convert to screen space
  let screenStart = toScreenSpace(clipStartFinal, camera.viewportSize);
  let screenEnd = toScreenSpace(clipEndFinal, camera.viewportSize);

  // Line direction and normal
  let lineDir = normalize(screenEnd - screenStart);
  let lineNormal = vec2<f32>(-lineDir.y, lineDir.x);

  // 6 vertices per quad segment
  let vertexIdx = input.vertexIndex % 6u;
  // Determine which point (start or end) and which side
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

  // Interpolate between start and end
  let baseClip = mix(clipStartFinal, clipEndFinal, isEnd);
  let baseScreen = mix(screenStart, screenEnd, isEnd);

  // Offset perpendicular to line direction
  let offsetScreen = baseScreen + lineNormal * side * halfWidth;

  // Convert back to clip space
  var finalPos = fromScreenSpace(offsetScreen, baseClip.z, baseClip.w, camera.viewportSize);

  // Squared eye distance from the segment endpoint selected by `isEnd`. The
  // per-endpoint outputs interpolate across the segment, matching WebGL's
  // PolylineVS distance behavior.
  let baseRTE = mix(startRTE, endRTE, isEnd);
  let camDistSq = dot(baseRTE, baseRTE);

  //>>ifdef DISTANCE_DISPLAY_CONDITION
  // Gate each vertex independently using the squared eye distance of the
  // endpoint selected by `isEnd` and the per-instance `[nearSq, farSq]` window.
  // An out-of-range vertex alone collapses to the degenerate clip position.
  // Known limitation: a segment whose endpoint vertices straddle the visibility
  // boundary may leave a sliver, and that behavior is not currently verified
  // either way.
  let nearSqDDC = input.perInstanceFlags.z;
  let farSqDDC = input.perInstanceFlags.w;
  if (camDistSq < nearSqDDC || camDistSq > farSqDDC) {
    finalPos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif

  //>>ifdef DISABLE_DEPTH_DISTANCE
  // Override depth when the camera is within the configured
  // per-instance `disableDepthTestDistance` (perInstanceFlags.x) or the
  // frame-wide fallback. This polyline path represents the override by
  // forcing `finalPos.z = finalPos.w`.
  //
  // Check the raw `-1` "always disable" sentinel before squaring, because
  // squaring would erase the sign and make the WebGL-parity branch unreachable.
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

  output.position = finalPos;

  // Apply the translucencyByDistance ramp.
  // Multiplied into the propagated alpha; clipping to a degenerate
  // position when translucency is exactly 0 matches WebGL's "if
  // (translucency == 0.0) positionEC = vec3(0.0)" pattern.
  var effectiveAlpha: f32 = input.color.a;
  //>>ifdef EYE_DISTANCE_TRANSLUCENCY
  let translucency = czm_nearFarScalar(input.translucencyByDistance, camDistSq);
  effectiveAlpha = effectiveAlpha * translucency;
  if (translucency == 0.0) {
    output.position = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  //>>endif
  output.color = vec4<f32>(input.color.rgb, effectiveAlpha);
  output.distFromCenter =
    csm_polylineWriteScreenLinear(side, output.position.w); // For AA

  //>>ifdef SPLIT_ENABLED
  // Forward the per-polyline split direction so the FS can discard
  // pixels on the wrong side of `camera.splitPosition`. Both vertices of
  // a segment carry the same splitDirection (per-instance), so the
  // interpolated value on any fragment of that segment is exactly the
  // authored sign.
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
  // Discard pixels on the wrong side of the split cutoff.
  // `camera.splitPosition` is in framebuffer pixels (JS pre-multiplies
  // `frameState.splitPosition` by `drawingBufferWidth`), same coord
  // space as `position.x` — so the compare runs in pixel space.
  if (input.splitDirection < 0.0 && input.position.x > camera.splitPosition) {
    discard;
  }
  if (input.splitDirection > 0.0 && input.position.x < camera.splitPosition) {
    discard;
  }
  //>>endif

  // Simple anti-aliasing at edges
  let dist = abs(csm_polylineReadScreenLinear(input.distFromCenter));
  let alpha = 1.0 - smoothstep(0.8, 1.0, dist);
  var color = input.color;
  color.a *= alpha;
  if (color.a < 0.005) {
    discard;
  }
  var fragOut: FragOutput;
  fragOut.color = color;
  //>>ifdef LOG_DEPTH
  fragOut.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>endif
  return fragOut;
}

// Per-pixel velocity emission for animated polylines. It mirrors the
// billboard and label pattern; see
// `BillboardCollection.wgsl` for the full design notes.
//
// A polyline differs from a billboard in that each instance carries two
// positions (start + end). The velocity VS computes both prev and
// current clip positions for both endpoints, then `mix`es them by the
// vertex's `isEnd` (0=start, 1=end) — same pattern the regular VS
// already uses for current-frame interpolation. Per-fragment velocity
// = interpolated current NDC − interpolated prev NDC.
//
// Prev-instance VB (slot 1 on the velocity pipeline) carries
// `(prevStartHigh, _, prevStartLow, _, prevEndHigh, _, prevEndLow, _)`
// at locations 7-10. The renderer maintains it as a CPU-side mirror
// of the previous frame's instance buffer; on the first frame it's
// initialized to the current data so velocity = 0 (no history).

struct VelocityVertexInput {
  @builtin(vertex_index) vertexIndex: u32,
  // Slot 0: current instance data (mirrors VertexInput).
  @location(0) startPosHighAndWidth: vec4<f32>,
  @location(1) startPosLow: vec4<f32>,
  @location(2) endPosHighAndMiter: vec4<f32>,
  @location(3) endPosLow: vec4<f32>,
  @location(4) color: vec4<f32>,
  @location(5) perInstanceFlags: vec4<f32>,
  @location(6) translucencyByDistance: vec4<f32>,
  // Slot 1: prev-frame instance data — only positions matter.
  @location(7) prevStartPosHighAndWidth: vec4<f32>,
  @location(8) prevStartPosLow: vec4<f32>,
  @location(9) prevEndPosHighAndMiter: vec4<f32>,
  @location(10) prevEndPosLow: vec4<f32>,
};

struct VelocityVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) currentBaseClip: vec4<f32>,
  @location(1) prevBaseClip: vec4<f32>,
  //>>ifdef LOG_DEPTH
  // Velocity pass shares scene depth read-only — test in log space.
  @location(2) v_logDepth: f32,
  //>>endif
};

@vertex
fn vertexVelocityMain(input: VelocityVertexInput) -> VelocityVertexOutput {
  _ = OVR_NEAR_DEPTH_NDC;
  var output: VelocityVertexOutput;

  let lineWidth = input.startPosHighAndWidth.w;
  let halfWidth = (lineWidth * 0.5 + 0.5) * camera.pixelRatio;

  // Current-frame clip endpoints (RTE).
  let startRTE = translateRelativeToEye(
    input.startPosHighAndWidth.xyz, input.startPosLow.xyz,
    camera.encodedCameraHigh, camera.encodedCameraLow,
  );
  let endRTE = translateRelativeToEye(
    input.endPosHighAndMiter.xyz, input.endPosLow.xyz,
    camera.encodedCameraHigh, camera.encodedCameraLow,
  );
  let curClipStart = camera.mvpRelativeToEye * vec4<f32>(startRTE, 1.0);
  let curClipEnd = camera.mvpRelativeToEye * vec4<f32>(endRTE, 1.0);

  // Previous-frame clip endpoints against the previous eye. Each half is
  // differenced before the two are summed, so the planet-scale magnitudes
  // cancel and only the small residuals are added.
  let prevStartRTE = translateRelativeToEye(
    input.prevStartPosHighAndWidth.xyz, input.prevStartPosLow.xyz,
    camera.previousEncodedCameraHigh, camera.previousEncodedCameraLow,
  );
  let prevEndRTE = translateRelativeToEye(
    input.prevEndPosHighAndMiter.xyz, input.prevEndPosLow.xyz,
    camera.previousEncodedCameraHigh, camera.previousEncodedCameraLow,
  );
  let prevClipStart =
    camera.previousMvpRelativeToEye * vec4<f32>(prevStartRTE, 1.0);
  let prevClipEnd =
    camera.previousMvpRelativeToEye * vec4<f32>(prevEndRTE, 1.0);

  // The near-plane clip of the current ends, as `vertexMain` applies it. The
  // previous-frame position of a clipped end is that of the same world point,
  // which lies the same fraction of the way along the segment in either frame.
  let startEC = (camera.modelViewRelativeToEye * vec4<f32>(startRTE, 1.0)).xyz;
  let endEC = (camera.modelViewRelativeToEye * vec4<f32>(endRTE, 1.0)).xyz;
  let segmentLength = length(endEC - startEC);
  let startClip = csm_polylineNearClipT(startEC, endEC, camera.clipNear);
  let endClip = csm_polylineNearClipT(endEC, startEC, camera.clipNear);
  let curClipStartFinal = csm_polylineClipEnd(
    startEC, endEC, camera.clipNear, camera.projection, curClipStart,
  );
  let curClipEndFinal = csm_polylineClipEnd(
    endEC, startEC, camera.clipNear, camera.projection, curClipEnd,
  );
  let prevClipStartFinal = csm_polylinePreviousClip(
    prevClipStart, prevClipEnd, startClip.x, segmentLength, startClip.y,
  );
  let prevClipEndFinal = csm_polylinePreviousClip(
    prevClipEnd, prevClipStart, endClip.x, segmentLength, endClip.y,
  );

  // Rasterize the segment quad at the CURRENT-frame position so the
  // velocity texture covers the same pixels the color pass touched.
  // Same vertex_index → (isEnd, side) mapping as `vertexMain`.
  let screenStart = toScreenSpace(curClipStartFinal, camera.viewportSize);
  let screenEnd = toScreenSpace(curClipEndFinal, camera.viewportSize);
  let lineDir = normalize(screenEnd - screenStart);
  let lineNormal = vec2<f32>(-lineDir.y, lineDir.x);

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

  let baseClip = mix(curClipStartFinal, curClipEndFinal, isEnd);
  let baseScreen = mix(screenStart, screenEnd, isEnd);
  let offsetScreen = baseScreen + lineNormal * side * halfWidth;
  let finalPos = fromScreenSpace(
    offsetScreen, baseClip.z, baseClip.w, camera.viewportSize,
  );

  output.position = finalPos;
  output.currentBaseClip = baseClip;
  output.prevBaseClip = mix(prevClipStartFinal, prevClipEndFinal, isEnd);
  //>>ifdef LOG_DEPTH
  output.v_logDepth =
    csm_vertexLogDepth(output.position, camera.logDepthNearFar.x);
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
  let curW = input.currentBaseClip.w;
  let prevW = input.prevBaseClip.w;
  if (curW <= 0.0 || prevW <= 0.0) {
    out.velocity = vec2<f32>(0.0);
    return out;
  }
  let curNdc = input.currentBaseClip.xy / curW;
  let prevNdc = input.prevBaseClip.xy / prevW;
  out.velocity = curNdc - prevNdc;
  return out;
}
