/// <reference types="@webgpu/types" />
/**
 * WebGPU AerialPerspectiveEffect
 *
 * A fullscreen post-process pass that applies one depth-correct atmosphere
 * over the whole composited scene — terrain, 3D tiles, glTF models, geometry —
 * unifying the per-tile ground-atmosphere drape into a single consistent look.
 *
 * Per pixel, with the math in AerialPerspective.wgsl:
 *   - Extinction: scene colour times transmittance from camera to fragment,
 *     sampled from the Bruneton transmittance LUT, which is sun-independent.
 *     Distant terrain dims and reddens.
 *   - Inscatter: plus the analytic single-scatter sky radiance along the
 *     camera-to-fragment ray, Rayleigh and Mie with the Henyey-Greenstein
 *     phase against the sun. Computed in-shader rather than from the
 *     single-inscatter LUT, whose Y-up baked-sun parameterization cannot
 *     represent the view-sun azimuth; see
 *     `WebGPUSkyAtmosphereRenderer ENABLE_SKY_INSCATTER_LUT = false`.
 *
 * This pass is the single owner of distance haze while it is active. The
 * in-globe GlobeTerrain.wgsl ground-atmosphere and fog drape double-applies if
 * both run, so the scene gates the in-globe path off whenever
 * `scene.aerialPerspective` is set. The sky and atmosphere shell are left
 * untouched, because the shader skips pixels at the far plane, so the limb and
 * sky colour still come from WebGPUSkyAtmosphereRenderer. The flag is opt-in
 * and defaults to off, which keeps the per-tile drape and full backwards
 * compatibility.
 *
 * The per-frame camera, sun and atmosphere uniforms and the transmittance LUT
 * view are pushed by the configure pass, `WebGPUPostProcessStageCollection`,
 * through `setFrameData`, mirroring GodRay's `setSunScreenUV` and
 * `setFrustum`.
 *
 * References:
 *   - Eric Bruneton & Fabrice Neyret, "Precomputed Atmospheric Scattering"
 *     (EGSR 2008) — the transmittance LUT this samples.
 *   - Shota Matsuda, Takram — `three-geospatial` (MIT),
 *     https://github.com/takram-design-engineering/three-geospatial — the
 *     `AerialPerspectiveEffect` structure this follows: one fullscreen pass
 *     over the composited frame carrying both extinction and inscatter, in
 *     place of a per-tile drape. Technique only; no source was copied.
 *
 * @module WebGPUAerialPerspectiveEffect
 */

import AerialPerspectiveWGSL from "../../Shaders/WebGPU/PostProcess/AerialPerspective.js";
import AerialPerspectiveFroxelWGSL from "../../Shaders/WebGPU/Compute/AerialPerspectiveFroxel.js";
import {
  makeBindGroupLayout,
  sampler as samplerEntry,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  createFullscreenPipelineAsync,
  createTexture,
  createUniformBuffer,
  executePass,
} from "./WebGPUPostProcessEffects.js";
import type { PostProcessEffect } from "./WebGPUPostProcessEffects.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import type { ShaderDefineLoMask } from "./WebGPUShaderDefines.js";

/**
 * Per-frame data the effect needs from the scene, packed into the WGSL
 * `AerialUniforms` block. All matrices are column-major (Cesium convention).
 */
