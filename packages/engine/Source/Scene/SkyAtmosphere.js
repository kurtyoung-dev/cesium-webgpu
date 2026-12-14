import {
  Cartesian3,
  Cartesian4,
  Ellipsoid,
  EllipsoidGeometry,
  GeometryPipeline,
  Math as CesiumMath,
  Matrix4,
  VertexFormat,
  defined,
  destroyObject,
  oneTimeWarning,
} from "@cesium/core";
import BufferUsage from "../Renderer/BufferUsage.js";
import DrawCommand from "../Renderer/DrawCommand.js";
import RenderState from "../Renderer/RenderState.js";
import ShaderProgram from "../Renderer/ShaderProgram.js";
import ShaderSource from "../Renderer/ShaderSource.js";
import VertexArray from "../Renderer/VertexArray.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import AtmosphereCommon from "../Shaders/AtmosphereCommon.js";
import SkyAtmosphereCommon from "../Shaders/SkyAtmosphereCommon.js";
import SkyAtmosphereFS from "../Shaders/SkyAtmosphereFS.js";
import SkyAtmosphereVS from "../Shaders/SkyAtmosphereVS.js";
import Axis from "./Axis.js";
import BlendingState from "./BlendingState.js";
import CullFace from "./CullFace.js";
import SceneMode from "./SceneMode.js";

/**
 * An atmosphere drawn around the limb of the provided ellipsoid. Based on
 * {@link http://nishitalab.org/user/nis/cdrom/sig93_nis.pdf|Display of The Earth Taking Into Account Atmospheric Scattering}.
 * <p>
 * This is only supported in 3D. Atmosphere is faded out when morphing to 2D or Columbus view.
 * </p>
 *
 * @alias SkyAtmosphere
 *
 * @param {Ellipsoid} [ellipsoid=Ellipsoid.WGS84] The ellipsoid that the atmosphere is drawn around.
 *
 * @example
 * scene.skyAtmosphere = new Cesium.SkyAtmosphere();
 *
 * @see Scene.skyAtmosphere
 */
