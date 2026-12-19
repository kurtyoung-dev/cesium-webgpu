import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  Color,
  defined,
  destroyObject,
  DeveloperError,
  Ellipsoid,
  Event,
  IntersectionTests,
  Math as CesiumMath,
  NearFarScalar,
  Ray,
  Rectangle,
} from "@cesium/core";
import buildModuleUrl from "../Core/buildModuleUrl.js";
import EllipsoidTerrainProvider from "../Core/EllipsoidTerrainProvider.js";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import Resource from "../Core/Resource.js";
import VerticalDatum from "../Core/VerticalDatum.js";
import ShaderSource from "../Renderer/ShaderSource.js";
import Texture from "../Renderer/Texture.js";
import GlobeFS from "../Shaders/GlobeFS.js";
import GlobeVS from "../Shaders/GlobeVS.js";
import AtmosphereCommon from "../Shaders/AtmosphereCommon.js";
import GroundAtmosphere from "../Shaders/GroundAtmosphere.js";
import CloudCollection from "./CloudCollection.js";
import GlobeSurfaceShaderSet from "./GlobeSurfaceShaderSet.js";
import LakeWaterClassificationProvider, {
  CompositeWaterClassificationProvider,
  PMTilesWaterAndBathymetryProvider,
  RiverWaterClassificationProvider,
} from "./WaterClassificationProvider.js";
import { PMTilesHydroArchive } from "./PMTilesHydroArchive.js";
import ToroidalHydroClipmap, {
  HydroClipmapQualityPreset,
  shouldSkipToroidalTileInvalidation,
} from "./ToroidalHydroClipmap.js";
import HydroFlowClipmap from "./HydroFlowClipmap.js";
import { GlobalCoastlineWaterClassificationProvider } from "./GlobalCoastlineWaterClassificationProvider.js";
import { WorldTerrainWaterMaskProvider } from "./WorldTerrainWaterMaskProvider.js";
import {
  parseBundledBathymetryTensor,
  setGlobalBundledBathymetryTensor,
} from "./BathymetryTensorMap.js";
import {
  parseBundledOceanBasinTensor,
  setGlobalBundledOceanBasinTensor,
} from "./OceanBasinTensorMap.js";
import GlobeSurfaceTileProvider, {
  resetGlobeWaterMirrors,
} from "./GlobeSurfaceTileProvider.js";
import { warmUpGlobePipelinesAhead } from "./GlobeSurfaceTileProviderRendering.js";
import GlobeTranslucency from "./GlobeTranslucency.js";
import { getSharedWasmQuantizedMeshBridge } from "./WasmQuantizedMeshBridge.js";
import ImageryLayer from "./ImageryLayer.js";
import ImageryLayerCollection from "./ImageryLayerCollection.js";
import TileMapServiceImageryProvider from "./TileMapServiceImageryProvider.js";
import {
  BUNDLED_NIGHT_IMAGERY_PATH,
  markNightImageryLayer,
  NIGHT_DARKNESS_DEFAULT,
  NIGHT_IMAGERY_LAYER_OPTIONS,
  NightImagerySource,
  nightImageryAction,
  nightImageryIsArmed,
  resolveNightDarkness,
  resolveNightImageryRequest,
} from "./GlobeNightImagery.js";
import {
  CELESTIAL_DEFAULT_MOON_INTENSITY,
  CELESTIAL_DEFAULT_ROUGHNESS,
  CELESTIAL_DEFAULT_SUN_INTENSITY,
} from "./CelestialWaterReflection.js";
import {
  advanceGlobeOceanWaveClock,
  createGlobeOceanWaveClock,
} from "./GlobeOceanWaveClock.js";
import findGlobeHeightTile from "./findGlobeHeightTile.js";
import QuadtreePrimitive from "./QuadtreePrimitive.js";
import SceneMode from "./SceneMode.js";
import ShadowMode from "./ShadowMode.js";
import VectorProvider from "../Core/VectorProvider.js";

/**
 * The globe rendered in the scene, including its terrain ({@link Globe#terrainProvider})
 * and imagery layers ({@link Globe#imageryLayers}).  Access the globe using {@link Scene#globe}.
 *
 * @alias Globe
 *
 * @param {Ellipsoid} [ellipsoid=Ellipsoid.default] Determines the size and shape of the
 * globe.
 */