export interface AerialPerspectiveFrameData {
  /** Camera world position (ECEF, relative to ellipsoid centre). */
  cameraPositionWC: [number, number, number];
  /** Ellipsoid inner radius (metres) — max ellipsoid radius. */
  innerRadius: number;
  /** Sun direction in world coordinates (normalized). */
  sunDirectionWC: [number, number, number];
  /** Atmosphere light intensity (matches SkyAtmosphere.atmosphereLightIntensity). */
  lightIntensity: number;
  /** Rayleigh scattering coefficient (per-metre RGB). */
  rayleighCoefficient: [number, number, number];
  /** Rayleigh scale height (metres). */
  rayleighScaleHeight: number;
  /** Mie scattering coefficient (per-metre RGB). */
  mieCoefficient: [number, number, number];
  /** Mie scale height (metres). */
  mieScaleHeight: number;
  /** Mie Henyey-Greenstein anisotropy g. */
  mieAnisotropy: number;
  /** Camera frustum near (metres). */
  near: number;
  /** Camera frustum far (metres). */
  far: number;
  /** Atmosphere shell thickness (metres). */
  atmosphereThickness: number;
  /** Inverse projection (column-major mat4, 16 floats) — recovers eye-space ray. */
  inverseProjection: ArrayLike<number>;
  /**
   * Inverse view (column-major mat4, 16 floats). Only the upper-left 3×3
   * rotation is used (eye→world); the translation column is ignored.
   */
  inverseView: ArrayLike<number>;
  /**
   * Sun-view beer shadow map matrix (column-major mat4), emitted relative to
   * this effect's camera by
   * `WebGPUCloudShadowFrame.writeCloudShadowViewProjectionRelativeToEye`. The
   * fragment shader multiplies the fragment's camera-relative offset, so no
   * planet-scale `f32` matrix product is formed. Undefined leaves it an
   * identity and disables the inscatter shadow.
   */
  cloudShadowVP?: ArrayLike<number>;
  /** True when globe.cloudCastShadows is on AND a real shadow map was rendered. */
  cloudShadowActive?: boolean;
  /** Cloud absorptionCoeff so the inscatter shadow exp() matches the cloud render. */
  cloudShadowAbsorption?: number;
  /** Eclipse-aware cast-shadow strength, from the one `_cloudCache` seam. */
  cloudShadowStrength?: number;
  /**
   * Ozone Chappuis-band absorption coefficient, per-metre RGB. Added to the
   * analytic march's extinction so the distance-haze extinction matches the
   * visible sky's ozone deepening. Undefined disables it, leaving an identity
   * extinction.
   */
  ozoneCoefficient?: [number, number, number];
  /** True when skyAtmosphere.ozone is on (gates the ozone extinction term). */
  ozoneEnabled?: boolean;
  /**
   * Item 2.3 (AERIAL-FROXEL, Batch Q23) — when true, bake the 32³ aerial-
   * perspective froxel volume this frame and have the fragment shader do one
   * trilinear fetch instead of the 10-step analytic march. Undefined/false →
   * the analytic march (byte-identical default). Set per-frame from
   * `scene.aerialPerspectiveFroxel`.
   */
  froxelEnabled?: boolean;
  /** Geodetic height when the visible sky uses the solar observer table. */
  observerAltitude?: number;
  /**
   * Item 2.3 — the distance (metres) the last froxel slice covers (squared
   * slice distribution). Undefined → the effect's configured default.
   */
  froxelMaxDistance?: number;
  /**
   * Scene depth encoding mode: `0` Forward-Z hyperbolic, `1` logarithmic
   * (legacy default when omitted), `2` Reverse-Z 32-bit float.
   */
  depthMode?: number;
  /** Ray-march step jitter strength (0 = disabled). */
  rayMarchJitterStrength?: number;
  /** 3D aerosol/dust density noise strength (0 = disabled). */
  aerosolNoiseStrength?: number;
  /** Rayleigh King depolarization factor (0 = standard). */
  rayleighDepolarization?: number;
  /** Enable improved Draine Mie phase in the froxel path. */
  improvedMiePhase?: boolean;
  /** Emit linear HDR inscatter without private tonemapping in froxel bake. */
  linearHdrOutput?: boolean;
}

export interface AerialPerspectiveConfig {
  /** Master haze intensity (0 = off, 1 = full physical). Default 1. */
  intensity?: number;
  /** Inscatter brightness scale. Default 1. */
  inscatterScale?: number;
  /**
   * Sky-depth cutoff fraction: raw depths >= this are treated as sky and
   * skipped (no ground haze on the sky/limb). Default 0.999999 — the
   * log-depth sky sits at the very top of the [0,1] range.
   */
  skyCutoff?: number;
  /**
   * When true, the in-scatter term is sourced from the sun-relative sky-view
   * and multiple-scattering LUTs — the same tables the visible SkyAtmosphere
   * samples — instead of the analytic single-scatter march, so the distance
   * haze matches the visible sky. False, the default, keeps the analytic
   * march. Set per frame by the configure pass from
   * `contextOptions.webgpu.envMapMultiScatter`.
   */
  useMultiScatterLut?: boolean;
  /**
   * Item 2.3 (AERIAL-FROXEL, Batch Q23). When true, the aerial perspective is
   * evaluated from a pre-baked 32³ froxel volume (one trilinear fetch/pixel)
   * instead of the per-pixel analytic march. Default false → analytic march
   * (byte-identical parity). Set per-frame by the configure pass from
   * `scene.aerialPerspectiveFroxel`.
   */
  froxel?: boolean;
  /**
   * Item 2.3 — the distance (metres) the last froxel slice covers. Default
   * 1_600_000 m. Larger values spread the 32 slices over a longer range (more
   * distant haze detail, coarser near field); smaller values pack detail near
   * the camera. Only used when `froxel` is on.
   */
  froxelMaxDistance?: number;
  /** Ray-march step jitter strength (0 = disabled). */
  rayMarchJitterStrength?: number;
  /** 3D aerosol/dust density noise strength (0 = disabled). */
  aerosolNoiseStrength?: number;
  /** Rayleigh King depolarization factor (0 = standard). */
  rayleighDepolarization?: number;
  /** Enable improved Draine Mie phase in the froxel path. */
  improvedMiePhase?: boolean;
  /** Emit linear HDR inscatter without private tonemapping in froxel bake. */
  linearHdrOutput?: boolean;
}

// Float layout of the WGSL `AerialUniforms` struct: seven vec4 and two mat4,
// 84 floats, 336 bytes.
//   24  six vec4 — the core camera, sun and atmosphere terms
//   32  two mat4 — inverse view-projection and cloudShadowVP
//    4  cloudShadowControl (enabled, absorption, strength, reserved)
//    4  ozoneCoefficient   (per-metre RGB, enabled)
//    4  froxelParams
// The last three vec4 each default to a disabled value — an identity matrix
// with a zero control word, an all-zero ozone coefficient, an all-zero froxel
// word — so a build with the corresponding feature off produces the same
// inscatter and extinction as one that never carried the slot.
const UNIFORM_FLOATS = 84;

