import { Cartesian3, Cartesian4 } from "@cesium/core";
import PostProcessStage from "./PostProcessStage.js";
import PostProcessStageSampleMode from "./PostProcessStageSampleMode.js";
import LocalTone from "../Shaders/PostProcessStages/LocalTone.js";
import GradeLut from "../Shaders/PostProcessStages/GradeLut.js";
import AiryRainbow from "../Shaders/PostProcessStages/AiryRainbow.js";
import LensRain from "../Shaders/PostProcessStages/LensRain.js";
import BlackMarbleSkyGlow from "../Shaders/PostProcessStages/BlackMarbleSkyGlow.js";
import SurfaceTrack from "../Shaders/PostProcessStages/SurfaceTrack.js";
import { buildAiryRainbowLutData } from "./Optics/AiryRainbowLut.js";

function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

// Oklab forward and inverse matrices from Björn Ottosson's Oklab post (MIT; see LICENSE.md).
function buildOklabStripLutUint8(options) {
  const contrast = options?.contrast ?? 1.08;
  const saturation = options?.saturation ?? 1.06;
  const warmth = options?.warmth ?? 0.0;
  const tint = options?.tint ?? 0.0;
  const width = 1024;
  const height = 32;
  const data = new Uint8Array(width * height * 4);
  for (let z = 0; z < 32; z++) {
    const bz = (z / 31) ** 2;
    for (let y = 0; y < 32; y++) {
      const gy = (y / 31) ** 2;
      for (let x = 0; x < 32; x++) {
        const rx = (x / 31) ** 2;
        const l = Math.cbrt(
          Math.max(0.41222147 * rx + 0.53633254 * gy + 0.05144599 * bz, 0),
        );
        const m = Math.cbrt(
          Math.max(0.2119035 * rx + 0.68069955 * gy + 0.10739696 * bz, 0),
        );
        const s = Math.cbrt(
          Math.max(0.08830246 * rx + 0.28171884 * gy + 0.6299787 * bz, 0),
        );
        let L = 0.21045426 * l + 0.79361779 * m - 0.00407205 * s;
        const a =
          (1.9779985 * l - 2.42859221 * m + 0.45059371 * s) * saturation +
          warmth * 0.04;
        const b =
          (0.02590404 * l + 0.78277177 * m - 0.80867577 * s) * saturation +
          tint * 0.04;
        const dL = L - 0.58;
        L = Math.max(
          0,
          0.58 +
            (dL * contrast) /
              (1 + Math.abs(dL) * Math.max(contrast - 1, 0) * 0.8),
        );
        const l_ = L + 0.39633778 * a + 0.21580376 * b;
        const m_ = L - 0.10556135 * a - 0.06385417 * b;
        const s_ = L - 0.08948418 * a - 1.29148555 * b;
        const l3 = l_ * l_ * l_;
        const m3 = m_ * m_ * m_;
        const s3 = s_ * s_ * s_;
        const rr = clamp01(4.07674166 * l3 - 3.30771159 * m3 + 0.23096993 * s3);
        const gg = clamp01(-1.268438 * l3 + 2.6097574 * m3 - 0.3413194 * s3);
        const bb = clamp01(-0.00419609 * l3 - 0.70341861 * m3 + 1.7076147 * s3);
        // WebGL Texture defaults to flipY = true, so store row y at (height - 1 - y).
        const px = ((height - 1 - y) * width + (z * 32 + x)) * 4;
        data[px] = Math.round(rr * 255);
        data[px + 1] = Math.round(gg * 255);
        data[px + 2] = Math.round(bb * 255);
        data[px + 3] = 255;
      }
    }
  }
  return data;
}

function buildAiryRainbowUint8() {
  const f32 = buildAiryRainbowLutData();
  const out = new Uint8Array(f32.length);
  const rowStride = 256 * 4;
  // WebGL Texture defaults to flipY = true, so invert the 4 droplet-radius rows.
  for (let row = 0; row < 4; row++) {
    const srcOff = row * rowStride;
    const dstOff = (3 - row) * rowStride;
    for (let i = 0; i < rowStride; i++) {
      out[dstOff + i] = Math.max(
        0,
        Math.min(255, Math.round(f32[srcOff + i] * 255)),
      );
    }
  }
  return out;
}

function toUniformTextureSource(pixels, width, height) {
  if (typeof ImageData === "function") {
    return new ImageData(
      new Uint8ClampedArray(
        pixels.buffer,
        pixels.byteOffset,
        pixels.byteLength,
      ),
      width,
      height,
    );
  }
  return { width, height, arrayBufferView: pixels };
}