class Globe {
  constructor(ellipsoid) {
    ellipsoid = ellipsoid ?? Ellipsoid.default;
    const terrainProvider = new EllipsoidTerrainProvider({
      ellipsoid: ellipsoid,
    });
    const imageryLayerCollection = new ImageryLayerCollection();
    const vectorProvider = new VectorProvider({
      tilingScheme: terrainProvider.tilingScheme,
    });

    this._ellipsoid = ellipsoid;
    this._imageryLayerCollection = imageryLayerCollection;

    this._surfaceShaderSet = new GlobeSurfaceShaderSet();
    this._material = undefined;

    this._surface = new QuadtreePrimitive({
      tileProvider: new GlobeSurfaceTileProvider({
        terrainProvider: terrainProvider,
        imageryLayers: imageryLayerCollection,
        surfaceShaderSet: this._surfaceShaderSet,
        vectorProvider,
      }),
    });

    this._terrainProvider = terrainProvider;
    this._terrainProviderChanged = new Event();

    this._vectorProvider = vectorProvider;

    this._undergroundColor = Color.clone(Color.BLACK);
    this._undergroundColorAlphaByDistance = new NearFarScalar(
      ellipsoid.maximumRadius / 1000.0,
      0.0,
      ellipsoid.maximumRadius / 5.0,
      1.0,
    );

    this._translucency = new GlobeTranslucency();

    // The globe-owned managed CloudCollection, and the source of truth for the
    // WebGPU environmental-effects volumetric cloud request: the
    // `atmosphericConditions` cloud facade, the AtmosphericEffects genus bias
    // and the weather ingest all write onto this collection's `.volumetric`
    // config, and the environmental-effects and cloud-aware god-ray gates read
    // its `renderMode`. Deliberately not added to the scene primitives — it
    // owns no billboards of its own and the volumetric raymarch runs in the
    // environmental-effects phase — so it is configuration only. A default
    // scene, with `renderMode` BILLBOARD and nothing published, drives no
    // extra rendering on either backend. WebGPU only; inert on WebGL.
    this._defaultCloudCollection = new CloudCollection();

    makeShadersDirty(this);

    /**
     * Determines if the globe will be shown.
     *
     * @type {boolean}
     * @default true
     */
    this.show = true;

    /**
     * When <code>true</code>, the globe surface emits a pick ID so
     * <code>scene.pick</code> over terrain returns this <code>Globe</code>.
     * Default <code>false</code> to match WebGL, where the globe has no pick
     * ID and <code>scene.pick</code> returns <code>undefined</code> over the
     * surface (use <code>scene.pickPosition</code> for the terrain position).
     * <p>
     * Currently honored by the WebGPU backend only; the WebGL globe path has
     * never generated pick IDs. Regardless of this flag, the globe always
     * contributes DEPTH to the WebGPU pick pass so <code>pickPosition</code>
     * works over terrain (matching WebGL's <code>updateForPick</code>).
     * </p>
     *
     * @type {boolean}
     * @default false
     */
    this.pickable = false;

    // Cached pick ID for the globe surface: one ID covers the whole globe.
    // Allocated lazily in `beginFrame` when `pickable` is true; its color is
    // mirrored onto the tile provider so the WebGPU camera UB packer can write
    // it into the pick-color tail. Destroyed in `destroy()`.
    this._pickId = undefined;
    // Ensure main-thread QuantizedMeshTerrainData WASM height-grid hooks remain
    // retained by bundlers (package.json marks Source/Scene side-effect-free).
    getSharedWasmQuantizedMeshBridge();

    this._oceanNormalMapResourceDirty = true;
    this._oceanNormalMapResource = new Resource({
      url: buildModuleUrl("Assets/Textures/waterNormalsSmall.jpg"),
    });

    /**
     * The maximum screen-space error used to drive level-of-detail refinement.  Higher
     * values will provide better performance but lower visual quality.
     *
     * @type {number}
     * @default 2
     */
    this.maximumScreenSpaceError = 2;

    /**
     * The size of the terrain tile cache, expressed as a number of tiles.  Any additional
     * tiles beyond this number will be freed, as long as they aren't needed for rendering
     * this frame.  A larger number will consume more memory but will show detail faster
     * when, for example, zooming out and then back in.
     *
     * @type {number}
     * @default 100
     */
    this.tileCacheSize = 100;

    /**
     * Gets or sets the number of loading descendant tiles that is considered "too many".
     * If a tile has too many loading descendants, that tile will be loaded and rendered before any of
     * its descendants are loaded and rendered. This means more feedback for the user that something
     * is happening at the cost of a longer overall load time. Setting this to 0 will cause each
     * tile level to be loaded successively, significantly increasing load time. Setting it to a large
     * number (e.g. 1000) will minimize the number of tiles that are loaded but tend to make
     * detail appear all at once after a long wait.
     * @type {number}
     * @default 20
     */
    this.loadingDescendantLimit = 20;

    /**
     * Gets or sets a value indicating whether the ancestors of rendered tiles should be preloaded.
     * Setting this to true optimizes the zoom-out experience and provides more detail in
     * newly-exposed areas when panning. The down side is that it requires loading more tiles.
     * @type {boolean}
     * @default true
     */
    this.preloadAncestors = true;

    /**
     * Gets or sets a value indicating whether the siblings of rendered tiles should be preloaded.
     * Setting this to true causes tiles with the same parent as a rendered tile to be loaded, even
     * if they are culled. Setting this to true may provide a better panning experience at the
     * cost of loading more tiles.
     * @type {boolean}
     * @default false
     */
    this.preloadSiblings = false;

    /**
     * The color to use to highlight terrain fill tiles. If undefined, fill tiles are not
     * highlighted at all. The alpha value is used to alpha blend with the tile's
     * actual color. Because terrain fill tiles do not represent the actual terrain surface,
     * it may be useful in some applications to indicate visually that they are not to be trusted.
     * @type {Color}
     * @default undefined
     */
    this.fillHighlightColor = undefined;

    /**
     * Enable lighting the globe with the scene's light source.
     *
     * @type {boolean}
     * @default false
     */
    this.enableLighting = false;

    /**
     * The strength of an optional warm appearance band centered on the
     * geometric day/night terminator. A value of {@code 0.0} disables the
     * effect and leaves physically-derived globe lighting unchanged; a value
     * of {@code 1.0} reproduces the fork's original stylized band. This only
     * takes effect when {@link Globe#enableLighting} is {@code true}.
     * Negative and non-finite values are treated as {@code 0.0} by the
     * renderers.
     *
     * @type {number}
     * @default 0.0
     */
    this.terminatorGlowStrength = 0.0;

    // The night-side floor, and whether the application chose it. The pair is
    // what lets the shipped default differ from upstream while an explicit
    // opt-out from the fork's night appearance still restores upstream exactly;
    // `resolveNightDarkness` holds that decision.
    this._nightDarkness = NIGHT_DARKNESS_DEFAULT;
    this._nightDarknessExplicit = false;

    /**
     * A multiplier to adjust terrain lambert lighting.
     * This number is multiplied by the result of <code>czm_getLambertDiffuse</code> in GlobeFS.glsl.
     * This only takes effect when <code>enableLighting</code> is <code>true</code>.
     *
     * @type {number}
     * @default 0.9
     */
    this.lambertDiffuseMultiplier = 0.9;

    /**
     * Enable dynamic lighting effects on atmosphere and fog. This only takes effect
     * when <code>enableLighting</code> is <code>true</code>.
     *
     * @type {boolean}
     * @default true
     */
    this.dynamicAtmosphereLighting = true;

    /**
     * Whether dynamic atmosphere lighting uses the sun direction instead of the scene's
     * light direction. This only takes effect when <code>enableLighting</code> and
     * <code>dynamicAtmosphereLighting</code> are <code>true</code>.
     *
     * @type {boolean}
     * @default false
     */
    this.dynamicAtmosphereLightingFromSun = false;

    /**
     * Enable the ground atmosphere, which is drawn over the globe when viewed from a distance between <code>lightingFadeInDistance</code> and <code>lightingFadeOutDistance</code>.
     *
     * @type {boolean}
     * @default true when using the WGS84 ellipsoid, false otherwise
     */
    this.showGroundAtmosphere = Ellipsoid.WGS84.equals(ellipsoid);

    /**
     * The intensity of the light that is used for computing the ground atmosphere color.
     *
     * @type {number}
     * @default 10.0
     */
    this.atmosphereLightIntensity = 10.0;

    /**
     * The Rayleigh scattering coefficient used in the atmospheric scattering equations for the ground atmosphere.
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
     * The Mie scattering coefficient used in the atmospheric scattering equations for the ground atmosphere.
     *
     * @type {Cartesian3}
     * @default Cartesian3(21e-6, 21e-6, 21e-6)
     */
    this.atmosphereMieCoefficient = new Cartesian3(21e-6, 21e-6, 21e-6);

    /**
     * The Rayleigh scale height used in the atmospheric scattering equations for the ground atmosphere, in meters.
     *
     * @type {number}
     * @default 10000.0
     */
    this.atmosphereRayleighScaleHeight = 10000.0;

    /**
     * The Mie scale height used in the atmospheric scattering equations for the ground atmosphere, in meters.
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
     * The distance where everything becomes lit. This only takes effect
     * when <code>enableLighting</code> or <code>showGroundAtmosphere</code> is <code>true</code>.
     *
     * @type {number}
     * @default 1/2 * pi * ellipsoid.minimumRadius
     */
    this.lightingFadeOutDistance =
      CesiumMath.PI_OVER_TWO * ellipsoid.minimumRadius;

    /**
     * The distance where lighting resumes. This only takes effect
     * when <code>enableLighting</code> or <code>showGroundAtmosphere</code> is <code>true</code>.
     *
     * @type {number}
     * @default pi * ellipsoid.minimumRadius
     */
    this.lightingFadeInDistance = CesiumMath.PI * ellipsoid.minimumRadius;

    /**
     * The distance where the darkness of night from the ground atmosphere fades out to a lit ground atmosphere.
     * This only takes effect when <code>showGroundAtmosphere</code>, <code>enableLighting</code>, and
     * <code>dynamicAtmosphereLighting</code> are <code>true</code>.
     *
     * @type {number}
     * @default 1/2 * pi * ellipsoid.minimumRadius
     */
    this.nightFadeOutDistance =
      CesiumMath.PI_OVER_TWO * ellipsoid.minimumRadius;

    /**
     * The distance where the darkness of night from the ground atmosphere fades in to an unlit ground atmosphere.
     * This only takes effect when <code>showGroundAtmosphere</code>, <code>enableLighting</code>, and
     * <code>dynamicAtmosphereLighting</code> are <code>true</code>.
     *
     * @type {number}
     * @default 5/2 * pi * ellipsoid.minimumRadius
     */
    this.nightFadeInDistance =
      5.0 * CesiumMath.PI_OVER_TWO * ellipsoid.minimumRadius;

    /**
     * True if an animated wave effect should be shown in areas of the globe
     * covered by water; otherwise, false.  This property is ignored if the
     * <code>terrainProvider</code> does not provide a water mask.
     *
     * @type {boolean}
     * @default true
     */
    this.showWaterEffect = true;

    // The water classification seam is opt-in through the `lakeWaterMask`
    // accessor, and the provider is fetched lazily on first enable so the
    // default-off path never loads the bundled Natural Earth lake dataset.
    this._lakeWaterMask = false;
    this._lakeWaterClassificationProvider = undefined;
    this._lakeWaterMaskLoadPending = false;

    this._globalWaterMask = false;
    this._globalWaterClassificationProvider = undefined;
    this._globalWaterMaskLoadPending = false;
    // The bundled bathymetry and ocean/inland basin tensors ride lazily along
    // with opt-in water masks and auto hydro clipmaps (never loaded on default-off).
    this._globalBathymetryTensor = undefined;
    this._globalBathymetryTensorLoadPending = false;
    this._globalOceanBasinTensor = undefined;
    this._globalOceanBasinTensorLoadPending = false;
    this._riverWaterMask = false;
    this._riverWaterClassificationProvider = undefined;
    this._riverWaterMaskLoadPending = false;
    this._hydroClipmapUrl = undefined;
    this._hydroClipmapQuality = undefined;
    this._pmtilesHydroArchive = undefined;
    this._pmtilesWaterClassificationProvider = undefined;
    this._toroidalHydroClipmap = undefined;
    this._flowAdvectionEnabled = false;
    this._enableRiverFlowRaster = false;
    this._hydroFlowUrl = undefined;
    this._hydroFlowArchive = undefined;
    this._hydroFlowClipmap = undefined;
    this._compositeWaterClassificationProvider = undefined;
    // Rebuilt in place each frame: the providers the water mask currently
    // composites, kept here so `beginFrame` allocates nothing.
    this._activeWaterProviders = [];
    // The last `water.regions.version` this globe rebuilt the masks for.
    this._waterRegionsVersionSeen = 0;

    // Auto-managed night imagery. The state record holds what the attached
    // layer was built from, so an unchanged request is a no-op and a changed
    // one destroys the old layer rather than stacking a second one on it.
    this._nightImagery = true;
    this._nightImageryExplicit = false;
    this._ownsDefaultImageryStack = false;
    this._nightImageryLayer = undefined;
    this._nightImageryState = {
      source: NightImagerySource.NONE,
      provider: undefined,
    };

    /**
     * When true, night-side imagery layers with nightAlpha > dayAlpha are
     * treated as emissive city lights, boosted proportional to their luminance.
     * Both renderers apply the same emission law, so the night side glows the
     * same way whichever backend is in use.
     * <p>
     * The emission is added per layer, on top of the composited surface, and
     * only for a layer whose resolved night alpha exceeds its day alpha - an
     * ordinary layer, which covers day and night alike, contributes none.
     * </p>
     * <p>
     * Setting this to <code>false</code> produces zero emission. The enable and
     * {@link Globe#nightIntensity} travel as separate signals precisely so that
     * it can: an off state encoded as <code>nightIntensity = 0.0</code> would
     * collide with the shader's unset sentinel and render as the default 2.5.
     * </p>
     * @type {boolean}
     * @default true
     */
    this.enableNightLights = true;

    /**
     * Normalized `[0, 1]` surface snow accumulation fraction across dry terrain.
     * When `0.0` (default), no snow weathering is compiled or applied unless
     * precipitation snow accumulation is active.
     *
     * @type {number}
     * @default 0.0
     */
    this.snowCover = 0.0;

    /**
     * Normalized `[0, 1]` porous rain wetness, puddle Fresnel, and cliff runnel
     * intensity across terrain. Default `0.0` leaves the render unchanged.
     *
     * @type {number}
     * @default 0.0
     */
    this.surfaceWetness = 0.0;

    /**
     * Normalized `[0, 1]` Airy wave-optical primary (`42 deg`) and secondary
     * (`51 deg`) rainbow intensity over sunlit distant rain/mist. Default `0.0`.
     *
     * @type {number}
     * @default 0.0
     */
    this.rainbowStrength = 0.0;

    /**
     * Opt-in ENU tangent-space RTE terrain PBR detail synthesis (biplanar cliff
     * rock strata, slope/aspect snowline, and wet shoreline). Default `false`
     * keeps baseline imagery rendering unchanged.
     *
     * @type {boolean}
     * @default false
     */
    this.enableTerrainPbrSynthesis = false;

    /**
     * Slope-driven rock/cliff strata blend strength in `[0, 1]` when
     * {@link Globe#enableTerrainPbrSynthesis} is enabled.
     *
     * @type {number}
     * @default 0.65
     */
    this.terrainPbrCliffStrength = 0.65;

    /**
     * Nominal elevation (meters) for alpine snowline onset when
     * {@link Globe#enableTerrainPbrSynthesis} is enabled.
     *
     * @type {number}
     * @default 2400.0
     */
    this.terrainPbrSnowlineMeters = 2400.0;

    /**
     * Coastline water-mask SDF wet-shoreline transition width in normalized
     * mask units when {@link Globe#enableTerrainPbrSynthesis} is enabled.
     *
     * @type {number}
     * @default 0.18
     */
    this.terrainPbrWetShoreWidth = 0.18;

    /**
     * Multiplier for night-side city light emission brightness.
     * Higher values = brighter city lights. 0 = no emission.
     * <p>
     * <code>0</code> is honoured: {@link Globe#enableNightLights} carries the
     * off state separately, so a zero here is never confused with the shader's
     * unset sentinel and never falls back to the default 2.5.
     * </p>
     * @type {number}
     * @default 2.5
     */
    this.nightIntensity = 2.5;

    /**
     * Selects the WebGPU ocean styling model. This gates how water surfaces are
     * coloured, not the waves: the animated wave-normal march is shared and
     * always runs, under the same default-true {@link Globe#showWaterEffect} as
     * WebGL, so the ocean animates identically either way.
     * <p>
     * When <code>false</code> (the default), WebGPU renders the classic
     * WebGL-parity water look: imagery preserved with wave-diffuse,
     * non-diffuse, and Phong-specular highlights added on top — a faithful
     * port of WebGL's <code>computeWaterColor</code>. This matches WebGL.
     * </p>
     * <p>
     * When <code>true</code>, both WebGPU and WebGL2 (Tier 1) apply additive
     * enhanced ocean styling: deep-water tinting/darkening, Schlick Fresnel sky
     * reflection, crest subsurface scatter, and wave-slope whitecap foam.
     * Off by default so the default globe stays visually identical to baseline.
     * A runtime change takes effect on the next frame without a reload.
     * </p>
     * @type {boolean}
     * @default false
     */
    this.enableEnhancedOcean = false;

    /**
     * When <code>true</code>, the WebGL2 water of the terrain's water mask adds
     * a near-field capillary glitter band to the wave normal and a wet-sand
     * band with a moving swash glint along soft shore edges of the mask. Only
     * applies while {@link Globe#showWaterEffect} is <code>true</code> and the
     * terrain provides a water mask.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.enableOceanShoreDetail = false;

    /**
     * When <code>true</code>, a {@link Globe#material} lights the WebGPU globe
     * surface as well as colouring it: the material's normal replaces the
     * surface normal (with an east-north-up tangent frame) and re-lights the
     * colour under the sun, its emission is added, and its specular and
     * shininess add a highlight. When <code>false</code>, the material blends
     * its diffuse colour and alpha over the surface and nothing else.
     * WebGL ignores this property: it always blends diffuse and alpha only.
     * Has no effect without a globe material. A runtime change takes effect on
     * the next frame without a reload.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.enableMaterialLighting = false;

    /**
     * When true, the globe's water reflects the Sun and the Moon through a
     * microfacet lobe rather than the classic Phong highlight: a Cook-Torrance
     * glint whose width has a floor set by the reflecting body's own angular
     * radius, so a mirror-calm sea shows a disc instead of a flickering point,
     * and a moonglade that arrives as the Sun sets and fades as it rises.
     * <p>
     * The two lights hand over across the terminator through complementary
     * weights, so neither is counted twice and no seam frame appears between
     * them. The Moon's contribution is additionally weighted by its
     * illuminated fraction and by a five-degree rise gate, and vanishes
     * entirely on a frame that draws no Moon.
     * </p>
     * <p>
     * Off by default, and off is exact: every uniform the feature reads is
     * positive zero while it is false, so the water renders the highlight it
     * has always rendered. It applies to the globe's water-mask ocean under
     * both styling models — {@link Globe#enableEnhancedOcean} selects how the
     * water is coloured, not which glint law it uses.
     * </p>
     * <p>
     * On WebGL the reduced twin ships: the moonglade is reflected, the daytime
     * Sun glint stays the classic Phong lobe. The opt-in FFT ocean at
     * <code>scene.globe.water.ocean</code> carries the same feature under its
     * own <code>celestialReflection</code> property, resolved by the same law.
     * </p>
     * @type {boolean}
     * @default false
     */
    this.oceanCelestialReflection = false;

    /**
     * Base microfacet roughness of the near water, clamped to [0.02, 1].
     * Only read while {@link Globe#oceanCelestialReflection} is true.
     * <p>
     * The shader grows this with distance: a single wave-normal tap resolves
     * less of the slope the further the fragment is, and the unresolved slope
     * is exactly what a microfacet roughness stands for, so the far band
     * self-roughens into a wider, dimmer path while the near water keeps a
     * tight sparkle. That growth is a proxy for the lost slope, not a
     * filtered normal distribution.
     * </p>
     * @type {number}
     * @default 0.06
     */
    this.oceanCelestialRoughness = CELESTIAL_DEFAULT_ROUGHNESS;

    /**
     * Multiplier on the reflected solar disc. Floored at 0, because a negative
     * multiplier would subtract light from the water rather than dim the disc.
     * Only read while {@link Globe#oceanCelestialReflection} is true.
     * @type {number}
     * @default 1
     */
    this.oceanCelestialSunIntensity = CELESTIAL_DEFAULT_SUN_INTENSITY;

    /**
     * Multiplier on the reflected lunar disc. Floored at 0.
     * Only read while {@link Globe#oceanCelestialReflection} is true.
     * <p>
     * The default is an appearance dial, not photometry: full moonlight is
     * about four millionths of noon sunlight, and the ocean's radiance is not
     * calibrated in physical units, so the true ratio would render as nothing.
     * </p>
     * @type {number}
     * @default 0.35
     */
    this.oceanCelestialMoonIntensity = CELESTIAL_DEFAULT_MOON_INTENSITY;

    /**
     * Deep ocean water color (RGB). Blended with imagery on water surfaces.
     * @type {object}
     * @default { x: 0.008, y: 0.045, z: 0.12 }
     */
    this.oceanDeepColor = { x: 0.008, y: 0.045, z: 0.12 };

    /**
     * Fresnel exponent controlling how reflective water is at grazing angles.
     * Higher values = more reflective at shallow viewing angles.
     * @type {number}
     * @default 5.0
     */
    this.oceanFresnelPower = 5.0;

    /**
     * Base reflectivity of water at normal incidence (F0).
     * Physical water is 0.02-0.04. Higher for stylized water.
     * @type {number}
     * @default 0.04
     */
    this.oceanReflectivity = 0.04;

    /**
     * Wave steepness threshold for generating foam/whitecaps.
     * Lower values = more foam. Range 0-1.
     * @type {number}
     * @default 0.35
     */
    this.oceanFoamThreshold = 0.35;

    /**
     * How much the water surface darkens imagery beneath it.
     * 1.0 = no darkening, 0.0 = fully dark. Default 0.6.
     * @type {number}
     * @default 0.6
     */
    this.oceanDarkening = 0.6;

    /**
     * True if primitives such as billboards, polylines, labels, etc. should be depth-tested
     * against the terrain surface, or false if such primitives should always be drawn on top
     * of terrain unless they're on the opposite side of the globe.  The disadvantage of depth
     * testing primitives against terrain is that slight numerical noise or terrain level-of-detail
     * switched can sometimes make a primitive that should be on the surface disappear underneath it.
     *
     * @type {boolean}
     * @default false
     *
     */
    this.depthTestAgainstTerrain = false;

    /**
     * Determines whether the globe casts or receives shadows from light sources. Setting the globe
     * to cast shadows may impact performance since the terrain is rendered again from the light's perspective.
     * Currently only terrain that is in view casts shadows. By default the globe does not cast shadows.
     *
     * @type {ShadowMode}
     * @default ShadowMode.RECEIVE_ONLY
     */
    this.shadows = ShadowMode.RECEIVE_ONLY;

    /**
     * The hue shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A hue shift of 1.0 indicates a complete rotation of the hues available.
     * @type {number}
     * @default 0.0
     */
    this.atmosphereHueShift = 0.0;

    /**
     * The saturation shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A saturation shift of -1.0 is monochrome.
     * @type {number}
     * @default 0.0
     */
    this.atmosphereSaturationShift = 0.0;

    /**
     * The brightness shift to apply to the atmosphere. Defaults to 0.0 (no shift).
     * A brightness shift of -1.0 is complete darkness, which will let space show through.
     * @type {number}
     * @default 0.0
     */
    this.atmosphereBrightnessShift = 0.0;

    /**
     * Whether to show terrain skirts. Terrain skirts are geometry extending downwards from a tile's edges used to hide seams between neighboring tiles.
     * Skirts are always hidden when the camera is underground or translucency is enabled.
     *
     * @type {boolean}
     * @default true
     */
    this.showSkirts = true;

    /**
     * Whether to cull back-facing terrain. Back faces are not culled when the camera is underground or translucency is enabled.
     *
     * @type {boolean}
     * @default true
     */
    this.backFaceCulling = true;

    this._oceanNormalMap = undefined;
    this._zoomedOutOceanSpecularIntensity = undefined;

    /**
     * Determines the darkness of the vertex shadow.
     * This only takes effect when <code>enableLighting</code> is <code>true</code>.
     *
     * @type {number}
     * @default 0.3
     */
    this.vertexShadowDarkness = 0.3;

    // The facades are wired by Scene after construction, to avoid a circular
    // import: Scene imports AtmosphericConditions and GlobeWater and hangs
    // them here once `scene.atmosphere`, `scene.fog` and `scene.skyAtmosphere`
    // are all built. The water facade is created on the first `globe.water`
    // read (`_bindWaterFacade`) or on the first frame with
    // `enableEnhancedOcean` on, so a default globe whose water is never asked
    // for builds no facade and mirrors none of it per frame.
    this._atmosphericConditions = undefined;
    this._water = undefined;
    this._waterScene = undefined;
    this._WaterFacade = undefined;
    // Whether `beginFrame` has written the facade's mirrors into the tile
    // provider since the facade was last bound, so a rebind that drops the
    // facade puts the provider's defaults back once.
    this._waterMirrorsWritten = false;
    this._autoHydroClipmap = false;
    this._toroidalHydroClipmapAuto = false;
    this._worldTerrainWaterMaskProvider = undefined;

    // The water-mask ocean's wave phase, in scene seconds. Owned here because
    // it is backend-agnostic: `beginFrame` resolves it above the point where
    // the two renderers diverge and both read the one number.
    this._oceanWaveClock = createGlobeOceanWaveClock();
  }

