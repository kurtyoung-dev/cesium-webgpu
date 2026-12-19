/**
 * Handles WebGPU rendering of the SkyAtmosphere effect.
 * Renders an ellipsoid shell with Nishita-style atmospheric scattering.
 *
 * @private
 * @module WebGPUSkyAtmosphereRenderer
 */
import {
  Cartesian3,
  defined,
  Ellipsoid,
  EncodedCartesian3,
  Matrix4,
} from "@cesium/core";
import {
  consumeSolarBakeRequest,
  isSolarBakePaced,
  solarDirectionChanged,
} from "./WebGPUSkyLutDirection.js";
import Pass from "../Pass.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import SkyAtmosphereWGSL from "../../Shaders/WebGPU/Environment/SkyAtmosphere.js";
import {
  moonSkyViewCosine,
  packSkyMoonlight,
  resolveTopocentricMoonDirection,
} from "./WebGPULunarLighting.js";
const _scratchTopocentricMoonDir = new Cartesian3();
function getSkyMoonDirection(frameState) {
  const r = resolveTopocentricMoonDirection(
    frameState,
    _scratchTopocentricMoonDir,
  );
  return defined(r) &&
    typeof r.x === "number" &&
    Number.isFinite(r.x) &&
    typeof r.y === "number" &&
    Number.isFinite(r.y) &&
    typeof r.z === "number" &&
    Number.isFinite(r.z)
    ? r
    : frameState.moonDirectionWC;
}
import { resolveSkyDynamicLighting } from "./WebGPUAtmosphereUniforms.js";
import { shouldRebuildForDevice } from "./WebGPUDeviceInvalidationBus.js";
// Scene-framebuffer target helper.
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  getSceneFarDepth,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import {
  makeBindGroupLayout,
  sampler,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

// Keep shader modules per device. SkyAtmosphere is a scene singleton, but the
// shared cache pattern also gives it consistent device-loss handling.
const _skyAtmosphereShaderCaches = new WeakMap();

function getSkyAtmosphereShaderCache(device) {
  let cache = _skyAtmosphereShaderCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _skyAtmosphereShaderCaches.set(device, cache);
  }
  return cache;
}

// The 496-byte uniform buffer remains 16-byte aligned. Its tail layout is:
//   windDirectionAndSpeed @64
//   inverseProjection     @68
//   inverseView           @84
//   atmosControl       @100 (improvedMiePhase / dualLightInline / ozoneEnabled)
//   ozoneCoefficient   @104 (+ pad @107)
//   moonLightDirWC     @108 (+ pad @111)
//   moonControl        @112 (phaseFraction / intensityScale)
//   eclipseControl     @116 (horizon-twilight gain)
//   ellipsoid weights  @120 (+ pad @123)
// Zero-valued gates preserve the baseline paths, while fixed offsets keep the
// shell and fullscreen bind groups compatible.
const UNIFORM_BUFFER_SIZE = 496;

// The visible sky does not sample the legacy inscatter LUT. Its
// cosViewZenith-by-altitude mapping has no view-to-sun azimuth axis, but must
// remain unchanged because globe, voxel, splat, point-cloud, and fog consumers
// depend on it. The inline march supplies the baseline visible sky, and a
// separate sun-relative sky-view LUT supplies its optional lookup path. The
// legacy bake still runs for its non-sky consumers.
const ENABLE_SKY_INSCATTER_LUT = false;

const DEFAULT_RAYLEIGH_COEFFICIENT = new Cartesian3(5.5e-6, 13.0e-6, 22.4e-6);
const DEFAULT_MIE_COEFFICIENT = new Cartesian3(21e-6, 21e-6, 21e-6);
// Per-metre RGB Chappuis-band absorption coefficient. Its green/red peak and
// weak blue absorption deepen twilight toward a blue-violet zenith. The value
// is scaled against Rayleigh scattering at the 25 km ozone-density peak and is
// zeroed unless ozone is enabled.
const DEFAULT_OZONE_COEFFICIENT = new Cartesian3(0.65e-6, 1.881e-6, 0.085e-6);
const DEFAULT_RAYLEIGH_SCALE_HEIGHT = 8500.0;
const DEFAULT_MIE_SCALE_HEIGHT = 1200.0;
const DEFAULT_MIE_ANISOTROPY = 0.758;
const ATMOSPHERE_SCALE = 1.025;
// Match `computeScattering.glsl` shell thickness.
const ATMOSPHERE_THICKNESS = 111e3;

// Scratch
const scratchModelView = new Matrix4();
const scratchMVRTE = new Matrix4();
const scratchMVPRTE = new Matrix4();
const scratchProjectionWebGPU = new Matrix4();
const scratchEncodedCamera = new EncodedCartesian3();

/**
 * Returns the SkyAtmosphere WGSL shader source.
 * Imported from the build-generated JS wrapper (no fetch needed).
 * @returns {string}
 * @private
 */
function getShaderSource() {
  return SkyAtmosphereWGSL;
}

/**
 * Generates the atmosphere shell's ellipsoid vertices and indices. Vertex
 * high/low positions use Float32Array; indices use Uint16Array.
 * @private
 */
function generateAtmosphereGeometry(ellipsoid, scale, slices, stacks) {
  const radii = ellipsoid.radii;
  const rx = radii.x * scale;
  const ry = radii.y * scale;
  const rz = radii.z * scale;

  const vertexCount = (slices + 1) * (stacks + 1);
  const positions = new Float32Array(vertexCount * 6); // posHigh(3) + posLow(3)
  const encodedPos = new EncodedCartesian3();
  const scratchPos = new Cartesian3();

  let idx = 0;
  for (let j = 0; j <= stacks; j++) {
    const phi = (Math.PI * j) / stacks;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let i = 0; i <= slices; i++) {
      const theta = (2.0 * Math.PI * i) / slices;
      scratchPos.x = rx * sinPhi * Math.cos(theta);
      scratchPos.y = ry * sinPhi * Math.sin(theta);
      scratchPos.z = rz * cosPhi;
      EncodedCartesian3.fromCartesian(scratchPos, encodedPos);
      positions[idx++] = encodedPos.high.x;
      positions[idx++] = encodedPos.high.y;
      positions[idx++] = encodedPos.high.z;
      positions[idx++] = encodedPos.low.x;
      positions[idx++] = encodedPos.low.y;
      positions[idx++] = encodedPos.low.z;
    }
  }

  const indexCount = slices * stacks * 6;
  const indices = new Uint16Array(indexCount);
  let iIdx = 0;
  for (let j = 0; j < stacks; j++) {
    for (let i = 0; i < slices; i++) {
      const a = j * (slices + 1) + i;
      const b = a + slices + 1;
      indices[iIdx++] = a;
      indices[iIdx++] = b;
      indices[iIdx++] = a + 1;
      indices[iIdx++] = a + 1;
      indices[iIdx++] = b;
      indices[iIdx++] = b + 1;
    }
  }

  return { positions, indices, vertexCount, indexCount };
}

/**
 * Creates the render pipeline for sky atmosphere.
 * @private
 */
function createPipeline(
  device,
  shaderCode,
  format,
  depthFormat,
  sampleCount,
  fullscreen = false,
  reuseBgl = undefined,
  reuseLutBgl = undefined,
) {
  const shaderModule = getSkyAtmosphereShaderCache(device).getOrCreate(
    ShaderSourceId.SKY_ATMOSPHERE,
    shaderCode,
    0,
    "SkyAtmosphere shader",
  );

  // Reuse the shell's layouts for the fullscreen pipeline so the SAME bind
  // groups (built from the shell's bindGroupLayout) are valid on it — otherwise
  // WebGPU rejects the setBindGroup/draw as group-incompatible.
  const bindGroupLayout =
    reuseBgl ??
    makeBindGroupLayout(device, "SkyAtmosphere bind group layout", [
      uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    ]);

  // Group 1 holds the precomputed atmosphere LUTs. Bound unconditionally so
  // the pipeline layout never changes — when the LUT compute path is
  // unavailable we still bind 1×1 placeholder views and clear the
  // `useLut` uniform flag so the fragment shader takes the ray-march path.
  //
  // Bindings 3 and 4 hold the moon LUT pair. They use the same placeholder
  // while dual-light scattering is inactive so the layout remains constant.
  const lutBindGroupLayout =
    reuseLutBgl ??
    makeBindGroupLayout(device, "SkyAtmosphere LUT bind group layout", [
      sampler(0, Stage.FRAGMENT),
      texture(1, Stage.FRAGMENT),
      texture(2, Stage.FRAGMENT),
      texture(3, Stage.FRAGMENT),
      texture(4, Stage.FRAGMENT),
      // Keep multiple scattering bound unconditionally. A placeholder preserves
      // the layout until a real view is available, and the shader samples it
      // only when the feature gate is set.
      texture(5, Stage.FRAGMENT),
      // The sun-relative sky-view LUT follows the same placeholder pattern and
      // is sampled only when `useScatteringLut` is enabled.
      texture(6, Stage.FRAGMENT),
    ]);

  const pipelineLayout = device.createPipelineLayout({
    label: "SkyAtmosphere pipeline layout",
    bindGroupLayouts: [bindGroupLayout, lutBindGroupLayout],
  });

  const descriptor = {
    label: fullscreen
      ? "SkyAtmosphere fullscreen pipeline"
      : "SkyAtmosphere pipeline",
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: fullscreen ? "vertexMainFullscreen" : "vertexMain",
      ...(fullscreen
        ? { constants: { OVR_FAR_DEPTH_NDC: getSceneFarDepth(device) } }
        : {}),
      buffers: fullscreen
        ? []
        : [
            {
              arrayStride: 24, // 6 floats
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x3" }, // high
                { shaderLocation: 1, offset: 12, format: "float32x3" }, // low
              ],
            },
          ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: fullscreen ? "fragmentMainFullscreen" : "fragmentMain",
      // Use standard alpha-over blending in the scene framebuffer.
      targets: makeSceneFBTargets(format, {
        blend: {
          color: {
            srcFactor: "src-alpha",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
          alpha: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
        },
      }),
    },
    primitive: {
      topology: "triangle-list",
      // Shell: front-cull (render the inner/back faces from inside the shell).
      // Fullscreen: no cull (a single screen-covering triangle).
      cullMode: fullscreen ? "none" : "front",
    },
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    }),
    // Match the scene framebuffer sample count for attachment compatibility.
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };

  if (typeof device.createRenderPipelineAsync === "function") {
    return {
      pipeline: null,
      pipelinePromise: device.createRenderPipelineAsync(descriptor),
      bindGroupLayout,
      lutBindGroupLayout,
    };
  }
  const pipeline = device.createRenderPipeline(descriptor);

  return { pipeline, bindGroupLayout, lutBindGroupLayout };
}