// Froxel volume dimensions (32³ per Hillaire 2020). Small — 32³ rgba16float =
// 256 KB. Workgroup 4×4×4 → dispatch 8×8×8.
const FROXEL_DIM = 32;
// Compact FroxelUniforms float count (see AerialPerspectiveFroxel.wgsl):
// 6 vec4 + 2 mat4 + 2 vec4 + cloudShadowVP (mat4) + cloudShadowControl (vec4) = 84 floats = 336 bytes.
const FROXEL_UNIFORM_FLOATS = 84;
// Default froxel max slice distance (metres) tuned for horizon terrain detail.
const FROXEL_DEFAULT_MAX_DISTANCE = 256_000;

export class AerialPerspectiveEffect implements PostProcessEffect {
  readonly name = "AerialPerspective";
  enabled = true;

  private _device: GPUDevice | null = null;
  private _width = 0;
  private _height = 0;
  private _format: GPUTextureFormat = "bgra8unorm";

  private _outputTex: GPUTexture | null = null;
  private _outputView: GPUTextureView | null = null;

  private _pipeline: GPURenderPipeline | null = null;
  private _pipelineEpoch = 0;
  private _layout: GPUBindGroupLayout | null = null;
  private _uniforms: GPUBuffer | null = null;
  private _uniformData = new Float32Array(UNIFORM_FLOATS);

  // The transmittance LUT view (group 0, binding 2). Pushed per-frame by the
  // configure pass. Null until the atmosphere LUTs are first allocated — the
  // effect binds a placeholder so the layout is stable, and `execute` no-ops
  // the haze (passthrough) until a real LUT arrives.
  private _transmittanceView: GPUTextureView | null = null;
  // Sun-relative sky-view and multiple-scattering LUT views, at group 0
  // bindings 5 and 6. Pushed per frame, and null until they are baked, at
  // which point the white placeholder is bound instead so the layout stays
  // stable; with the flag off they are never sampled.
  private _skyViewView: GPUTextureView | null = null;
  private _multipleScatterView: GPUTextureView | null = null;
  private _placeholderTex: GPUTexture | null = null;
  private _placeholderView: GPUTextureView | null = null;
  // Sun-view beer shadow map view at binding 7, pushed per frame from the
  // cloud cache. Null binds the white placeholder, which is never sampled
  // while `cloudShadowControl.x` is 0.
  private _cloudShadowView: GPUTextureView | null = null;

  // Cached bind group; invalidated when the source view, depth view, or LUT
  // view changes (per-frame ping/pong rotates the source).
  private _cachedBindGroup: GPUBindGroup | null = null;
  private _cachedSourceView: GPUTextureView | null = null;
  private _cachedDepthView: GPUTextureView | null = null;
  private _cachedLutView: GPUTextureView | null = null;
  private _cachedSkyViewView: GPUTextureView | null = null;
  private _cachedMsView: GPUTextureView | null = null;
  private _cachedCloudShadowView: GPUTextureView | null = null;

  // Item 2.3 (AERIAL-FROXEL, Batch Q23) — the 32³ froxel volume + its bake
  // compute pipeline. Lazily allocated on first froxel-enabled frame so the
  // default-off path allocates nothing beyond the tiny 1×1×1 placeholder
  // (bound to fragment binding 8 so the layout never forks).
  private _froxelTex: GPUTexture | null = null;
  private _froxelView: GPUTextureView | null = null;
  private _froxelPipeline: GPUComputePipeline | null = null;
  private _froxelBakeLayout: GPUBindGroupLayout | null = null;
  private _froxelBakeBindGroup: GPUBindGroup | null = null;
  private _froxelUniforms: GPUBuffer | null = null;
  private _froxelUniformData = new Float32Array(FROXEL_UNIFORM_FLOATS);
  // 1×1×1 placeholder bound to fragment binding 8 when the froxel path is off
  // (never sampled — the `froxelParams.x` gate is closed → byte-identical).
  private _froxelPlaceholderTex: GPUTexture | null = null;
  private _froxelPlaceholderView: GPUTextureView | null = null;
  private _froxelCloudSampler: GPUSampler | null = null;
  private _cachedFroxelCloudShadowView: GPUTextureView | null = null;
  private _cachedFroxelTransWarpedView: GPUTextureView | null = null;
  private _cachedFroxelMsPsiView: GPUTextureView | null = null;
  private _cachedFroxelView: GPUTextureView | null = null;
  private _transmittanceWarpedView: GPUTextureView | null = null;
  private _multiScatterPsiView: GPUTextureView | null = null;
  private _hillaireLutsReady = false;
  private _canonicalDepthView: GPUTextureView | null = null;
  private _canonicalDepthReverseZProj = false;
  private _skipPostProcessOnce = false;

  private _config: Required<AerialPerspectiveConfig>;

  constructor(config: AerialPerspectiveConfig = {}) {
    this._config = {
      intensity: config.intensity ?? 1.0,
      inscatterScale: config.inscatterScale ?? 1.0,
      skyCutoff: config.skyCutoff ?? 0.999999,
      useMultiScatterLut: config.useMultiScatterLut ?? false,
      froxel: config.froxel ?? false,
      froxelMaxDistance:
        config.froxelMaxDistance ?? FROXEL_DEFAULT_MAX_DISTANCE,
      rayMarchJitterStrength: config.rayMarchJitterStrength ?? 0.0,
      aerosolNoiseStrength: config.aerosolNoiseStrength ?? 0.0,
      rayleighDepolarization: config.rayleighDepolarization ?? 0.0,
      improvedMiePhase: config.improvedMiePhase ?? false,
      linearHdrOutput: config.linearHdrOutput ?? false,
    };
  }

