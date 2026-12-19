/**
 * The per-frame scene-to-effect pushes of the WebGPU post-process bridge:
 * aerial perspective, the sun halo and glow, the god-ray sun position, the
 * ambient-occlusion and depth-of-field frustum, heat shimmer and cold optics.
 *
 * @module WebGPUPostProcessFrameData
 */

import SceneMode from "../../Scene/SceneMode.js";
import DynamicAtmosphereLightingType from "../../Scene/DynamicAtmosphereLightingType.js";
import type { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";
// The sun glow's shape and its one derived screen quantity, shared with the
// WebGL chain so neither backend carries a second set of literals.
import {
  SUN_BRIGHT_PASS_OFFSET_LEGACY,
  SUN_BRIGHT_PASS_THRESHOLD_LEGACY,
  solarBloomCompositeRadiusPx,
} from "../../Scene/SolarDiscModel.js";
// Resolves the renderer-wide log-depth state threaded into depth-reading
// post-process uniform buffers.
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
// The shared cloud-shadow relative-to-eye frame owner.
import {
  type CloudShadowFrame,
  writeCloudShadowViewProjectionRelativeToEye,
} from "./WebGPUCloudShadowFrame.js";

function resolvePostProcessDepthFlag(
  context:
    | {
        readonly _logDepthWriteEnabled?: boolean;
        readonly _reverseZ?: boolean;
      }
    | undefined,
  frameState: { readonly useLogDepth?: boolean } | undefined,
): boolean | number {
  const logActive = isWebGPULogDepthActive(context, frameState);
  if (logActive === true) {
    return true;
  }
  if (context?._reverseZ === true) {
    return 2.0;
  }
  return logActive;
}

function resolvePostProcessDepthModeScalar(
  context:
    | {
        readonly _logDepthWriteEnabled?: boolean;
        readonly _reverseZ?: boolean;
      }
    | undefined,
  frameState: { readonly useLogDepth?: boolean } | undefined,
): number {
  if (isWebGPULogDepthActive(context, frameState) === true) {
    return 1.0;
  }
  if (context?._reverseZ === true) {
    return 2.0;
  }
  return 0.0;
}
const cloudShadowVpScratch = new Float32Array(16);

// Track V-A2 atmosphere constants
// MUST match WebGPUSkyAtmosphereRenderer.js's DEFAULT_* / ATMOSPHERE_*
// constants so the aerial-perspective haze agrees with the sky shell + the
// Bruneton LUT bake (which uses the same coefficients). Kept inline here
// rather than imported because the renderer is plain JS with no exports for
// these; a divergence would desync the haze from the LUT, so this is the one
// spot to update if the renderer's defaults change.
const AP_RAYLEIGH_COEFFICIENT: [number, number, number] = [
  5.5e-6, 13.0e-6, 22.4e-6,
];
const AP_MIE_COEFFICIENT: [number, number, number] = [21e-6, 21e-6, 21e-6];
const AP_RAYLEIGH_SCALE_HEIGHT = 8500.0;
const AP_MIE_SCALE_HEIGHT = 1200.0;
const AP_MIE_ANISOTROPY = 0.758;
const AP_OZONE_COEFFICIENT: [number, number, number] = [
  0.65e-6, 1.881e-6, 0.085e-6,
];
const AP_ATMOSPHERE_THICKNESS = 111e3; // WebGL ATMOSPHERE_THICKNESS.
// WGS84 max radius (metres) — matches Cartesian3.maximumComponent(WGS84.radii)
// used by the LUT bake. The LUT's transmittance UV parameterization keys off
// this same inner radius, so they must agree for the extinction lookup to be
// physically consistent.
const AP_WGS84_MAX_RADIUS = 6378137.0;

/**
 * Track V-A2 — push the per-frame camera / sun / atmosphere uniforms + the
 * transmittance LUT view into the aerial-perspective effect. Reads the
 * camera world position, inverse view-projection, and sun direction from
 * `uniformState`, the LUT view from the perf manager's atmosphere LUT
 * resources, and the atmosphere intensity from the scene's SkyAtmosphere.
 */
export function updateAerialPerspectiveFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const fx = pipeline.aerialPerspectiveEffect;
  if (!fx) return;

  const sceneAny = scene as unknown as {
    context?: {
      uniformState?: {
        cameraPosition?: { x: number; y: number; z: number };
        sunDirectionWC?: { x: number; y: number; z: number };
        inverseProjection?: number[] | Float64Array;
        inverseView?: number[] | Float64Array;
      };
      performanceManager?: {
        _atmosphereLutResources?: {
          transmittanceView?: GPUTextureView;
          // Sun-relative sky-view and multiple-scattering LUT views, shared
          // with the visible SkyAtmosphere.
          skyViewView?: GPUTextureView;
          multipleScatterView?: GPUTextureView;
        } | null;
      };
      // Opt-in flag, false by default, read off the WebGPU context's getter,
      // which is threaded from `contextOptions.webgpu.envMapMultiScatter`.
      envMapMultiScatter?: boolean;
    };
    mode?: number;
    camera?: {
      frustum?: { near?: number; far?: number };
      positionCartographic?: { height: number };
    };
    skyAtmosphere?: {
      show?: boolean;
      dynamicLighting?: number;
      useScatteringLut?: boolean;
      altitudeAwareSkyView?: boolean;
      multipleScattering?: boolean;
      atmosphereLightIntensity?: number;
      atmosphereRayleighCoefficient?: { x: number; y: number; z: number };
      atmosphereMieCoefficient?: { x: number; y: number; z: number };
      atmosphereRayleighScaleHeight?: number;
      atmosphereMieScaleHeight?: number;
      atmosphereMieAnisotropy?: number;
      atmosphereOzoneCoefficient?: { x: number; y: number; z: number };
      ozone?: boolean;
      lutFollowsAtmosphereCoefficients?: boolean;
      lutExtendedScattering?: boolean;
      rayMarchJitterStrength?: number;
      aerosolNoiseStrength?: number;
      rayleighDepolarization?: number;
      improvedMiePhase?: boolean;
      linearHdrOutput?: boolean;
    };
    unifiedLinearHdr?: boolean;
    highDynamicRange?: boolean;
    // Opt-in froxel fast path, nested under the aerial-perspective opt-in.
    aerialPerspectiveFroxel?: boolean;
    // Runtime-mutable numeric haze settings, refreshed while the effect is
    // enabled and the required camera uniforms are available. Structural modes
    // use their dedicated scene-level controls.
    aerialPerspectiveConfig?: {
      intensity?: number;
      inscatterScale?: number;
    };
  };

  const us = sceneAny?.context?.uniformState;
  if (!us || !us.cameraPosition || !us.inverseProjection || !us.inverseView) {
    return;
  }

  // Push the transmittance LUT view (stable for the device lifetime — the
  // effect's bind-group cache invalidates at most once). Null until the
  // SkyAtmosphere renderer first allocates the LUTs; the effect binds a white
  // placeholder until then (extinction ratio 1 → passthrough), so aerial
  // perspective shows inscatter-only haze on the very first frame and the
  // full extinction once the LUT lands.
  const lut =
    sceneAny?.context?.performanceManager?._atmosphereLutResources ?? null;
  fx.setTransmittanceView(lut?.transmittanceView ?? null);

  // Opt-in sky-view-LUT in-scatter source, false by default, which leaves the
  // analytic single-scatter march in place. When on, the sun-relative
  // sky-view and multiple-scattering LUT views are pushed — the same tables
  // the visible SkyAtmosphere samples — so the distance haze matches the
  // visible sky. The views and flag are pushed every frame; the effect binds
  // the white placeholder and keeps `params1.z` off until both are present.
  const envMapMultiScatter = sceneAny?.context?.envMapMultiScatter === true;
  fx.setSkyViewView(lut?.skyViewView ?? null);
  fx.setMultipleScatterView(lut?.multipleScatterView ?? null);
  fx.setUseMultiScatterLut(envMapMultiScatter);
  const extLut = (
    sceneAny?.context?.performanceManager as
      | {
          getAtmosphereExtendedLUTViews?: () => {
            transmittanceWarpedView?: GPUTextureView | null;
            multiScatterPsiView?: GPUTextureView | null;
            hillaireStaticReady?: boolean;
            hillaireSkyViewActive?: boolean;
          } | null;
        }
      | undefined
  )?.getAtmosphereExtendedLUTViews?.();
  fx.setHillaireLutViews(
    extLut?.transmittanceWarpedView ?? null,
    extLut?.multiScatterPsiView ?? null,
    extLut?.hillaireStaticReady === true &&
      extLut?.hillaireSkyViewActive === true,
  );

  // The opt-in froxel path bakes a 32³ volume and replaces the analytic
  // per-pixel march with one trilinear fetch. The default false gate retains
  // the analytic path.
  fx.setFroxelEnabled(sceneAny?.aerialPerspectiveFroxel === true);

  // Refresh the numeric haze settings on each valid enabled-frame update.
  // Missing properties leave the effect's current values unchanged; structural
  // modes are controlled separately.
  const apCfg = sceneAny?.aerialPerspectiveConfig;
  if (apCfg) {
    if (typeof apCfg.intensity === "number") {
      fx.setIntensity(apCfg.intensity);
    }
    if (typeof apCfg.inscatterScale === "number") {
      fx.setInscatterScale(apCfg.inscatterScale);
    }
  }

  const cam = us.cameraPosition;
  const sun = us.sunDirectionWC ?? { x: 0, y: 0, z: 1 };
  const near = sceneAny?.camera?.frustum?.near ?? 1.0;
  const far = sceneAny?.camera?.frustum?.far ?? 1e8;
  const lightIntensity =
    sceneAny?.skyAtmosphere?.atmosphereLightIntensity ?? 50.0;

  // Feed the sun-view beer shadow map and its world-to-sun-clip matrix from
  // the procedural cloud renderer's cache, so the inscatter dims under the
  // clouds. The cloud renderer runs earlier in the same frame's
  // environmental-effects chain, so the map and matrix read here are current.
  // With `globe.cloudCastShadows` off, `shadowActive` is false and the effect
  // binds the placeholder and the disabled control.
  const cloudCache = (
    scene as unknown as {
      context?: {
        _cloudCache?: {
          shadowActive?: boolean;
          shadowView?: GPUTextureView | null;
          shadowAbsorption?: number;
          // Eclipse-aware strength, from the one `_cloudCache` seam.
          shadowStrength?: number;
          shadowFrame?: CloudShadowFrame;
        };
      };
    }
  )?.context?._cloudCache;
  const csActive = cloudCache?.shadowActive === true && !!cloudCache.shadowView;
  fx.setCloudShadowView(csActive ? cloudCache!.shadowView! : null);
  // Emit the sun-view matrix relative to this effect's camera so the fragment
  // shader multiplies a camera-relative offset instead of a full-ECEF
  // position. The frame owner cancels the planet-scale translation in f64.
  const cloudShadowFrame = cloudCache?.shadowFrame;
  let cloudShadowVpRelativeToEye: Float32Array | undefined;
  if (csActive && cloudShadowFrame?.valid === true) {
    writeCloudShadowViewProjectionRelativeToEye(
      cloudShadowVpScratch,
      0,
      cloudShadowFrame,
      cam.x,
      cam.y,
      cam.z,
    );
    cloudShadowVpRelativeToEye = cloudShadowVpScratch;
  }

  const skyAtmo = sceneAny?.skyAtmosphere;
  // The haze marches with the medium the tables are baked from: the constants
  // above unless the sky asks the tables to follow its own coefficients
  // (`lutFollowsAtmosphereCoefficients`, which also brings the sky's ozone);
  // the Draine phase and Rayleigh depolarization only with the extended bake
  // (`lutExtendedScattering`).
  const followSky = skyAtmo?.lutFollowsAtmosphereCoefficients === true;
  const extendedScattering = skyAtmo?.lutExtendedScattering === true;
  // The sky table uses geodetic observer height. At midlatitudes subtracting
  // the equatorial radius from the ECEF magnitude can lose an entire cloud layer.
  const height = sceneAny?.camera?.positionCartographic?.height;
  const localShell =
    sceneAny?.mode === SceneMode.SCENE3D &&
    typeof height === "number" &&
    Number.isFinite(height);
  const observerAltitude =
    localShell &&
    height >= 0 &&
    height < AP_ATMOSPHERE_THICKNESS &&
    skyAtmo?.show === true &&
    skyAtmo.useScatteringLut === true &&
    skyAtmo.altitudeAwareSkyView === true &&
    skyAtmo.multipleScattering === true &&
    skyAtmo.dynamicLighting === DynamicAtmosphereLightingType.SUNLIGHT &&
    us.inverseProjection[11] !== 0
      ? height
      : undefined;
  const rCoef = followSky ? skyAtmo?.atmosphereRayleighCoefficient : undefined;
  const mCoef = followSky ? skyAtmo?.atmosphereMieCoefficient : undefined;
  const ozCoef = followSky ? skyAtmo?.atmosphereOzoneCoefficient : undefined;
  const ozoneEnabled = followSky && skyAtmo?.ozone === true;
  fx.setFrameData({
    cameraPositionWC: [cam.x, cam.y, cam.z],
    innerRadius: localShell
      ? Math.hypot(cam.x, cam.y, cam.z) - height
      : AP_WGS84_MAX_RADIUS,
    observerAltitude,
    sunDirectionWC: [sun.x, sun.y, sun.z],
    lightIntensity,
    rayleighCoefficient: rCoef
      ? [rCoef.x, rCoef.y, rCoef.z]
      : AP_RAYLEIGH_COEFFICIENT,
    rayleighScaleHeight:
      followSky && typeof skyAtmo?.atmosphereRayleighScaleHeight === "number"
        ? skyAtmo.atmosphereRayleighScaleHeight
        : AP_RAYLEIGH_SCALE_HEIGHT,
    mieCoefficient: mCoef ? [mCoef.x, mCoef.y, mCoef.z] : AP_MIE_COEFFICIENT,
    mieScaleHeight:
      followSky && typeof skyAtmo?.atmosphereMieScaleHeight === "number"
        ? skyAtmo.atmosphereMieScaleHeight
        : AP_MIE_SCALE_HEIGHT,
    mieAnisotropy:
      followSky && typeof skyAtmo?.atmosphereMieAnisotropy === "number"
        ? skyAtmo.atmosphereMieAnisotropy
        : AP_MIE_ANISOTROPY,
    ozoneEnabled,
    ozoneCoefficient: ozCoef
      ? [ozCoef.x, ozCoef.y, ozCoef.z]
      : ozoneEnabled
        ? AP_OZONE_COEFFICIENT
        : undefined,
    near,
    far,
    atmosphereThickness: AP_ATMOSPHERE_THICKNESS,
    inverseProjection: us.inverseProjection,
    inverseView: us.inverseView,
    cloudShadowVP: cloudShadowVpRelativeToEye,
    // A valid eye-relative frame is now part of "active": without it the FS
    // would project a camera-relative offset through an absolute matrix.
    cloudShadowActive: csActive && cloudShadowVpRelativeToEye !== undefined,
    cloudShadowAbsorption: cloudCache?.shadowAbsorption ?? 0.04,
    // The same `_cloudCache` seam as the absorption above.
    cloudShadowStrength: cloudCache?.shadowStrength ?? 1.0,
    depthMode: resolvePostProcessDepthModeScalar(
      (
        scene as unknown as {
          context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
        }
      )?.context,
      (scene as unknown as { frameState?: { useLogDepth?: boolean } })
        ?.frameState,
    ),
    rayMarchJitterStrength:
      typeof skyAtmo?.rayMarchJitterStrength === "number"
        ? skyAtmo.rayMarchJitterStrength
        : 0.0,
    aerosolNoiseStrength:
      typeof skyAtmo?.aerosolNoiseStrength === "number"
        ? skyAtmo.aerosolNoiseStrength
        : 0.0,
    rayleighDepolarization:
      extendedScattering && typeof skyAtmo?.rayleighDepolarization === "number"
        ? skyAtmo.rayleighDepolarization
        : 0.0,
    improvedMiePhase: extendedScattering && skyAtmo?.improvedMiePhase === true,
    linearHdrOutput:
      (sceneAny?.unifiedLinearHdr === true &&
        sceneAny?.highDynamicRange === true) ||
      skyAtmo?.linearHdrOutput === true,
  });
}