// Whether a volumetric cloud deck consumes the sky-view LUT this frame. The
// globe-managed deck is published into the atmospheric conditions before the
// sky updates, so it is seen in the same frame. A user collection's request is
// not: the sky updates in Scene.updateEnvironment, before primitives update
// (where CloudCollection.update publishes the request), and the environmental
// pass consumes the request later in the same frame. The scene renderer
// therefore records every frame that resolved a deck
// (WebGPUContext#noteVolumetricCloudFrame), and a user deck reaches the sky the
// frame after it was resolved, or later in the same frame for a second view.
// The frame-number wrap (15,000,000) costs one base-path frame.
// R-2026-10-22-14: the observer-relative invalidation below and the stricter
// bake-ready condition apply only while this holds, so a scene without
// volumetric clouds keeps the base sky path.
function volumetricCloudsActive(context, frameState) {
  if (frameState.atmosphericConditions?.clouds?.enableVolumetric === true) {
    return true;
  }
  const sinceDeck = frameState.frameNumber - context.volumetricCloudFrameNumber;
  return sinceDeck === 0 || sinceDeck === 1;
}

function updateSkyViewObserver(
  cache,
  frameState,
  sunDir,
  perfMgr,
  rebakePacing,
  fastSky = false,
) {
  const position = frameState.camera?.positionWC;
  const magnitude = position
    ? Math.hypot(position.x, position.y, position.z)
    : 0.0;
  const sunCosZenith =
    magnitude > 1.0
      ? (sunDir.x * position.x +
          sunDir.y * position.y +
          sunDir.z * position.z) /
        magnitude
      : sunDir.z;
  // The sky-view bake depends on observer-relative sun elevation, even when
  // the world-space sun has not moved. At twilight on the fast Hillaire sky,
  // update whenever the local Sun moves by ~1/16 of its apparent radius.
  const twilight =
    fastSky &&
    cache.hillaireIntegratedMs === true &&
    Math.abs(sunCosZenith) < 0.15;
  if (rebakePacing) {
    const threshold = twilight ? 0.00465 / 16 : 0.012;
    const nowMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const dtSinceLast =
      cache.lutReady === true && typeof cache.lastLutDispatchMs === "number"
        ? nowMs - cache.lastLutDispatchMs
        : Infinity;
    const deltaZenith =
      cache.lastSkyViewSunCosZenith === undefined
        ? Infinity
        : Math.abs(cache.lastSkyViewSunCosZenith - sunCosZenith);
    // Single-step twilight tests remain immediate; only sustained fast-clock
    // thrash (>= 3 consecutive < 50 ms twilight frames with small < 0.03 steps)
    // engages the 100 ms pace floor.
    if (
      twilight &&
      dtSinceLast < 50.0 &&
      deltaZenith > threshold &&
      deltaZenith < 0.03
    ) {
      cache._rapidTwilightFrames = (cache._rapidTwilightFrames ?? 0) + 1;
    } else if (!twilight || dtSinceLast >= 120.0 || deltaZenith >= 0.03) {
      cache._rapidTwilightFrames = 0;
    }
    const sustainedTwilightThrash =
      twilight && (cache._rapidTwilightFrames ?? 0) >= 3 && deltaZenith < 0.03;
    const lutPacedReady =
      (!twilight || sustainedTwilightThrash) &&
      cache.lutReady === true &&
      typeof cache.lastLutDispatchMs === "number" &&
      nowMs - cache.lastLutDispatchMs < 100.0;
    if (
      cache.lastSkyViewSunCosZenith === undefined ||
      (!lutPacedReady && deltaZenith > threshold)
    ) {
      perfMgr.invalidateAtmosphereLUT();
    }
    return sunCosZenith;
  }
  const threshold = twilight ? 0.00465 / 16 : 0.002;
  if (
    cache.lastSkyViewSunCosZenith === undefined ||
    Math.abs(cache.lastSkyViewSunCosZenith - sunCosZenith) > threshold
  ) {
    perfMgr.invalidateAtmosphereLUT();
  }
  return sunCosZenith;
}

/**
 * Lazily ensures the atmosphere LUT compute pass has been dispatched at
 * least once and that a sampler + bind group exist for sampling it from
 * the sky fragment shader. Returns a `{ bindGroup, useLut }` pair so the
 * caller can bind the LUTs even on devices that lack compute (in which
 * case `useLut` is false and a 1×1 placeholder is bound).
 *
 * The dispatch happens on a transient command encoder, submitted in
 * isolation. This avoids coupling the renderer to the scene's per-frame
 * encoder lifecycle — the LUT only needs regeneration when the sun
 * direction changes, so the cost is amortized across hundreds of frames.
 *
 * @private
 */