  /** Update the master haze intensity at runtime (cheap — next frame's pack). */
  setIntensity(intensity: number): void {
    this._config.intensity = intensity;
  }

  /** Update inscatter brightness scale at runtime. */
  setInscatterScale(scale: number): void {
    this._config.inscatterScale = scale;
  }

  /**
   * Push the transmittance LUT view the effect samples for extinction. The
   * view comes from `WebGPUAtmosphereLUT` (perf manager). Stable for the
   * device lifetime, so the bind-group cache invalidates at most once.
   */
  setTransmittanceView(view: GPUTextureView | null): void {
    this._transmittanceView = view;
  }

  /**
   * Push the sun-relative sky-view and multiple-scattering LUT views the
   * effect samples for in-scatter when `useMultiScatterLut` is on. Both come
   * from `WebGPUAtmosphereLUT` and are stable for the device lifetime, so the
   * bind-group cache invalidates at most once. Null until the LUTs are baked,
   * at which point the white placeholder is bound.
   */
  setSkyViewView(view: GPUTextureView | null): void {
    this._skyViewView = view;
  }

  setMultipleScatterView(view: GPUTextureView | null): void {
    this._multipleScatterView = view;
  }

  /**
   * Push the sun-view beer shadow map view the effect samples to attenuate the
   * inscatter under the clouds, from `context._cloudCache.shadowView`. Null
   * binds the white placeholder, which is never sampled while the gate is off.
   */
  setCloudShadowView(view: GPUTextureView | null): void {
    this._cloudShadowView = view;
  }

  setHillaireLutViews(
    transmittanceWarped: GPUTextureView | null,
    multiScatterPsi: GPUTextureView | null,
    ready: boolean,
  ): void {
    this._transmittanceWarpedView = transmittanceWarped;
    this._multiScatterPsiView = multiScatterPsi;
    this._hillaireLutsReady =
      ready && transmittanceWarped !== null && multiScatterPsi !== null;
  }

  setCanonicalDepthView(
    view: GPUTextureView | null,
    reverseZProjection = false,
  ): void {
    this._canonicalDepthView = view;
    this._canonicalDepthReverseZProj = reverseZProjection;
  }

  setSkipPostProcessOnce(skip: boolean): void {
    this._skipPostProcessOnce = skip;
  }

  /**
   * Item 2.2. Enable/disable the sky-view-LUT in-scatter source at runtime
   * (cheap — next frame's pack flips `params1.z`). Default false (analytic
   * march, byte-identical parity).
   */
  setUseMultiScatterLut(enabled: boolean): void {
    this._config.useMultiScatterLut = enabled;
  }

  /**
   * Item 2.3 (AERIAL-FROXEL). Enable/disable the froxel-volume fast path at
   * runtime (cheap — next frame's pack flips `froxelParams.x`; the 32³ volume +
   * bake pipeline are lazily allocated on the first enabled frame). Default
   * false (analytic march, byte-identical parity).
   */
  setFroxelEnabled(enabled: boolean): void {
    this._config.froxel = enabled;
  }

  /** Item 2.3. Set the froxel max slice distance (metres) at runtime. */
  setFroxelMaxDistance(distance: number): void {
    this._config.froxelMaxDistance = distance;
  }