/**
 * Push `frameState.sunHalo` into the WebGPU halo effect.
 *
 * A pure transfer, deliberately. Every number is resolved once in
 * `Scene/SunHaloAppearance.js` before the backend branch and consumed
 * identically by WebGL's `SolarHalo` stage; re-deriving any of it here — the
 * projection, the limb size, the eclipse factor — is exactly the drift the
 * publish-then-branch convention exists to prevent. When the publication is
 * missing or reports `visible === false`, the amplitude is pushed as 0, which
 * makes the effect skip its pass entirely.
 */
export function pushSunHaloFrameState(
  pipeline: WebGPUPostProcessPipeline,
  scene: CesiumScene | undefined,
): void {
  const halo = (
    scene as unknown as {
      frameState?: {
        sunHalo?: {
          visible?: boolean;
          centerX?: number;
          centerY?: number;
          limbPx?: number;
          haloCoreRadii?: number;
          haloIntensity?: number;
          haloColorR?: number;
          haloColorG?: number;
          haloColorB?: number;
        };
      };
    }
  )?.frameState?.sunHalo;
  if (!halo || halo.visible !== true) {
    pipeline.setSunHaloFrameState({
      centerX: 0,
      centerY: 0,
      limbPx: 1,
      coreRadii: 1,
      intensity: 0,
      colorR: 1,
      colorG: 1,
      colorB: 1,
    });
    return;
  }
  pipeline.setSunHaloFrameState({
    centerX: halo.centerX ?? 0,
    centerY: halo.centerY ?? 0,
    limbPx: halo.limbPx ?? 1,
    coreRadii: halo.haloCoreRadii ?? 1,
    intensity: halo.haloIntensity ?? 0,
    colorR: halo.haloColorR ?? 1,
    colorG: halo.haloColorG ?? 1,
    colorB: halo.haloColorB ?? 1,
  });
}