function ensureLutBindGroup(cache, context, device, frameState, skyAtmosphere) {
  // Build the placeholder once. Used as the steady-state binding when
  // compute is unavailable, and as the temporary binding before the first
  // dispatch on devices that do support compute.
  if (!defined(cache.placeholderLutTexture)) {
    cache.placeholderLutTexture = device.createTexture({
      label: "SkyAtmosphere LUT placeholder",
      size: { width: 1, height: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    cache.placeholderLutView = cache.placeholderLutTexture.createView();
    cache.lutSampler = device.createSampler({
      label: "SkyAtmosphere LUT sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  const perfMgr = context.performanceManager ?? null;
  const computeOk = !!perfMgr && context.supportsComputeShaders === true;

  if (!computeOk) {
    if (!defined(cache.lutBindGroup)) {
      cache.lutBindGroup = device.createBindGroup({
        label: "SkyAtmosphere LUT bind group (placeholder)",
        layout: cache.lutBindGroupLayout,
        entries: [
          { binding: 0, resource: cache.lutSampler },
          { binding: 1, resource: cache.placeholderLutView },
          { binding: 2, resource: cache.placeholderLutView },
          // Moon LUTs use the same zero placeholder as the sun side. The
          // renderer clears the dual-light gate when compute is unavailable,
          // so this path cannot sample them.
          { binding: 3, resource: cache.placeholderLutView },
          { binding: 4, resource: cache.placeholderLutView },
          // Multiple-scattering placeholder; compute availability gates use.
          { binding: 5, resource: cache.placeholderLutView },
          // Sky-view placeholder under the same compute gate.
          { binding: 6, resource: cache.placeholderLutView },
        ],
      });
    }
    return {
      bindGroup: cache.lutBindGroup,
      useLut: false,
      msReady: false,
      skyViewReady: false,
      hillaireIntegratedMs: false,
    };
  }

  // Detect sun-direction change beyond a small threshold so we don't
  // re-dispatch the compute pass on every micro-update. The renderer
  // owns this rather than the scene to keep the LUT decoupled from any
  // particular tick source.
  const sunDir = defined(frameState.sunDirectionWC)
    ? frameState.sunDirectionWC
    : Cartesian3.UNIT_Z;
  const cloudsActive = volumetricCloudsActive(context, frameState);
  // `skyAtmosphere.lutRebakePacing` selects the paced re-bake policy. Off, the
  // observer-relative invalidation applies only under a cloud deck, the sun and
  // moon thresholds are 0.9999 and no clock is read.
  const rebakePacing = skyAtmosphere.lutRebakePacing === true;
  const hillaireModeNow =
    skyAtmosphere.hillaireLut === true &&
    skyAtmosphere.useScatteringLut === true &&
    skyAtmosphere.multipleScattering === true &&
    typeof perfMgr.dispatchAtmosphereHillaireLUT === "function";
  const skyViewObserverActive =
    cloudsActive ||
    (rebakePacing &&
      (frameState.oceanFftActive === true ||
        skyAtmosphere.useScatteringLut === true));
  const observerSunCosZenith = skyViewObserverActive
    ? updateSkyViewObserver(
        cache,
        frameState,
        sunDir,
        perfMgr,
        rebakePacing,
        hillaireModeNow,
      )
    : undefined;
  const nowLutMs = rebakePacing
    ? typeof performance !== "undefined"
      ? performance.now()
      : Date.now()
    : 0.0;
  const sunPaced = rebakePacing && isSolarBakePaced(cache, nowLutMs);
  if (solarDirectionChanged(cache, sunDir, sunPaced, rebakePacing)) {
    perfMgr.invalidateAtmosphereLUT();
  }

  // Track moon-direction changes with the same threshold as the sun. The moon
  // LUT is considered only when dual light is enabled and `Moon.update` has
  // populated a direction.
  const ac = frameState.atmosphericConditions;
  const lighting = ac && ac.lighting ? ac.lighting : undefined;
  const enableDualLight =
    lighting && lighting.enableDualLightAtmosphere !== false;
  const moonDir = defined(frameState.moonDirectionWC)
    ? frameState.moonDirectionWC
    : undefined;

  // Invalidate both light LUTs when weather coefficients change because those
  // coefficients are baked. Keeping sun and moon invalidation in lockstep
  // prevents the two scattering media from diverging.
  const weatherCheck = ac && ac.weather ? ac.weather : undefined;
  const humidityNow =
    weatherCheck && typeof weatherCheck.humidity === "number"
      ? weatherCheck.humidity
      : 0.5;
  const airQualityNow =
    weatherCheck && typeof weatherCheck.airQuality === "number"
      ? weatherCheck.airQuality
      : 1.0;
  // Treat the ozone, physical Hillaire LUT mode, scale heights, and altitude
  // changes like other bake inputs so every LUT path updates together.
  const ozoneNow = skyAtmosphere.ozone === true;
  // The two table-bake switches are bake inputs too: a flip re-bakes.
  const followSkyNow = skyAtmosphere.lutFollowsAtmosphereCoefficients === true;
  const extendedBakeNow = skyAtmosphere.lutExtendedScattering === true;
  const rShNow =
    skyAtmosphere.atmosphereRayleighScaleHeight ??
    DEFAULT_RAYLEIGH_SCALE_HEIGHT;
  const mShNow =
    skyAtmosphere.atmosphereMieScaleHeight ?? DEFAULT_MIE_SCALE_HEIGHT;
  const mieGNow =
    skyAtmosphere.atmosphereMieAnisotropy ?? DEFAULT_MIE_ANISOTROPY;
  const intNow = skyAtmosphere.atmosphereLightIntensity ?? 50.0;
  const obsAltNow =
    skyAtmosphere.altitudeAwareSkyView === true
      ? Math.max(0.0, frameState.camera?.positionCartographic?.height ?? 0.0)
      : 0.0;
  const altChanged =
    cache.lastObserverAlt === undefined ||
    Math.abs(cache.lastObserverAlt - obsAltNow) >
      Math.max(250.0, obsAltNow * 0.12);
  // The sky's own coefficients are bake inputs only while the tables follow
  // them; otherwise the tables bake from constants and a coefficient change
  // re-bakes nothing.
  const coefficientsChanged =
    followSkyNow &&
    (cache.lastRSh !== rShNow ||
      cache.lastMSh !== mShNow ||
      cache.lastMieG !== mieGNow ||
      cache.lastInt !== intNow);
  if (
    cache.lastHumidity !== humidityNow ||
    cache.lastAirQuality !== airQualityNow ||
    cache.lastOzone !== ozoneNow ||
    cache.lastLutFollowsSky !== followSkyNow ||
    cache.lastLutExtendedBake !== extendedBakeNow ||
    cache.lastHillaireMode !== hillaireModeNow ||
    coefficientsChanged ||
    (!sunPaced && altChanged)
  ) {
    cache.lastHumidity = humidityNow;
    cache.lastAirQuality = airQualityNow;
    cache.lastOzone = ozoneNow;
    cache.lastLutFollowsSky = followSkyNow;
    cache.lastLutExtendedBake = extendedBakeNow;
    cache.lastHillaireMode = hillaireModeNow;
    cache.lastRSh = rShNow;
    cache.lastMSh = mShNow;
    cache.lastMieG = mieGNow;
    cache.lastInt = intNow;
    cache.lastObserverAlt = obsAltNow;
    perfMgr.invalidateAtmosphereLUT();
    if (enableDualLight) {
      perfMgr.invalidateMoonAtmosphereLUT();
    }
  }

  const moonViewMode =
    hillaireModeNow && typeof perfMgr.dispatchMoonSkyView === "function";
  const moonHeight = Math.max(
    0,
    frameState.camera?.positionCartographic?.height ?? 0,
  );
  const moonCosine = moonViewMode
    ? moonSkyViewCosine(
        frameState,
        frameState.camera?.positionWC,
        observerSunCosZenith,
        moonHeight,
        Cartesian3.minimumComponent(
          (skyAtmosphere._ellipsoid || Ellipsoid.WGS84).radii,
        ),
      )
    : undefined;
  if (cache.moonViewMode !== moonViewMode) {
    cache.moonViewMode = moonViewMode;
    cache.moonViewTexture = undefined;
    perfMgr.invalidateMoonAtmosphereLUT();
  }

  if (!moonViewMode && enableDualLight && defined(moonDir)) {
    const lastMoon = cache.lastMoonDirection;
    // Paced, the moon tables wait 250 ms between re-bakes and are left alone
    // in bright daylight; otherwise they follow the moon at the sun's
    // threshold whatever the hour.
    const moonPaced =
      rebakePacing &&
      cache.lastMoonDispatchMs !== undefined &&
      nowLutMs - cache.lastMoonDispatchMs < 250.0;
    const brightDaylight =
      rebakePacing &&
      defined(observerSunCosZenith) &&
      observerSunCosZenith > 0.12;
    const moonDotThreshold = rebakePacing ? 0.999 : 0.9999;
    if (!lastMoon) {
      cache.lastMoonDirection = Cartesian3.clone(moonDir, new Cartesian3());
      if (rebakePacing) {
        cache.lastMoonDispatchMs = nowLutMs;
      }
      perfMgr.invalidateMoonAtmosphereLUT();
    } else if (!moonPaced && !brightDaylight) {
      const moonDot =
        lastMoon.x * moonDir.x +
        lastMoon.y * moonDir.y +
        lastMoon.z * moonDir.z;
      if (moonDot < moonDotThreshold) {
        Cartesian3.clone(moonDir, lastMoon);
        if (rebakePacing) {
          cache.lastMoonDispatchMs = nowLutMs;
        }
        perfMgr.invalidateMoonAtmosphereLUT();
      }
    }
  }

  // Resolve the LUT views so we can build the bind group. If perf manager
  // returns null we degrade to the placeholder path.
  const res = perfMgr.ensureAtmosphereLUTResources(device);
  if (!res) {
    if (!defined(cache.lutBindGroup)) {
      cache.lutBindGroup = device.createBindGroup({
        label: "SkyAtmosphere LUT bind group (placeholder)",
        layout: cache.lutBindGroupLayout,
        entries: [
          { binding: 0, resource: cache.lutSampler },
          { binding: 1, resource: cache.placeholderLutView },
          { binding: 2, resource: cache.placeholderLutView },
          { binding: 3, resource: cache.placeholderLutView },
          { binding: 4, resource: cache.placeholderLutView },
          // Multiple-scattering placeholder.
          { binding: 5, resource: cache.placeholderLutView },
          // Sky-view placeholder.
          { binding: 6, resource: cache.placeholderLutView },
        ],
      });
    }
    return {
      bindGroup: cache.lutBindGroup,
      useLut: false,
      msReady: false,
      skyViewReady: false,
    };
  }

  // Rebuild the real bind group when LUT views change. The performance
  // manager's cached views remain stable for the device lifetime, so this
  // happens at most once. Use the real multiple-scattering view when present
  // and keep the placeholder for partial implementations to preserve layout.
  const msView = res.multipleScatterView ?? cache.placeholderLutView;
  // Apply the same fallback for the sky-view texture.
  const skyViewView = res.skyViewView ?? cache.placeholderLutView;
  if (
    !defined(cache.lutBindGroup) ||
    cache.lutTransmittanceView !== res.transmittanceView ||
    cache.lutInscatterView !== res.inscatterView ||
    cache.lutMoonTransmittanceView !== res.moonTransmittanceView ||
    cache.lutMoonInscatterView !== res.moonInscatterView ||
    cache.lutMultipleScatterView !== msView ||
    cache.lutSkyViewView !== skyViewView
  ) {
    cache.lutBindGroup = device.createBindGroup({
      label: "SkyAtmosphere LUT bind group",
      layout: cache.lutBindGroupLayout,
      entries: [
        { binding: 0, resource: cache.lutSampler },
        { binding: 1, resource: res.transmittanceView },
        { binding: 2, resource: res.inscatterView },
        { binding: 3, resource: res.moonTransmittanceView },
        { binding: 4, resource: res.moonInscatterView },
        { binding: 5, resource: msView },
        { binding: 6, resource: skyViewView },
      ],
    });
    cache.lutTransmittanceView = res.transmittanceView;
    cache.lutInscatterView = res.inscatterView;
    cache.lutMoonTransmittanceView = res.moonTransmittanceView;
    cache.lutMoonInscatterView = res.moonInscatterView;
    cache.lutMultipleScatterView = msView;
    cache.lutSkyViewView = skyViewView;
  }

  // Both light bakes share one encoder and one queue submission.
  const sunDirty = consumeSolarBakeRequest(
    perfMgr,
    skyAtmosphere.multipleScattering === true && !hillaireModeNow,
    res.multipleScatterWritten,
    perfMgr._atmosphereLutResources ?? undefined,
  );
  const wantMoonView = defined(moonCosine);
  if (wantMoonView) {
    const zenithTolerance = Math.abs(moonCosine) < 0.15 ? 0.00465 / 16 : 0.002;
    const dMoonZenith = Math.abs(moonCosine - cache.moonViewZenith);
    const dMoonHeight = Math.abs(moonHeight - cache.moonViewHeight);
    const moonViewImmediate =
      sunDirty ||
      res.moonInscatterView !== cache.moonViewTexture ||
      !Number.isFinite(dMoonZenith) ||
      dMoonZenith > 0.03 ||
      dMoonHeight > 50;
    const moonViewPaced =
      rebakePacing &&
      !moonViewImmediate &&
      typeof cache.lastMoonDispatchMs === "number" &&
      nowLutMs - cache.lastMoonDispatchMs < 180.0;
    if (
      moonViewImmediate ||
      (!moonViewPaced && dMoonZenith > zenithTolerance)
    ) {
      perfMgr.invalidateMoonAtmosphereLUT();
    }
  } else {
    cache.moonViewTexture = undefined;
  }
  const moonDirty =
    (moonViewMode ? wantMoonView : enableDualLight && defined(moonDir)) &&
    perfMgr.shouldRecomputeMoonAtmosphereLUT();

  if (sunDirty || moonDirty) {
    const ellipsoid = skyAtmosphere._ellipsoid || Ellipsoid.WGS84;
    const innerRadius = Cartesian3.maximumComponent(ellipsoid.radii);
    const outerRadius = innerRadius * ATMOSPHERE_SCALE;
    const intensity = skyAtmosphere.atmosphereLightIntensity || 50.0;

    // The sky-view bake needs sun zenith relative to the camera's local up so
    // it can place the sun on its canonical meridian. Fall back to world z when
    // camera position is unavailable or degenerate.
    const camPos = frameState.camera?.positionWC;
    let sunCosZenith = sunDir.z;
    if (defined(camPos)) {
      const camMag = Cartesian3.magnitude(camPos);
      if (camMag > 1.0) {
        sunCosZenith =
          (sunDir.x * camPos.x + sunDir.y * camPos.y + sunDir.z * camPos.z) /
          camMag;
      }
    }
    // A sky whose observer is tracked bakes with the observer value its
    // invalidation compared.
    if (skyViewObserverActive && defined(observerSunCosZenith)) {
      sunCosZenith = observerSunCosZenith;
    }

    // Atmospheric conditions modulate coefficients before the LUT bake:
    //   humidity   (0..1, default 0.5) → mie scale (0.5 + humidity)
    //                 0.0 → 0.5× (very dry, sharp horizon)
    //                 0.5 → 1.0× (no change)
    //                 1.0 → 1.5× (humid haze, softer horizon)
    //   airQuality (0..2+, default 1.0) → rayleigh scale 1/airQuality
    //                 1.0 → 1.0× (clean air, full blue sky)
    //                 0.5 → 2.0× rayleigh (strong scattering)
    //                 2.0 → 0.5× rayleigh (washed out, dusty)
    // The coefficients are baked into the LUT once per direction
    // change, so the cost is amortized — switching weather presets
    // recomputes the LUT but per-frame cost stays at one texture sample.
    const ac = frameState.atmosphericConditions;
    const weather = ac && ac.weather ? ac.weather : undefined;
    const humidity =
      weather && typeof weather.humidity === "number" ? weather.humidity : 0.5;
    const airQuality =
      weather && typeof weather.airQuality === "number"
        ? weather.airQuality
        : 1.0;
    const mieScale = 0.5 + humidity;
    const rayleighScale = airQuality > 0.001 ? 1.0 / airQuality : 1000.0;

    // The tables bake from the renderer's constants unless the sky asks for
    // its own `atmosphere*` coefficients; a missing property then falls back
    // to the constant.
    const followSky = skyAtmosphere.lutFollowsAtmosphereCoefficients === true;
    const rayleighCoefSrc = followSky
      ? (skyAtmosphere.atmosphereRayleighCoefficient ??
        DEFAULT_RAYLEIGH_COEFFICIENT)
      : DEFAULT_RAYLEIGH_COEFFICIENT;
    const mieCoefSrc = followSky
      ? (skyAtmosphere.atmosphereMieCoefficient ?? DEFAULT_MIE_COEFFICIENT)
      : DEFAULT_MIE_COEFFICIENT;
    const rayleighScaleHeight = followSky
      ? (skyAtmosphere.atmosphereRayleighScaleHeight ??
        DEFAULT_RAYLEIGH_SCALE_HEIGHT)
      : DEFAULT_RAYLEIGH_SCALE_HEIGHT;
    const mieScaleHeight = followSky
      ? (skyAtmosphere.atmosphereMieScaleHeight ?? DEFAULT_MIE_SCALE_HEIGHT)
      : DEFAULT_MIE_SCALE_HEIGHT;
    const mieAnisotropy = followSky
      ? (skyAtmosphere.atmosphereMieAnisotropy ?? DEFAULT_MIE_ANISOTROPY)
      : DEFAULT_MIE_ANISOTROPY;

    const camHeight =
      frameState.camera?.positionCartographic?.height ??
      (defined(camPos)
        ? Math.max(0.0, Cartesian3.magnitude(camPos) - innerRadius)
        : 0.0);
    const observerAltitude =
      skyAtmosphere.altitudeAwareSkyView === true
        ? Math.max(0.0, camHeight)
        : 0.0;
    const groundAlbedo =
      typeof skyAtmosphere.groundAlbedo === "number"
        ? skyAtmosphere.groundAlbedo
        : 0.3;
    // `improvedMiePhase` and `multipleScattering` reach the tables (the
    // Draine phase and the spherical multiple-scattering gather) only when
    // the sky asks for the extended bake; otherwise they shape the visible
    // sky alone and the tables bake as without them.
    const extendedBake = skyAtmosphere.lutExtendedScattering === true;
    const improvedMiePhase =
      extendedBake && skyAtmosphere.improvedMiePhase === true;
    const sphericalMultiScatter =
      extendedBake && skyAtmosphere.multipleScattering === true;
    const rayleighDepolarization =
      extendedBake && typeof skyAtmosphere.rayleighDepolarization === "number"
        ? skyAtmosphere.rayleighDepolarization
        : 0.0;

    const rayleighCoefficient = [
      rayleighCoefSrc.x * rayleighScale,
      rayleighCoefSrc.y * rayleighScale,
      rayleighCoefSrc.z * rayleighScale,
    ];
    const mieCoefficient = [
      mieCoefSrc.x * mieScale,
      mieCoefSrc.y * mieScale,
      mieCoefSrc.z * mieScale,
    ];
    // Bake ozone into every table so sky view, aerial perspective, and fog
    // receive the same extinction as the inline march. A disabled gate supplies
    // a zero coefficient.
    const ozoneOn = skyAtmosphere.ozone === true;
    const ozoneCoefSrc =
      skyAtmosphere.atmosphereOzoneCoefficient ?? DEFAULT_OZONE_COEFFICIENT;
    const ozoneCoefficient = ozoneOn
      ? [ozoneCoefSrc.x, ozoneCoefSrc.y, ozoneCoefSrc.z]
      : [0.0, 0.0, 0.0];

    const encoder = device.createCommandEncoder({
      label: "SkyAtmosphere LUT dispatch",
    });

    let sunOk = true;
    let extOk = true;
    if (sunDirty) {
      const sunLutParams = {
        innerRadius,
        outerRadius,
        rayleighScaleHeight,
        mieScaleHeight,
        mieAnisotropy,
        intensity,
        rayleighCoefficient,
        mieCoefficient,
        sunDirection: [sunDir.x, sunDir.y, sunDir.z],
        // Observer-relative sun zenith for `computeSkyView`; other kernels
        // ignore this field.
        sunCosZenith,
        // Ozone extinction baked into the LUTs.
        ozoneCoefficient,
        observerAltitude,
        groundAlbedo,
        improvedMiePhase,
        sphericalMultiScatter,
        rayleighDepolarization,
      };
      if (hillaireModeNow) {
        // Hillaire (2020) path, taken only while `hillaireLut`,
        // `useScatteringLut` and `multipleScattering` are all set: bakes the
        // warped transmittance and the 32x32 Psi_ms table once per medium
        // change, then a 32-step sky view that looks both up instead of
        // marching.
        sunOk = perfMgr.dispatchAtmosphereHillaireLUT(
          encoder,
          device,
          sunLutParams,
        );
        extOk = sunOk;
        cache.hillaireIntegratedMs = sunOk;
      } else {
        cache.hillaireIntegratedMs = false;
        sunOk = perfMgr.dispatchAtmosphereLUT(
          encoder,
          device,
          sunLutParams,
          "sun",
        );
        // Chain multiple scattering and irradiance on the same encoder after a
        // successful sun bake. They consume the transmittance and
        // single-scattering outputs. The method check keeps partial performance
        // managers on the base LUT path.
        if (
          sunOk &&
          typeof perfMgr.dispatchAtmosphereExtendedLUT === "function"
        ) {
          // Only a sampled sky view retries a cold-start miss.
          extOk = perfMgr.dispatchAtmosphereExtendedLUT(
            encoder,
            device,
            skyAtmosphere.useScatteringLut === true,
          );
        }
      }
      // A failed bake is retried only while clouds are active; the base sky
      // path keeps the tables it has until the next invalidation.
      if (cloudsActive && (!sunOk || !extOk)) {
        perfMgr.invalidateAtmosphereLUT?.();
      }
    }

    if (moonDirty) {
      let moonOk;
      if (wantMoonView) {
        const topo = getSkyMoonDirection(frameState);
        moonOk =
          sunOk &&
          extOk &&
          perfMgr.dispatchMoonSkyView(
            encoder,
            device,
            [topo.x, topo.y, topo.z],
            moonCosine,
            moonHeight,
          );
        cache.moonViewTexture = moonOk ? res.moonInscatterView : undefined;
        if (moonOk) {
          cache.moonViewZenith = moonCosine;
          cache.moonViewHeight = moonHeight;
        }
      } else {
        moonOk = perfMgr.dispatchAtmosphereLUT(
          encoder,
          device,
          {
            innerRadius,
            outerRadius,
            rayleighScaleHeight,
            mieScaleHeight,
            mieAnisotropy,
            intensity,
            rayleighCoefficient,
            mieCoefficient,
            sunDirection: [moonDir.x, moonDir.y, moonDir.z],
            // Use the same ozone extinction for the moon LUT.
            ozoneCoefficient,
            observerAltitude,
            groundAlbedo,
            improvedMiePhase,
            sphericalMultiScatter,
            rayleighDepolarization,
          },
          "moon",
        );
      }
      if (!moonOk) {
        // Retry a failed cloud or lunar sky view. The legacy sky alone
        // waits for the next light change.
        if (cloudsActive || wantMoonView) {
          perfMgr.invalidateMoonAtmosphereLUT?.();
        }
      } else if (rebakePacing) {
        cache.lastMoonDispatchMs =
          typeof performance !== "undefined" ? performance.now() : Date.now();
      }
    }

    const sunComplete = sunOk && extOk;
    const lutCommandBuffer = encoder.finish();
    const ctx = frameState.context;
    // The bake joins the frame's one submit only where the context was created
    // with `singleFrameSubmit`; otherwise, and when no frame encoder is
    // active, it is submitted at once.
    if (
      ctx?._options?.singleFrameSubmit !== true ||
      typeof ctx.enqueuePreFrameCommandBuffer !== "function" ||
      !ctx.enqueuePreFrameCommandBuffer(lutCommandBuffer)
    ) {
      device.queue.submit([lutCommandBuffer]);
    }
    // With clouds active only a successful sun bake, extended tables included,
    // publishes the sky view, and it records the observer elevation it was
    // baked for; a moon-only bake leaves an unpublished sun bake to retry.
    // Without clouds the sun bake's own result publishes, as on the base path.
    if (cloudsActive ? sunDirty && sunComplete : sunOk) {
      cache.lutReady = true;
      // A Moon-only update leaves both the solar clock and its observer
      // elevation at the last successful solar dispatch.
      if (sunDirty) {
        if (rebakePacing) {
          // The observer can force a solar bake before the direction hold
          // expires. Compare the next turn with the light actually baked.
          Cartesian3.clone(sunDir, cache.lastSunDirection);
          cache.lastLutDispatchMs =
            typeof performance !== "undefined" ? performance.now() : Date.now();
        }
        if (skyViewObserverActive) {
          cache.lastSkyViewSunCosZenith = sunCosZenith;
        }
      }
    }
  }

  // Multiple scattering is ready only after a successful sun bake and binding
  // of its real view. Track it separately because the legacy inscatter lookup
  // remains disabled for the visible sky.
  const msReady =
    cache.lutReady === true &&
    defined(res.multipleScatterView) &&
    cache.lutMultipleScatterView === res.multipleScatterView;
  // Sky view is ready only after the sun bake and binding of its real view. It
  // is independent of the disabled legacy-inscatter lookup.
  const skyViewReady =
    cache.lutReady === true &&
    defined(res.skyViewView) &&
    cache.lutSkyViewView === res.skyViewView;
  return {
    bindGroup: cache.lutBindGroup,
    useLut: cache.lutReady === true,
    msReady,
    skyViewReady,
    moonSkyViewReady:
      wantMoonView &&
      defined(cache.moonViewTexture) &&
      cache.moonViewTexture === res.moonInscatterView,
    hillaireIntegratedMs: cache.hillaireIntegratedMs === true,
  };
}

/**
 * Packs atmosphere uniform data.
 * @private
 */
function packUniforms(
  uniformData,
  frameState,
  skyAtmosphere,
  useLut,
  multipleScatteringEnabled = false,
  useSkyViewLut = false,
  improvedMiePhase = false,
  dualLightInline = false,
  ozoneEnabled = false,
  moonSkyViewReady = false,
) {
  const camera = frameState.camera;

  // Build the band-specific projection with the context-owned convention.
  // This keeps split-screen contexts independent while preserving the
  // atmosphere's current-frustum near/far depth mapping.
  const off = camera.frustum.offCenterFrustum ?? camera.frustum;
  // Use the current multi-frustum band's near/far instead of the full camera
  // frustum range. The sky shell renders inside the frustum loop on the far
  // band (`i === 0`); later globe tiles in that band write depth normalized to
  // the band's near/far through `_updateFrustumUniforms`. If the shell uses
  // the full `camera.frustum.near/far`, sky and globe depth are computed from
  // different mappings of physical distance to NDC z. The mismatch produces
  // a dark line where the sky shell wraps in front of the globe silhouette.
  //
  // `_updateFrustumUniforms → updateFrustum` sets the Cartesian2
  // `uniformState.currentFrustum` for each band. Fall back to the full
  // frustum when unavailable. In a single-frustum scene it matches the
  // camera's near/far and is a no-op; in a multi-frustum scene it keeps
  // sky-shell and per-band globe depth consistent at the silhouette.
  const us = frameState.context?.uniformState;
  const bandNear = us?.currentFrustum?.x ?? off.near;
  const bandFar = us?.currentFrustum?.y ?? off.far;
  Matrix4.computePerspectiveOffCenter(
    off.left,
    off.right,
    off.bottom,
    off.top,
    bandNear,
    bandFar,
    scratchProjectionWebGPU,
    frameState.context.clipSpaceConvention,
  );

  Matrix4.multiply(camera.viewMatrix, Matrix4.IDENTITY, scratchModelView);
  Matrix4.clone(scratchModelView, scratchMVRTE);
  scratchMVRTE[12] = 0.0;
  scratchMVRTE[13] = 0.0;
  scratchMVRTE[14] = 0.0;
  Matrix4.multiply(scratchProjectionWebGPU, scratchMVRTE, scratchMVPRTE);

  // mvpRelativeToEye (16 floats at offset 0)
  Matrix4.pack(scratchMVPRTE, uniformData, 0);

  const sdrDitherStrength =
    typeof skyAtmosphere.ditherStrength === "number" &&
    skyAtmosphere.ditherStrength > 0.0
      ? skyAtmosphere.ditherStrength
      : frameState.ditherEnabled === true
        ? 1.0
        : 0.0;
  const rayMarchJitterStrength =
    typeof skyAtmosphere.rayMarchJitterStrength === "number"
      ? skyAtmosphere.rayMarchJitterStrength
      : 0.0;
  const refractionEnabled =
    skyAtmosphere.horizonRefraction === true ? 1.0 : 0.0;
  const earthShadowTwilightStrength =
    typeof skyAtmosphere.earthShadowTwilightStrength === "number"
      ? skyAtmosphere.earthShadowTwilightStrength
      : 0.0;
  const airglowIntensity =
    typeof skyAtmosphere.airglowIntensity === "number"
      ? skyAtmosphere.airglowIntensity
      : 0.0;
  const zodiacalIntensity =
    typeof skyAtmosphere.zodiacalIntensity === "number"
      ? skyAtmosphere.zodiacalIntensity
      : 0.0;
  const aerosolNoiseStrength =
    typeof skyAtmosphere.aerosolNoiseStrength === "number"
      ? skyAtmosphere.aerosolNoiseStrength
      : 0.0;
  // Rayleigh depolarization belongs to the extended scattering the sky opts
  // into with `lutExtendedScattering`; otherwise the word stays 0.
  const rayleighDepolarization =
    skyAtmosphere.lutExtendedScattering === true &&
    typeof skyAtmosphere.rayleighDepolarization === "number"
      ? skyAtmosphere.rayleighDepolarization
      : 0.0;

  // encodedCameraHigh/Low + sdrDitherStrength / rayMarchJitterStrength
  EncodedCartesian3.fromCartesian(camera.positionWC, scratchEncodedCamera);
  uniformData[16] = scratchEncodedCamera.high.x;
  uniformData[17] = scratchEncodedCamera.high.y;
  uniformData[18] = scratchEncodedCamera.high.z;
  uniformData[19] = sdrDitherStrength;
  uniformData[20] = scratchEncodedCamera.low.x;
  uniformData[21] = scratchEncodedCamera.low.y;
  uniformData[22] = scratchEncodedCamera.low.z;
  uniformData[23] = rayMarchJitterStrength;

  // cameraPositionWC + horizon refraction enable flag
  uniformData[24] = camera.positionWC.x;
  uniformData[25] = camera.positionWC.y;
  uniformData[26] = camera.positionWC.z;
  uniformData[27] = refractionEnabled;

  // Resolve the dynamic-lighting enum from the `SkyAtmosphere` instance, where
  // `Scene.updateEnvironment` stores the value selected from scene and globe
  // state. Sky scattering coefficients remain instance-owned. `SCENE_LIGHT`
  // uses the scene direction; `NONE` and `SUNLIGHT` use the astronomical sun.
  // `LEGACY_OVERHEAD` derives local up per fragment in the shader.
  const dynamicLighting = resolveSkyDynamicLighting(skyAtmosphere, frameState);
  const useSceneLight = dynamicLighting === 1;
  const uniformState = frameState.context?.uniformState;
  const sceneLightWC = uniformState?.lightDirectionWC;
  const sunDir =
    useSceneLight && defined(sceneLightWC)
      ? sceneLightWC
      : defined(frameState.sunDirectionWC)
        ? frameState.sunDirectionWC
        : Cartesian3.UNIT_Z;
  uniformData[28] = sunDir.x;
  uniformData[29] = sunDir.y;
  uniformData[30] = sunDir.z;
  uniformData[31] = earthShadowTwilightStrength;

  // Pack WebGL's scattering-shell geometry and the dynamic-lighting enum:
  //
  //   radiusAdjust = (radiiDiff / 4) + distanceAdjust(eyeHeight)
  //   atmosphereInnerRadius = (|cameraWC| - eyeHeight) - radiusAdjust
  //   atmosphereOuterRadius = atmosphereInnerRadius + 111e3
  //
  // The radius adjustment aligns density height with WebGL. The `.w` slot
  // carries `czm_eyeHeight + atmosphereInnerRadius` for altitude opacity,
  // while the 1.025 ellipsoid scale controls only rasterized shell coverage.
  const ellipsoid = skyAtmosphere._ellipsoid || Ellipsoid.WGS84;
  const maxRadius = Cartesian3.maximumComponent(ellipsoid.radii);
  const camDist = Cartesian3.magnitude(camera.positionWC);
  const eyeHeight = camera.positionCartographic?.height ?? camDist - maxRadius;
  const radiiDiff = ellipsoid.radii.x - ellipsoid.radii.z;
  const distanceAdjustMin = maxRadius / 4.0;
  const distanceAdjustMax = maxRadius;
  const distanceAdjustT = Math.min(
    1.0,
    Math.max(
      0.0,
      (eyeHeight - distanceAdjustMin) / (distanceAdjustMax - distanceAdjustMin),
    ),
  );
  const radiusAdjust = radiiDiff / 4.0 + (radiiDiff / 2.0) * distanceAdjustT;
  const innerRadius = camDist - eyeHeight - radiusAdjust;
  const outerRadius = innerRadius + ATMOSPHERE_THICKNESS;
  uniformData[32] = innerRadius;
  uniformData[33] = outerRadius;
  uniformData[34] = dynamicLighting;
  uniformData[35] = eyeHeight + innerRadius;

  // Read visible-sky scale heights and anisotropy from the instance, matching
  // WebGL and honoring user configuration. The legacy inscatter bake retains
  // its established constants because non-sky fog consumers depend on that
  // mapping and tuning.
  uniformData[36] =
    skyAtmosphere.atmosphereRayleighScaleHeight ??
    DEFAULT_RAYLEIGH_SCALE_HEIGHT;
  uniformData[37] =
    skyAtmosphere.atmosphereMieScaleHeight ?? DEFAULT_MIE_SCALE_HEIGHT;
  uniformData[38] =
    skyAtmosphere.atmosphereMieAnisotropy ?? DEFAULT_MIE_ANISOTROPY;
  // Match `SkyAtmosphere.js` by applying the instance's eclipse light factor to
  // inline-scattering intensity. `SkyAtmosphere.update` refreshes the factor;
  // it is exactly one outside an eclipse.
  //
  // Do not multiply the LUT bake input. Its invalidation follows sun direction,
  // which barely moves during an eclipse, so baking the transient factor could
  // retain stale dimming after totality.
  uniformData[39] =
    (skyAtmosphere.atmosphereLightIntensity || 50.0) *
    (skyAtmosphere._eclipseLightFactor ?? 1.0);

  // hsbShift + useLut flag (replaces _pad4 — see SkyAtmosphere.wgsl Uniforms)
  uniformData[40] = skyAtmosphere.hueShift || 0.0;
  uniformData[41] = skyAtmosphere.saturationShift || 0.0;
  uniformData[42] = skyAtmosphere.brightnessShift || 0.0;
  uniformData[43] = useLut ? 1.0 : 0.0;

  // Apply the bake's humidity and air-quality scaling to inline coefficients as
  // well. This keeps atmospheric character stable when orbital cameras cross
  // from LUT sampling to ray marching.
  const acRT = frameState.atmosphericConditions;
  const weatherRT = acRT && acRT.weather ? acRT.weather : undefined;
  const humidityRT =
    weatherRT && typeof weatherRT.humidity === "number"
      ? weatherRT.humidity
      : 0.5;
  const airQualityRT =
    weatherRT && typeof weatherRT.airQuality === "number"
      ? weatherRT.airQuality
      : 1.0;
  const mieScaleRT = 0.5 + humidityRT;
  const rayleighScaleRT = airQualityRT > 0.001 ? 1.0 / airQualityRT : 1000.0;

  // Read instance coefficients to match WebGL and honor user configuration.
  // Default humidity and air quality leave the weather scale neutral.
  const rayleighCoefRT =
    skyAtmosphere.atmosphereRayleighCoefficient ?? DEFAULT_RAYLEIGH_COEFFICIENT;
  const mieCoefRT =
    skyAtmosphere.atmosphereMieCoefficient ?? DEFAULT_MIE_COEFFICIENT;
  uniformData[44] = rayleighCoefRT.x * rayleighScaleRT;
  uniformData[45] = rayleighCoefRT.y * rayleighScaleRT;
  uniformData[46] = rayleighCoefRT.z * rayleighScaleRT;
  uniformData[47] = airglowIntensity;

  // mieCoefficient (humidity-scaled — see comment above).
  uniformData[48] = mieCoefRT.x * mieScaleRT;
  uniformData[49] = mieCoefRT.y * mieScaleRT;
  uniformData[50] = mieCoefRT.z * mieScaleRT;
  uniformData[51] = zodiacalIntensity;

  // Debug controls. Read from frame state so a scene property can toggle the
  // diagnostic. Layout matches `SkyAtmosphere.wgsl`:
  //   x: disableScattering — bypass Rayleigh+Mie, emit flat magenta
  //   y: multipleScatteringEnabled — add the precomputed higher-order term.
  //      The renderer sets it only when requested and the LUT is ready.
  //   z: useSkyViewLut — select the separate sun-relative table.
  //   w: temporalJitterPhase (only non-zero when rayMarchJitterStrength > 0)
  uniformData[52] = frameState.debugDisableAtmosphereScattering ? 1.0 : 0.0;
  uniformData[53] = multipleScatteringEnabled ? 1.0 : 0.0;
  uniformData[54] = useSkyViewLut ? 1.0 : 0.0;
  uniformData[55] =
    rayMarchJitterStrength > 0.0 && typeof frameState.frameNumber === "number"
      ? frameState.frameNumber % 64
      : 0.0;

  // Dual-light atmosphere inputs. `moonDirectionWC` occupies offsets 56-59.
  // Use positive z before a moon update so the shader never reads
  // uninitialized vector data.
  const moonDir = defined(frameState.moonDirectionWC)
    ? (getSkyMoonDirection(frameState) ?? { x: 0, y: 0, z: 1 })
    : { x: 0, y: 0, z: 1 };
  uniformData[56] = moonDir.x;
  uniformData[57] = moonDir.y;
  uniformData[58] = moonDir.z;
  uniformData[59] = aerosolNoiseStrength;

  // `dualLightControl` packs enablement, moon phase, and intensity scale. Scene
  // lighting owns the parity-off default; the LUT branch also requires a moon
  // direction and available lookup resources. The 0.05 fallback intensity
  // keeps full-moon scattering far below daylight.
  const acLighting =
    frameState.atmosphericConditions &&
    frameState.atmosphericConditions.lighting
      ? frameState.atmosphericConditions.lighting
      : undefined;
  const enableDual =
    !!acLighting &&
    acLighting.enableDualLightAtmosphere !== false &&
    defined(frameState.moonDirectionWC) &&
    useLut === true;
  uniformData[60] = enableDual ? 1.0 : 0.0;
  uniformData[61] = frameState.moonPhaseFraction ?? 1.0;
  uniformData[62] = acLighting?.moonIntensity ?? 0.05;
  uniformData[63] =
    skyAtmosphere.linearHdrOutput === true ||
    (frameState.unifiedLinearHdr === true &&
      frameState.highDynamicRange === true)
      ? 1.0
      : 0.0;

  // Pack world-space wind direction and metres-per-second speed from
  // atmospheric weather. This shader reserves but does not consume the
  // values; a positive-z direction and zero speed encode a calm state without
  // uninitialized data.
  const acWeather =
    frameState.atmosphericConditions && frameState.atmosphericConditions.weather
      ? frameState.atmosphericConditions.weather
      : undefined;
  const windDir = acWeather?.windDirection;
  uniformData[64] = windDir?.x ?? 0.0;
  uniformData[65] = windDir?.y ?? 0.0;
  uniformData[66] = windDir?.z ?? 1.0;
  uniformData[67] = acWeather?.windSpeed ?? 0.0;

  // Fullscreen-sky path — inverseProjection @68, inverseView @84. Same source
  // the cloud renderer's getWorldRay uses (uniformState), so the reconstructed
  // ray matches that proven path. Identity fallback on the first frame.
  const us2 = frameState.context?.uniformState;
  if (defined(us2?.inverseProjection)) {
    Matrix4.pack(us2.inverseProjection, uniformData, 68);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 68);
  }
  if (defined(us2?.inverseView)) {
    Matrix4.pack(us2.inverseView, uniformData, 84);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 84);
  }

  // `atmosControl` at offset 100 gates improved Mie phase, inline dual light,
  // ozone, and translucent-globe scattering. Zero leaves each branch inactive.
  uniformData[100] = improvedMiePhase ? 1.0 : 0.0;
  uniformData[101] = dualLightInline ? 1.0 : 0.0;
  uniformData[102] = ozoneEnabled ? 1.0 : 0.0;
  // Mirror WebGL's `GLOBE_TRANSLUCENT` branch. Rays through a translucent globe
  // use the dark distance-faded horizon gradient instead of full scattering,
  // preventing daylight blue from flooding the see-through planet disk.
  uniformData[103] =
    frameState.globeTranslucencyState &&
    frameState.globeTranslucencyState.translucent
      ? 1.0
      : 0.0;

  // ozoneCoefficient @104 (+ pad @107). Only non-zero when the inline ozone
  // gate (atmosControl.z) is on; zeroed otherwise so the inline march's
  // extinction exp() is identity even if the flag word were misread.
  const ozoneCoef = ozoneEnabled
    ? (skyAtmosphere.atmosphereOzoneCoefficient ?? DEFAULT_OZONE_COEFFICIENT)
    : Cartesian3.ZERO;
  uniformData[104] = ozoneCoef.x;
  uniformData[105] = ozoneCoef.y;
  uniformData[106] = ozoneCoef.z;
  uniformData[107] = rayleighDepolarization;

  packSkyMoonlight(
    uniformData,
    frameState,
    useSkyViewLut && dynamicLighting === 2,
    dualLightInline,
    moonSkyViewReady,
  );
  uniformData[111] =
    typeof skyAtmosphere.milkyWayIntensity === "number"
      ? skyAtmosphere.milkyWayIntensity
      : 0.0;

  // `eclipseControl` at offset 116 carries the horizon-twilight gain. Both
  // backends read the value refreshed by `SkyAtmosphere.update`; zero skips the
  // shader contribution outside totality.
  uniformData[116] = skyAtmosphere._eclipseHorizonTwilight ?? 0.0;
  uniformData[117] = 0.0;
  uniformData[118] = 0.0;
  uniformData[119] = 0.0;

  // `ellipsoidInverseRadiiSquared` at offset 120 supplies the gradient used for
  // geodetic up in the horizon-twilight block. Use the same active ellipsoid as
  // shell geometry and scattering radii.
  const inverseRadiiSquared = ellipsoid.oneOverRadiiSquared;
  uniformData[120] = inverseRadiiSquared.x;
  uniformData[121] = inverseRadiiSquared.y;
  uniformData[122] = inverseRadiiSquared.z;
  uniformData[123] = 0.0;
}

/**
 * Updates or creates WebGPU draw commands for SkyAtmosphere.
 * @param {SkyAtmosphere} skyAtmosphere
 * @param {FrameState} frameState
 * @returns {WebGPUDrawCommand|undefined} The cached environment command.
 */
function updateWebGPUSkyAtmosphere(skyAtmosphere, frameState) {
  //>>includeStart('debug', pragmas.debug);
  // Diagnostic — one-shot log covering the early-exit reasons so we can
  // tell why `envState.isSkyAtmosphereVisible` stays false in the EnvInject
  // log. Fires once per renderer instance; won't spam.
  const globalScope = /** @type {any} */ (globalThis);
  if (!globalScope.__skyAtmoDiagLogged) {
    globalScope.__skyAtmoDiagLogged = true;
    console.log(
      `[WebGPU:SkyAtmo] update entry — show=${skyAtmosphere.show} ` +
        `mode=${frameState.mode} renderPass=${frameState.passes?.render} ` +
        `hasContext=${!!frameState.context} ` +
        `hasDevice=${!!frameState.context?.device}`,
    );
  }
  //>>includeEnd('debug');

  if (!skyAtmosphere.show) {
    return;
  }

  const context = frameState.context;
  const device = context.device;

  //>>includeStart('debug', pragmas.debug);
  if (!globalScope.__skyAtmoDiagPushLogged) {
    globalScope.__skyAtmoDiagPushLogged = true;
    console.log(
      `[WebGPU:SkyAtmo] past show check — hasPipeline=${!!skyAtmosphere._webgpuCache?.pipeline} ` +
        `presentationFormat=${context.presentationFormat} ` +
        `depthFormat=${context.depthFormat}`,
    );
  }
  //>>includeEnd('debug');

  // The cache hangs off the Scene-side SkyAtmosphere, which survives a
  // device-loss recovery. Its LUT-view comparisons below already notice when
  // the performance manager hands back views from a replacement device, but
  // the sampler, the 1x1 placeholder texture and the bind-group layouts are
  // built once behind presence-only guards — so the rebuilt bind group would
  // mix live views with dead-device entries. Drop the whole cache instead.
  const existingCache = skyAtmosphere._webgpuCache;
  if (
    defined(existingCache) &&
    defined(existingCache.device) &&
    shouldRebuildForDevice(existingCache, device)
  ) {
    try {
      destroyWebGPUSkyAtmosphereResources(skyAtmosphere);
    } catch (e) {
      // A lost device can reject native teardown; the cache slot still clears
      // below so the replacement device gets freshly built resources.
      skyAtmosphere._webgpuCache = undefined;
      //>>includeStart('debug', pragmas.debug);
      console.warn("[WebGPU:SkyAtmo] stale-device teardown failed:", e);
      //>>includeEnd('debug');
    }
  }
  if (!defined(skyAtmosphere._webgpuCache)) {
    skyAtmosphere._webgpuCache = {};
  }
  const cache = skyAtmosphere._webgpuCache;
  cache.device = device;

  // Invalidate cached pipelines when HDR or MSAA changes the scene target
  // generation. A pipeline retains its fragment format and would be invalid
  // against the recreated framebuffer; generation checks avoid rebuilds once
  // the format stabilizes.
  const currentGen = context._scenePipelineFormatGeneration ?? 0;
  if (
    defined(cache.pipeline) &&
    cache._pipelineFormatGeneration !== currentGen
  ) {
    cache.pipeline = undefined;
    cache.fullscreenPipeline = undefined;
    cache._pipelinePending = false;
    cache._pipelineFailed = false;
    // Commands hold direct pipeline references and must rebuild with it.
    cache.command = undefined;
    cache.fullscreenCommand = undefined;
    // Bind groups target the recreated layouts, so clear both references and
    // let the normal setup branch rebuild them.
    cache.bindGroup = undefined;
    cache.bindGroupLayout = undefined;
    cache.lutBindGroupLayout = undefined;
  }

  // Create pipeline once (asynchronously when supported by the GPUDevice)
  if (!defined(cache.pipeline) || !defined(cache.fullscreenPipeline)) {
    if (cache._pipelineFailed) {
      return;
    }
    if (cache._pipelinePending) {
      return;
    }
    try {
      const shaderCode = getShaderSource();
      const format = context.scenePipelineFormat || "bgra8unorm";
      const depthFmt = context.depthFormat || "depth24plus-stencil8";
      const sampleCount = context._msaaSamples ?? 1;
      const result = createPipeline(
        device,
        shaderCode,
        format,
        depthFmt,
        sampleCount,
      );
      cache.bindGroupLayout = result.bindGroupLayout;
      cache.lutBindGroupLayout = result.lutBindGroupLayout;
      const resultFs = createPipeline(
        device,
        shaderCode,
        format,
        depthFmt,
        sampleCount,
        true,
        result.bindGroupLayout,
        result.lutBindGroupLayout,
      );
      cache._pipelineFormatGeneration = currentGen;
      if (result.pipelinePromise && resultFs.pipelinePromise) {
        cache._pipelinePending = true;
        const kickGen = currentGen;
        const kickDevice = device;
        Promise.all([result.pipelinePromise, resultFs.pipelinePromise])
          .then(([shellPipe, fsPipe]) => {
            if (
              cache.device === kickDevice &&
              cache._pipelineFormatGeneration === kickGen
            ) {
              cache.pipeline = shellPipe;
              cache.fullscreenPipeline = fsPipe;
              cache._pipelinePending = false;
            }
          })
          .catch((e) => {
            if (
              cache.device === kickDevice &&
              cache._pipelineFormatGeneration === kickGen
            ) {
              console.error(
                `[WebGPU:SkyAtmosphere] pipeline creation failed: ${e?.message ?? e}. ` +
                  `Sky atmosphere will not render. Check shader compile errors above.`,
              );
              cache._pipelinePending = false;
              cache._pipelineFailed = true;
            }
          });
        return;
      }
      cache.pipeline = result.pipeline;
      cache.fullscreenPipeline = resultFs.pipeline;
    } catch (e) {
      console.error(
        `[WebGPU:SkyAtmosphere] pipeline creation failed: ${e?.message ?? e}. ` +
          `Sky atmosphere will not render. Check shader compile errors above.`,
      );
      cache._pipelineFailed = true;
      return;
    }
  }
  if (cache._pipelineFailed) {
    return;
  }

  // Create geometry once
  if (!defined(cache.vertexBuffer)) {
    const ellipsoid = skyAtmosphere._ellipsoid || Ellipsoid.WGS84;
    const geo = generateAtmosphereGeometry(ellipsoid, ATMOSPHERE_SCALE, 64, 64);
    cache.vertexBuffer = WebGPUBuffer.createVertexBuffer(
      device,
      geo.positions,
      "SkyAtmosphere vertices",
    );

    cache.indexBuffer = WebGPUBuffer.createIndexBuffer(
      device,
      geo.indices,
      "SkyAtmosphere indices",
    );
    cache.indexCount = geo.indexCount;
  }

  // Uniform buffer
  if (!defined(cache.uniformBuffer)) {
    cache.uniformBuffer = WebGPUBuffer.createUniformBuffer(
      device,
      UNIFORM_BUFFER_SIZE,
      undefined,
      "SkyAtmosphere uniforms",
    );
    cache.uniformData = new Float32Array(UNIFORM_BUFFER_SIZE / 4);
  }
  // Create the bind group independently from its buffer so pipeline
  // invalidation can rebuild the group without reallocating GPU memory.
  if (!defined(cache.bindGroup)) {
    cache.bindGroup = device.createBindGroup({
      layout: cache.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: cache.uniformBuffer.buffer } },
      ],
    });
  }

  // Resolve / dispatch the LUT and obtain the group-1 binding. Returns a
  // placeholder bind group + useLut=false on devices without compute, so
  // the pipeline layout stays stable across backend capability tiers.
  const lutInfo = ensureLutBindGroup(
    cache,
    context,
    device,
    frameState,
    skyAtmosphere,
  );

  // The separate sun-relative sky-view lookup also requires an explicit
  // option and a ready texture; otherwise the inline march remains active.
  const useSkyViewLut =
    skyAtmosphere.useScatteringLut === true && lutInfo.skyViewReady === true;
  // When Hillaire's fast SkyView already integrated 32x32 Psi_ms per step,
  // suppress the legacy post-hoc 256x128 MS_SCALE=0.06 add so MS isn't doubled.
  const multipleScatteringEnabled =
    skyAtmosphere.multipleScattering === true &&
    lutInfo.msReady === true &&
    !(useSkyViewLut && lutInfo.hillaireIntegratedMs === true);
  // Optional atmosphere-physics flags map directly to independent WGSL gates.
  const improvedMiePhase = skyAtmosphere.improvedMiePhase === true;
  const dualLightInline = skyAtmosphere.dualLightInline === true;
  const ozoneEnabled = skyAtmosphere.ozone === true;
  packUniforms(
    cache.uniformData,
    frameState,
    skyAtmosphere,
    ENABLE_SKY_INSCATTER_LUT && lutInfo.useLut,
    multipleScatteringEnabled,
    useSkyViewLut,
    improvedMiePhase,
    dualLightInline,
    ozoneEnabled,
    lutInfo.moonSkyViewReady,
  );
  device.queue.writeBuffer(
    cache.uniformBuffer.buffer,
    0,
    cache.uniformData.buffer,
    0,
    UNIFORM_BUFFER_SIZE,
  );

  // The view-independent option draws a fullscreen triangle and reconstructs
  // each ray in the shader. It covers the sky at every altitude without the
  // shell mesh's ground-view gap and shares the shell's uniforms and LUT group.
  const upperGlowActive =
    (typeof skyAtmosphere.airglowIntensity === "number" &&
      skyAtmosphere.airglowIntensity > 0) ||
    (typeof skyAtmosphere.zodiacalIntensity === "number" &&
      skyAtmosphere.zodiacalIntensity > 0) ||
    (typeof skyAtmosphere.milkyWayIntensity === "number" &&
      skyAtmosphere.milkyWayIntensity > 0);
  if (
    (skyAtmosphere._webgpuFullscreen === true || upperGlowActive) &&
    defined(cache.fullscreenPipeline)
  ) {
    if (!defined(cache.fullscreenCommand)) {
      cache.fullscreenCommand = new WebGPUDrawCommand({
        pipeline: cache.fullscreenPipeline,
        bindGroups: [cache.bindGroup, lutInfo.bindGroup],
        vertexBuffers: [], // verts come from @builtin(vertex_index)
        vertexCount: 3,
        pass: Pass.ENVIRONMENT,
        owner: skyAtmosphere,
      });
    } else if (cache.fullscreenCommand.bindGroups[1] !== lutInfo.bindGroup) {
      cache.fullscreenCommand.bindGroups[1] = lutInfo.bindGroup;
    }
    return cache.fullscreenCommand;
  }

  // Create or reuse command. Group 1 (LUTs) may swap from placeholder to
  // real after the first dispatch — keep the command in sync.
  if (!defined(cache.command)) {
    cache.command = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup, lutInfo.bindGroup],
      vertexBuffers: [cache.vertexBuffer],
      indexBuffer: cache.indexBuffer,
      indexCount: cache.indexCount,
      indexFormat: "uint16",
      pass: Pass.ENVIRONMENT,
      owner: skyAtmosphere,
    });
  } else if (cache.command.bindGroups[1] !== lutInfo.bindGroup) {
    cache.command.bindGroups[1] = lutInfo.bindGroup;
  }

  //>>includeStart('debug', pragmas.debug);
  if (!globalScope.__skyAtmoDiagFinalLogged) {
    globalScope.__skyAtmoDiagFinalLogged = true;
    console.log(
      `[WebGPU:SkyAtmo] command ready — indexCount=${cache.indexCount}`,
    );
  }
  //>>includeEnd('debug');
  return cache.command;
}

