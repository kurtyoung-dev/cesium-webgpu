// AMD FidelityFX Super Resolution 1.0 (EASU 12-tap edge-adaptive spatial
// upsampling + RCAS 5-tap robust contrast-adaptive sharpening) for WebGPU.
//
// Reference: GPUOpen-Effects/FidelityFX-FSR (MIT License, Copyright (c) 2021
// Advanced Micro Devices, Inc.) & Rolandjg/fableflight (MIT).
//
// Mode 0: 12-tap anisotropic Lanczos-2 approximation (EASU) with [min4, max4]
//         nearest-quad deringing clamp.
// Mode 1: 5-tap contrast-adaptive sharpening (RCAS) with lobe >= -0.1875 bound.
// Mode 2: Single-pass fused EASU + local contrast-adaptive sharpening for
//         PostProcessStageLibrary (`czm_fidelityfx_upscale`).

//>>ifdef SHADER_F16
enable f16;
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct FidelityFXUniforms {
  inputSize: vec2<f32>,
  invInputSize: vec2<f32>,
  outputSize: vec2<f32>,
  sharpness: f32,
  mode: f32,
};

@group(0) @binding(0) var inputTexture: texture_2d<f32>;
@group(0) @binding(1) var inputSampler: sampler;
@group(0) @binding(2) var<uniform> params: FidelityFXUniforms;

const FSR_MAX_HDR: f32 = 65000.0;

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var output: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  output.position = vec4<f32>(x, y, 0.0, 1.0);
  output.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return output;
}

fn fsrLoadClamped(coord: vec2<i32>, maxCoord: vec2<i32>) -> vec3<f32> {
  let c = clamp(coord, vec2<i32>(0), maxCoord);
  return clamp(textureLoad(inputTexture, c, 0).rgb, vec3<f32>(0.0), vec3<f32>(FSR_MAX_HDR));
}

fn fsrLuma(rgb: vec3<f32>) -> f32 {
  return 0.5 * rgb.g + 0.25 * (rgb.r + rgb.b);
}

fn easuTapWeight(offset: vec2<f32>, dir: vec2<f32>, scale: vec2<f32>, lobe: f32) -> f32 {
  let rot = vec2<f32>(
    offset.x * dir.x + offset.y * dir.y,
    -offset.x * dir.y + offset.y * dir.x,
  ) * scale;
  let d2 = min(dot(rot, rot), 4.0);
  // Windowed 2-lobe Lanczos polynomial approximation from AMD FSR 1.0 EASU:
  // w(d^2) = ((2/5 d^2 - 1) * (1/4 d^2 - 1)^2 - (2/5 - 1)) with adaptive negative lobe.
  let wBase = 0.25 * d2 - 1.0;
  let wWin = wBase * wBase;
  let k = lobe * d2 - 1.0;
  return k * wWin;
}

fn evaluateEasuDirPair(
  lA: f32,
  lB: f32,
  lC: f32,
  lD: f32,
  lE: f32,
  w: f32,
) -> vec3<f32> {
  let dx = lC - lB;
  let dy = lE - lD;
  let lenX = max(abs(lC - lA) + abs(lA - lB), 1.0e-5);
  let lenY = max(abs(lE - lA) + abs(lA - lD), 1.0e-5);
  let fx = clamp(abs(dx) / lenX, 0.0, 1.0);
  let fy = clamp(abs(dy) / lenY, 0.0, 1.0);
  return vec3<f32>(dx * w, dy * w, (fx * fx + fy * fy) * 0.5 * w);
}