/**
 * Push `frameState.sunHalo` into the WebGPU glow effect.
 *
 * Pure transfer, with the one derived quantity taken from the shared model
 * rather than recomputed: `solarBloomCompositeRadiusPx` turns the published
 * pixels-per-solar-radius into the composite's fade radius, and it is the same
 * function the WebGL chain's own radius is pinned against.
 *
 * The gate is `geometryValid`, not `visible`: `visible` additionally requires
 * the screen halo to be switched on, and an app that disables the halo still
 * gets the glow. A missing publication or an unusable projection pushes a
 * radius of 0, which makes the effect skip its passes entirely.
 */
export function pushSunBloomFrameState(
  pipeline: WebGPUPostProcessPipeline,
  scene: CesiumScene | undefined,
): void {
  const halo = (
    scene as unknown as {
      frameState?: {
        sunHalo?: {
          geometryValid?: boolean;
          centerX?: number;
          centerY?: number;
          limbPx?: number;
          brightPassThreshold?: number;
          brightPassOffset?: number;
        };
      };
    }
  )?.frameState?.sunHalo;
  if (!halo || halo.geometryValid !== true) {
    pipeline.setSunBloomFrameState({
      brightPassThreshold: SUN_BRIGHT_PASS_THRESHOLD_LEGACY,
      brightPassOffset: SUN_BRIGHT_PASS_OFFSET_LEGACY,
      centerX: 0,
      centerY: 0,
      radiusPx: 0,
    });
    return;
  }
  pipeline.setSunBloomFrameState({
    brightPassThreshold:
      typeof halo.brightPassThreshold === "number"
        ? halo.brightPassThreshold
        : SUN_BRIGHT_PASS_THRESHOLD_LEGACY,
    brightPassOffset:
      typeof halo.brightPassOffset === "number"
        ? halo.brightPassOffset
        : SUN_BRIGHT_PASS_OFFSET_LEGACY,
    centerX: halo.centerX ?? 0,
    centerY: halo.centerY ?? 0,
    radiusPx: solarBloomCompositeRadiusPx(halo.limbPx ?? 0),
  });
}