class SkyAtmosphere {
  constructor(ellipsoid) {
    ellipsoid = ellipsoid ?? Ellipsoid.WGS84;

    /**
     * Determines if the atmosphere is shown.
     *
     * @type {boolean}
     * @default true
     */
    this.show = true;

    /**
     * Compute atmosphere per-fragment instead of per-vertex.
     * This produces better looking atmosphere with a slight performance penalty.
     *
     * @type {boolean}
     * @default false
     */
    this.perFragmentAtmosphere = false;

    /**
     * Adds the precomputed multiple-scattering term to the sky color
     * (Hillaire 2020 / Bruneton multiple scattering). Single scattering alone
     * leaves the horizon and shadowed limb too dark; multiple scattering lifts
     * them toward a richer atmosphere. WebGPU only — the WebGL backend has no
     * compute path to bake the multiple-scattering LUT, so this flag is a no-op
     * there. Defaults to <code>false</code>, which is byte-identical to the
     * single-scattering sky.
     *
     * @type {boolean}
     * @default false
     */
    this.multipleScattering = false;

    /**
     * Replaces the per-pixel sky scattering march with a single sample of a
     * sun-relative sky-view LUT (Hillaire 2020). Unlike the legacy inscatter
     * LUT, the sky-view LUT carries a view&ndash;sun azimuth axis, so it is
     * correct at any view azimuth relative to the sun (warm near the sun,
     * cooler anti-sun) rather than only on the sun meridian. WebGPU only &mdash;
     * the WebGL backend has no compute path to bake the LUT, so this flag is a
     * no-op there. Defaults to <code>false</code>, which keeps the inline
     * scattering march (byte-identical to the non-LUT sky).
     *
     * @type {boolean}
     * @default false
     */
    this.useScatteringLut = false;

    /**
     * Adds ozone Chappuis-band absorption to the atmosphere (Bruneton/Hillaire
     * tent-profile, peaking near ~25&nbsp;km). Ozone is a pure absorber whose
     * green/red absorption deepens twilight toward a richer blue/violet zenith
     * &mdash; Rayleigh+Mie-only skies are too cyan at dusk. Defaults to
     * <code>false</code>, where the ozone coefficient is zero so the bake and
     * the inline march are byte-identical to the non-ozone sky.
     *
     * @type {boolean}
     * @default false
     */
    this.ozone = false;

    /**
     * Replaces the single-parameter Henyey-Greenstein Mie phase with the
     * Jendersie &amp; d'Eon 2023 droplet (Draine) phase &mdash; a physically
     * grounded forward peak plus a soft back-scatter lobe, giving a more
     * realistic sun aureole and glory. Defaults to <code>false</code>, which
     * keeps the exact historical HG phase (byte-identical).
     *
     * @type {boolean}
     * @default false
     */
    this.improvedMiePhase = false;

    /**
     * Bakes the WebGPU atmosphere tables, which globe fog, clouds and other
     * table consumers sample, from this object's
     * <code>atmosphereRayleighCoefficient</code>,
     * <code>atmosphereMieCoefficient</code>, scale heights and Mie anisotropy
     * instead of the renderer's fixed constants, and has aerial perspective
     * march with the same coefficients and with this object's ozone. Read every
     * frame; a change of this switch re-bakes the tables. A coefficient changed
     * later reaches aerial perspective on the next frame but the tables only at
     * their next re-bake, which a move of the sun, a weather change,
     * {@link SkyAtmosphere#ozone}, either table switch or, with volumetric
     * clouds, a camera move that changes the sun's elevation triggers.
     * A no-op in WebGL, which has no tables.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.lutFollowsAtmosphereCoefficients = false;

    /**
     * Lets {@link SkyAtmosphere#multipleScattering} and
     * {@link SkyAtmosphere#improvedMiePhase} reach the WebGPU atmosphere
     * tables as well as the visible sky: the multiple-scattering table is
     * baked with a spherical gather that includes ground bounce, and the
     * tables use the droplet Mie phase. It also lets
     * {@link SkyAtmosphere#rayleighDepolarization} reach the tables, aerial
     * perspective and the sky on both renderers, and the droplet phase reach
     * aerial perspective. Read every frame; a change of this switch re-bakes
     * the tables.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.lutExtendedScattering = false;

    /**
     * Selects the paced re-bake policy of the WebGPU atmosphere tables. When
     * <code>true</code>, a moving sun re-bakes the sun tables at most once
     * every 100 milliseconds and only after it has turned about 1.8 degrees;
     * the moon tables re-bake at most once every 250 milliseconds, after
     * about 2.6 degrees, and not in bright daylight where the camera-relative
     * sun elevation is tracked; a change of that elevation re-bakes after
     * 0.012 instead of 0.002; and the elevation is tracked for an FFT ocean
     * and for {@link SkyAtmosphere#useScatteringLut} as well as for
     * volumetric clouds. When <code>false</code>, the tables re-bake as soon
     * as the sun or the moon has turned about 0.8 degrees, with no time
     * limit, and the camera-relative elevation is tracked only with
     * volumetric clouds. Read every frame. A no-op in WebGL, which has no
     * tables.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.lutRebakePacing = false;

    /**
     * Opt-in bake of the sky tables by the method of Hillaire (2020), on
     * WebGPU. Read only while {@link SkyAtmosphere#useScatteringLut} and
     * {@link SkyAtmosphere#multipleScattering} are both <code>true</code>.
     * When <code>true</code>, a warped transmittance table and a 32 x 32
     * multiple-scattering table are baked once per change of the medium, and
     * the sky view is integrated in 32 steps that look both up. When
     * <code>false</code>, those two settings bake the single-scattering
     * tables and chain the multiple-scattering and irradiance passes after
     * them. A no-op in WebGL, which has no tables.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.hillaireLut = false;

    /**
     * Sums a second analytic moon-light scattering march into the inline
     * (parity) ray-march path so moonglow appears on a moonlit night sky. The
     * previous dual-light path only summed the moon inside the gated inscatter-
     * LUT fast-path (disabled by default), so the night inline sky was dark.
     * Defaults to <code>false</code>, where the inline march stays
     * single-light (byte-identical to the sun-only sky).
     *
     * @type {boolean}
     * @default false
     */
    this.dualLightInline = false;

    /**
     * Opt-in optical and physical atmosphere enhancements supported across both
     * WebGPU and WebGL2 (while <code>altitudeAwareSkyView</code> and
     * <code>groundAlbedo</code> LUT baking remain WebGPU compute-LUT options).
     * Every property defaults to <code>0.0</code> / <code>false</code>
     * (<code>groundAlbedo = 0.3</code>) so default frames remain
     * parity-identical until enabled.
     *
     * @type {number}
     * @default 0.0
     */
    this.ditherStrength = 0.0;
    this.rayMarchJitterStrength = 0.0;
    this.horizonRefraction = false;
    this.earthShadowTwilightStrength = 0.0;
    this.airglowIntensity = 0.0;
    this.zodiacalIntensity = 0.0;
    this.aerosolNoiseStrength = 0.0;
    /**
     * King depolarization factor of the Rayleigh phase, in [0, 0.5]. Applied
     * only while {@link SkyAtmosphere#lutExtendedScattering} is true, on both
     * renderers; otherwise the Rayleigh phase has no depolarization.
     *
     * @type {number}
     * @default 0.0
     */
    this.rayleighDepolarization = 0.0;
    this.altitudeAwareSkyView = false;
    this.groundAlbedo = 0.3;
    this.linearHdrOutput = false;
    this.milkyWayIntensity = 0.0;

    this._ellipsoid = ellipsoid;

    const outerEllipsoidScale = 1.025;
    const scaleVector = Cartesian3.multiplyByScalar(
      ellipsoid.radii,
      outerEllipsoidScale,
      new Cartesian3(),
    );
    this._scaleMatrix = Matrix4.fromScale(scaleVector);
    this._modelMatrix = new Matrix4();

    this._command = new DrawCommand({
      owner: this,
      modelMatrix: this._modelMatrix,
    });
    this._spSkyFromSpace = undefined;
    this._spSkyFromAtmosphere = undefined;

    this._flags = undefined;

    // Per-frame eclipse dimming of the sky shell, refreshed from
    // `frameState.eclipseSceneLightFactor` at the top of `update()` (which
    // runs before both the WebGL uniform closure below and the WebGPU
    // feature renderer's uniform pack, so the two backends multiply one
    // identical scalar). 1.0 — the multiplicative identity — in every
    // non-eclipse frame, so the shell is byte-identical there.
    this._eclipseLightFactor = 1.0;

    // Per-frame 360-degree horizon-twilight gain, refreshed from
    // `frameState.eclipseHorizonTwilight` alongside the dimming factor above
    // and consumed by both shaders (`u_eclipseHorizonTwilight` in
    // `SkyAtmosphereFS.glsl`, `eclipseControl.x` in `SkyAtmosphere.wgsl`).
    // 0.0 — the additive identity, and the shader's early-out — in every
    // non-totality frame.
    this._eclipseHorizonTwilight = 0.0;

    /**
     * The intensity of the light that is used for computing the sky atmosphere color.
     *
     * @type {number}
     * @default 50.0
     */
    this.atmosphereLightIntensity = 50.0;

    /**
     * The Rayleigh scattering coefficient used in the atmospheric scattering equations for the sky atmosphere.
     *
     * @type {Cartesian3}
     * @default Cartesian3(5.5e-6, 13.0e-6, 28.4e-6)
     */
    this.atmosphereRayleighCoefficient = new Cartesian3(
      5.5e-6,
      13.0e-6,
      28.4e-6,
    );

    /**
     * The Mie scattering coefficient used in the atmospheric scattering equations for the sky atmosphere.
     *
     * @type {Cartesian3}
     * @default Cartesian3(21e-6, 21e-6, 21e-6)
     */
    this.atmosphereMieCoefficient = new Cartesian3(21e-6, 21e-6, 21e-6);

    /**
     * The Rayleigh scale height used in the atmospheric scattering equations for the sky atmosphere, in meters.
     *
     * @type {number}
     * @default 10000.0
     */
    this.atmosphereRayleighScaleHeight = 10000.0;

    /**
     * The Mie scale height used in the atmospheric scattering equations for the sky atmosphere, in meters.
     *
     * @type {number}
     * @default 3200.0
     */
    this.atmosphereMieScaleHeight = 3200.0;

    /**
     * The anisotropy of the medium to consider for Mie scattering.
     * <p>
     * Valid values are between -1.0 and 1.0.
     * </p>
     * @type {number}
     * @default 0.9
     */
    this.atmosphereMieAnisotropy = 0.9;

    /**
     * The hue shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A hue shift of 1.0 indicates a complete rotation of the hues available.
     * @type {number}
     * @default 0.0
     */
    this.hueShift = 0.0;

    /**
     * The saturation shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A saturation shift of -1.0 is monochrome.
     * @type {number}
     * @default 0.0
     */
    this.saturationShift = 0.0;

    /**
     * The brightness shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A brightness shift of -1.0 is complete darkness, which will let space show through.
     * @type {number}
     * @default 0.0
     */
    this.brightnessShift = 0.0;

    this._hueSaturationBrightness = new Cartesian3();

    // outer radius, inner radius, dynamic atmosphere color flag
    const radiiAndDynamicAtmosphereColor = new Cartesian3();

    radiiAndDynamicAtmosphereColor.x =
      ellipsoid.maximumRadius * outerEllipsoidScale;
    radiiAndDynamicAtmosphereColor.y = ellipsoid.maximumRadius;

    // The `DynamicAtmosphereLightingType` enum for this frame. Value 0 (NONE)
    // does not mean "treat the sun as always directly overhead" for the sky
    // shell — only the explicit LEGACY_OVERHEAD (3) does. The enum selects the
    // shell's light DIRECTION; it no longer gates the day/night alpha ramp,
    // which dots against whichever direction was selected. LEGACY_OVERHEAD is
    // inert in that ramp because its direction is the shell point itself.
    radiiAndDynamicAtmosphereColor.z = 0;

    this._radiiAndDynamicAtmosphereColor = radiiAndDynamicAtmosphereColor;
    this._analyticOptIn0 = new Cartesian4();
    this._analyticOptIn1 = new Cartesian4();
    this._analyticOptIn2 = new Cartesian4();
    this._analyticOptIn3 = new Cartesian4();
    this._analyticOzone = new Cartesian4(0.65e-6, 1.881e-6, 0.085e-6, 0.0);
    this._analyticMoonDirWC = new Cartesian4(0.0, 0.0, 1.0, 0.0);
    this._analyticWind = new Cartesian4(0.0, 0.0, 1.0, 0.0);

    const that = this;

    this._command.uniformMap = {
      u_radiiAndDynamicAtmosphereColor: function () {
        return that._radiiAndDynamicAtmosphereColor;
      },
      u_hsbShift: function () {
        that._hueSaturationBrightness.x = that.hueShift;
        that._hueSaturationBrightness.y = that.saturationShift;
        that._hueSaturationBrightness.z = that.brightnessShift;
        return that._hueSaturationBrightness;
      },
      u_atmosphereLightIntensity: function () {
        // Eclipse dimming. `_eclipseLightFactor` is 1.0 outside a solar
        // eclipse and `x * 1.0` is bit-exact, so this is the historical
        // value in every other frame.
        return that.atmosphereLightIntensity * that._eclipseLightFactor;
      },
      u_eclipseHorizonTwilight: function () {
        // 360-degree horizon twilight gain. Exactly 0.0 outside
        // the last ~2% of obscuration, and the shader multiplies the whole
        // term by it, so the historical sky is untouched.
        return that._eclipseHorizonTwilight;
      },
      u_atmosphereRayleighCoefficient: function () {
        return that.atmosphereRayleighCoefficient;
      },
      u_atmosphereMieCoefficient: function () {
        return that.atmosphereMieCoefficient;
      },
      u_atmosphereRayleighScaleHeight: function () {
        return that.atmosphereRayleighScaleHeight;
      },
      u_atmosphereMieScaleHeight: function () {
        return that.atmosphereMieScaleHeight;
      },
      u_atmosphereMieAnisotropy: function () {
        return that.atmosphereMieAnisotropy;
      },
      u_skyAnalyticOptIn0: function () {
        return that._analyticOptIn0;
      },
      u_skyAnalyticOptIn1: function () {
        return that._analyticOptIn1;
      },
      u_skyAnalyticOptIn2: function () {
        return that._analyticOptIn2;
      },
      u_skyAnalyticOptIn3: function () {
        return that._analyticOptIn3;
      },
      u_skyAnalyticOzone: function () {
        return that._analyticOzone;
      },
      u_skyAnalyticMoonDirWC: function () {
        return that._analyticMoonDirWC;
      },
      u_skyAnalyticWind: function () {
        return that._analyticWind;
      },
    };
  }