  /**
   * Gets an ellipsoid describing the shape of this globe.
   * @type {Ellipsoid}
   */
  get ellipsoid() {
    return this._ellipsoid;
  }

  /**
   * Canonical facade for atmosphere/fog/cloud/weather/night state.
   * Delegates through to the existing legacy storage — see
   * {@link AtmosphericConditions}. Lazily wired by {@link Scene} during
   * construction; `undefined` if this Globe has not yet been attached to
   * a Scene.
   * @type {AtmosphericConditions}
   * @readonly
   */
  get atmosphericConditions() {
    return this._atmosphericConditions;
  }

  /**
   * Canonical facade for water state. Delegates to the existing Globe
   * water fields — see {@link GlobeWater}.
   * @type {GlobeWater}
   * @readonly
   */
  get water() {
    if (!defined(this._water) && defined(this._WaterFacade)) {
      this._water = new this._WaterFacade(this._waterScene, this);
    }
    return this._water;
  }

  /**
   * Binds the water facade to a scene without creating it: the facade is
   * built on the first {@link Globe#water} read, and a rebind drops the one
   * the previous scene built, as constructing a fresh one did. Engine code
   * that only asks whether a facade setting is in force reads
   * <code>_water</code>, so the default path never creates it.
   *
   * @param {Scene} scene The owning scene.
   * @param {Function} WaterFacade The facade class, passed in by Scene to keep
   *   the import graph as it was.
   * @private
   */
  _bindWaterFacade(scene, WaterFacade) {
    this._waterScene = scene;
    this._WaterFacade = WaterFacade;
    this._water = undefined;
  }

  /**
   * Asks the scene's renderer for the pipelines this globe draws its first
   * tiles with, at the moment the globe is attached and ahead of the scene's
   * first frame. A renderer that compiles nothing ahead of drawing ignores
   * the request.
   *
   * @param {Scene} scene The scene this globe was attached to.
   * @private
   */
  _warmSurfacePipelines(scene) {
    warmUpGlobePipelinesAhead(scene.context, scene);
  }

  /**
   * Rendered surface tiles selected by the quadtree for the current frame,
   * exposed so {@link GlobeWater} dive-gate checks do not reach through
   * `this._surface._tilesToRender` directly.
   *
   * @type {QuadtreeTile[]|undefined}
   * @readonly
   * @private
   */
  get _renderedSurfaceTiles() {
    return this._surface?._tilesToRender;
  }