// The per-frame sun screen-space UV, computed by projecting
// `scene.sun.position` — or the directional sun direction when no Sun
// primitive is configured — through the camera's view-projection matrix and
// converting NDC to UV. Off-screen suns emit UVs outside [0, 1]; the GodRay
// shader still produces a directional glow across the visible region.
//
// The returned boolean is the SINGLE determination of whether this frame's sun
// is one the shaft can be built from. It reaches the shader as `params3.y` via
// `setSunScreenUV`, and the caller uses the same boolean to decide whether the
// two passes run at all. There is no second opinion anywhere.
const _godRayScratchClip = new Float64Array(4);

// The bound past which a projected sun UV has stopped being a screen position.
//
// The UV is packed into an f32 uniform and the generate pass forms
// `sunUV - in.uv` with `in.uv` in [0, 1]. f32 has a 24-bit significand, so at
// |sunUV| >= 2^24 the ULP is 2.0 and `in.uv` is absorbed entirely: every pixel
// receives the identical march direction and the radial gather has no
// convergence point left. Since `uv = ndc * 0.5 + 0.5`, that is |ndc| ~ 2^25.
//
// Expressed on `cw` — which is what actually grazes zero — `ndc = c / cw`
// gives the epsilon `cw <= max(|cx|, |cy|) / 2^25`. It is derived, not chosen:
// it comes from the f32 significand and the shader's own use of the value. It
// is also scale-invariant, so it holds for a sun at 1.5e11 m and for a
// unit-scale test projection alike, and it degenerates correctly — a sun
// exactly on the view axis has cx = cy = 0, the epsilon is 0, and only the
// genuine `cw <= 0` case is rejected.
const SUN_NDC_F32_LIMIT = 2 ** 25;