  /**
   * Gets the ellipsoid the atmosphere is drawn around.
   *
   * @type {Ellipsoid}
   * @readonly
   */
  get ellipsoid() {
    return this._ellipsoid;
  }

  /**
   * Set the dynamic lighting enum value for the shader
   * @param {DynamicAtmosphereLightingType} lightingEnum The enum that determines the dynamic atmosphere light source
   *
   * @private
   */
  setDynamicLighting(lightingEnum) {
    this._radiiAndDynamicAtmosphereColor.z = lightingEnum;
  }

  /**
   * The dynamic-lighting enum `Scene.updateEnvironment` resolved for this
   * frame — `DynamicAtmosphereLightingType.fromGlobeFlags(globe)` when a globe
   * exists, `scene.atmosphere.dynamicLighting` otherwise. WebGL reads it
   * through `u_radiiAndDynamicAtmosphereColor.z`; the WebGPU feature renderer
   * reads it here — it previously re-resolved `scene.atmosphere.dynamicLighting`
   * itself and so never saw the globe flags, which back when the ramp was gated
   * on this enum left the WGSL shell's day/night alpha term permanently
   * disabled. The ramp no longer reads the enum, so the same mismatch now
   * surfaces as the wrong light direction and the wrong LUT eligibility
   * instead.
   *
   * @type {number}
   * @readonly
   * @internal
   */
  get dynamicLighting() {
    return this._radiiAndDynamicAtmosphereColor.z;
  }