/**
 * Destroys WebGPU resources.
 * @param {SkyAtmosphere} skyAtmosphere
 */
function destroyWebGPUSkyAtmosphereResources(skyAtmosphere) {
  const cache = skyAtmosphere._webgpuCache;
  if (!defined(cache)) {
    return;
  }
  if (defined(cache.vertexBuffer)) {
    cache.vertexBuffer.destroy();
  }
  if (defined(cache.indexBuffer)) {
    cache.indexBuffer.destroy();
  }
  if (defined(cache.uniformBuffer)) {
    cache.uniformBuffer.destroy();
  }
  if (defined(cache.placeholderLutTexture)) {
    cache.placeholderLutTexture.destroy();
  }
  skyAtmosphere._webgpuCache = undefined;
}

/**
 * Feature renderer class for SkyAtmosphere.
 * Wraps the module-level functions to match the feature renderer interface.
 * @private
 */
class WebGPUSkyAtmosphereRenderer {
  update(skyAtmosphere, frameState) {
    return updateWebGPUSkyAtmosphere(skyAtmosphere, frameState);
  }

  destroy(skyAtmosphere) {
    destroyWebGPUSkyAtmosphereResources(skyAtmosphere);
  }
}

export {
  WebGPUSkyAtmosphereRenderer,
  updateWebGPUSkyAtmosphere,
  destroyWebGPUSkyAtmosphereResources,
};

export default WebGPUSkyAtmosphereRenderer;