fn evaluateEasu12Tap(fragCoord: vec2<f32>, texDims: vec2<i32>) -> vec3<f32> {
  let inSize = select(vec2<f32>(texDims), params.inputSize, params.inputSize.x > 0.5);
  let outSize = select(inSize, params.outputSize, params.outputSize.x > 0.5);
  // fragCoord is already pixel-centered (0.5, 1.5, ...); subtract 0.5 once so
  // 1:1 scale maps pixel center 0.5 directly to integer texel 0.0.
  let srcCoord = fragCoord * (inSize / max(outSize, vec2<f32>(1.0))) - vec2<f32>(0.5);
  let baseF = floor(srcCoord);
  let fp = srcCoord - baseF;
  let p = vec2<i32>(baseF);
  let maxC = max(texDims - vec2<i32>(1), vec2<i32>(0));

  // 12-tap cross-plus gather:
  //       b c
  //     e f g h
  //     i j k l
  //       n o
  let b = fsrLoadClamped(p + vec2<i32>(0, -1), maxC);
  let c = fsrLoadClamped(p + vec2<i32>(1, -1), maxC);
  let e = fsrLoadClamped(p + vec2<i32>(-1, 0), maxC);
  let f = fsrLoadClamped(p + vec2<i32>(0, 0), maxC);
  let g = fsrLoadClamped(p + vec2<i32>(1, 0), maxC);
  let h = fsrLoadClamped(p + vec2<i32>(2, 0), maxC);
  let i = fsrLoadClamped(p + vec2<i32>(-1, 1), maxC);
  let j = fsrLoadClamped(p + vec2<i32>(0, 1), maxC);
  let k = fsrLoadClamped(p + vec2<i32>(1, 1), maxC);
  let l = fsrLoadClamped(p + vec2<i32>(2, 1), maxC);
  let n = fsrLoadClamped(p + vec2<i32>(0, 2), maxC);
  let o = fsrLoadClamped(p + vec2<i32>(1, 2), maxC);

  let lb = fsrLuma(b); let lc = fsrLuma(c);
  let le = fsrLuma(e); let lf = fsrLuma(f); let lg = fsrLuma(g); let lh = fsrLuma(h);
  let li = fsrLuma(i); let lj = fsrLuma(j); let lk = fsrLuma(k); let ll = fsrLuma(l);
  let ln = fsrLuma(n); let lo = fsrLuma(o);

  let d0 = evaluateEasuDirPair(lf, le, lg, lb, lj, (1.0 - fp.x) * (1.0 - fp.y));
  let d1 = evaluateEasuDirPair(lg, lf, lh, lc, lk, fp.x * (1.0 - fp.y));
  let d2 = evaluateEasuDirPair(lj, li, lk, lf, ln, (1.0 - fp.x) * fp.y);
  let d3 = evaluateEasuDirPair(lk, lj, ll, lg, lo, fp.x * fp.y);
  let dirSum = d0 + d1 + d2 + d3;

  let dirLen2 = dirSum.x * dirSum.x + dirSum.y * dirSum.y;
  let dir = select(
    vec2<f32>(1.0, 0.0),
    dirSum.xy * inverseSqrt(max(dirLen2, 1.0e-8)),
    dirLen2 > 3.0e-6,
  );
  let edgeAmt = clamp(dirSum.z, 0.0, 1.0);
  let stretch = (1.0 / max(abs(dir.x), abs(dir.y))) - 1.0;
  let lenX = 1.0 + stretch * edgeAmt;
  let lenY = 1.0 - 0.5 * edgeAmt;
  let invLen = vec2<f32>(1.0 / max(lenX, 0.5), 1.0 / max(lenY, 0.5));
  let lobe = 0.5 - 0.29 * edgeAmt;

  var accum = vec3<f32>(0.0);
  var wSum = 0.0;

  let wb = easuTapWeight(vec2<f32>(0.0, -1.0) - fp, dir, invLen, lobe);
  let wc = easuTapWeight(vec2<f32>(1.0, -1.0) - fp, dir, invLen, lobe);
  let we = easuTapWeight(vec2<f32>(-1.0, 0.0) - fp, dir, invLen, lobe);
  let wf = easuTapWeight(vec2<f32>(0.0, 0.0) - fp, dir, invLen, lobe);
  let wg = easuTapWeight(vec2<f32>(1.0, 0.0) - fp, dir, invLen, lobe);
  let wh = easuTapWeight(vec2<f32>(2.0, 0.0) - fp, dir, invLen, lobe);
  let wi = easuTapWeight(vec2<f32>(-1.0, 1.0) - fp, dir, invLen, lobe);
  let wj = easuTapWeight(vec2<f32>(0.0, 1.0) - fp, dir, invLen, lobe);
  let wk = easuTapWeight(vec2<f32>(1.0, 1.0) - fp, dir, invLen, lobe);
  let wl = easuTapWeight(vec2<f32>(2.0, 1.0) - fp, dir, invLen, lobe);
  let wn = easuTapWeight(vec2<f32>(0.0, 2.0) - fp, dir, invLen, lobe);
  let wo = easuTapWeight(vec2<f32>(1.0, 2.0) - fp, dir, invLen, lobe);

  accum = b * wb + c * wc + e * we + f * wf + g * wg + h * wh +
          i * wi + j * wj + k * wk + l * wl + n * wn + o * wo;
  wSum = wb + wc + we + wf + wg + wh + wi + wj + wk + wl + wn + wo;

  let min4 = min(min(f, g), min(j, k));
  let max4 = max(max(f, g), max(j, k));
  let recon = accum / max(abs(wSum), 1.0e-5);
  return clamp(recon, min4, max4);
}