  /**
   * The tile {@link Globe#getHeight} reads the height at a position from, drawn
   * this frame or not, exposed so the {@link GlobeWater} dive gate reads the
   * water of the same tile without walking the quadtree itself.
   *
   * @param {Cartographic} cartographic The position.
   * @returns {QuadtreeTile|undefined} The deepest tile with a rendered mesh on the position's quadtree path, or <code>undefined</code> when there is none.
   * @private
   */
  _getHeightTile(cartographic) {
    return findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);
  }

  /**
   * Gets the collection of image layers that will be rendered on this globe.
   * @type {ImageryLayerCollection}
   */
  get imageryLayers() {
    return this._imageryLayerCollection;
  }

  /**
   * Gets an event that's raised when an imagery layer is added, shown, hidden, moved, or removed.
   *
   * @type {Event}
   * @readonly
   */
  get imageryLayersUpdatedEvent() {
    return this._surface.tileProvider.imageryLayersUpdatedEvent;
  }

  /**
   * Returns <code>true</code> when the tile load queue is empty, <code>false</code> otherwise.  When the load queue is empty,
   * all terrain and imagery for the current view have been loaded.
   * @type {boolean}
   * @readonly
   */
  get tilesLoaded() {
    if (!defined(this._surface)) {
      return true;
    }
    return (
      this._surface._tileLoadQueueHigh.length === 0 &&
      this._surface._tileLoadQueueMedium.length === 0 &&
      this._surface._tileLoadQueueLow.length === 0
    );
  }

  /**
   * Gets or sets the color of the globe when no imagery is available.
   * @type {Color}
   */
  get baseColor() {
    return this._surface.tileProvider.baseColor;
  }

  set baseColor(value) {
    this._surface.tileProvider.baseColor = value;
  }

  /**
   * A property specifying a {@link ClippingPlaneCollection} used to selectively disable rendering on the outside of each plane.
   *
   * @type {ClippingPlaneCollection}
   */
  get clippingPlanes() {
    return this._surface.tileProvider.clippingPlanes;
  }

  set clippingPlanes(value) {
    this._surface.tileProvider.clippingPlanes = value;
  }

  /**
   * A property specifying a {@link ClippingPolygonCollection} used to selectively disable rendering inside or outside a list of polygons.
   *
   * @type {ClippingPolygonCollection}
   */
  get clippingPolygons() {
    return this._surface.tileProvider.clippingPolygons;
  }

  set clippingPolygons(value) {
    this._surface.tileProvider.clippingPolygons = value;
  }

  /**
   * A property specifying a {@link Rectangle} used to limit globe rendering to a cartographic area.
   * Defaults to the maximum extent of cartographic coordinates.
   *
   * @type {Rectangle}
   * @default {@link Rectangle.MAX_VALUE}
   */
  get cartographicLimitRectangle() {
    return this._surface.tileProvider.cartographicLimitRectangle;
  }

  set cartographicLimitRectangle(value) {
    if (!defined(value)) {
      value = Rectangle.clone(Rectangle.MAX_VALUE);
    }
    this._surface.tileProvider.cartographicLimitRectangle = value;
  }

  /**
   * The normal map to use for rendering waves in the ocean.  Setting this property will
   * only have an effect if the configured terrain provider includes a water mask.
   * @type {string}
   * @default buildModuleUrl('Assets/Textures/waterNormalsSmall.jpg')
   */
  get oceanNormalMapUrl() {
    return this._oceanNormalMapResource.url;
  }

  set oceanNormalMapUrl(value) {
    this._oceanNormalMapResource.url = value;
    this._oceanNormalMapResourceDirty = true;
  }

  /**
   * When true, the terrain provider's per-tile water mask is augmented
   * with Natural Earth 1:10m lake polygons (public domain), so large
   * inland lakes (the Great Lakes, Baikal, Victoria, …) receive the
   * animated water effect that ocean-only provider masks deny them.
   * Only takes effect when the terrain provider supplies a water mask
   * (e.g. Cesium World Terrain with <code>requestWaterMask: true</code>)
   * or {@link Globe#globalWaterMask} is also true, and
   * {@link Globe#showWaterEffect} is enabled. Over terrain without a water
   * mask, the default ellipsoid included, it changes nothing on its own.
   * Natural Earth playa and reef polygons in the dataset are not painted.
   * The bundled lake dataset (~940 KiB) is fetched lazily on first enable.
   *
   * @type {boolean}
   * @default false
   */
  get lakeWaterMask() {
    return this._lakeWaterMask;
  }

  set lakeWaterMask(value) {
    value = value === true;
    if (value === this._lakeWaterMask) {
      return;
    }
    this._lakeWaterMask = value;
    if (
      value &&
      !defined(this._lakeWaterClassificationProvider) &&
      !this._lakeWaterMaskLoadPending
    ) {
      this._lakeWaterMaskLoadPending = true;
      const that = this;
      Resource.fetchArrayBuffer(
        buildModuleUrl("Assets/WaterMask/ne10mLakes.bin"),
      )
        .then(function (buffer) {
          that._lakeWaterClassificationProvider =
            new LakeWaterClassificationProvider(buffer);
          that._lakeWaterMaskLoadPending = false;
          // Tiles that loaded while the dataset was in flight already
          // created their water-mask textures; reload so lake tiles pick
          // up the augmented mask.
          if (that._lakeWaterMask) {
            that._surface.invalidateAllTiles();
          }
        })
        .catch(function (error) {
          that._lakeWaterMaskLoadPending = false;
          console.error(
            `[CesiumJS] Globe.lakeWaterMask: failed to load the bundled lake dataset: ${error}`,
          );
        });
    }
    // Rebuild tiles so toggling takes effect on already-loaded tiles.
    this._surface.invalidateAllTiles();
  }

  /**
   * When true, a lightweight vector dataset of global coastlines and oceans
   * provides water masks for all terrain tiles globally, enabling natural
   * planetary oceans and coastlines even when the terrain provider does not
   * supply a water mask. The bundled coastline dataset (about 1.8 MiB) and
   * the bathymetry tensor that rides along with it (about 1.0 MiB) are
   * fetched lazily on first enable.
   * <p>
   * The dataset covers oceans, seas and coasts. Inland lakes are not in it:
   * they appear only when {@link Globe#lakeWaterMask} is also true (about
   * 0.9 MiB of its own), and major rivers only with {@link Globe#riverWaterMask}
   * (about 1.1 MiB).
   * </p>
   *
   * @type {boolean}
   * @default false
   */
  get globalWaterMask() {
    return this._globalWaterMask;
  }

  set globalWaterMask(value) {
    value = value === true;
    if (value === this._globalWaterMask) {
      return;
    }
    this._globalWaterMask = value;
    if (
      value &&
      !defined(this._globalWaterClassificationProvider) &&
      !this._globalWaterMaskLoadPending
    ) {
      this._globalWaterMaskLoadPending = true;
      Resource.fetchArrayBuffer(
        buildModuleUrl("Assets/WaterMask/ne50mCoastlines.bin"),
      )
        .then((buffer) => {
          this._globalWaterClassificationProvider =
            new GlobalCoastlineWaterClassificationProvider(buffer);
          this._globalWaterMaskLoadPending = false;
          this._loadBathymetryTensor();
          if (this._globalWaterMask) {
            this._surface.invalidateAllTiles();
          }
        })
        .catch((error) => {
          this._globalWaterMaskLoadPending = false;
          this._loadBathymetryTensor();
          console.error(
            `[CesiumJS] Globe.globalWaterMask: failed to load coastline dataset: ${error}`,
          );
        });
    }
    this._surface.invalidateAllTiles();
  }

  /**
   * Fetches and parses the bundled bathymetry tensor once. The coastline
   * mask can render without it, so a failure is logged (once per attempt)
   * and otherwise leaves the globe as it was.
   * @private
   */
  _loadBathymetryTensor() {
    this._loadOceanBasinTensor();
    if (
      defined(this._globalBathymetryTensor) ||
      this._globalBathymetryTensorLoadPending
    ) {
      return;
    }
    this._globalBathymetryTensorLoadPending = true;
    Resource.fetchArrayBuffer(
      buildModuleUrl("Assets/WaterMask/globalBathymetryTensor.bin"),
    )
      .then((bathyBuffer) => {
        const parsed = parseBundledBathymetryTensor(bathyBuffer);
        this._globalBathymetryTensor = parsed;
        setGlobalBundledBathymetryTensor(parsed);
        this._globalBathymetryTensorLoadPending = false;
        if (this._globalWaterMask) {
          this._surface.invalidateAllTiles();
        }
      })
      .catch((error) => {
        this._globalBathymetryTensorLoadPending = false;
        console.error(
          `[CesiumJS] Globe.globalWaterMask: failed to load the bundled bathymetry tensor (Assets/WaterMask/globalBathymetryTensor.bin): ${error}`,
        );
      });
  }

  /**
   * Fetches and parses the bundled Public-Domain ocean/inland basin tensor
   * (`OBT1`) once when opt-in water masks or toroidal hydro clipmap are active.
   * Never fetched on the default-off path.
   * @private
   */
  _loadOceanBasinTensor() {
    if (
      defined(this._globalOceanBasinTensor) ||
      this._globalOceanBasinTensorLoadPending
    ) {
      return;
    }
    this._globalOceanBasinTensorLoadPending = true;
    Resource.fetchArrayBuffer(
      buildModuleUrl("Assets/WaterMask/globalOceanBasinTensor.bin"),
    )
      .then((basinBuffer) => {
        const parsed = parseBundledOceanBasinTensor(basinBuffer);
        this._globalOceanBasinTensor = parsed;
        setGlobalBundledOceanBasinTensor(parsed);
        this._globalOceanBasinTensorLoadPending = false;
        if (this._worldTerrainWaterMaskProvider) {
          this._worldTerrainWaterMaskProvider.setOceanBasinTensor(parsed);
        }
        if (this._toroidalHydroClipmap) {
          this._toroidalHydroClipmap.resetAllRings();
        }
        if (this._hydroFlowClipmap) {
          this._hydroFlowClipmap.markDirty();
        }
        if (
          this._globalWaterMask ||
          this._lakeWaterMask ||
          this._riverWaterMask
        ) {
          this._surface.invalidateAllTiles();
        }
      })
      .catch((error) => {
        this._globalOceanBasinTensorLoadPending = false;
        console.error(
          `[CesiumJS] Globe: failed to load the bundled ocean basin tensor (Assets/WaterMask/globalOceanBasinTensor.bin): ${error}`,
        );
      });
  }

  /**
   * When true, major continental rivers and deltas from the bundled Natural Earth
   * 1:10m rivers dataset are composited into the terrain water mask.
   * Like {@link Globe#lakeWaterMask}, it takes effect only when the terrain
   * provider supplies a water mask or {@link Globe#globalWaterMask} is also
   * true; on its own it changes nothing.
   *
   * @type {boolean}
   * @default false
   */
  get riverWaterMask() {
    return this._riverWaterMask;
  }

  set riverWaterMask(value) {
    value = value === true;
    if (value === this._riverWaterMask) {
      return;
    }
    this._riverWaterMask = value;
    if (
      value &&
      !defined(this._riverWaterClassificationProvider) &&
      !this._riverWaterMaskLoadPending
    ) {
      this._riverWaterMaskLoadPending = true;
      const that = this;
      Resource.fetchArrayBuffer(
        buildModuleUrl("Assets/WaterMask/ne10mRivers.bin"),
      )
        .then(function (buffer) {
          that._riverWaterClassificationProvider =
            new RiverWaterClassificationProvider(buffer);
          that._riverWaterMaskLoadPending = false;
          if (that._riverWaterMask) {
            that._surface.invalidateAllTiles();
          }
        })
        .catch(function (error) {
          that._riverWaterMaskLoadPending = false;
          console.error(
            `[CesiumJS] Globe.riverWaterMask: failed to load river dataset: ${error}`,
          );
        });
    }
    this._surface.invalidateAllTiles();
  }

  /**
   * URL of an on-demand Hilbert-indexed PMTiles v3 hydrography and bathymetry
   * archive feeding {@link PMTilesWaterAndBathymetryProvider} and the 5-ring
   * toroidal clipmap ({@link ToroidalHydroClipmap}). Setting an empty string or
   * <code>undefined</code> detaches the archive and restores per-tile masks.
   *
   * @type {string|undefined}
   * @default undefined
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get hydroClipmapUrl() {
    return this._hydroClipmapUrl;
  }

  set hydroClipmapUrl(value) {
    const normalized =
      typeof value === "string" && value.trim().length > 0
        ? value.trim()
        : undefined;
    if (normalized === this._hydroClipmapUrl) {
      return;
    }
    this._hydroClipmapUrl = normalized;
    if (
      defined(this._toroidalHydroClipmap) &&
      !this._toroidalHydroClipmap.isDestroyed()
    ) {
      this._toroidalHydroClipmap.destroy();
    }
    this._toroidalHydroClipmap = undefined;
    if (defined(this._worldTerrainWaterMaskProvider)) {
      this._worldTerrainWaterMaskProvider.clear();
      this._worldTerrainWaterMaskProvider = undefined;
    }
    this._toroidalHydroClipmapAuto = false;
    this._pmtilesHydroArchive = undefined;
    this._pmtilesWaterClassificationProvider = undefined;
    if (defined(normalized)) {
      const archive = new PMTilesHydroArchive({ url: normalized });
      const provider = PMTilesWaterAndBathymetryProvider.fromArchive(archive);
      this._pmtilesHydroArchive = archive;
      this._pmtilesWaterClassificationProvider = provider;
      this._toroidalHydroClipmap = new ToroidalHydroClipmap({
        archive,
        pmtilesProvider: provider,
        qualityPreset: this._hydroClipmapQuality,
      });
    }
    this._surface.invalidateAllTiles();
  }

  /**
   * Active 5-ring geodetic toroidal hydrography and bathymetry clipmap manager,
   * created automatically when {@link Globe#hydroClipmapUrl} is configured or
   * assigned directly for custom/offline archives.
   *
   * @type {ToroidalHydroClipmap|undefined}
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   * @private
   */
  get toroidalHydroClipmap() {
    return this._toroidalHydroClipmap;
  }

  set toroidalHydroClipmap(value) {
    if (value === this._toroidalHydroClipmap) {
      return;
    }
    if (
      defined(this._toroidalHydroClipmap) &&
      !this._toroidalHydroClipmap.isDestroyed()
    ) {
      this._toroidalHydroClipmap.destroy();
    }
    this._toroidalHydroClipmap = value ?? undefined;
    this._toroidalHydroClipmapAuto = false;
    this._pmtilesHydroArchive = value?.archive ?? undefined;
    this._surface.invalidateAllTiles();
  }

  /**
   * Quality preset for the toroidal hydrography clipmap (`"low"` = 256² / 2.5 MiB,
   * `"medium"` = 512² / 10.0 MiB, `"high"` = 896² / 30.6 MiB,
   * `"ultra"` = 1024² / 40.0 MiB). When undefined, a clipmap built from
   * {@link Globe#hydroClipmapUrl} uses 1024² rings with a 15 m x 4^r texel
   * ladder, and the automatic ocean-only clipmap uses `"medium"`.
   *
   * @type {string|undefined}
   * @default undefined
   */
  get hydroClipmapQuality() {
    return this._hydroClipmapQuality;
  }

  set hydroClipmapQuality(value) {
    const normalized =
      typeof value === "string" && value.trim().length > 0
        ? value.trim().toLowerCase()
        : undefined;
    if (normalized === this._hydroClipmapQuality) {
      return;
    }
    this._hydroClipmapQuality = normalized;
    if (
      (defined(this._hydroClipmapUrl) && defined(this._pmtilesHydroArchive)) ||
      defined(this._toroidalHydroClipmap)
    ) {
      const prevArchive =
        this._pmtilesHydroArchive ?? this._toroidalHydroClipmap?.archive;
      const prevOceanOnly = Boolean(this._toroidalHydroClipmap?.oceanOnly);
      if (
        defined(this._toroidalHydroClipmap) &&
        !this._toroidalHydroClipmap.isDestroyed()
      ) {
        this._toroidalHydroClipmap.destroy();
      }
      this._toroidalHydroClipmap = new ToroidalHydroClipmap({
        archive: prevArchive ?? null,
        pmtilesProvider: this._pmtilesWaterClassificationProvider ?? null,
        qualityPreset: this._hydroClipmapQuality,
        oceanOnly: prevOceanOnly,
      });
      if (!prevOceanOnly) {
        this._surface.invalidateAllTiles();
      }
    }
  }

  /**
   * When <code>true</code> and the globe's FFT ocean is enabled, the globe
   * creates a toroidal hydrography clipmap by itself, over terrain that carries
   * a water mask or under a water classification provider, and removes it when
   * it is no longer needed. When <code>false</code>, a clipmap exists only if
   * the page supplies one through {@link Globe#hydroClipmapUrl} or assigns one
   * directly. The property is read on both renderers.
   *
   * @type {boolean}
   * @default false
   */
  get autoHydroClipmap() {
    return this._autoHydroClipmap;
  }

  set autoHydroClipmap(value) {
    this._autoHydroClipmap = value === true;
  }

  /**
   * Enables unified global ocean current, barotropic tidal current, and
   * downhill river flow advection via {@link HydroFlowClipmap}.
   *
   * @type {boolean}
   * @default false
   */
  get flowAdvectionEnabled() {
    return this._flowAdvectionEnabled;
  }

  set flowAdvectionEnabled(value) {
    const next = Boolean(value);
    if (next === this._flowAdvectionEnabled) {
      return;
    }
    this._flowAdvectionEnabled = next;
    if (next && !defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap = new HydroFlowClipmap({
        flowArchive: this._hydroFlowArchive ?? null,
      });
    }
    if (defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap.enabled = next;
    }
  }

  /**
   * Enables high-resolution river flow rasterization in the inner ring of
   * {@link HydroFlowClipmap} while flow advection and a river provider are active.
   *
   * @type {boolean}
   * @default false
   */
  get enableRiverFlowRaster() {
    return this._enableRiverFlowRaster;
  }

  set enableRiverFlowRaster(value) {
    this._enableRiverFlowRaster = Boolean(value);
    if (defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap.enableRiverFlowRaster =
        this._enableRiverFlowRaster;
    }
  }

  /**
   * Optional PMTiles v3 archive URL supplying tiled ocean surface currents
   * (`FLOW_CURRENTS`) or tidal harmonic grids (`TIDE_HARMONICS_TCG1`).
   *
   * @type {string|undefined}
   */
  get hydroFlowUrl() {
    return this._hydroFlowUrl;
  }

  set hydroFlowUrl(value) {
    const normalized =
      typeof value === "string" && value.trim().length > 0
        ? value.trim()
        : undefined;
    if (normalized === this._hydroFlowUrl) {
      return;
    }
    this._hydroFlowUrl = normalized;
    this._hydroFlowArchive = defined(normalized)
      ? new PMTilesHydroArchive({ url: normalized })
      : undefined;
    if (defined(normalized) && !defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap = new HydroFlowClipmap({
        flowArchive: this._hydroFlowArchive,
      });
      this._hydroFlowClipmap.enabled = this._flowAdvectionEnabled;
    } else if (defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap.flowArchive = this._hydroFlowArchive ?? null;
    }
  }

  /**
   * Active two-ring ocean/tidal flow clipmap (`288 KiB` default VRAM).
   *
   * @type {HydroFlowClipmap|undefined}
   * @private
   */
  get hydroFlowClipmap() {
    return this._hydroFlowClipmap;
  }

  set hydroFlowClipmap(value) {
    if (value === this._hydroFlowClipmap) {
      return;
    }
    if (
      defined(this._hydroFlowClipmap) &&
      !this._hydroFlowClipmap.isDestroyed()
    ) {
      this._hydroFlowClipmap.destroy();
    }
    this._hydroFlowClipmap = value ?? undefined;
    if (defined(this._hydroFlowClipmap)) {
      this._hydroFlowClipmap.enabled = this._flowAdvectionEnabled;
    }
  }

  /**
   * The night-side imagery blended in past the terminator.
   * <p>
   * <code>true</code>, the default, uses the night pyramid bundled with the
   * library. An {@link ImageryProvider}, or a promise to one, uses that
   * instead: a higher-resolution ion asset, for example. <code>false</code> or
   * <code>undefined</code> attaches nothing and leaves the imagery stack
   * exactly as upstream builds it.
   * </p>
   * <p>
   * The layer is created and destroyed by this globe and is kept above the
   * base layer, with a day alpha of zero and a night alpha of one so it is
   * absent in daylight and covering past the terminator. The default applies
   * only where this globe owns the default imagery stack; an application that
   * supplies its own base layer, or builds the stack itself, never has a layer
   * injected into it. Assigning this property is an explicit request and
   * attaches the layer either way.
   * </p>
   *
   * @type {boolean|ImageryProvider|Promise<ImageryProvider>}
   * @default true
   */
  get nightImagery() {
    return this._nightImagery;
  }

  set nightImagery(value) {
    this._nightImageryExplicit = true;
    this._nightImagery = value;
  }

  /**
   * How dark the night side of the globe becomes where no imagery layer carries
   * a day/night alpha pair. <code>0.0</code> is a black night side;
   * <code>1.0</code> is the multiplicative identity and leaves the surface
   * exactly as upstream renders it. The surface color is scaled by
   * <code>mix(1.0, nightDarkness, nightBlend)</code> along the same dusk ramp
   * the imagery day/night alpha uses.
   * <p>
   * This is the procedural fallback for globes with no night imagery, so it is
   * suppressed per tile in proportion to how much of the night side a night
   * layer already covers: there the night appearance comes from the layer, and
   * darkening it a second time would dim the city lights. It deliberately
   * carries no camera-distance fade, unlike the {@link Globe#enableLighting}
   * day/night diffuse, so the night side stays dark at street altitude as well
   * as from orbit.
   * </p>
   * <p>
   * The default applies while this globe's own night appearance is in play, and
   * resolves instead to <code>1.0</code> wherever {@link Globe#nightImagery}
   * has been set to a value that attaches no layer of the globe's own -
   * <code>false</code>, or nothing at all - so switching night imagery off
   * restores upstream's globe rather than leaving a procedurally darkened one
   * behind. An assigned value here is a request and applies either way, which
   * is how a globe with no night imagery at all still gets a dark night side on
   * request.
   * </p>
   * <p>
   * Values outside <code>[0, 1]</code> are clamped, and non-finite values are
   * treated as <code>1.0</code>.
   * </p>
   *
   * @type {number}
   * @default 0.15
   */
  get nightDarkness() {
    return this._nightDarkness;
  }

  set nightDarkness(value) {
    this._nightDarknessExplicit = true;
    this._nightDarkness = value;
  }

  /**
   * Whether this globe's imagery stack was created by the default base-layer
   * path rather than by the application. Read by the night-imagery default,
   * which must not inject a layer into a stack it does not own.
   *
   * @type {boolean}
   * @default false
   * @private
   */
  get ownsDefaultImageryStack() {
    return this._ownsDefaultImageryStack;
  }

  set ownsDefaultImageryStack(value) {
    this._ownsDefaultImageryStack = value === true;
  }

  /**
   * The terrain provider providing surface geometry for this globe.
   * @type {TerrainProvider}
   */
  get terrainProvider() {
    return this._terrainProvider;
  }

  set terrainProvider(value) {
    if (value !== this._terrainProvider) {
      this._terrainProvider = value;
      if (defined(value)) {
        this._vectorProvider.tilingScheme = value.tilingScheme;
      }
      this._terrainProviderChanged.raiseEvent(value);
      if (defined(this._material)) {
        makeShadersDirty(this);
      }
    }
  }

  /**
   * Gets an event that's raised when the terrain provider is changed
   *
   * @type {Event}
   * @readonly
   */
  get terrainProviderChanged() {
    return this._terrainProviderChanged;
  }

  /**
   * @type {VectorProvider}
   * @readonly
   * @ignore
   */
  get vectorProvider() {
    return this._vectorProvider;
  }

  /**
   * Gets an event that's raised when the length of the tile load queue has changed since the last render frame.  When the load queue is empty,
   * all terrain and imagery for the current view have been loaded.  The event passes the new length of the tile load queue.
   *
   * @type {Event}
   */
  get tileLoadProgressEvent() {
    return this._surface.tileLoadProgressEvent;
  }

  /**
   * Gets or sets the material appearance of the Globe.  This can be one of several built-in {@link Material} objects or a custom material, scripted with
   * {@link https://github.com/CesiumGS/cesium/wiki/Fabric|Fabric}.
   * @type {Material | undefined}
   */
  get material() {
    return this._material;
  }

  set material(material) {
    if (this._material !== material) {
      this._material = material;
      makeShadersDirty(this);
    }
  }

  /**
   * The color to render the back side of the globe when the camera is underground or the globe is translucent,
   * blended with the globe color based on the camera's distance.
   * <br /><br />
   * To disable underground coloring, set <code>undergroundColor</code> to <code>undefined</code>.
   *
   * @type {Color}
   * @default {@link Color.BLACK}
   *
   * @see Globe#undergroundColorAlphaByDistance
   */
  get undergroundColor() {
    return this._undergroundColor;
  }

  set undergroundColor(value) {
    this._undergroundColor = Color.clone(value, this._undergroundColor);
  }

  /**
   * Gets or sets the near and far distance for blending {@link Globe#undergroundColor} with the globe color.
   * The alpha will interpolate between the {@link NearFarScalar#nearValue} and
   * {@link NearFarScalar#farValue} while the camera distance falls within the lower and upper bounds
   * of the specified {@link NearFarScalar#near} and {@link NearFarScalar#far}.
   * Outside of these ranges the alpha remains clamped to the nearest bound. If undefined,
   * the underground color will not be blended with the globe color.
   * <br /> <br />
   * When the camera is above the ellipsoid the distance is computed from the nearest
   * point on the ellipsoid instead of the camera's position.
   *
   * @type {NearFarScalar}
   *
   * @see Globe#undergroundColor
   *
   */
  get undergroundColorAlphaByDistance() {
    return this._undergroundColorAlphaByDistance;
  }

  set undergroundColorAlphaByDistance(value) {
    //>>includeStart('debug', pragmas.debug);
    if (defined(value) && value.far < value.near) {
      throw new DeveloperError(
        "far distance must be greater than near distance.",
      );
    }
    //>>includeEnd('debug');
    this._undergroundColorAlphaByDistance = NearFarScalar.clone(
      value,
      this._undergroundColorAlphaByDistance,
    );
  }

  /**
   * Properties for controlling globe translucency.
   *
   * @type {GlobeTranslucency}
   */
  get translucency() {
    return this._translucency;
  }

  /**
   * Find an intersection between a ray and the globe surface that was rendered. The ray must be given in world coordinates.
   *
   * @param {Ray} ray The ray to test for intersection.
   * @param {Scene} scene The scene.
   * @param {boolean} [cullBackFaces=true] Set to true to not pick back faces.
   * @param {Cartesian3} [result] The object onto which to store the result.
   * @returns {Cartesian3|undefined} The intersection or <code>undefined</code> if none was found.  The returned position is in projected coordinates for 2D and Columbus View.
   *
   * @private
   */
  pickWorldCoordinates(ray, scene, cullBackFaces, result) {
    //>>includeStart('debug', pragmas.debug);
    if (!defined(ray)) {
      throw new DeveloperError("ray is required");
    }
    if (!defined(scene)) {
      throw new DeveloperError("scene is required");
    }
    //>>includeEnd('debug');

    cullBackFaces = cullBackFaces ?? true;

    const mode = scene.mode;
    const projection = scene.mapProjection;

    const sphereIntersections = scratchArray;
    sphereIntersections.length = 0;

    for (const tile of this._surface._tilesRenderedThisFrame) {
      const surfaceTile = tile.data;

      if (!defined(surfaceTile)) {
        continue;
      }

      let boundingVolume = surfaceTile.pickBoundingSphere;
      if (mode !== SceneMode.SCENE3D) {
        surfaceTile.pickBoundingSphere = boundingVolume =
          BoundingSphere.fromRectangleWithHeights2D(
            tile.rectangle,
            projection,
            surfaceTile.tileBoundingRegion.minimumHeight,
            surfaceTile.tileBoundingRegion.maximumHeight,
            boundingVolume,
          );
        Cartesian3.fromElements(
          boundingVolume.center.z,
          boundingVolume.center.x,
          boundingVolume.center.y,
          boundingVolume.center,
        );
      } else if (defined(surfaceTile.renderedMesh)) {
        BoundingSphere.clone(
          surfaceTile.tileBoundingRegion.boundingSphere,
          boundingVolume,
        );
      } else {
        // So wait how did we render this thing then? It shouldn't be possible to get here.
        continue;
      }

      const boundingSphereIntersection = IntersectionTests.raySphere(
        ray,
        boundingVolume,
        scratchSphereIntersectionResult,
      );
      if (defined(boundingSphereIntersection)) {
        sphereIntersections.push(surfaceTile);
      }
    }

    sphereIntersections.sort(createComparePickTileFunction(ray.origin));

    let intersection;
    const length = sphereIntersections.length;
    for (let i = 0; i < length; ++i) {
      intersection = sphereIntersections[i].pick(
        ray,
        scene.mode,
        scene.mapProjection,
        cullBackFaces,
        result,
      );
      if (defined(intersection)) {
        break;
      }
    }

    return intersection;
  }

  /**
   * Find an intersection between a ray and the globe surface that was rendered. The ray must be given in world coordinates.
   *
   * @param {Ray} ray The ray to test for intersection.
   * @param {Scene} scene The scene.
   * @param {Cartesian3} [result] The object onto which to store the result.
   * @returns {Cartesian3|undefined} The intersection or <code>undefined</code> if none was found.
   *
   * @example
   * // find intersection of ray through a pixel and the globe
   * const ray = viewer.camera.getPickRay(windowCoordinates);
   * const intersection = globe.pick(ray, scene);
   */
  pick(ray, scene, result) {
    result = this.pickWorldCoordinates(ray, scene, true, result);
    if (defined(result) && scene.mode !== SceneMode.SCENE3D) {
      result = Cartesian3.fromElements(result.y, result.z, result.x, result);
      const carto = scene.mapProjection.unproject(result, cartoScratch);
      result = this._ellipsoid.cartographicToCartesian(carto, result);
    }

    return result;
  }

  /**
   * Get the height of the surface at a given cartographic.
   *
   * @param {Cartographic} cartographic The cartographic for which to find the height.
   * @returns {number|undefined} The height of the cartographic or undefined if it could not be found.
   */
  getHeight(cartographic) {
    //>>includeStart('debug', pragmas.debug);
    if (!defined(cartographic)) {
      throw new DeveloperError("cartographic is required");
    }
    //>>includeEnd('debug');

    // The deepest tile with a rendered mesh on the position's quadtree path,
    // rendered or culled; the dive gate reads its water through _getHeightTile.
    const tile = findGlobeHeightTile(
      this._surface._levelZeroTiles,
      cartographic,
    );
    if (!defined(tile)) {
      return undefined;
    }

    const projection = this._surface._tileProvider.tilingScheme.projection;
    const ellipsoid = this._surface._tileProvider.tilingScheme.ellipsoid;

    //cartesian has to be on the ellipsoid surface for `ellipsoid.geodeticSurfaceNormal`
    const cartesian = Cartesian3.fromRadians(
      cartographic.longitude,
      cartographic.latitude,
      0.0,
      ellipsoid,
      scratchGetHeightCartesian,
    );

    const ray = scratchGetHeightRay;
    const surfaceNormal = ellipsoid.geodeticSurfaceNormal(
      cartesian,
      ray.direction,
    );

    // Try to find the intersection point between the surface normal and z-axis.
    // minimum height (-11500.0) for the terrain set, need to get this information from the terrain provider
    const rayOrigin = ellipsoid.getSurfaceNormalIntersectionWithZAxis(
      cartesian,
      11500.0,
      ray.origin,
    );

    // Theoretically, not with Earth datums, the intersection point can be outside the ellipsoid
    if (!defined(rayOrigin)) {
      // intersection point is outside the ellipsoid, try other value
      // minimum height (-11500.0) for the terrain set, need to get this information from the terrain provider
      let minimumHeight;
      if (defined(tile.data.tileBoundingRegion)) {
        minimumHeight = tile.data.tileBoundingRegion.minimumHeight;
      }
      const magnitude = Math.min(minimumHeight ?? 0.0, -11500.0);

      // multiply by the *positive* value of the magnitude
      const vectorToMinimumPoint = Cartesian3.multiplyByScalar(
        surfaceNormal,
        Math.abs(magnitude) + 1,
        scratchGetHeightIntersection,
      );
      Cartesian3.subtract(cartesian, vectorToMinimumPoint, ray.origin);
    }

    const intersection = tile.data.pick(
      ray,
      // Globe height is the same at a given cartographic regardless of the scene mode,
      // but the ray is constructed via a surface normal (which assumes 3D), so pick in 3D mode.
      SceneMode.SCENE3D,
      projection,
      false,
      scratchGetHeightIntersection,
    );
    if (!defined(intersection)) {
      return undefined;
    }

    return ellipsoid.cartesianToCartographic(
      intersection,
      scratchGetHeightCartographic,
    ).height;
  }

  /**
   * @private
   */
  /**
   * The globe-owned managed default {@link CloudCollection} that carries the
   * WebGPU volumetric cloud configuration. Its <code>.volumetric</code>
   * {@link CloudVolumetrics} is the source of truth for the WebGPU
   * environmental-effects volumetric-cloud deck: it is driven by
   * <code>scene.globe.atmosphericConditions.clouds</code>, the atmospheric
   * effects genus bias and the weather ingest, and it is read by the
   * environmental-effects and cloud-aware god-ray gates. WebGPU only, and
   * inert on the WebGL renderer.
   * @memberof Globe.prototype
   * @type {CloudCollection}
   * @readonly
   */
  get defaultCloudCollection() {
    return this._defaultCloudCollection;
  }

  update(frameState) {
    if (!this.show) {
      return;
    }

    if (frameState.passes.render) {
      this._surface.update(frameState);
    }
  }

  /**
   * @private
   */
  beginFrame(frameState) {
    frameState.oceanFftActive = false;
    frameState.oceanFftCoreRadiusM = 0.0;
    // The managed cloud deck is not a primitive, so no update() reaches it; the
    // WebGPU scene renderer reads its configuration directly. Tick its weather
    // here, before that read. Without a cloud feature renderer this is a no-op.
    this._defaultCloudCollection?._updateWeather?.(frameState);
    const surface = this._surface;
    const tileProvider = surface.tileProvider;

    reconcileNightImagery(this);
    const terrainProvider = this.terrainProvider;
    const terrainHasWaterMask =
      defined(terrainProvider) &&
      terrainProvider.hasWaterMask &&
      terrainProvider.hasWaterMask;
    const globalWaterActive =
      this._globalWaterMask && defined(this._globalWaterClassificationProvider);
    const pmtilesWaterActive = defined(
      this._pmtilesWaterClassificationProvider,
    );
    // The lake and river layers add to a water mask that the terrain or the
    // coastline dataset supplies; on their own they create none. That keeps
    // `lakeWaterMask` at the meaning it shipped with: over terrain without a
    // water mask (the default ellipsoid included) it changes nothing.
    const waterLayersHaveMask = Boolean(
      terrainHasWaterMask || globalWaterActive,
    );
    const lakeWaterActive =
      (waterLayersHaveMask || pmtilesWaterActive) &&
      this._lakeWaterMask &&
      defined(this._lakeWaterClassificationProvider);
    const riverWaterActive =
      (waterLayersHaveMask || pmtilesWaterActive) &&
      this._riverWaterMask &&
      defined(this._riverWaterClassificationProvider);
    const hasWaterMask = terrainHasWaterMask || globalWaterActive;
    const hasTerrainToroidalClipmap =
      defined(this._toroidalHydroClipmap) &&
      this._toroidalHydroClipmap.oceanOnly !== true;
    const effectiveHasWaterMask =
      hasWaterMask || pmtilesWaterActive || hasTerrainToroidalClipmap;

    if (effectiveHasWaterMask && this._oceanNormalMapResourceDirty) {
      // url changed, load new normal map asynchronously
      this._oceanNormalMapResourceDirty = false;
      const oceanNormalMapResource = this._oceanNormalMapResource;
      const oceanNormalMapUrl = oceanNormalMapResource.url;
      if (defined(oceanNormalMapUrl)) {
        const that = this;
        oceanNormalMapResource.fetchImage().then(function (image) {
          if (oceanNormalMapUrl !== that._oceanNormalMapResource.url) {
            // url changed while we were loading
            return;
          }

          that._oceanNormalMap =
            that._oceanNormalMap && that._oceanNormalMap.destroy();
          that._oceanNormalMap = new Texture({
            context: frameState.context,
            source: image,
          });
          // The Texture class does not retain its source image after upload,
          // but the WebGPU globe renderer has to re-upload the ocean normal map
          // into its own GPUTexture cache, in
          // `WebGPUGlobeSurfaceRenderer._createWaterOceanMaterialBindGroupInner`.
          // Retaining the decoded image here is the same `_webgpuSource`
          // handoff the water mask uses in `GlobeSurfaceTile.js`. Without it
          // the WGSL wave sampler binds the 1×1 placeholder and the ocean is
          // flat and unanimated.
          that._oceanNormalMap._webgpuSource = image;
        });
      } else {
        this._oceanNormalMap =
          this._oceanNormalMap && this._oceanNormalMap.destroy();
      }
    }

    const pass = frameState.passes;
    const mode = frameState.mode;

    if (pass.render) {
      if (this.showGroundAtmosphere) {
        this._zoomedOutOceanSpecularIntensity = 0.4;
      } else {
        this._zoomedOutOceanSpecularIntensity = 0.5;
      }

      surface.maximumScreenSpaceError = this.maximumScreenSpaceError;
      surface.tileCacheSize = this.tileCacheSize;
      surface.loadingDescendantLimit = this.loadingDescendantLimit;
      surface.preloadAncestors = this.preloadAncestors;
      surface.preloadSiblings = this.preloadSiblings;

      tileProvider.terrainProvider = this.terrainProvider;
      tileProvider.lightingFadeOutDistance = this.lightingFadeOutDistance;
      tileProvider.lightingFadeInDistance = this.lightingFadeInDistance;
      tileProvider.nightFadeOutDistance = this.nightFadeOutDistance;
      tileProvider.nightFadeInDistance = this.nightFadeInDistance;
      tileProvider.zoomedOutOceanSpecularIntensity =
        mode === SceneMode.SCENE3D
          ? this._zoomedOutOceanSpecularIntensity
          : 0.0;
      tileProvider.hasWaterMask = effectiveHasWaterMask;
      tileProvider.showWaterEffect = this.showWaterEffect;
      // Mirror the loaded global, lake, or composite provider while active;
      // undefined leaves the default water-mask upload path untouched.
      const activeWaterProviders = this._activeWaterProviders;
      activeWaterProviders.length = 0;
      if (globalWaterActive) {
        activeWaterProviders.push(this._globalWaterClassificationProvider);
      }
      if (lakeWaterActive) {
        activeWaterProviders.push(this._lakeWaterClassificationProvider);
      }
      if (riverWaterActive) {
        activeWaterProviders.push(this._riverWaterClassificationProvider);
      }
      if (pmtilesWaterActive) {
        activeWaterProviders.push(this._pmtilesWaterClassificationProvider);
      }

      const waterRegions = this._water?.regions;
      const hasWaterRegions = defined(waterRegions) && waterRegions.length > 0;
      const hasBundledBathymetry = defined(this._globalBathymetryTensor);
      if (
        activeWaterProviders.length > 1 ||
        (activeWaterProviders.length === 1 &&
          (hasWaterRegions || hasBundledBathymetry))
      ) {
        let needsRebuild =
          !defined(this._compositeWaterClassificationProvider) ||
          this._compositeWaterClassificationProvider.providers.length !==
            activeWaterProviders.length;
        if (!needsRebuild) {
          for (let i = 0; i < activeWaterProviders.length; i++) {
            if (
              this._compositeWaterClassificationProvider.providers[i] !==
              activeWaterProviders[i]
            ) {
              needsRebuild = true;
              break;
            }
          }
        }
        if (needsRebuild) {
          this._compositeWaterClassificationProvider =
            new CompositeWaterClassificationProvider(activeWaterProviders);
        }
        tileProvider.waterClassificationProvider =
          this._compositeWaterClassificationProvider;
      } else if (activeWaterProviders.length === 1) {
        tileProvider.waterClassificationProvider = activeWaterProviders[0];
      } else {
        tileProvider.waterClassificationProvider = undefined;
      }
      // The inputs reach whichever composite exists, selected or not, so a
      // composite that is parked between uses never serves stale ones.
      this._compositeWaterClassificationProvider?.setBathymetryTensor(
        this._globalBathymetryTensor,
      );
      this._compositeWaterClassificationProvider?.setWaterRegions(waterRegions);
      const oceanFftEnabled =
        defined(this._water) &&
        this._water.hasOcean &&
        this._water.ocean.enabled === true;
      const needsAutoOceanTerrainToroidal =
        oceanFftEnabled && terrainHasWaterMask;
      const needsAutoClassificationToroidal =
        oceanFftEnabled &&
        !terrainHasWaterMask &&
        defined(tileProvider.waterClassificationProvider);
      // The globe makes its own clipmap only where the page asked for one
      // through `autoHydroClipmap`; with it off, a clipmap the globe made
      // earlier is removed below and none is created.
      const needsAutoToroidal =
        this._autoHydroClipmap &&
        (needsAutoOceanTerrainToroidal || needsAutoClassificationToroidal);
      const desiredAutoOceanOnly = needsAutoOceanTerrainToroidal;
      if (
        this._toroidalHydroClipmapAuto &&
        defined(this._toroidalHydroClipmap) &&
        (!needsAutoToroidal ||
          this._toroidalHydroClipmap.oceanOnly !== desiredAutoOceanOnly)
      ) {
        if (!this._toroidalHydroClipmap.isDestroyed()) {
          this._toroidalHydroClipmap.destroy();
        }
        this._toroidalHydroClipmap = undefined;
        this._toroidalHydroClipmapAuto = false;
      }
      if (needsAutoToroidal && !defined(this._toroidalHydroClipmap)) {
        this._toroidalHydroClipmap = new ToroidalHydroClipmap({
          archive: null,
          pmtilesProvider: null,
          qualityPreset:
            this._hydroClipmapQuality ?? HydroClipmapQualityPreset.MEDIUM,
          oceanOnly: desiredAutoOceanOnly,
        });
        this._toroidalHydroClipmapAuto = true;
      }
      if (defined(this._toroidalHydroClipmap)) {
        let clipmapClassificationProvider =
          tileProvider.waterClassificationProvider ?? null;
        if (this._toroidalHydroClipmap.oceanOnly === true) {
          this._loadOceanBasinTensor();
          if (!defined(this._worldTerrainWaterMaskProvider)) {
            this._worldTerrainWaterMaskProvider =
              new WorldTerrainWaterMaskProvider();
          }
          this._worldTerrainWaterMaskProvider.setFallbackProvider(
            tileProvider.waterClassificationProvider ?? null,
          );
          this._worldTerrainWaterMaskProvider.setBathymetryTensor(
            this._globalBathymetryTensor ?? null,
          );
          this._worldTerrainWaterMaskProvider.setOceanBasinTensor(
            this._globalOceanBasinTensor ?? null,
          );
          this._worldTerrainWaterMaskProvider.syncFromQuadtree(
            surface,
            this._toroidalHydroClipmap,
          );
          clipmapClassificationProvider = this._worldTerrainWaterMaskProvider;
        }
        this._toroidalHydroClipmap.setProviders({
          archive:
            this._pmtilesHydroArchive ?? this._toroidalHydroClipmap.archive,
          pmtilesProvider: this._pmtilesWaterClassificationProvider ?? null,
          classificationProvider: clipmapClassificationProvider,
          waterRegions: waterRegions ?? null,
        });
        const camCarto = frameState?.camera?.positionCartographic;
        if (defined(camCarto)) {
          this._toroidalHydroClipmap.updateForCamera(
            camCarto.longitude,
            camCarto.latitude,
            undefined,
            frameState,
          );
        }
      }
      tileProvider.toroidalHydroClipmap = this._toroidalHydroClipmap;
      if (this._flowAdvectionEnabled && !defined(this._hydroFlowClipmap)) {
        this._hydroFlowClipmap = new HydroFlowClipmap({
          flowArchive: this._hydroFlowArchive ?? null,
        });
      }
      if (defined(this._hydroFlowClipmap)) {
        this._hydroFlowClipmap.enabled = this._flowAdvectionEnabled;
        this._hydroFlowClipmap.enableRiverFlowRaster =
          this._enableRiverFlowRaster;
        if (this._flowAdvectionEnabled) {
          if (defined(this._riverWaterClassificationProvider)) {
            this._hydroFlowClipmap.riverProvider =
              this._riverWaterClassificationProvider;
          }
          const camCartoFlow = frameState?.camera?.positionCartographic;
          const tideAtlas =
            defined(this._water) && this._water.hasOcean
              ? this._water.ocean.tideAtlas
              : undefined;
          const tideEnabled =
            defined(this._water) && this._water.hasOcean
              ? this._water.ocean.tideEnabled
              : true;
          const tideExag =
            defined(this._water) && this._water.hasOcean
              ? this._water.ocean.tideExaggeration
              : 1.0;
          if (defined(tideAtlas)) {
            this._hydroFlowClipmap.tideElevationAtlas = tideAtlas;
          }
          if (defined(camCartoFlow)) {
            this._hydroFlowClipmap.updateForFrame(
              camCartoFlow.longitude,
              camCartoFlow.latitude,
              frameState,
              tideEnabled,
              tideExag,
            );
          }
        }
      }
      tileProvider.hydroFlowClipmap = this._hydroFlowClipmap;
      tileProvider.flowAdvectionEnabled = this._flowAdvectionEnabled;
      // A region added, removed or edited (markDirty) after tiles were built:
      // rebuild their masks so the change shows within a frame, except when the
      // toroidal hydrography clipmap is actively streaming the updated region strip.
      const waterRegionsVersion = waterRegions?.version ?? 0;
      if (waterRegionsVersion !== this._waterRegionsVersionSeen) {
        this._waterRegionsVersionSeen = waterRegionsVersion;
        const toroidalClipmapActive =
          Boolean(this._toroidalHydroClipmap) &&
          this._toroidalHydroClipmap.oceanOnly !== true &&
          shouldSkipToroidalTileInvalidation(
            frameState,
            this._toroidalHydroClipmap,
          );
        if (!toroidalClipmapActive) {
          surface.invalidateAllTiles();
        }
      }
      tileProvider.waterClassificationProvider?.beginFrameBudget?.();
      tileProvider.oceanNormalMap = this._oceanNormalMap;
      tileProvider.enableLighting = this.enableLighting;
      const terminatorGlowStrength = this.terminatorGlowStrength;
      tileProvider.terminatorGlowStrength =
        typeof terminatorGlowStrength === "number" &&
        Number.isFinite(terminatorGlowStrength)
          ? Math.max(terminatorGlowStrength, 0.0)
          : 0.0;
      tileProvider.nightDarkness = resolveNightDarkness(
        this._nightDarkness,
        this._nightDarknessExplicit,
        this._nightImagery,
      );
      tileProvider.dynamicAtmosphereLighting = this.dynamicAtmosphereLighting;
      tileProvider.dynamicAtmosphereLightingFromSun =
        this.dynamicAtmosphereLightingFromSun;
      tileProvider.showGroundAtmosphere = this.showGroundAtmosphere;
      // Eclipse dimming of both the ground atmosphere and the globe's fog.
      // This mirror is the single JS source both backends read: WebGL takes it
      // through `u_atmosphereLightIntensity` in
      // `GlobeSurfaceTileProviderRendering`, consumed by
      // `AtmosphereCommon.glsl`'s `computeAtmosphereColor`, whose result is the
      // fog colour in `GlobeFS.glsl`; WebGPU takes it through
      // `WebGPUGlobeSurfaceCameraUB` / `WebGPUGlobeSurfaceTileUB` into
      // `GlobeTerrain.wgsl`. Only this per-frame derived mirror is written —
      // `globe.atmosphereLightIntensity` itself is never mutated — and the
      // `* 1.0` of a non-eclipse frame is bit-exact.
      tileProvider.atmosphereLightIntensity =
        this.atmosphereLightIntensity *
        (frameState.eclipseSceneLightFactor ?? 1.0);
      tileProvider.atmosphereRayleighCoefficient =
        this.atmosphereRayleighCoefficient;
      tileProvider.atmosphereMieCoefficient = this.atmosphereMieCoefficient;
      tileProvider.atmosphereRayleighScaleHeight =
        this.atmosphereRayleighScaleHeight;
      tileProvider.atmosphereMieScaleHeight = this.atmosphereMieScaleHeight;
      tileProvider.atmosphereMieAnisotropy = this.atmosphereMieAnisotropy;
      tileProvider.shadows = this.shadows;
      tileProvider.hueShift = this.atmosphereHueShift;
      tileProvider.saturationShift = this.atmosphereSaturationShift;
      tileProvider.brightnessShift = this.atmosphereBrightnessShift;
      tileProvider.fillHighlightColor = this.fillHighlightColor;
      tileProvider.showSkirts = this.showSkirts;
      tileProvider.backFaceCulling = this.backFaceCulling;
      tileProvider.vertexShadowDarkness = this.vertexShadowDarkness;

      // Globe surface pick ID. When `pickable` is true, allocate a single pick
      // ID for the whole globe — once, then reused across frames — and mirror
      // its color onto the tile provider, where the WebGPU camera UB packer
      // writes it into the pick-color tail that `GlobeTerrain.wgsl`'s
      // `fragmentPickMain` reads. When false, clear the mirror so the tail
      // packs (0,0,0,0) and `scene.pick` stays undefined over the globe, as it
      // is on WebGL. The pick ID stays allocated once created, so toggling the
      // flag does not churn the pick registry. `createPickId` is the
      // backend-agnostic `GraphicsContext` API and works on WebGL too, though
      // the WebGL globe path never references the ID.
      if (this.pickable) {
        if (!defined(this._pickId) && defined(frameState.context)) {
          this._pickId = frameState.context.createPickId({ primitive: this });
        }
        tileProvider._webgpuGlobePickColor = defined(this._pickId)
          ? this._pickId.color
          : undefined;
      } else {
        tileProvider._webgpuGlobePickColor = undefined;
      }
      tileProvider._globePickColor = tileProvider._webgpuGlobePickColor;
      tileProvider.undergroundColor = this._undergroundColor;
      tileProvider.undergroundColorAlphaByDistance =
        this._undergroundColorAlphaByDistance;
      tileProvider.lambertDiffuseMultiplier = this.lambertDiffuseMultiplier;

      // The enable and the value travel as separate signals, and must keep
      // doing so. Folding them here — `enableNightLights ? nightIntensity : 0`
      // — hands the WebGPU tile UB a zero, which
      // `GlobeTerrain.wgsl`'s `getNightIntensity()` reads as "the CPU
      // configured nothing, use the built-in default of 2.5". The off state
      // then aliases exactly onto default-on, `enableNightLights = false`
      // becomes a visual no-op, and `nightIntensity = 0` — documented on this
      // class as no emission — is swallowed with it. `WebGPUGlobeSurfaceTileUB`
      // owns the encoding through `resolveGlobeTunable` and `GLOBE_UB_UNSET`;
      // nothing here decides what off looks like.
      tileProvider.enableNightLights = this.enableNightLights;
      tileProvider.nightIntensity = this.nightIntensity;
      tileProvider.snowCover = this.snowCover;
      tileProvider.surfaceWetness = this.surfaceWetness;
      tileProvider.rainbowStrength = this.rainbowStrength;
      tileProvider.enableTerrainPbrSynthesis = this.enableTerrainPbrSynthesis;
      tileProvider.terrainPbrCliffStrength = this.terrainPbrCliffStrength;
      tileProvider.terrainPbrSnowlineMeters = this.terrainPbrSnowlineMeters;
      tileProvider.terrainPbrWetShoreWidth = this.terrainPbrWetShoreWidth;
      tileProvider.enableEnhancedOcean = this.enableEnhancedOcean;
      tileProvider.enableOceanShoreDetail = this.enableOceanShoreDetail;
      tileProvider.enableMaterialLighting = this.enableMaterialLighting;
      tileProvider.oceanDeepColor = this.oceanDeepColor;
      tileProvider.oceanFresnelPower = this.oceanFresnelPower;
      tileProvider.oceanReflectivity = this.oceanReflectivity;
      tileProvider.oceanFoamThreshold = this.oceanFoamThreshold;
      tileProvider.oceanDarkening = this.oceanDarkening;
      // The enable and the three dials travel separately, exactly as the
      // night-lights pair above does, and for the same reason: the shared
      // resolver in `CelestialWaterReflection` owns what off looks like, and
      // it answers "all eight floats are exactly zero". Folding the enable in
      // here — writing 0 for an intensity, say — would make off and a
      // deliberate zero dial the same 32 bits on the way to the shader.
      tileProvider.oceanCelestialReflection = this.oceanCelestialReflection;
      tileProvider.oceanCelestialRoughness = this.oceanCelestialRoughness;
      tileProvider.oceanCelestialSunIntensity = this.oceanCelestialSunIntensity;
      tileProvider.oceanCelestialMoonIntensity =
        this.oceanCelestialMoonIntensity;
      // The wave phase belongs to the clock the scene is showing, not to how
      // many times the renderer has been called, and it is resolved HERE — once
      // per rendered frame, above the point where the two backends diverge — so
      // that the WebGL uniform and the WebGPU tile uniform buffer cannot carry
      // different seas. WebGL reads it as `u_oceanWaveSeconds`; the WebGPU
      // packer converts the same number into the phase its wave march marches
      // on. The epoch is the FFT surface's, so one pin fixes both seas, and it
      // is asked for without creating that surface's sub-facade.
      tileProvider.oceanWaveSeconds = advanceGlobeOceanWaveClock(
        this._oceanWaveClock,
        frameState,
        this._water?.pinnedOceanSimulationEpoch,
      );
      // The facade's mirrors. The enhanced-ocean variants are the only ones
      // that read the mirrored lanes (near-surface transparency, emergence
      // wetness), so an enhanced-ocean globe takes the facade through the
      // creating accessor and its documented defaults arrive with the first
      // frame whether or not `globe.water` was ever read. Otherwise, while no
      // facade exists the provider keeps the defaults it was built with,
      // which are what the camera UB packer packed before these mirrors
      // existed, and nothing here runs.
      const water =
        this._water ?? (this.enableEnhancedOcean ? this.water : undefined);
      if (defined(water)) {
        this._waterMirrorsWritten = true;
        const waterOcean = water.hasOcean ? water.ocean : undefined;
        const rawDatum = waterOcean?.verticalDatum ?? VerticalDatum.AUTO;
        tileProvider.oceanVerticalDatum = rawDatum;
        if (
          this.enableEnhancedOcean &&
          VerticalDatum.resolve(rawDatum, terrainProvider) ===
            VerticalDatum.GEOID &&
          !defined(GeoidUndulationGrid.getEgm2008())
        ) {
          GeoidUndulationGrid.loadEgm2008Async();
        }
        tileProvider.oceanTideEnabled = waterOcean?.tideEnabled ?? true;
        tileProvider.oceanTideExaggeration =
          waterOcean?.tideExaggeration ?? 1.0;
        tileProvider.oceanTideCallback = waterOcean?.tideCallback;
        tileProvider.oceanTideAtlas = waterOcean?.tideAtlas;
        tileProvider.oceanHarmonicTideModel = waterOcean?.harmonicTideModel;
        tileProvider.oceanTideModel = waterOcean?._tideModel;
        tileProvider._oceanPrimitive = waterOcean?._primitive;
        tileProvider.oceanPrimitiveEnabled = Boolean(waterOcean?.enabled);
        tileProvider.oceanMeanSeaLevelPressure =
          waterOcean?.meanSeaLevelPressure ?? 1013.25;
        const camHeight =
          frameState?.camera?.positionCartographic?.height ?? 100.0;
        const emergenceWetness = water.updateCameraEmergenceState(
          camHeight,
          tileProvider.oceanWaveSeconds,
        );
        tileProvider.waterQualityPreset = water.qualityPreset;
        tileProvider.waterSubmersibleLightEnabled =
          water.submersibleLightEnabled;
        tileProvider.waterSubmersibleLightIntensity =
          water.submersibleLightIntensity;
        tileProvider.waterBathymetricReliefBoost = water.bathymetricReliefBoost;
        tileProvider.waterEmergenceWetness = emergenceWetness;
        const hasWakeEmitters = Boolean(
          water.vesselWakeEnabled &&
          water.vesselWakeIntensity > 0.0 &&
          water.vesselWakeEmitters.length > 0,
        );
        tileProvider.waterVesselWakeIntensity = water.vesselWakeEnabled
          ? water.vesselWakeIntensity
          : 0.0;
        tileProvider.waterVesselWakeEmittersWired = hasWakeEmitters;
        tileProvider.waterVesselWakeEmitters = hasWakeEmitters
          ? water.vesselWakeEmitters
          : undefined;
        tileProvider.waterWakeSource = hasWakeEmitters ? water : undefined;
        tileProvider.waterNearSurfaceTransparency =
          water.nearSurfaceTransparency;
        tileProvider.waterDiveDepthMeters = water.diveDepthMeters;
        tileProvider.waterDisableCollision = water.disableWaterCollision;
        if (
          this.enableEnhancedOcean ||
          tileProvider.oceanPrimitiveEnabled ||
          this._flowAdvectionEnabled
        ) {
          frameState._globeSceneWaterTileProvider = tileProvider;
          frameState._globeSceneWaterFrame = frameState.frameNumber;
        }
      } else if (this._waterMirrorsWritten) {
        this._waterMirrorsWritten = false;
        resetGlobeWaterMirrors(tileProvider);
      } else if (this._flowAdvectionEnabled) {
        frameState._globeSceneWaterTileProvider = tileProvider;
        frameState._globeSceneWaterFrame = frameState.frameNumber;
      }

      // Ground atmosphere needs no separate WebGPU pass — it is shaded inside
      // GlobeTerrain.wgsl (csm_computeGroundAtmosphereScattering plus
      // WebGPUAtmosphereLUT), with parameters carried by the globe camera and
      // tile uniform buffers.

      surface.beginFrame(frameState);
    }
  }

  /**
   * @private
   */
  render(frameState) {
    if (!this.show) {
      return;
    }

    if (defined(this._material)) {
      this._material.update(frameState.context);
    }

    this._surface.render(frameState);
  }

  /**
   * @private
   */
  endFrame(frameState) {
    if (!this.show) {
      return;
    }

    if (frameState.passes.render) {
      this._surface.endFrame(frameState);
    }
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} True if this object was destroyed; otherwise, false.
   *
   * @see Globe#destroy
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
   * globe = globe && globe.destroy();
   *
   * @see Globe#isDestroyed
   */
  destroy() {
    // The imagery collection outlives this globe, so the layer this globe
    // added has to leave with it.
    detachNightImageryLayer(this);
    this._surfaceShaderSet =
      this._surfaceShaderSet && this._surfaceShaderSet.destroy();
    this._surface = this._surface && this._surface.destroy();
    this._oceanNormalMap =
      this._oceanNormalMap && this._oceanNormalMap.destroy();
    // Release the globe pick ID's registry slot.
    this._pickId = this._pickId && this._pickId.destroy();
    // Release the managed default cloud collection. It is configuration only
    // and owns no GPU resources unless the volumetric path ran.
    this._defaultCloudCollection =
      this._defaultCloudCollection && this._defaultCloudCollection.destroy();
    if (
      defined(this._toroidalHydroClipmap) &&
      !this._toroidalHydroClipmap.isDestroyed()
    ) {
      this._toroidalHydroClipmap.destroy();
    }
    this._toroidalHydroClipmap = undefined;
    if (defined(this._worldTerrainWaterMaskProvider)) {
      this._worldTerrainWaterMaskProvider.clear();
      this._worldTerrainWaterMaskProvider = undefined;
    }
    if (
      defined(this._hydroFlowClipmap) &&
      !this._hydroFlowClipmap.isDestroyed()
    ) {
      this._hydroFlowClipmap.destroy();
    }
    this._hydroFlowClipmap = undefined;
    this._hydroFlowArchive = undefined;
    return destroyObject(this);
  }
}