// Where the UV is parked when the projection produced no usable one at all —
// no sun, no matrix, a non-finite coordinate. The shader returns before
// reading `params0.xy` once `sunUnusable` is set, so the value is inert there;
// parking it at the screen centre rather than leaving the previous frame's UV
// resident means the buffer never carries a screen position from an older
// camera, which is the stale-shaft defect the `cw <= 0` arm removed.
const SUN_UV_UNRESOLVED = 0.5;
export function updateGodRaySunUV(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): boolean {
  const fx = pipeline.godRayEffect;
  if (!fx) return false;
  // Every rejection funnels through here so the shader's flag is published on
  // the same call that publishes the UV — one setter, one authority. `u`/`v`
  // carry the antisolar point when the sun is behind the camera, which is the
  // convergence point an anticrepuscular mode wants, and the parked centre
  // when the projection yielded nothing at all.
  const unusable = (u: number, v: number): boolean => {
    fx.setSunScreenUV(u, v, false);
    return false;
  };
  const us = (
    scene as unknown as {
      context?: { uniformState?: unknown };
    }
  )?.context?.uniformState as
    | {
        viewProjection?: number[] | Float64Array;
        sunPositionWC?: { x: number; y: number; z: number };
        sunDirectionWC?: { x: number; y: number; z: number };
        // `currentFrustum` is set per frustum during the multi-frustum
        // command-list traversal, so by the time the post-process configure
        // runs it carries whichever frustum's near and far were last applied,
        // typically the far one. The full-scene depth linearization for GodRay
        // needs the camera's overall near and far, not the last per-frustum
        // slice.
        currentFrustum?: { x: number; y: number };
      }
    | undefined;
  if (!us || !us.viewProjection) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  const vp = us.viewProjection;
  // Use sun position when available; else extrapolate the sun direction
  // far enough to project off the camera (constant 1.5e8 km mirrors the
  // Earth-sun distance scale).
  let sx: number;
  let sy: number;
  let sz: number;
  if (us.sunPositionWC) {
    sx = us.sunPositionWC.x;
    sy = us.sunPositionWC.y;
    sz = us.sunPositionWC.z;
  } else if (us.sunDirectionWC) {
    sx = us.sunDirectionWC.x * 1.5e11;
    sy = us.sunDirectionWC.y * 1.5e11;
    sz = us.sunDirectionWC.z * 1.5e11;
  } else {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  // viewProjection is column-major mat4; NDC = vp * [sx, sy, sz, 1].
  const cx = vp[0] * sx + vp[4] * sy + vp[8] * sz + vp[12];
  const cy = vp[1] * sx + vp[5] * sy + vp[9] * sz + vp[13];
  const cw = vp[3] * sx + vp[7] * sy + vp[11] * sz + vp[15];
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cw)) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  // A sun behind the camera (cw < 0) still projects: it lands on the antisolar
  // point, which is where an anticrepuscular shaft would converge. A sun
  // grazing the camera plane does not — see SUN_NDC_F32_LIMIT. Both are
  // rejected here, but the behind-camera case is rejected WITH its UV, so a
  // future antisolar mode has the convergence point it needs.
  // The epsilon is on the MAGNITUDE of cw: a sun grazing the camera plane
  // blows the NDC up the same way whether it grazes from in front or behind,
  // and `cw === 0` lands here too because the epsilon is never negative.
  const cwEpsilon = Math.max(Math.abs(cx), Math.abs(cy)) / SUN_NDC_F32_LIMIT;
  if (Math.abs(cw) <= cwEpsilon) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  // NDC [-1, 1] -> UV [0, 1]; flip Y so origin is top-left.
  const u = ndcX * 0.5 + 0.5;
  const v = -ndcY * 0.5 + 0.5;
  if (
    !Number.isFinite(u) ||
    !Number.isFinite(v) ||
    !Number.isFinite(Math.fround(u)) ||
    !Number.isFinite(Math.fround(v))
  ) {
    return unusable(SUN_UV_UNRESOLVED, SUN_UV_UNRESOLVED);
  }
  if (cw <= 0) {
    return unusable(u, v);
  }
  fx.setSunScreenUV(u, v, true);
  // Pull the frustum span from the camera object, not from
  // `uniformState.currentFrustum`. The latter is mutated per frustum during
  // command execution, and by the time the configure pass runs it reflects
  // the last per-frustum slice, the far one. The GodRay generate pass would
  // then linearize depth against that slice's near and far, collapsing
  // foreground geometry depths to near zero, gating every sample as sky, and
  // letting shafts leak through occluders. The camera's overall near and far
  // bracket the entire scene depth range.
  const cam = (
    scene as unknown as {
      camera?: { frustum?: { near?: number; far?: number } };
    }
  )?.camera;
  const near = cam?.frustum?.near;
  const far = cam?.frustum?.far;
  if (typeof near === "number" && typeof far === "number" && far > near) {
    // Pass the renderer-wide depth mode with the frustum; the God-ray
    // generate shader decodes log-depth or Reverse-Z depth accordingly.
    fx.setFrustum(
      near,
      far,
      resolvePostProcessDepthFlag(
        (
          scene as unknown as {
            context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
          }
        )?.context,
        (scene as unknown as { frameState?: { useLogDepth?: boolean } })
          ?.frameState,
      ),
    );
  }
  // Touch the scratch slot so esbuild can't tree-shake the alloc that
  // future versions may use for SIMD-aware projection.
  _godRayScratchClip[0] = cx;
  return true;
}

