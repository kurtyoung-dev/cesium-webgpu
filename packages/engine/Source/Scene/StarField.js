import {
  Cartesian3,
  Ellipsoid,
  JulianDate,
  Matrix3,
  defined,
  destroyObject,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import {
  computeAtmosphereExtinctionCached,
  createAtmosphereExtinctionCache,
} from "./computeAtmosphereExtinction.js";
import SceneMode from "./SceneMode.js";
import {
  SOLAR_GLARE_ANGULAR_CORE,
  SOLAR_GLARE_ANGULAR_PEDESTAL,
  SOLAR_GLARE_ANGULAR_SUPPORT,
} from "./SolarDiscModel.js";
import {
  computeStarBrightnessModulation,
  computeStarDayFade,
  loadBrightStarCatalog,
  STAR_MODULATION_INFLECTION,
  STAR_MODULATION_STEEPNESS,
} from "./StarFieldMath.js";

/**
 * A real bright-star catalog starfield.
 *
 * Renders the brightest stars from the Yale Bright Star Catalog
 * ({@link BrightStarCatalog}) as HDR point sprites placed at their actual
 * J2000 right-ascension / declination, sized + colored by visual
 * magnitude (Pogson scale) and B−V color index. On WebGPU the points are
 * drawn additively into the scene framebuffer so the existing bloom
 * post-process makes the brightest stars glow — augmenting the static
 * {@link SkyBox} star cubemap with physically-placed, time-correct stars.
 *
 * This object is backend-agnostic: it owns no GPU resources and never
 * imports from `Renderer/WebGPU/`. All backend-specific work happens in
 * the {@link FeatureRendererKey.STAR_FIELD} feature renderer, accessed
 * through the {@link GraphicsContext} — `WebGPUStarFieldRenderer` (WGSL)
 * on WebGPU and `WebGLStarFieldRenderer` (GLSL) on WebGL, both consuming
 * the same backend-neutral catalog + math (`Scene/StarFieldMath`). On a
 * backend with no STAR_FIELD renderer registered, `update` is a no-op and
 * the static SkyBox cubemap stars remain the only starfield.
 *
 * Typically not constructed directly — {@link SkyBox} owns a StarField
 * instance and drives its update. Toggle via `scene.skyBox.starField.show`.
 *
 * @alias StarField
 * @constructor
 *
 * @param {object} [options] Object with the following properties:
 * @param {boolean} [options.show=true] Whether the starfield is drawn.
 * @param {number} [options.intensity=1.0] Global brightness multiplier
 *   applied on top of each star's Pogson intensity.
 *
 * @see SkyBox
 * @see BrightStarCatalog
 * @private
 */
class StarField {
  constructor(options) {
    options = options ?? {};

    /**
     * Determines if the starfield will be shown.
     * @type {boolean}
     * @default true
     */
    this.show = options.show ?? true;

    // Global intensity multiplier (folded into the per-frame uniform with
    // the daytime fade by the feature renderer).
    this._intensity = options.intensity ?? 1.0;

    // Angular radius of a base star point sprite, in radians. 0.0030 rad
    // (~0.172°) — just enough quad to hold the PSF core (σ = 0.12 of the
    // base quad ≈ 0.6 px at 1920×1080) plus its edge AA window; stars are
    // unresolved point sources, so the core never needs more. Bright stars
    // get no bigger core: the per-star sizeBoost packed in the instance
    // buffer grows the quad as glare-halo extent, capped so the total glare
    // diameter stays ≤ 1° — see the derivation in
    // StarFieldMath.buildStarInstanceData, whose MAX_QUAD_SCALE bakes in
    // 2× this value (starfield-psf.spec.mjs cross-checks the pair).
    this._pointAngularSize = 0.003;

    // Floor on the NDC half-extent so faint stars never collapse to a
    // sub-pixel that flickers under MSAA. 0.0022 ≈ a 1.7 px diameter on a
    // 768-tall frame.
    this._minPointSize = 0.0022;

    // Lazily-allocated per-backend resource cache (WebGPU feature renderer
    // stashes its GPU buffers here; the WebGL renderer uses `_webglCache`).
    // Never read by this class directly.
    this._webgpuCache = undefined;

    // Backend-neutral effective scale for the current render update. Keeping
    // this on the primitive lets both renderers consume the exact same daytime
    // gate without repeating the camera/sun calculation.
    this._effectiveIntensityScale = 0.0;
    this._atmosphereExtinctionCache = createAtmosphereExtinctionCache();

    // Debug mirror of the per-frame zenith transmittance (undefined when the
    // effect is disabled). Read by the acceptance probe; the renderers use
    // frameState.starZenithTransmittance.
    this._zenithTransmittance = undefined;
    this._zenithTransmittanceStorage = undefined;
    this._frameStateZenithTransmittanceStorage = undefined;

    // Opt-in Tatarskii atmospheric scintillation and Stiles-Holladay lunar
    // disability-glare washout. Both default to 0 / false so every unconfigured
    // scene renders bit-for-bit identically.
    this._scintillationIntensity =
      typeof options.scintillationIntensity === "number" &&
      Number.isFinite(options.scintillationIntensity)
        ? Math.max(0.0, options.scintillationIntensity)
        : 0.0;
    this._lunarGlareEnabled = options.lunarGlareEnabled === true;
    this._scintillationEpoch = undefined;
    this._effectiveScintillationIntensity = 0.0;
    this._scintillationTimeSec = 0.0;
    if (this.show) {
      void loadBrightStarCatalog();
    }
    this._lunarGlareDirectionTeme = new Cartesian3(0.0, 0.0, 1.0);
    this._lunarGlareStrength = 0.0;
    this._lunarGlareCurve = {
      angularCore: SOLAR_GLARE_ANGULAR_CORE,
      pedestal: SOLAR_GLARE_ANGULAR_PEDESTAL,
      support: SOLAR_GLARE_ANGULAR_SUPPORT,
    };
  }

  /**
   * Gets or sets the global brightness multiplier applied on top of each
   * star's Pogson intensity. 1.0 is the catalog-calibrated default.
   * @type {number}
   * @default 1.0
   */
  get intensity() {
    return this._intensity;
  }

  set intensity(value) {
    this._intensity = value;
  }

  /**
   * Gets or sets the Tatarskii atmospheric scintillation amplitude multiplier.
   * Zero disables twinkling so output remains static and deterministic.
   * @type {number}
   * @default 0.0
   */
  get scintillationIntensity() {
    return this._scintillationIntensity;
  }

  set scintillationIntensity(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      this._scintillationIntensity = Math.max(0.0, value);
    }
  }

  /**
   * Gets or sets whether Stiles-Holladay lunar disability-glare star washout is
   * applied around the Moon's sky direction in proportion to illuminated phase.
   * @type {boolean}
   * @default false
   */
  get lunarGlareEnabled() {
    return this._lunarGlareEnabled;
  }

  set lunarGlareEnabled(value) {
    this._lunarGlareEnabled = Boolean(value);
  }

  /**
   * Called when the scene renders to produce the starfield's draw command.
   * Delegates entirely to the {@link FeatureRendererKey.STAR_FIELD}
   * feature renderer; a no-op on backends that don't register one.
   *
   * Returns the backend draw command (or undefined). The caller routes it
   * to `environmentState.starFieldCommand` so it can be injected/executed
   * AFTER the SkyBox cubemap — the catalog augments (draws on top of) the
   * cubemap rather than being overwritten by its alpha-over pass.
   *
   * Both feature renderers return exactly one reusable environment command.
   * WebGL executes it directly through `EnvironmentRenderer`; WebGPU injects
   * it through `SceneRenderer`. `EnvironmentFrustumDemand` observes this
   * returned command, so WebGPU sky-only views do not need a second binned
   * copy in `frameState.commandList`.
   *
   * @param {FrameState} frameState
   * @returns {object|undefined} The backend draw command, or undefined.
   * @private
   */
  update(frameState) {
    this._effectiveIntensityScale = 0.0;
    const { mode, passes } = frameState;
    // Stars are only meaningful in 3D / morph (like SkyBox). 2D / Columbus
    // View have no celestial sphere.
    if (
      !this.show ||
      (mode !== SceneMode.SCENE3D && mode !== SceneMode.MORPHING) ||
      !passes.render
    ) {
      clearPublishedStarExtinction(this, frameState);
      clearStarLunarGlareAndScintillation(this);
      return undefined;
    }

    const context = frameState.context;
    const dayFade = computeStarDayFade(
      context?.uniformState?.sunDirectionWC,
      frameState.camera?.positionWC,
      frameState.camera?.positionCartographic?.height,
    );
    // One reveal law for both star paths.
    //
    // The sprites' own gate (`computeStarDayFade`) is purely geometric: it
    // returns exactly 0 once the sun is ~2.9 deg above the local horizon.
    // That is right for an ordinary day and wrong during a total eclipse,
    // where the sun is up but its light is gone — such a frame would show the
    // revealed star cubemap with none of the catalogue sprites on top of it.
    //
    // When enabled, the shared modulation replaces the geometric fade rather
    // than combining with it, so cubemap and catalogue react identically to
    // daylight, lunar sky brightness, eclipse dimming, and the
    // ellipsoidal-height column ramp. Multiplying the two together
    // double-dims twilight; taking a maximum leaves catalogue sprites at full
    // strength under a full moon while the cubemap falls to ~1.8%.
    //
    // Gated on the same two conditions as the cubemap consumer, so the
    // `enableStarBrightnessModulation = false` position leaves `reveal`
    // exactly equal to `dayFade`.
    const ac = frameState.atmosphericConditions;
    const skyLeaf =
      defined(ac) && defined(ac.skyAtmosphere) ? ac.skyAtmosphere : undefined;
    let reveal = dayFade;
    if (
      defined(skyLeaf) &&
      skyLeaf.enableStarBrightnessModulation === true &&
      frameState.skyAtmosphereVisible === true
    ) {
      const curve = skyLeaf.starModulationCurve;
      const modulation = computeStarBrightnessModulation(
        frameState.skyBrightness ?? 1.0,
        defined(curve) ? curve.inflection : STAR_MODULATION_INFLECTION,
        defined(curve) ? curve.steepness : STAR_MODULATION_STEEPNESS,
      );
      reveal = modulation;
    }
    const effectiveIntensityScale = this._intensity * reveal;
    this._effectiveIntensityScale = effectiveIntensityScale;
    const zeroContribution = effectiveIntensityScale === 0.0;

    // Publish the zenith atmospheric transmittance so the backend starfield
    // renderers can extinguish stars per direction. The star extinction is an
    // analytic Bouguer model (see StarFieldVS / StarField.wgsl): each star's
    // slant transmittance is `zenithTransmittance^airmass(elevation)`, so one
    // zenith ray drives the whole field. Gated on the sky atmosphere actually
    // being rendered; the physics returns exactly Cartesian3.ONE from orbit
    // (the zenith ray never crosses the shell), so from orbit or with the
    // atmosphere hidden the field stays byte-identical (pow(1, x) === 1).
    // This shared helper is the same integrator the Moon and Sun use, keeping
    // all three consistent.
    if (!zeroContribution) {
      // `FrameState.mapProjection` is the backend-neutral owner Scene already
      // publishes for the active ellipsoid. The extinction helper remains a
      // scalar-sphere approximation, but its sphere now follows custom scenes
      // instead of silently retaining WGS84's maximum radius.
      const extinctionEllipsoid =
        frameState.mapProjection?.ellipsoid ?? Ellipsoid.default;
      const camPos = defined(frameState.camera)
        ? frameState.camera.positionWC
        : undefined;
      const extinctionEnabled =
        frameState.skyAtmosphereVisible === true &&
        defined(frameState.atmosphere) &&
        defined(camPos);
      let hasZenithBody = false;
      if (extinctionEnabled) {
        const camLen = Cartesian3.magnitude(camPos);
        if (camLen > 1.0) {
          // Synthesize a far "body" straight up (local zenith) so the shared
          // integrator returns the vertical-column transmittance.
          Cartesian3.divideByScalar(camPos, camLen, scratchZenithDir);
          Cartesian3.multiplyByScalar(
            scratchZenithDir,
            1.0e9,
            scratchZenithBody,
          );
          Cartesian3.add(camPos, scratchZenithBody, scratchZenithBody);
          hasZenithBody = true;
        }
      }
      const t = computeAtmosphereExtinctionCached(
        this._atmosphereExtinctionCache,
        scratchZenithT,
        extinctionEnabled && hasZenithBody,
        camPos,
        hasZenithBody ? scratchZenithBody : undefined,
        frameState.atmosphere,
        extinctionEllipsoid.maximumRadius,
      );
      if (extinctionEnabled && hasZenithBody) {
        if (!defined(this._frameStateZenithTransmittanceStorage)) {
          this._frameStateZenithTransmittanceStorage = new Cartesian3();
        }
        if (!defined(this._zenithTransmittanceStorage)) {
          this._zenithTransmittanceStorage = new Cartesian3();
        }
        Cartesian3.clone(t, this._frameStateZenithTransmittanceStorage);
        Cartesian3.clone(t, this._zenithTransmittanceStorage);
        frameState.starZenithTransmittance =
          this._frameStateZenithTransmittanceStorage;
        // Debug mirror (read by probe-sun-stars-extinction). Not consumed by
        // the renderers — they read frameState.starZenithTransmittance.
        this._zenithTransmittance = this._zenithTransmittanceStorage;
      } else {
        clearPublishedStarExtinction(this, frameState);
      }
      resolveStarLunarGlareAndScintillation(this, frameState, camPos);
    } else {
      clearPublishedStarExtinction(this, frameState);
      clearStarLunarGlareAndScintillation(this);
    }

    if (!defined(context) || typeof context.getFeatureRenderer !== "function") {
      return undefined;
    }
    const fr = context.getFeatureRenderer(FeatureRendererKey.STAR_FIELD);
    if (zeroContribution) {
      if (defined(fr) && typeof fr.prepare === "function") {
        fr.prepare(this, frameState);
      }
      return undefined;
    }
    if (defined(fr) && typeof fr.update === "function") {
      return fr.update(this, frameState);
    }
    return undefined;
  }

  /**
   * Returns a backend diagnostic snapshot, or null when the starfield has
   * not yet rendered on a backend that exposes statistics.
   * @returns {object|null}
   * @private
   */
  getDebugStatistics(frameState) {
    const context = frameState && frameState.context;
    if (!defined(context) || typeof context.getFeatureRenderer !== "function") {
      return null;
    }
    const fr = context.getFeatureRenderer(FeatureRendererKey.STAR_FIELD);
    if (defined(fr) && typeof fr.getStatistics === "function") {
      return fr.getStatistics(this);
    }
    return null;
  }

  /**
   * @returns {boolean} true if this object was destroyed.
   */
  isDestroyed() {
    return false;
  }

  /**
   * Releases backend GPU resources held by the feature renderer for this
   * starfield, then marks the object destroyed.
   */
  destroy() {
    const cache = this._webgpuCache;
    if (defined(cache)) {
      // The feature renderer owns the GPU buffers; ask it to free them via
      // the context if one is reachable. When no context is reachable
      // (already torn down), the GPUDevice destroy reclaims them.
      // SkyBox.destroy() forwards a context-bearing destroy when possible.
      this._webgpuCache = undefined;
    }
    return destroyObject(this);
  }
}