  /**
   * Pack the per-frame camera / sun / atmosphere uniforms. Call each frame
   * before `execute`. Mirrors GodRay's per-frame setter — one GPU buffer
   * write.
   */
  setFrameData(d: AerialPerspectiveFrameData): void {
    if (!this._device || !this._uniforms) {
      return;
    }
    const f = this._uniformData;
    let o = 0;
    // cameraPositionWC.xyz + innerRadius
    f[o++] = d.cameraPositionWC[0];
    f[o++] = d.cameraPositionWC[1];
    f[o++] = d.cameraPositionWC[2];
    f[o++] = d.innerRadius;
    // sunDirectionWC.xyz + lightIntensity
    f[o++] = d.sunDirectionWC[0];
    f[o++] = d.sunDirectionWC[1];
    f[o++] = d.sunDirectionWC[2];
    f[o++] = d.lightIntensity;
    // rayleighCoefficient.xyz + rayleighScaleHeight
    f[o++] = d.rayleighCoefficient[0];
    f[o++] = d.rayleighCoefficient[1];
    f[o++] = d.rayleighCoefficient[2];
    f[o++] = d.rayleighScaleHeight;
    // mieCoefficient.xyz + mieScaleHeight
    f[o++] = d.mieCoefficient[0];
    f[o++] = d.mieCoefficient[1];
    f[o++] = d.mieCoefficient[2];
    f[o++] = d.mieScaleHeight;
    // params0: mieAnisotropy, near, far, atmosphereThickness
    f[o++] = d.mieAnisotropy;
    f[o++] = d.near;
    f[o++] = d.far;
    f[o++] = d.atmosphereThickness;
    // params1: intensity, inscatterScale, useMultiScatterLut flag, skyCutoff.
    // `params1.z` is the LUT-inscatter gate: 0, the default, takes the analytic
    // march; 1 takes the sky-view plus multiple-scattering LUT in-scatter.
    f[o++] = this._config.intensity;
    f[o++] = this._config.inscatterScale;
    f[o++] = this._config.useMultiScatterLut ? 1.0 : 0.0;
    f[o++] = this._config.skyCutoff;
    // inverseProjection mat4 (column-major, 16 floats)
    const ip = d.inverseProjection;
    for (let i = 0; i < 16; i++) {
      f[o++] = ip[i];
    }
    // inverseView mat4 (column-major, 16 floats — only the 3×3 rotation used)
    const iv = d.inverseView;
    for (let i = 0; i < 16; i++) {
      f[o++] = iv[i];
    }
    // cloudShadowVP (mat4, 16 floats) and cloudShadowControl (vec4). An
    // identity matrix and a disabled control word when no real map exists.
    const csVP = d.cloudShadowVP;
    const csActive =
      d.cloudShadowActive === true && !!csVP && csVP.length >= 16;
    const aerosolNoiseStrength =
      d.aerosolNoiseStrength ?? this._config.aerosolNoiseStrength;
    const rayMarchJitterStrength =
      d.rayMarchJitterStrength ?? this._config.rayMarchJitterStrength;
    const rayleighDepolarization =
      d.rayleighDepolarization ?? this._config.rayleighDepolarization;
    const improvedMiePhase =
      d.improvedMiePhase ?? this._config.improvedMiePhase;
    if (csActive && csVP) {
      for (let i = 0; i < 16; i++) {
        f[o++] = csVP[i];
      }
      f[o++] = 1.0; // x = enabled
      f[o++] = d.cloudShadowAbsorption ?? 0.04; // y = absorption
      f[o++] = d.cloudShadowStrength ?? 1.0; // z = strength
      f[o++] = aerosolNoiseStrength; // w = 3D aerosol noise strength
    } else {
      f.fill(0, o, o + 19);
      f[o] = 1;
      f[o + 5] = 1;
      f[o + 10] = 1;
      f[o + 15] = 1;
      o += 19;
      f[o++] = aerosolNoiseStrength;
    }
    // ozoneCoefficient (vec4): xyz is the per-metre RGB, w the enable flag.
    // The default (0,0,0,0) is an identity extinction.
    const ozone = d.ozoneCoefficient;
    const ozoneOn = d.ozoneEnabled === true && !!ozone;
    if (ozoneOn && ozone) {
      f[o++] = ozone[0];
      f[o++] = ozone[1];
      f[o++] = ozone[2];
      f[o++] = 1.0;
    } else {
      f[o++] = 0;
      f[o++] = 0;
      f[o++] = 0;
      f[o++] = 0;
    }
    // Item 2.3 (AERIAL-FROXEL, Batch Q23) — froxelParams (vec4): x = enabled,
    // y = max slice distance, z/w = reserved. Default (0,…) → analytic march →
    // byte-identical.
    const useObserverSky =
      this._hillaireLutsReady &&
      this._skyViewView !== null &&
      d.observerAltitude !== undefined;
    const height = useObserverSky ? d.observerAltitude! : 0;
    // The final stored slice is centred half a texel before the end. Cover
    // the observer's tangent distance at that centre on the quadratic grid.
    const horizon = Math.sqrt(height * (2 * d.innerRadius + height));
    const lastSlice = 1 - 0.5 / FROXEL_DIM;
    const froxelMaxDistance = Math.max(
      d.froxelMaxDistance ?? this._config.froxelMaxDistance,
      horizon / (lastSlice * lastSlice),
    );
    const depthMode = d.depthMode ?? 1.0;
    const isLinearHdrFrame =
      (d.linearHdrOutput ?? this._config.linearHdrOutput) === true;
    // 0 disabled, 1 legacy, 2/3 Hillaire SDR/HDR, 4/5 with observer endpoint.
    let froxelMode = this._config.froxel ? 1 : 0;
    if (this._config.froxel && this._hillaireLutsReady) {
      froxelMode = (useObserverSky ? 4 : 2) + Number(isLinearHdrFrame);
    }
    f[o++] = froxelMode;
    f[o++] = froxelMaxDistance;
    f[o++] = depthMode;
    f[o++] = rayMarchJitterStrength;
    this._device.queue.writeBuffer(
      this._uniforms,
      0,
      f as Float32Array<ArrayBuffer>,
    );

    // Item 2.3 — pack the compact FroxelUniforms buffer used by the bake
    // compute pass. Only written/consumed when the froxel path is on, but
    // packing it unconditionally is cheap and keeps the bake self-contained.
    if (this._froxelUniforms) {
      const g = this._froxelUniformData;
      let p = 0;
      g[p++] = d.cameraPositionWC[0];
      g[p++] = d.cameraPositionWC[1];
      g[p++] = d.cameraPositionWC[2];
      g[p++] = d.innerRadius;
      g[p++] = d.sunDirectionWC[0];
      g[p++] = d.sunDirectionWC[1];
      g[p++] = d.sunDirectionWC[2];
      g[p++] = d.lightIntensity;
      g[p++] = d.rayleighCoefficient[0];
      g[p++] = d.rayleighCoefficient[1];
      g[p++] = d.rayleighCoefficient[2];
      g[p++] = d.rayleighScaleHeight;
      g[p++] = d.mieCoefficient[0];
      g[p++] = d.mieCoefficient[1];
      g[p++] = d.mieCoefficient[2];
      g[p++] = d.mieScaleHeight;
      g[p++] = d.mieAnisotropy;
      g[p++] = d.near;
      g[p++] = d.far;
      g[p++] = d.atmosphereThickness;
      g[p++] = this._config.intensity;
      g[p++] = this._config.inscatterScale;
      g[p++] = froxelMaxDistance;
      g[p++] = depthMode;
      const ipF = d.inverseProjection;
      for (let i = 0; i < 16; i++) {
        g[p++] = ipF[i];
      }
      const ivF = d.inverseView;
      for (let i = 0; i < 16; i++) {
        g[p++] = ivF[i];
      }
      if (ozoneOn && ozone) {
        g[p++] = ozone[0];
        g[p++] = ozone[1];
        g[p++] = ozone[2];
        g[p++] = 1.0;
      } else {
        g[p++] = 0;
        g[p++] = 0;
        g[p++] = 0;
        g[p++] = 0;
      }
      g[p++] = aerosolNoiseStrength;
      g[p++] = rayleighDepolarization;
      g[p++] = improvedMiePhase ? 1.0 : 0.0;
      g[p++] = this._hillaireLutsReady ? 1.0 : 0.0;
      if (csActive && csVP) {
        for (let i = 0; i < 16; i++) {
          g[p++] = csVP[i];
        }
        g[p++] = 1.0;
        g[p++] = d.cloudShadowAbsorption ?? 0.04;
        g[p++] = d.cloudShadowStrength ?? 1.0;
      } else {
        g.fill(0, p, p + 19);
        g[p] = 1;
        g[p + 5] = 1;
        g[p + 10] = 1;
        g[p + 15] = 1;
        p += 19;
      }
      const linearHdrOutput = d.linearHdrOutput ?? this._config.linearHdrOutput;
      g[p++] = linearHdrOutput ? 1.0 : 0.0;
      this._device.queue.writeBuffer(
        this._froxelUniforms,
        0,
        g as Float32Array<ArrayBuffer>,
      );
    }
  }

  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): void {
    this._device = device;
    this._width = width;
    this._height = height;
    this._format = format;

    if (!this.useSharedOutputTarget) {
      this._outputTex = createTexture(
        device,
        "AerialPerspective-Output",
        width,
        height,
        format,
      );
      this._outputView = this._outputTex.createView();
    }

    // 1×1 placeholder transmittance LUT — bound until the real LUT view is
    // pushed. White (1,1,1) so the extinction ratio is 1 (passthrough),
    // never darkening the scene before the atmosphere is ready.
    if (!this._placeholderTex) {
      this._placeholderTex = device.createTexture({
        label: "AerialPerspective-LUT-Placeholder",
        size: { width: 1, height: 1 },
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      // rgba16float white = 0x3C00 per channel (1.0 in half-float).
      const white = new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]);
      device.queue.writeTexture(
        { texture: this._placeholderTex },
        white,
        { bytesPerRow: 8 },
        { width: 1, height: 1 },
      );
      this._placeholderView = this._placeholderTex.createView();
    }

    // Item 2.3 (AERIAL-FROXEL, Batch Q23) — size-independent froxel resources.
    // Guarded so a resize (which re-enters initialize) does not recreate them
    // or drop the lazily-allocated 32³ volume.
    if (!this._froxelPlaceholderTex) {
      // 1×1×1 zero placeholder bound to fragment binding 8 when the froxel path
      // is off (never sampled — the gate is closed).
      this._froxelPlaceholderTex = device.createTexture({
        label: "AerialPerspective-Froxel-Placeholder",
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        dimension: "3d",
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this._froxelPlaceholderView = this._froxelPlaceholderTex.createView({
        dimension: "3d",
      });
    }
    if (!this._froxelUniforms) {
      this._froxelUniforms = createUniformBuffer(
        device,
        "AerialPerspective-Froxel-Uniforms",
        this._froxelUniformData,
      );
    }
    if (!this._froxelBakeLayout) {
      this._froxelBakeLayout = makeBindGroupLayout(
        device,
        "AerialPerspective-Froxel-Bake-BGL",
        [
          uniformBuffer(0, Stage.COMPUTE),
          storageTexture(1, Stage.COMPUTE, "rgba16float", {
            viewDimension: "3d",
          }),
          texture(2, Stage.COMPUTE),
          samplerEntry(3, Stage.COMPUTE),
          texture(4, Stage.COMPUTE),
          texture(5, Stage.COMPUTE),
        ],
      );
    }
    if (!this._froxelCloudSampler) {
      this._froxelCloudSampler = device.createSampler({
        label: "AerialPerspective-Froxel-CloudShadowSampler",
        magFilter: "linear",
        minFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
      });
    }
    if (!this._froxelPipeline) {
      const froxelModule = device.createShaderModule({
        label: "AerialPerspective-Froxel-Shader",
        code: preprocess(AerialPerspectiveFroxelWGSL, 0 as ShaderDefineLoMask),
      });
      this._froxelPipeline = device.createComputePipeline({
        label: "AerialPerspective-Froxel-Pipeline",
        layout: device.createPipelineLayout({
          label: "AerialPerspective-Froxel-PipelineLayout",
          bindGroupLayouts: [this._froxelBakeLayout],
        }),
        compute: {
          module: froxelModule,
          entryPoint: "computeAerialFroxel",
        },
      });
    }

    this._layout = makeBindGroupLayout(device, "AerialPerspective-BGL", [
      texture(0, Stage.FRAGMENT), // scene color
      texture(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }), // scene depth
      texture(2, Stage.FRAGMENT), // transmittance LUT
      samplerEntry(3, Stage.FRAGMENT),
      uniformBuffer(4, Stage.FRAGMENT),
      // Sun-relative sky-view and multiple-scattering LUTs. Bound
      // unconditionally, as placeholders until baked, so the layout is
      // constant; only sampled when `params1.z` is on.
      texture(5, Stage.FRAGMENT), // sky-view LUT
      texture(6, Stage.FRAGMENT), // multiple-scattering LUT
      // Sun-view beer shadow map at binding 7. Bound unconditionally, with a
      // white placeholder when off, so the layout never forks; sampled only
      // inside the `cloudShadowControl.x` gate.
      texture(7, Stage.FRAGMENT),
      // Item 2.3 (AERIAL-FROXEL, Batch Q23) — 32³ froxel volume (binding 8).
      // Bound unconditionally (1×1×1 placeholder when off) so the layout never
      // forks; sampled only inside the froxelParams.x gate.
      texture(8, Stage.FRAGMENT, { viewDimension: "3d" }),
    ]);

    const epoch = ++this._pipelineEpoch;
    this._pipeline = null;
    createFullscreenPipelineAsync(
      device,
      "AerialPerspective",
      AerialPerspectiveWGSL,
      format,
      this._layout,
      (p) => {
        if (this._pipelineEpoch === epoch) {
          this._pipeline = p;
        }
      },
    );

    this._uniforms = createUniformBuffer(
      device,
      "AerialPerspective-Uniforms",
      this._uniformData,
    );

    // Force bind-group rebuild against the new views.
    this._cachedBindGroup = null;
  }

  /**
   * Item 2.3 (AERIAL-FROXEL). Lazily allocate the 32³ froxel volume + its bake
   * bind group on the first froxel-enabled frame. Returns the sampleable 3D
   * view, or null if the device is gone. Idempotent.
   */
  private _ensureFroxelVolume(
    cloudShadowView: GPUTextureView,
    transWarpedView: GPUTextureView,
    msPsiView: GPUTextureView,
  ): GPUTextureView | null {
    if (!this._device) {
      return null;
    }
    if (!this._froxelView) {
      this._froxelTex = this._device.createTexture({
        label: "AerialPerspective-Froxel-Volume",
        size: {
          width: FROXEL_DIM,
          height: FROXEL_DIM,
          depthOrArrayLayers: FROXEL_DIM,
        },
        dimension: "3d",
        format: "rgba16float",
        usage:
          GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      this._froxelView = this._froxelTex.createView({ dimension: "3d" });
    }
    if (
      this._froxelBakeLayout &&
      this._froxelUniforms &&
      this._froxelCloudSampler &&
      (!this._froxelBakeBindGroup ||
        this._cachedFroxelCloudShadowView !== cloudShadowView ||
        this._cachedFroxelTransWarpedView !== transWarpedView ||
        this._cachedFroxelMsPsiView !== msPsiView)
    ) {
      this._froxelBakeBindGroup = this._device.createBindGroup({
        label: "AerialPerspective-Froxel-Bake-BG",
        layout: this._froxelBakeLayout,
        entries: [
          { binding: 0, resource: { buffer: this._froxelUniforms } },
          { binding: 1, resource: this._froxelView },
          { binding: 2, resource: cloudShadowView },
          { binding: 3, resource: this._froxelCloudSampler },
          { binding: 4, resource: transWarpedView },
          { binding: 5, resource: msPsiView },
        ],
      });
      this._cachedFroxelCloudShadowView = cloudShadowView;
      this._cachedFroxelTransWarpedView = transWarpedView;
      this._cachedFroxelMsPsiView = msPsiView;
    }
    return this._froxelView;
  }

  resize(width: number, height: number): void {
    if (!this._device || (width === this._width && height === this._height)) {
      return;
    }
    this._outputTex?.destroy();
    this._outputTex = null;
    this._outputView = null;
    this._cachedBindGroup = null;
    this._cachedSourceView = null;
    this._cachedDepthView = null;
    this._cachedLutView = null;
    this._cachedSkyViewView = null;
    this._cachedMsView = null;
    this._cachedFroxelView = null;
    this.initialize(this._device, width, height, this._format);
  }

  useSharedOutputTarget = false;

  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    depthView: GPUTextureView | null,
    sampler: GPUSampler,
    outputTargetView?: GPUTextureView | null,
  ): GPUTextureView {
    if (this._skipPostProcessOnce) {
      this._skipPostProcessOnce = false;
      return sourceView;
    }
    const effectiveDepthView = this._canonicalDepthView ?? depthView;
    if (
      !this._device ||
      !effectiveDepthView ||
      !this._pipeline ||
      !this._layout
    ) {
      // No depth → can't recover distance; pass through unmodified.
      return sourceView;
    }
    if (this._canonicalDepthView && this._uniforms) {
      const targetMode = this._canonicalDepthReverseZProj ? 3.0 : 1.0;
      if (this._uniformData[82] !== targetMode) {
        this._uniformData[82] = targetMode;
        this._device.queue.writeBuffer(
          this._uniforms,
          82 * 4,
          this._uniformData.buffer,
          this._uniformData.byteOffset + 82 * 4,
          4,
        );
      }
    }

    const lutView = this._transmittanceView ?? this._placeholderView;
    if (!lutView) {
      return sourceView;
    }
    const skyViewView = this._skyViewView ?? this._placeholderView!;
    const msView = this._multipleScatterView ?? this._placeholderView!;
    const cloudShadowView = this._cloudShadowView ?? this._placeholderView!;
    const transWarpedView =
      this._transmittanceWarpedView ?? this._placeholderView!;
    const msPsiView = this._multiScatterPsiView ?? this._placeholderView!;

    let froxelView = this._froxelPlaceholderView!;
    if (this._config.froxel && this._froxelPipeline && this._froxelBakeLayout) {
      const volView = this._ensureFroxelVolume(
        cloudShadowView,
        transWarpedView,
        msPsiView,
      );
      if (volView && this._froxelBakeBindGroup) {
        const bakePass = encoder.beginComputePass({
          label: "AerialPerspective-Froxel-Bake",
        });
        bakePass.setPipeline(this._froxelPipeline);
        bakePass.setBindGroup(0, this._froxelBakeBindGroup);
        // Incremental front-to-back column march: 8x8 threads x 4x4 groups = 32x32 columns.
        const colGroups = Math.ceil(FROXEL_DIM / 8);
        bakePass.dispatchWorkgroups(colGroups, colGroups, 1);
        bakePass.end();
        froxelView = volView;
      }
    }

    if (
      !this._cachedBindGroup ||
      this._cachedSourceView !== sourceView ||
      this._cachedDepthView !== effectiveDepthView ||
      this._cachedLutView !== lutView ||
      this._cachedSkyViewView !== skyViewView ||
      this._cachedMsView !== msView ||
      this._cachedCloudShadowView !== cloudShadowView ||
      this._cachedFroxelView !== froxelView
    ) {
      this._cachedBindGroup = this._device.createBindGroup({
        label: "AerialPerspective-BG",
        layout: this._layout,
        entries: [
          { binding: 0, resource: sourceView },
          { binding: 1, resource: effectiveDepthView },
          { binding: 2, resource: lutView },
          { binding: 3, resource: sampler },
          { binding: 4, resource: { buffer: this._uniforms! } },
          { binding: 5, resource: skyViewView },
          { binding: 6, resource: msView },
          { binding: 7, resource: cloudShadowView },
          { binding: 8, resource: froxelView },
        ],
      });
      this._cachedSourceView = sourceView;
      this._cachedDepthView = effectiveDepthView;
      this._cachedLutView = lutView;
      this._cachedSkyViewView = skyViewView;
      this._cachedMsView = msView;
      this._cachedCloudShadowView = cloudShadowView;
      this._cachedFroxelView = froxelView;
    }

    const targetView =
      outputTargetView ??
      this._outputView ??
      ((this._outputTex = createTexture(
        this._device,
        "AerialPerspective-Output",
        this._width,
        this._height,
        this._format,
      )),
      (this._outputView = this._outputTex.createView()));

    executePass(
      encoder,
      "AerialPerspective",
      this._pipeline,
      this._cachedBindGroup,
      targetView,
    );

    return targetView;
  }

  destroy(): void {
    this._pipelineEpoch++;
    this._outputTex?.destroy();
    this._uniforms?.destroy();
    this._placeholderTex?.destroy();
    // Item 2.3 (AERIAL-FROXEL) — release the froxel volume + bake resources.
    this._froxelTex?.destroy();
    this._froxelPlaceholderTex?.destroy();
    this._froxelUniforms?.destroy();
    this._outputTex = null;
    this._outputView = null;
    this._uniforms = null;
    this._placeholderTex = null;
    this._placeholderView = null;
    this._transmittanceView = null;
    this._skyViewView = null;
    this._multipleScatterView = null;
    this._froxelTex = null;
    this._froxelView = null;
    this._froxelPlaceholderTex = null;
    this._froxelPlaceholderView = null;
    this._froxelPipeline = null;
    this._froxelBakeLayout = null;
    this._froxelBakeBindGroup = null;
    this._froxelCloudSampler = null;
    this._cachedFroxelCloudShadowView = null;
    this._cachedFroxelTransWarpedView = null;
    this._cachedFroxelMsPsiView = null;
    this._transmittanceWarpedView = null;
    this._multiScatterPsiView = null;
    this._hillaireLutsReady = false;
    this._canonicalDepthView = null;
    this._canonicalDepthReverseZProj = false;
    this._skipPostProcessOnce = false;
    this._froxelUniforms = null;
    this._cachedBindGroup = null;
    this._cachedSourceView = null;
    this._cachedDepthView = null;
    this._cachedLutView = null;
    this._cachedSkyViewView = null;
    this._cachedMsView = null;
    this._cachedFroxelView = null;
    this._device = null;
  }
}