/**
 * Resolves the overall camera frustum and renderer-wide depth mode for a
 * depth-reading post-process effect. `uniformState.currentFrustum` is mutated
 * per slice and can represent only the far slice when configuration runs, so
 * this reads `scene.camera.frustum`. Returns `null` until near and far form a
 * valid bracket, leaving the effect's current values intact.
 */
function resolvePostProcessFrustum(scene?: CesiumScene): {
  near: number;
  far: number;
  logActive: boolean | number;
} | null {
  const sceneAny = scene as unknown as {
    camera?: { frustum?: { near?: number; far?: number } };
    context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
    frameState?: { useLogDepth?: boolean };
  };
  const near = sceneAny?.camera?.frustum?.near;
  const far = sceneAny?.camera?.frustum?.far;
  if (typeof near !== "number" || typeof far !== "number" || !(far > near)) {
    return null;
  }
  const logActive = resolvePostProcessDepthFlag(
    sceneAny?.context,
    sceneAny?.frameState,
  );
  return { near, far, logActive };
}

/**
 * Updates the ambient-occlusion generator with the live overall-camera
 * frustum and renderer-wide log-depth state.
 */
export function updateAmbientOcclusionFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const fx = pipeline.ambientOcclusionEffect;
  if (!fx) return;
  const f = resolvePostProcessFrustum(scene);
  if (f) fx.setFrustum(f.near, f.far, f.logActive);
  // Fade SSGI from 1 at or below 8,000 metres to 0 at or above 60,000 metres so
  // orbit frames are a byte-exact no-op. `setAltitudeFade` ignores the HBAO and
  // GTAO algorithms.
  const cam = (
    scene as unknown as {
      camera?: { positionCartographic?: { height?: number } };
    }
  )?.camera;
  const height = cam?.positionCartographic?.height;
  if (typeof height === "number") {
    const loFade = 8000.0;
    const hiFade = 60000.0;
    const fade = Math.max(
      0.0,
      Math.min(1.0, 1.0 - (height - loFade) / (hiFade - loFade)),
    );
    fx.setAltitudeFade(fade);
  }
}