/**
 * Brings the auto-managed night layer into agreement with
 * {@link Globe#nightImagery}. Runs once per frame; every state but a genuine
 * change costs one comparison.
 *
 * @param {Globe} globe
 * @private
 */
function reconcileNightImagery(globe) {
  const requested = resolveNightImageryRequest(
    globe._nightImagery,
    nightImageryIsArmed({
      ownsDefaultImageryStack: globe._ownsDefaultImageryStack,
      explicitlyRequested: globe._nightImageryExplicit,
    }),
  );
  const action = nightImageryAction(globe._nightImageryState, requested);
  if (action === "none") {
    return;
  }

  if (action === "detach" || action === "replace") {
    detachNightImageryLayer(globe);
  }

  if (action === "attach" || action === "replace") {
    // The bundled pyramid's level range comes out of its tilemapresource.xml,
    // so the provider never requests a level the asset does not contain.
    const provider =
      requested.source === NightImagerySource.BUNDLED
        ? TileMapServiceImageryProvider.fromUrl(
            buildModuleUrl(BUNDLED_NIGHT_IMAGERY_PATH),
          )
        : requested.provider;
    const layer = ImageryLayer.fromProviderAsync(
      provider,
      NIGHT_IMAGERY_LAYER_OPTIONS,
    );
    // The resolution fade past the pyramid's deepest level belongs to the layer
    // the globe attached on its own behalf. A layer an application built with
    // the same day/night pair has chosen its own resolution and must render
    // exactly what it asks for at every altitude.
    markNightImageryLayer(layer);
    globe._nightImageryLayer = layer;
    globe._imageryLayerCollection.add(layer);
  }

  globe._nightImageryState = requested;
}