  /**
   * @private
   */
  update(frameState, globe) {
    // Refreshed unconditionally, and first: it must be current before the
    // WebGPU feature-renderer branch below packs its uniform buffer and
    // before the WebGL uniform closure is invoked at draw time.
    this._eclipseLightFactor = frameState.eclipseSceneLightFactor ?? 1.0;
    // Same contract, same position, same reason.
    this._eclipseHorizonTwilight = frameState.eclipseHorizonTwilight ?? 0.0;

    if (!this.show) {
      return undefined;
    }

    const mode = frameState.mode;
    if (mode !== SceneMode.SCENE3D && mode !== SceneMode.MORPHING) {
      return undefined;
    }

    // The atmosphere is only rendered during the render pass; it is not pickable, it doesn't cast shadows, etc.
    if (!frameState.passes.render) {
      return undefined;
    }

    // Backend-specific path — delegate to the feature renderer if available.
    // Environment commands are return-only: Scene publishes this command on
    // environmentState, where visibility/readiness is resolved once, and the
    // renderer injects it into the farthest ENVIRONMENT pass. Do not also bin
    // it through frameState.commandList — that second route bypasses
    // isSkyAtmosphereVisible while the globe is not ready and makes the shell
    // render on WebGPU when WebGL correctly skips it.
    const fr = frameState.context.getFeatureRenderer(
      FeatureRendererKey.SKY_ATMOSPHERE,
    );
    if (fr) {
      this._featureRenderer = fr;
      return fr.update(this, frameState);
    }

    // Align the ellipsoid geometry so it always faces the same direction as the
    // camera to reduce artifacts when rendering atmosphere per-vertex
    const rotationMatrix = Matrix4.fromRotationTranslation(
      frameState.context.uniformState.inverseViewRotation,
      Cartesian3.ZERO,
      scratchModelMatrix,
    );
    const rotationOffsetMatrix = Matrix4.multiplyTransformation(
      rotationMatrix,
      Axis.Y_UP_TO_Z_UP,
      scratchModelMatrix,
    );
    const modelMatrix = Matrix4.multiply(
      this._scaleMatrix,
      rotationOffsetMatrix,
      scratchModelMatrix,
    );
    Matrix4.clone(modelMatrix, this._modelMatrix);

    const context = frameState.context;

    if (this.multipleScattering === true) {
      oneTimeWarning(
        "skyAtmosphere.multipleScattering",
        "SkyAtmosphere.multipleScattering requires the WebGPU compute LUT path and has no effect in WebGL2.",
      );
    }
    if (this.useScatteringLut === true) {
      oneTimeWarning(
        "skyAtmosphere.useScatteringLut",
        "SkyAtmosphere.useScatteringLut requires the WebGPU compute LUT path and has no effect in WebGL2.",
      );
    }
    if (this.altitudeAwareSkyView === true) {
      oneTimeWarning(
        "skyAtmosphere.altitudeAwareSkyView",
        "SkyAtmosphere.altitudeAwareSkyView requires the WebGPU compute LUT path and has no effect in WebGL2.",
      );
    }

    const ditherStrength =
      typeof this.ditherStrength === "number" && this.ditherStrength > 0.0
        ? this.ditherStrength
        : frameState.ditherEnabled === true
          ? 1.0
          : 0.0;
    const rayMarchJitterStrength =
      typeof this.rayMarchJitterStrength === "number" &&
      this.rayMarchJitterStrength > 0.0
        ? this.rayMarchJitterStrength
        : 0.0;
    const earthShadowTwilightStrength =
      typeof this.earthShadowTwilightStrength === "number" &&
      this.earthShadowTwilightStrength > 0.0
        ? this.earthShadowTwilightStrength
        : 0.0;
    const airglowIntensity =
      typeof this.airglowIntensity === "number" && this.airglowIntensity > 0.0
        ? this.airglowIntensity
        : 0.0;
    const zodiacalIntensity =
      typeof this.zodiacalIntensity === "number" && this.zodiacalIntensity > 0.0
        ? this.zodiacalIntensity
        : 0.0;
    const aerosolNoiseStrength =
      typeof this.aerosolNoiseStrength === "number" &&
      this.aerosolNoiseStrength > 0.0
        ? this.aerosolNoiseStrength
        : 0.0;
    const rayleighDepolarization =
      this.lutExtendedScattering === true &&
      typeof this.rayleighDepolarization === "number" &&
      this.rayleighDepolarization > 0.0
        ? this.rayleighDepolarization
        : 0.0;
    const milkyWayIntensity =
      typeof this.milkyWayIntensity === "number" && this.milkyWayIntensity > 0.0
        ? this.milkyWayIntensity
        : 0.0;

    const hasAnalyticOptIn =
      this.ozone === true ||
      this.improvedMiePhase === true ||
      this.dualLightInline === true ||
      this.horizonRefraction === true ||
      this.linearHdrOutput === true ||
      ditherStrength > 0.0 ||
      rayMarchJitterStrength > 0.0 ||
      earthShadowTwilightStrength > 0.0 ||
      airglowIntensity > 0.0 ||
      zodiacalIntensity > 0.0 ||
      aerosolNoiseStrength > 0.0 ||
      rayleighDepolarization > 0.0 ||
      milkyWayIntensity > 0.0;

    if (hasAnalyticOptIn) {
      const acLighting = frameState.atmosphericConditions?.lighting;
      const acWeather = frameState.atmosphericConditions?.weather;
      const moonDir = frameState.moonDirectionWC;
      const windDir = acWeather?.windDirection;
      const ozoneCoef = this.atmosphereOzoneCoefficient;

      Cartesian4.fromElements(
        this.improvedMiePhase === true ? 1.0 : 0.0,
        this.dualLightInline === true ? 1.0 : 0.0,
        this.ozone === true ? 1.0 : 0.0,
        this.horizonRefraction === true ? 1.0 : 0.0,
        this._analyticOptIn0,
      );
      Cartesian4.fromElements(
        ditherStrength,
        rayMarchJitterStrength,
        earthShadowTwilightStrength,
        airglowIntensity,
        this._analyticOptIn1,
      );
      Cartesian4.fromElements(
        zodiacalIntensity,
        aerosolNoiseStrength,
        rayleighDepolarization,
        this.linearHdrOutput === true ? 1.0 : 0.0,
        this._analyticOptIn2,
      );
      Cartesian4.fromElements(
        milkyWayIntensity,
        frameState.moonPhaseFraction ?? 1.0,
        acLighting?.moonIntensity ?? 0.12,
        rayMarchJitterStrength > 0.0 &&
          typeof frameState.frameNumber === "number"
          ? frameState.frameNumber % 64
          : 0.0,
        this._analyticOptIn3,
      );
      Cartesian4.fromElements(
        ozoneCoef?.x ?? 0.65e-6,
        ozoneCoef?.y ?? 1.881e-6,
        ozoneCoef?.z ?? 0.085e-6,
        0.0,
        this._analyticOzone,
      );
      Cartesian4.fromElements(
        moonDir?.x ?? 0.0,
        moonDir?.y ?? 0.0,
        moonDir?.z ?? 1.0,
        0.0,
        this._analyticMoonDirWC,
      );
      Cartesian4.fromElements(
        windDir?.x ?? 0.0,
        windDir?.y ?? 0.0,
        windDir?.z ?? 1.0,
        acWeather?.windSpeed ?? 0.0,
        this._analyticWind,
      );
    }

    const colorCorrect = hasColorCorrection(this);
    const translucent = frameState.globeTranslucencyState.translucent;
    const perFragmentAtmosphere =
      this.perFragmentAtmosphere ||
      translucent ||
      !defined(globe) ||
      !globe.show ||
      hasAnalyticOptIn;

    const command = this._command;

    if (!defined(command.vertexArray)) {
      const geometry = EllipsoidGeometry.createGeometry(
        new EllipsoidGeometry({
          radii: new Cartesian3(1.0, 1.0, 1.0),
          slicePartitions: 256,
          stackPartitions: 256,
          vertexFormat: VertexFormat.POSITION_ONLY,
        }),
      );
      command.vertexArray = VertexArray.fromGeometry({
        context: context,
        geometry: geometry,
        attributeLocations: GeometryPipeline.createAttributeLocations(geometry),
        bufferUsage: BufferUsage.STATIC_DRAW,
      });
      command.renderState = RenderState.fromCache({
        cull: {
          enabled: true,
          face: CullFace.FRONT,
        },
        blending: BlendingState.ALPHA_BLEND,
        depthMask: false,
      });
    }

    const flags =
      colorCorrect |
      (perFragmentAtmosphere << 2) |
      (translucent << 3) |
      (hasAnalyticOptIn << 4);

    if (flags !== this._flags) {
      this._flags = flags;

      const defines = [];

      if (colorCorrect) {
        defines.push("COLOR_CORRECT");
      }

      if (perFragmentAtmosphere) {
        defines.push("PER_FRAGMENT_ATMOSPHERE");
      }

      if (translucent) {
        defines.push("GLOBE_TRANSLUCENT");
      }

      const fsDefines = hasAnalyticOptIn
        ? defines.concat("SKY_ATMOSPHERE_ANALYTIC_EXT")
        : defines;

      const vs = new ShaderSource({
        defines: defines,
        sources: [AtmosphereCommon, SkyAtmosphereCommon, SkyAtmosphereVS],
      });

      const fs = new ShaderSource({
        defines: fsDefines,
        sources: [AtmosphereCommon, SkyAtmosphereCommon, SkyAtmosphereFS],
      });

      this._spSkyAtmosphere = ShaderProgram.fromCache({
        context: context,
        vertexShaderSource: vs,
        fragmentShaderSource: fs,
      });

      command.shaderProgram = this._spSkyAtmosphere;
    }

    return command;
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} <code>true</code> if this object was destroyed; otherwise, <code>false</code>.
   *
   * @see SkyAtmosphere#destroy
   */
  isDestroyed() {
    return false;
  }