fn evaluateRcasFromCross(
  nTap: vec3<f32>,
  sTap: vec3<f32>,
  wTap: vec3<f32>,
  eTap: vec3<f32>,
  cTap: vec3<f32>,
  sharpnessStops: f32,
) -> vec3<f32> {
  if (sharpnessStops < 0.0) {
    return cTap;
  }
  //>>ifdef SHADER_F16
  let n16 = vec3<f16>(nTap);
  let s16 = vec3<f16>(sTap);
  let w16 = vec3<f16>(wTap);
  let e16 = vec3<f16>(eTap);
  let c16 = vec3<f16>(cTap);
  let min4 = vec3<f32>(min(min(n16, s16), min(w16, e16)));
  let max4 = vec3<f32>(max(max(n16, s16), max(w16, e16)));
  //>>else
  let min4 = min(min(nTap, sTap), min(wTap, eTap));
  let max4 = max(max(nTap, sTap), max(wTap, eTap));
  //>>endif
  let minC = min(min4, cTap);
  let maxC = max(max4, cTap);
  let ampR = min(minC.r, 1.0 - min(maxC.r, 1.0)) / max(max4.r, 1.0e-4);
  let ampG = min(minC.g, 1.0 - min(maxC.g, 1.0)) / max(max4.g, 1.0e-4);
  let ampB = min(minC.b, 1.0 - min(maxC.b, 1.0)) / max(max4.b, 1.0e-4);
  let peak = -1.0 / mix(8.0, 5.0, clamp(1.0 - sharpnessStops * 0.5, 0.0, 1.0));
  let lobeRaw = max(max(ampR * peak, ampG * peak), ampB * peak);
  let scale = exp2(-clamp(sharpnessStops, 0.0, 2.0));
  let w = clamp(lobeRaw * scale, -0.1875, 0.0);
  let outRgb = (w * (nTap + sTap + wTap + eTap) + cTap) / max(1.0 + 4.0 * w, 0.25);
  return clamp(outRgb, vec3<f32>(0.0), vec3<f32>(FSR_MAX_HDR));
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let texDims = vec2<i32>(textureDimensions(inputTexture));
  let maxC = max(texDims - vec2<i32>(1), vec2<i32>(0));
  let mode = i32(round(params.mode));
  if (mode == 1) {
    let p = vec2<i32>(floor(input.position.xy));
    let cTap = fsrLoadClamped(p, maxC);
    let nTap = fsrLoadClamped(p + vec2<i32>(0, -1), maxC);
    let sTap = fsrLoadClamped(p + vec2<i32>(0, 1), maxC);
    let wTap = fsrLoadClamped(p + vec2<i32>(-1, 0), maxC);
    let eTap = fsrLoadClamped(p + vec2<i32>(1, 0), maxC);
    return vec4<f32>(
      evaluateRcasFromCross(nTap, sTap, wTap, eTap, cTap, params.sharpness),
      1.0,
    );
  }
  let easu = evaluateEasu12Tap(input.position.xy, texDims);
  if (mode == 2 && params.sharpness >= 0.0) {
    let nTap = evaluateEasu12Tap(input.position.xy + vec2<f32>(0.0, -1.0), texDims);
    let sTap = evaluateEasu12Tap(input.position.xy + vec2<f32>(0.0, 1.0), texDims);
    let wTap = evaluateEasu12Tap(input.position.xy + vec2<f32>(-1.0, 0.0), texDims);
    let eTap = evaluateEasu12Tap(input.position.xy + vec2<f32>(1.0, 0.0), texDims);
    return vec4<f32>(
      evaluateRcasFromCross(nTap, sTap, wTap, eTap, easu, params.sharpness),
      1.0,
    );
  }
  return vec4<f32>(easu, 1.0);
}