function clearPublishedStarExtinction(starField, frameState) {
  frameState.starZenithTransmittance = undefined;
  starField._zenithTransmittance = undefined;
}

function clearStarLunarGlareAndScintillation(starField) {
  starField._effectiveScintillationIntensity = 0.0;
  starField._scintillationTimeSec = 0.0;
  starField._lunarGlareStrength = 0.0;
}

function smoothStep01(edge0, edge1, x) {
  const t = Math.min(1.0, Math.max(0.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

function resolveStarLunarGlareAndScintillation(starField, frameState, camPos) {
  const atmosphereActive = frameState.skyAtmosphereVisible !== false;
  if (starField._scintillationIntensity > 0.0 && atmosphereActive) {
    starField._effectiveScintillationIntensity =
      starField._scintillationIntensity;
    if (defined(frameState.time)) {
      if (!defined(starField._scintillationEpoch)) {
        starField._scintillationEpoch = JulianDate.clone(frameState.time);
        starField._scintillationTimeSec = 0.0;
      } else {
        starField._scintillationTimeSec = JulianDate.secondsDifference(
          frameState.time,
          starField._scintillationEpoch,
        );
      }
    } else {
      starField._scintillationTimeSec = 0.0;
    }
  } else {
    starField._effectiveScintillationIntensity = 0.0;
    starField._scintillationTimeSec = 0.0;
  }

  const moonDirWC = frameState.moonDirectionWC;
  const moonPhase =
    typeof frameState.moonPhaseFraction === "number" &&
    Number.isFinite(frameState.moonPhaseFraction)
      ? Math.min(1.0, Math.max(0.0, frameState.moonPhaseFraction))
      : 0.0;
  if (
    starField._lunarGlareEnabled === true &&
    defined(moonDirWC) &&
    moonPhase > 0.0 &&
    Cartesian3.magnitudeSquared(moonDirWC) > 1.0e-6
  ) {
    Cartesian3.normalize(moonDirWC, scratchMoonUnitWC);
    let moonVisibility = 1.0;
    if (defined(camPos)) {
      const camLen = Cartesian3.magnitude(camPos);
      if (camLen > 1.0) {
        Cartesian3.divideByScalar(camPos, camLen, scratchCamUpWC);
        moonVisibility = smoothStep01(
          -0.02,
          0.0871557,
          Cartesian3.dot(scratchMoonUnitWC, scratchCamUpWC),
        );
      }
    }
    if (moonVisibility > 0.0) {
      const us = frameState.context?.uniformState;
      let temeToFixed = us?.temeToPseudoFixedMatrix;
      if (!defined(temeToFixed) && defined(frameState.time)) {
        temeToFixed = Transforms.computeTemeToPseudoFixedMatrix(
          frameState.time,
          scratchLunarTemeToFixed,
        );
      }
      if (defined(temeToFixed)) {
        Matrix3.transpose(temeToFixed, scratchLunarFixedToTeme);
        Matrix3.multiplyByVector(
          scratchLunarFixedToTeme,
          scratchMoonUnitWC,
          starField._lunarGlareDirectionTeme,
        );
        Cartesian3.normalize(
          starField._lunarGlareDirectionTeme,
          starField._lunarGlareDirectionTeme,
        );
      } else {
        Cartesian3.clone(scratchMoonUnitWC, starField._lunarGlareDirectionTeme);
      }
      starField._lunarGlareStrength = 0.45 * moonPhase * moonVisibility;
    } else {
      starField._lunarGlareStrength = 0.0;
    }
  } else {
    starField._lunarGlareStrength = 0.0;
  }
}

// Star-extinction scratch — zenith direction, synthesized far body, and the
// resulting per-channel zenith transmittance.
const scratchZenithDir = new Cartesian3();
const scratchZenithBody = new Cartesian3();
const scratchZenithT = new Cartesian3();
const scratchMoonUnitWC = new Cartesian3();
const scratchCamUpWC = new Cartesian3();
const scratchLunarTemeToFixed = new Matrix3();
const scratchLunarFixedToTeme = new Matrix3();

export default StarField;