  /**
   * Destroys the WebGL resources held by this object.  Destroying an object allows for deterministic
   * release of WebGL resources, instead of relying on the garbage collector to destroy this object.
   * <br /><br />
   * Once an object is destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.  Therefore,
   * assign the return value (<code>undefined</code>) to the object as done in the example.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   *
   * @example
   * skyAtmosphere = skyAtmosphere && skyAtmosphere.destroy();
   *
   * @see SkyAtmosphere#isDestroyed
   */
  destroy() {
    const command = this._command;
    command.vertexArray = command.vertexArray && command.vertexArray.destroy();
    this._spSkyAtmosphere =
      this._spSkyAtmosphere && this._spSkyAtmosphere.destroy();
    if (
      defined(this._featureRenderer) &&
      defined(this._featureRenderer.destroy)
    ) {
      this._featureRenderer.destroy(this);
    }
    return destroyObject(this);
  }
}

const scratchModelMatrix = new Matrix4();

function hasColorCorrection(skyAtmosphere) {
  return !(
    CesiumMath.equalsEpsilon(
      skyAtmosphere.hueShift,
      0.0,
      CesiumMath.EPSILON7,
    ) &&
    CesiumMath.equalsEpsilon(
      skyAtmosphere.saturationShift,
      0.0,
      CesiumMath.EPSILON7,
    ) &&
    CesiumMath.equalsEpsilon(
      skyAtmosphere.brightnessShift,
      0.0,
      CesiumMath.EPSILON7,
    )
  );
}

export default SkyAtmosphere;