/**
 * Removes and destroys the auto-managed night layer, if one is attached.
 *
 * @param {Globe} globe
 * @private
 */
function detachNightImageryLayer(globe) {
  const layer = globe._nightImageryLayer;
  globe._nightImageryLayer = undefined;
  globe._nightImageryState = {
    source: NightImagerySource.NONE,
    provider: undefined,
  };
  if (!defined(layer)) {
    return;
  }
  // An application is free to remove the layer itself, which destroys it, and
  // a second destroy on the same object throws.
  if (
    !globe._imageryLayerCollection.remove(layer, true) &&
    !layer.isDestroyed()
  ) {
    layer.destroy();
  }
}

function makeShadersDirty(globe) {
  const defines = [];

  const requireNormals =
    defined(globe._material) &&
    (defined(globe._material.shaderSource.match(/slope/)) ||
      defined(globe._material.shaderSource.match("normalEC")));

  const fragmentSources = [AtmosphereCommon, GroundAtmosphere];
  if (
    defined(globe._material) &&
    (!requireNormals || globe._terrainProvider.hasVertexNormals)
  ) {
    fragmentSources.push(globe._material.shaderSource);
    defines.push("APPLY_MATERIAL");
    globe._surface._tileProvider.materialUniformMap = globe._material._uniforms;
    // Expose the material itself as well, so the WebGPU GlobeSurfaceRenderer
    // can read `material.wgslShaderSource` and `material.uniforms` directly.
    // WebGL needs only the uniform map, because its shader source is already
    // concatenated above.
    globe._surface._tileProvider.material = globe._material;
  } else {
    globe._surface._tileProvider.materialUniformMap = undefined;
    globe._surface._tileProvider.material = undefined;
  }
  fragmentSources.push(GlobeFS);

  globe._surfaceShaderSet.baseVertexShaderSource = new ShaderSource({
    sources: [AtmosphereCommon, GroundAtmosphere, GlobeVS],
    defines: defines,
  });

  globe._surfaceShaderSet.baseFragmentShaderSource = new ShaderSource({
    sources: fragmentSources,
    defines: defines,
  });
  globe._surfaceShaderSet.material = globe._material;
}

function createComparePickTileFunction(rayOrigin) {
  return function (a, b) {
    const aDist = BoundingSphere.distanceSquaredTo(
      a.pickBoundingSphere,
      rayOrigin,
    );
    const bDist = BoundingSphere.distanceSquaredTo(
      b.pickBoundingSphere,
      rayOrigin,
    );

    return aDist - bDist;
  };
}

const scratchArray = [];
const scratchSphereIntersectionResult = {
  start: 0.0,
  stop: 0.0,
};

const cartoScratch = new Cartographic();

const scratchGetHeightCartesian = new Cartesian3();
const scratchGetHeightIntersection = new Cartesian3();
const scratchGetHeightCartographic = new Cartographic();
const scratchGetHeightRay = new Ray();

export default Globe;