export function attachRealismPostProcessStages(PostProcessStageLibrary) {
  PostProcessStageLibrary.createLocalToneStage = function (options) {
    const opts = options ?? {};
    return new PostProcessStage({
      name: "czm_local_tone",
      fragmentShader: LocalTone,
      uniforms: {
        u_contrast: opts.contrast ?? 0.55,
        u_detail: opts.detail ?? 0.35,
        u_shadowLift: opts.shadowLift ?? 0.35,
        u_highlightProtect: opts.highlightProtect ?? 0.35,
      },
    });
  };

  PostProcessStageLibrary.createGradeLutStage = function (options) {
    const opts = options ?? {};
    const pixels = buildOklabStripLutUint8(opts);
    return new PostProcessStage({
      name: "czm_grade_lut",
      fragmentShader: GradeLut,
      sampleMode: PostProcessStageSampleMode.LINEAR,
      uniforms: {
        u_intensity: opts.intensity ?? 1.0,
        u_hdrScale: opts.hdrScale ?? 1.0,
        u_gradeLutTex: toUniformTextureSource(pixels, 1024, 32),
      },
    });
  };

  PostProcessStageLibrary.createAiryRainbowStage = function (options) {
    const opts = options ?? {};
    const pixels = buildAiryRainbowUint8();
    const defaultSun = new Cartesian3(0.577, 0.577, 0.577);
    const sunUniform =
      opts.sunDirectionWC ??
      (() => opts.scene?.context?.uniformState?.sunDirectionWC ?? defaultSun);
    return new PostProcessStage({
      name: "czm_airy_rainbow",
      fragmentShader: AiryRainbow,
      sampleMode: PostProcessStageSampleMode.LINEAR,
      uniforms: {
        u_sunDirectionWC: sunUniform,
        u_intensity: opts.intensity ?? 0.65,
        u_dropletRadiusMm: opts.dropletRadiusMm ?? 0.65,
        u_airyLutTex: toUniformTextureSource(pixels, 256, 4),
      },
    });
  };

  PostProcessStageLibrary.createLensRainStage = function (options) {
    const opts = options ?? {};
    const t0 = Date.now();
    return new PostProcessStage({
      name: "czm_lens_rain",
      fragmentShader: LensRain,
      uniforms: {
        u_timeSeconds: () => (Date.now() - t0) * 0.001,
        u_intensity: opts.intensity ?? 0.85,
        u_aspectRatio: opts.aspectRatio ?? 16 / 9,
        u_defocus: opts.defocus ?? 1.0,
        u_dropletDensity: opts.dropletDensity ?? 12.0,
      },
    });
  };

  PostProcessStageLibrary.createBlackMarbleSkyGlowStage = function (options) {
    const opts = options ?? {};
    return new PostProcessStage({
      name: "czm_black_marble_skyglow",
      fragmentShader: BlackMarbleSkyGlow,
      uniforms: {
        u_nightFactor: opts.nightFactor ?? 1.0,
        u_intensity: opts.intensity ?? 1.0,
        u_cameraAltitudeMeters: opts.cameraAltitudeMeters ?? 1000.0,
        u_contributor0: opts.contributor0 ?? new Cartesian4(0, 0, 0, 0),
        u_contributor1: opts.contributor1 ?? new Cartesian4(0, 0, 0, 0),
      },
    });
  };

  PostProcessStageLibrary.createSurfaceTrackStage = function (options) {
    const opts = options ?? {};
    return new PostProcessStage({
      name: "czm_surface_track",
      fragmentShader: SurfaceTrack,
      uniforms: {
        u_eastWC: opts.eastWC ?? new Cartesian3(0, 1, 0),
        u_northWC: opts.northWC ?? new Cartesian3(0, 0, 1),
        u_upWC: opts.upWC ?? new Cartesian3(1, 0, 0),
        u_sunDirectionWC:
          opts.sunDirectionWC ?? new Cartesian3(0.577, 0.577, 0.577),
        u_strength: opts.strength ?? 1.0,
        u_stamp0: opts.stamp0 ?? new Cartesian4(0, 0, 0, 0),
        u_stamp1: opts.stamp1 ?? new Cartesian4(0, 0, 0, 0),
      },
    });
  };
}

export default Object.freeze({ attachRealismPostProcessStages });