/**
 * Updates the depth-of-field composite with the full depth-decode frustum,
 * renderer-wide log-depth state, and nearest-slice `czm_currentFrustum` blur
 * bounds (matching WebGL's `DepthOfField.glsl` `computeDepthBlur` curve).
 */
export function updateDepthOfFieldFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const fx = pipeline.depthOfFieldEffect;
  if (!fx) return;
  const f = resolvePostProcessFrustum(scene);
  if (!f) return;

  const sceneAny = scene as unknown as {
    _view?: { frustumCommandsList?: Array<{ near?: number; far?: number }> };
    context?: {
      _logDepthEncodeNearFar?: ArrayLike<number> | null;
      _currentFrustumNearFar?: ArrayLike<number> | null;
      uniformState?: {
        _logDepthEncodeNearFar?: ArrayLike<number> | null;
        currentFrustum?: { x?: number; y?: number };
      };
    };
  };
  const ctx = sceneAny?.context;
  const encodeNF =
    ctx?.uniformState?._logDepthEncodeNearFar ?? ctx?._logDepthEncodeNearFar;
  const encNear = encodeNF?.[0];
  const encFar = encodeNF?.[1];
  const decodeNear =
    typeof encNear === "number" &&
    typeof encFar === "number" &&
    encNear > 0 &&
    encFar > encNear
      ? encNear
      : f.near;
  const decodeFar =
    typeof encNear === "number" &&
    typeof encFar === "number" &&
    encNear > 0 &&
    encFar > encNear
      ? encFar
      : f.far;

  const slice0 = sceneAny?._view?.frustumCommandsList?.[0];
  const currentNF = ctx?._currentFrustumNearFar;
  const usFrustum = ctx?.uniformState?.currentFrustum;
  let blurNear = 0.0;
  let blurFar = 0.0;
  if (
    typeof slice0?.near === "number" &&
    typeof slice0?.far === "number" &&
    slice0.near > 0 &&
    slice0.far > slice0.near
  ) {
    blurNear = slice0.near;
    blurFar = slice0.far;
  } else if (
    currentNF &&
    typeof currentNF[0] === "number" &&
    typeof currentNF[1] === "number" &&
    currentNF[0] > 0 &&
    currentNF[1] > currentNF[0]
  ) {
    blurNear = currentNF[0];
    blurFar = currentNF[1];
  } else if (
    typeof usFrustum?.x === "number" &&
    typeof usFrustum?.y === "number" &&
    usFrustum.x > 0 &&
    usFrustum.y > usFrustum.x
  ) {
    blurNear = usFrustum.x;
    blurFar = usFrustum.y;
  }

  fx.setFrustum(decodeNear, decodeFar, f.logActive, blurNear, blurFar);
}

/**
 * Synchronizes TAA and velocity-buffer MotionBlur with the active renderer-wide
 * depth mode (`0` Forward-Z, `1` Log-Depth, `2` Reverse-Z) and overall camera
 * frustum bracket.
 */
export function updateTemporalEffectsFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const sceneAny = scene as unknown as {
    camera?: { frustum?: { near?: number; far?: number } };
    context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
    frameState?: { useLogDepth?: boolean };
  };
  const near = sceneAny?.camera?.frustum?.near;
  const far = sceneAny?.camera?.frustum?.far;
  const depthMode = resolvePostProcessDepthModeScalar(
    sceneAny?.context,
    sceneAny?.frameState,
  );
  if (typeof near === "number" && typeof far === "number" && far > near) {
    pipeline.taaEffect?.setLogDepth(depthMode, near, far);
    pipeline.motionBlurEffect?.setDepthMode(depthMode, near, far);
  } else {
    pipeline.motionBlurEffect?.setDepthMode(depthMode);
  }
}

// Monotonic epoch for the shimmer animation clock, captured on first use so
// the shader receives a small elapsed-seconds value. A raw
// `performance.now()`, or a JulianDate, loses f32 precision in the WGSL noise
// field and freezes the animation.
let _heatShimmerEpochMs = -1;

/**
 * Push the per-frame HeatShimmer uniforms — the elapsed-seconds clock, the
 * intensity, and the frustum near and far for the optional depth fade — and
 * keep the scene rendering.
 *
 * `requestRenderMode` scenes only render when something requests a frame, and
 * an animated warp must advance every frame, so while the effect is enabled
 * this calls `scene.requestRender()` each frame, the same mechanism other
 * continuous effects rely on. Without it the warp freezes on a settled
 * camera under `requestRenderMode`.
 */
export function updateHeatShimmerFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const fx = pipeline.heatShimmerEffect;
  if (!fx) return;

  // Elapsed seconds since first enable — small magnitude keeps f32 precision.
  const nowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  if (_heatShimmerEpochMs < 0) {
    _heatShimmerEpochMs = nowMs;
  }
  fx.setTime((nowMs - _heatShimmerEpochMs) / 1000);

  // Intensity from the ad-hoc scene flag pushed in 417a; fall back to the
  // effect's config default (0.6) when unset.
  const intensity = (scene as unknown as { heatShimmerIntensity?: number })
    ?.heatShimmerIntensity;
  if (typeof intensity === "number") {
    fx.setIntensity(intensity);
  }

  // Frustum near/far for the optional depth fade (no-op when depthFadeFar<=0).
  const cam = (
    scene as unknown as {
      camera?: { frustum?: { near?: number; far?: number } };
    }
  )?.camera;
  const near = cam?.frustum?.near;
  const far = cam?.frustum?.far;
  if (typeof near === "number" && typeof far === "number" && far > near) {
    const depthMode = resolvePostProcessDepthModeScalar(
      (
        scene as unknown as {
          context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
        }
      )?.context,
      (scene as unknown as { frameState?: { useLogDepth?: boolean } })
        ?.frameState,
    );
    if (depthMode > 0) {
      fx.setFrustum(near, far, depthMode);
    } else {
      fx.setFrustum(near, far);
    }
  }

  // Keep `requestRenderMode` scenes rendering so the warp animates.
  (scene as unknown as { requestRender?: () => void })?.requestRender?.();
}

// WGS84 max radius in metres, matching
// `Cartesian3.maximumComponent(WGS84.radii)`. Used as the inner radius for
// the world-up reconstruction; the effect only needs the ellipsoid scale to
// form local up from the camera position.
const COLD_OPTICS_INNER_RADIUS = 6378137.0;

/**
 * Push the per-frame camera, sun and inverse-matrix uniforms into the
 * ColdOptics effect and keep the scene rendering. Reads the camera world
 * position, inverse projection, inverse view and sun direction from
 * `uniformState` — the same sources as `updateAerialPerspectiveFrameData` —
 * plus the intensity from `scene.coldOpticsIntensity`. Mirrors the godRay and
 * heat-shimmer per-frame setters.
 *
 * `requestRenderMode` scenes only render on demand, and the sun position
 * drifts with the clock, so while the effect is enabled this requests a frame
 * each pass so the halo tracks the sun, the same mechanism the heat-shimmer
 * clock relies on.
 */
export function updateColdOpticsFrameData(
  pipeline: WebGPUPostProcessPipeline,
  scene?: CesiumScene,
): void {
  const fx = pipeline.coldOpticsEffect;
  if (!fx) return;

  const sceneAny = scene as unknown as {
    context?: {
      uniformState?: {
        cameraPosition?: { x: number; y: number; z: number };
        sunDirectionWC?: { x: number; y: number; z: number };
        inverseProjection?: number[] | Float64Array;
        inverseView?: number[] | Float64Array;
      };
    };
    camera?: { frustum?: { near?: number; far?: number } };
    coldOpticsIntensity?: number;
    coldOpticsAdvanced?: boolean;
  };

  const us = sceneAny?.context?.uniformState;
  if (!us || !us.cameraPosition || !us.inverseProjection || !us.inverseView) {
    return;
  }

  // Intensity from the ad-hoc scene flag pushed in 417a; fall back to the
  // effect's config default (1.0) when unset.
  const intensity = sceneAny?.coldOpticsIntensity;
  if (typeof intensity === "number") {
    fx.setIntensity(intensity);
  }

  // The advanced opt-in from `effects.optics.advanced`, pushed as
  // `scene.coldOpticsAdvanced`. Drives the shader's advanced branch: the 22
  // and 46 degree dispersed halos, the tangent arc, and the light pillars.
  // Off by default, which keeps the halo and sun-dogs path.
  fx.setAdvanced(sceneAny?.coldOpticsAdvanced === true);

  const cam = us.cameraPosition;
  const sun = us.sunDirectionWC ?? { x: 0, y: 0, z: 1 };
  const near = sceneAny?.camera?.frustum?.near ?? 1.0;
  const far = sceneAny?.camera?.frustum?.far ?? 1e8;

  fx.setFrameData({
    cameraPositionWC: [cam.x, cam.y, cam.z],
    innerRadius: COLD_OPTICS_INNER_RADIUS,
    sunDirectionWC: [sun.x, sun.y, sun.z],
    near,
    far,
    inverseProjection: us.inverseProjection,
    inverseView: us.inverseView,
    depthMode: resolvePostProcessDepthModeScalar(
      (
        scene as unknown as {
          context?: { _logDepthWriteEnabled?: boolean; _reverseZ?: boolean };
        }
      )?.context,
      (scene as unknown as { frameState?: { useLogDepth?: boolean } })
        ?.frameState,
    ),
  });

  // Keep `requestRenderMode` scenes rendering so the halo tracks the sun.
  (scene as unknown as { requestRender?: () => void })?.requestRender?.();
}
