import {
  BoundingSphere,
  BoxOutlineGeometry,
  Cartesian2,
  Cartesian3,
  Cartesian4,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  combine,
  defined,
  DeveloperError,
  GeometryInstance,
  GeometryPipeline,
  IndexDatatype,
  Math as CesiumMath,
  Matrix4,
  NearFarScalar,
  OrientedBoundingBox,
  PixelDatatype,
  PixelFormat,
  PrimitiveType,
  Rectangle,
  SphereOutlineGeometry,
  VerticalExaggeration,
  WebMercatorProjection,
} from "@cesium/core";
import {
  warmUpExpectedGlobePipelineVariants,
  warmUpGlobePipelineVariants,
} from "./GlobeSurfacePipelineWarmup.js";
import VectorProvider from "../Core/VectorProvider.js";
import TerrainQuantization from "../Core/TerrainQuantization.js";
import Buffer from "../Renderer/Buffer.js";
import BufferUsage from "../Renderer/BufferUsage.js";
import DrawCommand from "../Renderer/DrawCommand.js";
import Pass from "../Renderer/Pass.js";
import Sampler from "../Renderer/Sampler.js";
import Texture from "../Renderer/Texture.js";
import TextureMagnificationFilter from "../Renderer/TextureMagnificationFilter.js";
import TextureMinificationFilter from "../Renderer/TextureMinificationFilter.js";
import TextureWrap from "../Renderer/TextureWrap.js";
import VertexArray from "../Renderer/VertexArray.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import { resolveCelestialWaterTail } from "./CelestialWaterReflection.js";
import {
  TERRAIN_ENU_LON_CYCLES,
  TERRAIN_ENU_LAT_CYCLES,
  resolveGlobeSurfaceWeathering,
  resolveGlobeTerrainPbrSynthesis,
} from "./GlobeSurfaceWeathering.js";
import { createEclipseGlobeShadow } from "./EclipseGlobeShadow.js";
import {
  nightImageryTileIsRetired,
  resolveNightImageryFadeTilePixels,
} from "./GlobeNightImagery.js";
import GlobeSurfaceTile from "./GlobeSurfaceTile.js";
import ImageryLayer from "./ImageryLayer.js";
import PerInstanceColorAppearance from "./PerInstanceColorAppearance.js";
import Primitive from "./Primitive.js";
import resolveImageryLayerValue from "./resolveImageryLayerValue.js";
import SceneMode from "./SceneMode.js";
import ShadowMode from "./ShadowMode.js";
import TerrainFillMesh from "./TerrainFillMesh.js";
import TileBoundingRegion from "./TileBoundingRegion.js";

// One hoisted `execute` shared by every WebGPU globe tile command, colour and
// pick alike. The body reads only `this.*` fields and closes over nothing, so a
// single module-level function stands in for a per-tile-per-pass
// `execute: function(renderPass){…}` literal, which would allocate one closure
// per command per frame — on the order of 39,000 per frame on a moving-camera
// globe view. Call sites invoke it method-style
// (`command.execute(renderPass)`), so `this` still binds to the command.
function executeWebGPUGlobeTileCommand(renderPass) {
  renderPass.setPipeline(this._pipeline);
  for (let i = 0; i < this._bindGroups.length; i++) {
    // Group 0 carries dynamic offsets (camera + tile + eclipse UB slices in
    // their ring pages); pass them so the bind group resolves to this
    // command's actual UB regions.
    if (i === 0 && this._bindGroup0DynamicOffsets !== undefined) {
      renderPass.setBindGroup(
        0,
        this._bindGroups[0],
        this._bindGroup0DynamicOffsets,
      );
    } else {
      renderPass.setBindGroup(i, this._bindGroups[i]);
    }
  }
  renderPass.setVertexBuffer(0, this._vertexBuffer);
  renderPass.setIndexBuffer(this._indexBuffer, this._indexFormat);
  renderPass.drawIndexed(this._indexCount);
}

/**
 * Apply the backend-agnostic globe shadow contract to a native WebGPU tile
 * command. This deliberately mirrors the WebGL command path: all four
 * ShadowMode values map exactly, and translucent globe commands neither cast
 * nor receive shadows.
 *
 * The cache host is the stable TileGPUResources record supplied by the feature
 * renderer. The command wrapper itself is rebuilt every frame, so caching
 * shadow bind groups on it would pay a createBindGroup miss every frame.
 *
 * @param {object} command Native WebGPU tile command.
 * @param {number} shadowMode Globe ShadowMode.
 * @param {boolean} translucent Whether globe translucency is active.
 * @param {object|undefined} shadowCastBindGroupCacheHost Stable tile resource.
 * @param {GPUPrimitiveTopology} [topology="triangle-list"] Native primitive
 * topology used by the tile command.
 * @param {boolean} [cullEnabled=true] Whether the shadow caster should use
 * WebGL's back-face culling state.
 * @private
 */
function configureWebGPUGlobeShadowCommand(
  command,
  shadowMode,
  translucent,
  shadowCastBindGroupCacheHost,
  topology = "triangle-list",
  cullEnabled = true,
) {
  command.castShadows = !translucent && ShadowMode.castShadows(shadowMode);
  command.receiveShadows =
    !translucent && ShadowMode.receiveShadows(shadowMode);
  command._shadowCastBindGroupCacheHost = shadowCastBindGroupCacheHost;
  command._shadowCastTopology = topology;
  command._shadowCastCullMode = cullEnabled ? "back" : "none";
}

function requestRenderForSceneCapturePublication() {
  return true;
}

/**
 * Publish frame-current globe capture sources without a per-tile object
 * allocation. When publication resumes after startup/recovery/a hidden-globe
 * gap, or selected content changes, request exactly one following frame so the
 * earlier dynamic-environment update can consume the now-current sources.
 *
 * @param {object} context
 * @param {object} globeRenderer
 * @param {object} tileProvider
 * @param {FrameState} frameState
 * @private
 */
function publishWebGPUSceneCaptureSources(
  context,
  globeRenderer,
  tileProvider,
  frameState,
) {
  const frameNumber = frameState.frameNumber;
  const contentRevision = tileProvider._sceneCaptureContentRevision ?? 0;
  let sources = context._webgpuSceneCaptureSources;
  if (
    defined(sources) &&
    Number.isFinite(sources.publicationRevision) &&
    sources.frameNumber === frameNumber &&
    sources.globeRenderer === globeRenderer &&
    sources.tileProvider === tileProvider &&
    sources.contentRevision === contentRevision
  ) {
    return;
  }
  const sourcesWereCurrent =
    defined(sources) &&
    Number.isFinite(sources.publicationRevision) &&
    (sources.frameNumber === frameNumber ||
      sources.frameNumber === frameNumber - 1) &&
    sources.globeRenderer === globeRenderer &&
    sources.tileProvider === tileProvider &&
    sources.contentRevision === contentRevision;

  if (!defined(sources)) {
    sources = {
      publicationRevision: 0,
    };
    context._webgpuSceneCaptureSources = sources;
  }
  if (!sourcesWereCurrent) {
    sources.publicationRevision = (sources.publicationRevision ?? 0) + 1;
  }
  sources.frameNumber = frameNumber;
  sources.globeRenderer = globeRenderer;
  sources.tileProvider = tileProvider;
  sources.contentRevision = contentRevision;

  if (
    !sourcesWereCurrent &&
    !frameState.afterRender.includes(requestRenderForSceneCapturePublication)
  ) {
    frameState.afterRender.push(requestRenderForSceneCapturePublication);
  }
}

const modifiedModelViewScratch = new Matrix4();
const modifiedModelViewProjectionScratch = new Matrix4();
const tileRectangleScratch = new Cartesian4();
const localizedCartographicLimitRectangleScratch = new Cartesian4();
const localizedTranslucencyRectangleScratch = new Cartesian4();
const rtcScratch = new Cartesian3();
const centerEyeScratch = new Cartesian3();
const southwestScratch = new Cartesian3();
const northeastScratch = new Cartesian3();
const celestialWaterControlsScratch = {
  enabled: false,
  roughness: undefined,
  sunIntensity: undefined,
  moonIntensity: undefined,
};

const cornerPositionsScratch = [
  new Cartesian3(),
  new Cartesian3(),
  new Cartesian3(),
  new Cartesian3(),
];

const otherPassesInitialColor = new Cartesian4(0.0, 0.0, 0.0, 0.0);

/**
 * The "no value supplied" marker for the night-lights intensity uniform.
 *
 * Negative because the tunable is a magnitude over a non-negative domain, so
 * the negative half-line is unreachable from the API and free to carry "unset";
 * `GlobeFS.glsl`'s `nightLightsIntensity()` substitutes its own default for it.
 * Zero cannot carry that meaning, because zero is a real, documented value.
 *
 * The same number is `GLOBE_UB_UNSET` on the WebGPU side. It is restated here
 * rather than imported: that module lives under `Renderer/WebGPU`, which the
 * webgl-only bundle variant replaces with a throwing stub, so a Scene file
 * importing it would break that build. The two are held equal by execution.
 */
const NIGHT_LIGHTS_UNSET = -1.0;

const defaultUndergroundColor = Color.TRANSPARENT;
const defaultUndergroundColorAlphaByDistance = new NearFarScalar();
const groundAtmosphereCompanionMinimumDistanceRatio = 0.75;
const groundAtmosphereCompanionMaximumDistanceRatio = 1.25;

const surfaceShaderSetOptionsScratch = {
  frameState: undefined,
  surfaceTile: undefined,
  numberOfDayTextures: undefined,
  applyBrightness: undefined,
  applyContrast: undefined,
  applyHue: undefined,
  applySaturation: undefined,
  applyGamma: undefined,
  applyAlpha: undefined,
  applyDayNightAlpha: undefined,
  applyNightDarkness: undefined,
  applyNightLights: undefined,
  applyCelestialWater: undefined,
  applySurfaceWeathering: undefined,
  applyTerrainPbrSynthesis: undefined,
  applyEnhancedOcean: undefined,
  applySplit: undefined,
  showReflectiveOcean: undefined,
  showOceanWaves: undefined,
  applyHydroFlowAdvection: undefined,
  enableLighting: undefined,
  dynamicAtmosphereLighting: undefined,
  dynamicAtmosphereLightingFromSun: undefined,
  showGroundAtmosphere: undefined,
  perFragmentGroundAtmosphere: undefined,
  groundAtmosphereCompanionEnabled: undefined,
  hasVertexNormals: undefined,
  useWebMercatorProjection: undefined,
  enableFog: undefined,
  enableClippingPlanes: undefined,
  clippingPlanes: undefined,
  enableClippingPolygons: undefined,
  clippingPolygons: undefined,
  clippedByBoundaries: undefined,
  hasImageryLayerCutout: undefined,
  colorCorrect: undefined,
  colorToAlpha: undefined,
  hasGeodeticSurfaceNormals: undefined,
  hasExaggeration: undefined,
  vectorAntialias: undefined,
  enableEclipseGlobeShadow: undefined,
};

const scratchClippingPlanesMatrix = new Matrix4();
const scratchInverseTransposeClippingPlanesMatrix = new Matrix4();

// The WebGL flow-advection atlas of each context and the clipmap version it
// holds, kept off the context object itself.
const hydroFlowAtlasByContext = new WeakMap();

function isUndergroundVisible(tileProvider, frameState) {
  if (frameState.cameraUnderground) {
    return true;
  }

  if (frameState.globeTranslucencyState.translucent) {
    return true;
  }

  if (tileProvider.backFaceCulling) {
    return false;
  }

  const clippingPlanes = tileProvider._clippingPlanes;
  if (defined(clippingPlanes) && clippingPlanes.enabled) {
    return true;
  }

  const clippingPolygons = tileProvider._clippingPolygons;
  if (defined(clippingPolygons) && clippingPolygons.enabled) {
    return true;
  }

  if (
    !Rectangle.equals(
      tileProvider.cartographicLimitRectangle,
      Rectangle.MAX_VALUE,
    )
  ) {
    return true;
  }

  return false;
}

function isGroundAtmosphereCompanionDistance(cameraDistance, fadeOutDistance) {
  if (!(fadeOutDistance > 0.0)) {
    return false;
  }

  const distanceRatio = cameraDistance / fadeOutDistance;
  return (
    distanceRatio >= groundAtmosphereCompanionMinimumDistanceRatio &&
    distanceRatio <= groundAtmosphereCompanionMaximumDistanceRatio
  );
}

function pushCommand(command, frameState) {
  const globeTranslucencyState = frameState.globeTranslucencyState;
  if (globeTranslucencyState.translucent) {
    const isBlendCommand = command.renderState.blending.enabled;
    globeTranslucencyState.pushDerivedCommands(
      command,
      isBlendCommand,
      frameState,
    );
  } else {
    frameState.commandList.push(command);
  }
}

function computeOccludeePoint(
  tileProvider,
  center,
  rectangle,
  minimumHeight,
  maximumHeight,
  result,
) {
  const ellipsoidalOccluder = tileProvider.quadtree._occluders.ellipsoid;
  const ellipsoid = ellipsoidalOccluder.ellipsoid;

  const cornerPositions = cornerPositionsScratch;
  Cartesian3.fromRadians(
    rectangle.west,
    rectangle.south,
    maximumHeight,
    ellipsoid,
    cornerPositions[0],
  );
  Cartesian3.fromRadians(
    rectangle.east,
    rectangle.south,
    maximumHeight,
    ellipsoid,
    cornerPositions[1],
  );
  Cartesian3.fromRadians(
    rectangle.west,
    rectangle.north,
    maximumHeight,
    ellipsoid,
    cornerPositions[2],
  );
  Cartesian3.fromRadians(
    rectangle.east,
    rectangle.north,
    maximumHeight,
    ellipsoid,
    cornerPositions[3],
  );

  return ellipsoidalOccluder.computeHorizonCullingPointPossiblyUnderEllipsoid(
    center,
    cornerPositions,
    minimumHeight,
    result,
  );
}

function updateTileBoundingRegion(tile, tileProvider, frameState) {
  let surfaceTile = tile.data;
  if (surfaceTile === undefined) {
    surfaceTile = tile.data = new GlobeSurfaceTile();
  }

  const ellipsoid = tile.tilingScheme.ellipsoid;
  if (surfaceTile.tileBoundingRegion === undefined) {
    surfaceTile.tileBoundingRegion = new TileBoundingRegion({
      computeBoundingVolumes: false,
      rectangle: tile.rectangle,
      ellipsoid: ellipsoid,
      minimumHeight: 0.0,
      maximumHeight: 0.0,
    });
  }

  const tileBoundingRegion = surfaceTile.tileBoundingRegion;
  const oldMinimumHeight = tileBoundingRegion.minimumHeight;
  const oldMaximumHeight = tileBoundingRegion.maximumHeight;
  let hasBoundingVolumesFromMesh = false;
  let sourceTile = tile;

  const mesh = surfaceTile.mesh;
  const terrainData = surfaceTile.terrainData;
  if (
    mesh !== undefined &&
    mesh.minimumHeight !== undefined &&
    mesh.maximumHeight !== undefined
  ) {
    tileBoundingRegion.minimumHeight = mesh.minimumHeight;
    tileBoundingRegion.maximumHeight = mesh.maximumHeight;
    hasBoundingVolumesFromMesh = true;
  } else if (
    terrainData !== undefined &&
    terrainData._minimumHeight !== undefined &&
    terrainData._maximumHeight !== undefined
  ) {
    tileBoundingRegion.minimumHeight = terrainData._minimumHeight;
    tileBoundingRegion.maximumHeight = terrainData._maximumHeight;
  } else {
    tileBoundingRegion.minimumHeight = Number.NaN;
    tileBoundingRegion.maximumHeight = Number.NaN;

    let ancestorTile = tile.parent;
    while (ancestorTile !== undefined) {
      const ancestorSurfaceTile = ancestorTile.data;
      if (ancestorSurfaceTile !== undefined) {
        const ancestorMesh = ancestorSurfaceTile.mesh;
        const ancestorTerrainData = ancestorSurfaceTile.terrainData;
        if (
          ancestorMesh !== undefined &&
          ancestorMesh.minimumHeight !== undefined &&
          ancestorMesh.maximumHeight !== undefined
        ) {
          tileBoundingRegion.minimumHeight = ancestorMesh.minimumHeight;
          tileBoundingRegion.maximumHeight = ancestorMesh.maximumHeight;
          break;
        } else if (
          ancestorTerrainData !== undefined &&
          ancestorTerrainData._minimumHeight !== undefined &&
          ancestorTerrainData._maximumHeight !== undefined
        ) {
          tileBoundingRegion.minimumHeight = ancestorTerrainData._minimumHeight;
          tileBoundingRegion.maximumHeight = ancestorTerrainData._maximumHeight;
          break;
        }
      }
      ancestorTile = ancestorTile.parent;
    }
    sourceTile = ancestorTile;
  }

  if (sourceTile !== undefined) {
    const exaggeration = frameState.verticalExaggeration;
    const exaggerationRelativeHeight =
      frameState.verticalExaggerationRelativeHeight;
    const hasExaggeration = exaggeration !== 1.0;
    if (hasExaggeration) {
      hasBoundingVolumesFromMesh = false;
      tileBoundingRegion.minimumHeight = VerticalExaggeration.getHeight(
        tileBoundingRegion.minimumHeight,
        exaggeration,
        exaggerationRelativeHeight,
      );
      tileBoundingRegion.maximumHeight = VerticalExaggeration.getHeight(
        tileBoundingRegion.maximumHeight,
        exaggeration,
        exaggerationRelativeHeight,
      );
    }

    if (hasBoundingVolumesFromMesh) {
      if (!surfaceTile.boundingVolumeIsFromMesh) {
        tileBoundingRegion._orientedBoundingBox = OrientedBoundingBox.clone(
          mesh.orientedBoundingBox,
          tileBoundingRegion._orientedBoundingBox,
        );
        tileBoundingRegion._boundingSphere = BoundingSphere.clone(
          mesh.boundingSphere3D,
          tileBoundingRegion._boundingSphere,
        );
        surfaceTile.occludeePointInScaledSpace = Cartesian3.clone(
          mesh.occludeePointInScaledSpace,
          surfaceTile.occludeePointInScaledSpace,
        );

        if (!defined(surfaceTile.occludeePointInScaledSpace)) {
          surfaceTile.occludeePointInScaledSpace = computeOccludeePoint(
            tileProvider,
            tileBoundingRegion._orientedBoundingBox.center,
            tile.rectangle,
            tileBoundingRegion.minimumHeight,
            tileBoundingRegion.maximumHeight,
            surfaceTile.occludeePointInScaledSpace,
          );
        }
      }
    } else {
      const needsBounds =
        tileBoundingRegion._orientedBoundingBox === undefined ||
        tileBoundingRegion._boundingSphere === undefined;
      const heightChanged =
        tileBoundingRegion.minimumHeight !== oldMinimumHeight ||
        tileBoundingRegion.maximumHeight !== oldMaximumHeight;
      if (heightChanged || needsBounds) {
        tileBoundingRegion.computeBoundingVolumes(ellipsoid);
        surfaceTile.occludeePointInScaledSpace = computeOccludeePoint(
          tileProvider,
          tileBoundingRegion._orientedBoundingBox.center,
          tile.rectangle,
          tileBoundingRegion.minimumHeight,
          tileBoundingRegion.maximumHeight,
          surfaceTile.occludeePointInScaledSpace,
        );
      }
    }
    surfaceTile.boundingVolumeSourceTile = sourceTile;
    surfaceTile.boundingVolumeIsFromMesh = hasBoundingVolumesFromMesh;
  } else {
    surfaceTile.boundingVolumeSourceTile = undefined;
    surfaceTile.boundingVolumeIsFromMesh = false;
  }
}

// Immutable fallback for commands produced before a logical view has published
// its eclipse block: the shader gate is closed and the composition reciprocal
// is the identity.
const defaultEclipseGlobeShadow = createEclipseGlobeShadow();

function createTileUniformMap(frameState, globeSurfaceTileProvider) {
  const uniformMap = {
    u_initialColor: function () {
      return this.properties.initialColor;
    },
    u_fillHighlightColor: function () {
      return this.properties.fillHighlightColor;
    },
    u_zoomedOutOceanSpecularIntensity: function () {
      return this.properties.zoomedOutOceanSpecularIntensity;
    },
    u_oceanWaveSeconds: function () {
      return this.properties.oceanWaveSeconds;
    },
    u_oceanNormalMap: function () {
      return this.properties.oceanNormalMap;
    },
    u_hydroFlowClipmap: function () {
      return (
        this.properties.hydroFlowClipmapTexture ??
        frameState.context.defaultTexture
      );
    },
    u_hydroFlowLocalRect: function () {
      return this.properties.hydroFlowLocalRect;
    },
    u_hydroFlowControl: function () {
      return this.properties.hydroFlowControl;
    },
    u_atmosphereLightIntensity: function () {
      return this.properties.atmosphereLightIntensity;
    },
    u_atmosphereRayleighCoefficient: function () {
      return this.properties.atmosphereRayleighCoefficient;
    },
    u_atmosphereMieCoefficient: function () {
      return this.properties.atmosphereMieCoefficient;
    },
    u_atmosphereRayleighScaleHeight: function () {
      return this.properties.atmosphereRayleighScaleHeight;
    },
    u_atmosphereMieScaleHeight: function () {
      return this.properties.atmosphereMieScaleHeight;
    },
    u_atmosphereMieAnisotropy: function () {
      return this.properties.atmosphereMieAnisotropy;
    },
    u_lightingFadeDistance: function () {
      return this.properties.lightingFadeDistance;
    },
    u_nightFadeDistance: function () {
      return this.properties.nightFadeDistance;
    },
    u_center3D: function () {
      return this.properties.center3D;
    },
    u_verticalExaggerationAndRelativeHeight: function () {
      return this.properties.verticalExaggerationAndRelativeHeight;
    },
    u_tileRectangle: function () {
      return this.properties.tileRectangle;
    },
    u_modifiedModelView: function () {
      const viewMatrix = frameState.context.uniformState.view;
      const centerEye = Matrix4.multiplyByPoint(
        viewMatrix,
        this.properties.rtc,
        centerEyeScratch,
      );
      Matrix4.setTranslation(viewMatrix, centerEye, modifiedModelViewScratch);
      return modifiedModelViewScratch;
    },
    u_modifiedModelViewProjection: function () {
      const viewMatrix = frameState.context.uniformState.view;
      const projectionMatrix = frameState.context.uniformState.projection;
      const centerEye = Matrix4.multiplyByPoint(
        viewMatrix,
        this.properties.rtc,
        centerEyeScratch,
      );
      Matrix4.setTranslation(
        viewMatrix,
        centerEye,
        modifiedModelViewProjectionScratch,
      );
      Matrix4.multiply(
        projectionMatrix,
        modifiedModelViewProjectionScratch,
        modifiedModelViewProjectionScratch,
      );
      return modifiedModelViewProjectionScratch;
    },
    u_dayTextures: function () {
      return this.properties.dayTextures;
    },
    u_dayTextureTranslationAndScale: function () {
      return this.properties.dayTextureTranslationAndScale;
    },
    u_dayTextureTexCoordsRectangle: function () {
      return this.properties.dayTextureTexCoordsRectangle;
    },
    u_dayTextureUseWebMercatorT: function () {
      return this.properties.dayTextureUseWebMercatorT;
    },
    u_dayTextureAlpha: function () {
      return this.properties.dayTextureAlpha;
    },
    u_dayTextureNightAlpha: function () {
      return this.properties.dayTextureNightAlpha;
    },
    u_dayTextureDayAlpha: function () {
      return this.properties.dayTextureDayAlpha;
    },
    u_dayTextureNightFadeTilePixels: function () {
      return this.properties.dayTextureNightFadeTilePixels;
    },
    u_dayTextureBrightness: function () {
      return this.properties.dayTextureBrightness;
    },
    u_dayTextureContrast: function () {
      return this.properties.dayTextureContrast;
    },
    u_dayTextureHue: function () {
      return this.properties.dayTextureHue;
    },
    u_dayTextureSaturation: function () {
      return this.properties.dayTextureSaturation;
    },
    u_dayTextureOneOverGamma: function () {
      return this.properties.dayTextureOneOverGamma;
    },
    u_dayIntensity: function () {
      return this.properties.dayIntensity;
    },
    u_southAndNorthLatitude: function () {
      return this.properties.southAndNorthLatitude;
    },
    u_southMercatorYAndOneOverHeight: function () {
      return this.properties.southMercatorYAndOneOverHeight;
    },
    u_waterMask: function () {
      return this.properties.waterMask;
    },
    u_waterMaskTranslationAndScale: function () {
      return this.properties.waterMaskTranslationAndScale;
    },
    u_minMaxHeight: function () {
      return this.properties.minMaxHeight;
    },
    u_scaleAndBias: function () {
      return this.properties.scaleAndBias;
    },
    u_dayTextureSplit: function () {
      return this.properties.dayTextureSplit;
    },
    u_dayTextureCutoutRectangles: function () {
      return this.properties.dayTextureCutoutRectangles;
    },
    u_clippingPlanes: function () {
      const clippingPlanes = globeSurfaceTileProvider._clippingPlanes;
      if (defined(clippingPlanes) && defined(clippingPlanes.texture)) {
        return clippingPlanes.texture;
      }
      return frameState.context.defaultTexture;
    },
    u_cartographicLimitRectangle: function () {
      return this.properties.localizedCartographicLimitRectangle;
    },
    u_clippingPlanesMatrix: function () {
      const clippingPlanes = globeSurfaceTileProvider._clippingPlanes;
      const transform = defined(clippingPlanes)
        ? Matrix4.multiply(
            frameState.context.uniformState.view,
            clippingPlanes.modelMatrix,
            scratchClippingPlanesMatrix,
          )
        : Matrix4.IDENTITY;

      return Matrix4.inverseTranspose(
        transform,
        scratchInverseTransposeClippingPlanesMatrix,
      );
    },
    u_clippingPlanesEdgeStyle: function () {
      const style = this.properties.clippingPlanesEdgeColor;
      style.alpha = this.properties.clippingPlanesEdgeWidth;
      return style;
    },
    u_minimumBrightness: function () {
      return frameState.fog.minimumBrightness;
    },
    // The command captures the active logical view's persistent block through
    // `properties` rather than lazily following the single mutable FrameState
    // object, so an offscreen or secondary view prepared later in the same tick
    // cannot change this command's eclipse geometry.
    u_eclipseGlobeShadow: function () {
      return this.properties.eclipseGlobeShadow.webglPackedUniform;
    },
    u_hsbShift: function () {
      return this.properties.hsbShift;
    },
    u_colorsToAlpha: function () {
      return this.properties.colorsToAlpha;
    },
    u_frontFaceAlphaByDistance: function () {
      return this.properties.frontFaceAlphaByDistance;
    },
    u_backFaceAlphaByDistance: function () {
      return this.properties.backFaceAlphaByDistance;
    },
    u_translucencyRectangle: function () {
      return this.properties.localizedTranslucencyRectangle;
    },
    u_undergroundColor: function () {
      return this.properties.undergroundColor;
    },
    u_undergroundColorAlphaByDistance: function () {
      return this.properties.undergroundColorAlphaByDistance;
    },
    u_lambertDiffuseMultiplier: function () {
      return this.properties.lambertDiffuseMultiplier;
    },
    u_vertexShadowDarkness: function () {
      return this.properties.vertexShadowDarkness;
    },
    u_terminatorGlowStrength: function () {
      return this.properties.terminatorGlowStrength;
    },
    u_nightDarkness: function () {
      return this.properties.nightDarkness;
    },
    u_nightIntensity: function () {
      return this.properties.nightIntensity;
    },
    u_oceanCelestialMoon: function () {
      return this.properties.oceanCelestialMoon;
    },
    u_surfaceWeathering: function () {
      return this.properties.surfaceWeathering;
    },
    u_terrainPbrParams: function () {
      return this.properties.terrainPbrParams;
    },
    u_terrainEnuPhase: function () {
      return this.properties.terrainEnuPhase;
    },
    u_globePickColor: function () {
      return this.properties.globePickColor;
    },
    u_enhancedOceanColor: function () {
      return this.properties.enhancedOceanColor;
    },
    u_enhancedOceanParams: function () {
      return this.properties.enhancedOceanParams;
    },
    u_vectorSegmentTexture: function () {
      return (
        this.properties.vectorSegmentTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorWidthTexture: function () {
      return (
        this.properties.vectorWidthTexture ?? frameState.context.defaultTexture
      );
    },
    u_vectorColorTexture: function () {
      return (
        this.properties.vectorColorTexture ?? frameState.context.defaultTexture
      );
    },
    u_vectorPickColorTexture: function () {
      return (
        this.properties.vectorPickColorTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorSegmentPrimitiveIndicesTexture: function () {
      return (
        this.properties.vectorSegmentPrimitiveIndicesTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorGridCellIndicesTexture: function () {
      return (
        this.properties.vectorGridCellIndicesTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorPolygonEdgeTexture: function () {
      return (
        this.properties.vectorPolygonEdgeTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorPolygonEdgePrimitiveIndicesTexture: function () {
      return (
        this.properties.vectorPolygonEdgePrimitiveIndicesTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorPolygonGridCellIndicesTexture: function () {
      return (
        this.properties.vectorPolygonGridCellIndicesTexture ??
        frameState.context.defaultTexture
      );
    },
    u_vectorMetersPerUv: function () {
      return this.properties.vectorMetersPerUv;
    },
    u_clippingEdgeTexture: function () {
      return (
        this.properties.clippingEdgeTexture ?? frameState.context.defaultTexture
      );
    },
    u_clippingEdgePrimitiveIndicesTexture: function () {
      return (
        this.properties.clippingEdgePrimitiveIndicesTexture ??
        frameState.context.defaultTexture
      );
    },
    u_clippingGridCellIndicesTexture: function () {
      return (
        this.properties.clippingGridCellIndicesTexture ??
        frameState.context.defaultTexture
      );
    },

    properties: {
      initialColor: new Cartesian4(0.0, 0.0, 0.5, 1.0),
      fillHighlightColor: new Color(0.0, 0.0, 0.0, 0.0),
      zoomedOutOceanSpecularIntensity: 0.5,
      oceanWaveSeconds: 0.0,
      oceanNormalMap: undefined,
      hydroFlowClipmapTexture: undefined,
      hydroFlowLocalRect: new Cartesian4(0.0, 0.0, 0.0, 0.0),
      hydroFlowControl: new Cartesian4(0.0, 0.0, 1.0, 1.0),
      lightingFadeDistance: new Cartesian2(6500000.0, 9000000.0),
      nightFadeDistance: new Cartesian2(10000000.0, 40000000.0),
      atmosphereLightIntensity: 10.0,
      atmosphereRayleighCoefficient: new Cartesian3(5.5e-6, 13.0e-6, 28.4e-6),
      atmosphereMieCoefficient: new Cartesian3(21e-6, 21e-6, 21e-6),
      atmosphereRayleighScaleHeight: 10000.0,
      atmosphereMieScaleHeight: 3200.0,
      atmosphereMieAnisotropy: 0.9,
      hsbShift: new Cartesian3(),
      center3D: undefined,
      rtc: new Cartesian3(),
      modifiedModelView: new Matrix4(),
      tileRectangle: new Cartesian4(),
      verticalExaggerationAndRelativeHeight: new Cartesian2(1.0, 0.0),
      dayTextures: [],
      dayTextureTranslationAndScale: [],
      dayTextureTexCoordsRectangle: [],
      dayTextureUseWebMercatorT: [],
      dayTextureAlpha: [],
      dayTextureNightAlpha: [],
      dayTextureDayAlpha: [],
      dayTextureNightFadeTilePixels: [],
      dayTextureBrightness: [],
      dayTextureContrast: [],
      dayTextureHue: [],
      dayTextureSaturation: [],
      dayTextureOneOverGamma: [],
      dayTextureSplit: [],
      dayTextureCutoutRectangles: [],
      dayIntensity: 0.0,
      colorsToAlpha: [],
      southAndNorthLatitude: new Cartesian2(),
      southMercatorYAndOneOverHeight: new Cartesian2(),
      waterMask: undefined,
      waterMaskTranslationAndScale: new Cartesian4(),
      minMaxHeight: new Cartesian2(),
      scaleAndBias: new Matrix4(),
      clippingPlanesEdgeColor: Color.clone(Color.WHITE),
      clippingPlanesEdgeWidth: 0.0,
      localizedCartographicLimitRectangle: new Cartesian4(),
      frontFaceAlphaByDistance: new Cartesian4(),
      backFaceAlphaByDistance: new Cartesian4(),
      localizedTranslucencyRectangle: new Cartesian4(),
      undergroundColor: Color.clone(Color.TRANSPARENT),
      undergroundColorAlphaByDistance: new Cartesian4(),
      lambertDiffuseMultiplier: 0.0,
      vertexShadowDarkness: 0.0,
      terminatorGlowStrength: 0.0,
      nightDarkness: 1.0,
      nightIntensity: NIGHT_LIGHTS_UNSET,
      // Scratch, rewritten in place each frame like every other Cartesian on
      // this properties bag. The zeros are what an unconfigured frame reads,
      // and the define is not emitted in that state anyway.
      oceanCelestialMoon: new Cartesian4(0.0, 0.0, 0.0, 0.0),
      surfaceWeathering: new Cartesian4(0.0, 0.0, 0.0, 0.0),
      terrainPbrParams: new Cartesian4(0.0, 2400.0, 0.18, 0.0),
      terrainEnuPhase: new Cartesian4(0.0, 0.0, 1.0, 1.0),
      globePickColor: Color.clone(Color.TRANSPARENT),
      enhancedOceanColor: new Cartesian4(0.008, 0.045, 0.12, 0.6),
      enhancedOceanParams: new Cartesian4(5.0, 0.04, 0.35, 0.0),
      eclipseGlobeShadow: defaultEclipseGlobeShadow,

      vectorSegmentTexture: undefined,
      vectorWidthTexture: undefined,
      vectorColorTexture: undefined,
      vectorPickColorTexture: undefined,
      vectorSegmentPrimitiveIndicesTexture: undefined,
      vectorGridCellIndicesTexture: undefined,
      vectorPolygonEdgeTexture: undefined,
      vectorPolygonEdgePrimitiveIndicesTexture: undefined,
      vectorPolygonGridCellIndicesTexture: undefined,
      vectorMetersPerUv: new Cartesian2(),

      clippingEdgeTexture: undefined,
      clippingEdgePrimitiveIndicesTexture: undefined,
      clippingGridCellIndicesTexture: undefined,
    },
  };

  if (defined(globeSurfaceTileProvider.materialUniformMap)) {
    return combine(uniformMap, globeSurfaceTileProvider.materialUniformMap);
  }

  return uniformMap;
}

/**
 * Creates the WebGL command carrier used when a retained globe command is
 * replayed for a pick/offscreen logical View.
 *
 * The ordinary render path deliberately keeps pooling one command and one
 * uniform map per globe draw.  A pick mini-frame cannot mutate that pooled
 * map's eclipse property, however: another logical View may still retain the
 * command and must continue resolving its own View-owned S5 block.  Use a
 * two-object copy-on-write overlay instead.  Every non-eclipse uniform remains
 * live through the pooled carrier while this command owns exactly the eclipse
 * value for the View that requested the replay.
 *
 * @param {DrawCommand} command The retained pooled WebGL globe command.
 * @param {object} eclipseGlobeShadow The requesting View's S5 block.
 * @returns {DrawCommand} A replay command with an isolated eclipse carrier.
 * @private
 */
function createWebGLViewBoundGlobeCommand(command, eclipseGlobeShadow) {
  const pooledUniformMap = command.uniformMap;
  // GlobeTranslucencyState builds its derived uniform map with `combine()`,
  // which copies own enumerable properties only. Preserve every pooled getter
  // as an own descriptor on this rare replay carrier while the backing values
  // below continue to delegate to the pooled properties object.
  const viewUniformMap = Object.create(Object.getPrototypeOf(pooledUniformMap));
  const uniformDescriptors = Object.getOwnPropertyDescriptors(pooledUniformMap);
  delete uniformDescriptors.properties;
  Object.defineProperties(viewUniformMap, uniformDescriptors);
  const viewProperties = Object.create(pooledUniformMap.properties);
  const sourceShadow = eclipseGlobeShadow ?? defaultEclipseGlobeShadow;
  const packedSnapshot = Object.freeze(
    Matrix4.clone(sourceShadow.webglPackedUniform),
  );
  const eclipseSnapshot = Object.freeze({
    webglPackedUniform: packedSnapshot,
  });

  Object.defineProperty(viewProperties, "eclipseGlobeShadow", {
    value: eclipseSnapshot,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(viewUniformMap, "properties", {
    value: viewProperties,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  const viewCommand = DrawCommand.shallowClone(command);
  viewCommand.uniformMap = viewUniformMap;
  return viewCommand;
}

/**
 * Prepares and pushes a WebGL globe command replay for one logical View.
 *
 * Translucent globe commands have a second retained-command graph owned by
 * GlobeTranslucencyState. A newly cloned replay command deliberately starts
 * with an empty derived-command graph, so populate that graph from the
 * View-bound uniform carrier before pushDerivedCommands consumes it.
 *
 * @param {DrawCommand} command The retained pooled WebGL globe command.
 * @param {FrameState} frameState The pick/offscreen View's frame state.
 * @returns {DrawCommand} The ephemeral View-bound replay command.
 * @private
 */
function pushWebGLViewBoundGlobeCommand(command, frameState) {
  const viewCommand = createWebGLViewBoundGlobeCommand(
    command,
    frameState.eclipseGlobeShadow,
  );
  const globeTranslucencyState = frameState.globeTranslucencyState;
  if (globeTranslucencyState.translucent) {
    globeTranslucencyState.updateDerivedCommands(viewCommand, frameState);
  }
  pushCommand(viewCommand, frameState);
  return viewCommand;
}

function createWireframeVertexArrayIfNecessary(context, provider, tile) {
  const surfaceTile = tile.data;

  let mesh;
  let vertexArray;

  if (defined(surfaceTile.vertexArray)) {
    mesh = surfaceTile.mesh;
    vertexArray = surfaceTile.vertexArray;
  } else if (
    defined(surfaceTile.fill) &&
    defined(surfaceTile.fill.vertexArray)
  ) {
    mesh = surfaceTile.fill.mesh;
    vertexArray = surfaceTile.fill.vertexArray;
  }

  if (!defined(mesh) || !defined(vertexArray)) {
    return;
  }

  if (defined(surfaceTile.wireframeVertexArray)) {
    if (surfaceTile.wireframeVertexArray.mesh === mesh) {
      return;
    }

    surfaceTile.wireframeVertexArray.destroy();
    surfaceTile.wireframeVertexArray = undefined;
  }

  surfaceTile.wireframeVertexArray = createWireframeVertexArray(
    context,
    vertexArray,
    mesh,
  );
  surfaceTile.wireframeVertexArray.mesh = mesh;
}

function createWireframeVertexArray(context, vertexArray, terrainMesh) {
  const indices = terrainMesh.indices;

  const geometry = {
    indices: indices,
    primitiveType: PrimitiveType.TRIANGLES,
  };

  GeometryPipeline.toWireframe(geometry);

  const wireframeIndices = geometry.indices;
  const wireframeIndexBuffer = Buffer.createIndexBuffer({
    context: context,
    typedArray: wireframeIndices,
    usage: BufferUsage.STATIC_DRAW,
    indexDatatype: IndexDatatype.fromSizeInBytes(
      wireframeIndices.BYTES_PER_ELEMENT,
    ),
  });
  return new VertexArray({
    context: context,
    attributes: vertexArray._attributes,
    indexBuffer: wireframeIndexBuffer,
  });
}

let getDebugOrientedBoundingBox;
let getDebugBoundingSphere;
let debugDestroyPrimitive;

(function () {
  const instanceOBB = new GeometryInstance({
    geometry: BoxOutlineGeometry.fromDimensions({
      dimensions: new Cartesian3(2.0, 2.0, 2.0),
    }),
  });
  const instanceSphere = new GeometryInstance({
    geometry: new SphereOutlineGeometry({ radius: 1.0 }),
  });
  let modelMatrix = new Matrix4();
  let previousVolume;
  let primitive;

  function createDebugPrimitive(instance) {
    return new Primitive({
      geometryInstances: instance,
      appearance: new PerInstanceColorAppearance({
        translucent: false,
        flat: true,
      }),
      asynchronous: false,
    });
  }

  getDebugOrientedBoundingBox = function (obb, color) {
    if (obb === previousVolume) {
      return primitive;
    }
    debugDestroyPrimitive();

    previousVolume = obb;
    modelMatrix = Matrix4.fromRotationTranslation(
      obb.halfAxes,
      obb.center,
      modelMatrix,
    );

    instanceOBB.modelMatrix = modelMatrix;
    instanceOBB.attributes.color =
      ColorGeometryInstanceAttribute.fromColor(color);

    primitive = createDebugPrimitive(instanceOBB);
    return primitive;
  };

  getDebugBoundingSphere = function (sphere, color) {
    if (sphere === previousVolume) {
      return primitive;
    }
    debugDestroyPrimitive();

    previousVolume = sphere;
    modelMatrix = Matrix4.fromTranslation(sphere.center, modelMatrix);
    modelMatrix = Matrix4.multiplyByUniformScale(
      modelMatrix,
      sphere.radius,
      modelMatrix,
    );

    instanceSphere.modelMatrix = modelMatrix;
    instanceSphere.attributes.color =
      ColorGeometryInstanceAttribute.fromColor(color);

    primitive = createDebugPrimitive(instanceSphere);
    return primitive;
  };

  debugDestroyPrimitive = function () {
    if (defined(primitive)) {
      primitive.destroy();
      primitive = undefined;
      previousVolume = undefined;
    }
  };
})();

// Per-device globe renderer cache (supports multi-context / split-screen)
const _webgpuGlobeRenderers = new WeakMap();

/**
 * Construct and initialize the per-device WebGPU globe renderer during context
 * init rather than lazily on the first tile draw.
 *
 * <code>initialize</code> runs the two-variant GlobeTerrain shader-module
 * prewarm (<code>initShaderCache</code> — baseline plus
 * <code>GEODETIC_NORMAL|reduced</code>) along with the bind-group layouts,
 * samplers and placeholder texture. Those two Tint compiles of the ~239 KB
 * <code>GlobeTerrain.wgsl</code> dominate the first-frame stall on WebGPU:
 * ~176 ms from renderer-ready to first frame, against ~16 ms on WebGL. Running
 * them in the idle init window lets the first
 * <code>addWebGPUDrawCommandsForTile</code> find an initialized renderer in
 * <code>_webgpuGlobeRenderers</code> and reuse the cached shader modules when
 * it builds its tile-stride-dependent pipeline.
 *
 * The result is byte-identical to the lazy path — same
 * <code>RendererClass</code>, same static <code>getShaderCode()</code> WGSL,
 * same canvas format, same device-keyed WeakMap slot — only the compile moves
 * earlier. Keying off <code>context.device</code> keeps it multi-context safe:
 * a second device prewarms its own renderer. Every failure mode is a no-op that
 * leaves the lazy path intact.
 *
 * @param {GraphicsContext} context The WebGPU context being initialized. A
 *   no-op on WebGL contexts (no `.device`).
 * @private
 */
function warmUpGlobeRenderer(context) {
  const device = context && context.device;
  if (!device) {
    return;
  }
  // The warm compiles the terrain WGSL whether or not the scene will ever show
  // a globe, and this call site holds only the context, so the scene's globe
  // cannot be consulted here. A caller that knows its scene is globe-less
  // declines through the context option instead; anything but an explicit
  // opt-out leaves the warm exactly as it was.
  if (context.prewarmGlobeRendererEnabled === false) {
    return;
  }
  const fr = context.getFeatureRenderer(FeatureRendererKey.GLOBE_SURFACE);
  if (!fr || !fr.RendererClass || !fr.getShaderCode) {
    return;
  }
  const shaderCode = fr.getShaderCode();
  if (!shaderCode || shaderCode.length === 0) {
    return;
  }
  let renderer = _webgpuGlobeRenderers.get(device);
  if (!renderer || renderer.isDestroyed()) {
    renderer = new fr.RendererClass();
    const fmt =
      context.canvasFormat || navigator.gpu.getPreferredCanvasFormat();
    renderer.initialize(device, shaderCode, fmt);
    _webgpuGlobeRenderers.set(device, renderer);
    //>>includeStart('debug', pragmas.debug);
    console.log(
      `[WebGPU:GlobePrewarm] Globe renderer warmed at init ` +
        `(shaderCode=${shaderCode.length}B, initialized=${renderer.isInitialized})`,
    );
    //>>includeEnd('debug');
  }
}

/**
 * Pre-cook the globe pipeline variants a first frame draws with, once the
 * scene's requested MSAA sample count and colour format have been written onto
 * the context.
 *
 * <code>warmUpGlobeRenderer</code> compiles the terrain shader modules at
 * context init, which is as early as they can be compiled. A pipeline bakes
 * more than a module: the colour format and the sample count are part of it,
 * and the sample count is still the context's own default at init, so a
 * pipeline built there is built under a key nothing later asks for. The
 * alternate scene renderer therefore calls this once the frame has written the
 * scene's request and published the scene colour format onto the context, and
 * the globe's own caches are untouched — only the shared pipeline cache is
 * seeded.
 *
 * A no-op on WebGL (no <code>device</code>), on a scene with no globe, and
 * while the device-keyed renderer has not been created yet; the caller retries
 * for a bounded number of frames.
 *
 * @param {GraphicsContext} context The context being rendered into.
 * @param {Scene} scene The scene whose frame is being prepared.
 * @returns {number} How many variants were offered to the pipeline cache.
 * @private
 */
function warmUpGlobePipelines(context, scene) {
  return warmUpGlobePipelineVariants(_webgpuGlobeRenderers, context, scene);
}

/**
 * Ask for the same pipeline variants when a globe is attached to a scene,
 * ahead of the scene's first frame, from what the scene itself asks its
 * target for.
 *
 * The globe's pipelines take longer to compile than anything else its first
 * frame waits for, and a globe is attached while the rest of the application
 * is still being constructed, so asking here starts that compile earlier.
 * <code>warmUpGlobePipelines</code> still runs on the first frame: it offers
 * the variants again from the state that frame settled on, which adds nothing
 * when the scene's requests did not change in between.
 *
 * A no-op on WebGL (no <code>device</code>), on a scene with no globe, and
 * while the device-keyed renderer does not exist. Like the first frame's
 * offer it never throws: if it fails, that frame builds every pipeline it
 * needs, and the assignment of the globe that reached this goes on.
 *
 * @param {GraphicsContext} context The context the scene renders into.
 * @param {Scene} scene The scene the globe was attached to.
 * @returns {number} How many variants were offered to the pipeline cache.
 * @private
 */
function warmUpGlobePipelinesAhead(context, scene) {
  try {
    return warmUpExpectedGlobePipelineVariants(
      _webgpuGlobeRenderers,
      context,
      scene,
    );
  } catch {
    // Speculative: the first frame makes its own offer, and the render path
    // builds every variant it needs anyway.
    return 0;
  }
}

/**
 * Record that a tile the quadtree had already selected for rendering produced
 * no draw command this frame.
 *
 * Every call site below is a resource that a later frame can supply -- a mesh
 * whose buffers are not built, a device that has not been handed over yet, a
 * pipeline still compiling -- so the tile is deferred, not rejected. The count
 * is what lets `Scene#renderReady` distinguish "the load queues are empty"
 * from "every selected tile drew", which `Globe#tilesLoaded` cannot: the load
 * queues are empty for a tile whose terrain and imagery are fully loaded and
 * whose pipeline is still cooking.
 *
 * Partially drawn tiles -- some imagery passes emitted, some skipped -- are
 * counted inside the renderer instead, per skipped pass, because only the
 * renderer can see them.
 *
 * @param {FrameState} frameState The frame state to record against.
 * @private
 */
function noteDeferredTile(frameState) {
  frameState.commandsDeferred = (frameState.commandsDeferred ?? 0) + 1;
}

let _webgpuTileDiagCount = 0;
function addWebGPUDrawCommandsForTile(tileProvider, tile, frameState, fr) {
  const surfaceTile = tile.data;
  const shouldLog = _webgpuTileDiagCount < 5;

  // Create fill mesh for tiles without loaded terrain (mirrors WebGL path).
  // WebGPU reads fill.mesh.vertices/indices directly — no WebGL VA needed.
  if (!defined(surfaceTile.mesh) && !defined(surfaceTile.vertexArray)) {
    if (surfaceTile.fill === undefined) {
      surfaceTile.fill = new TerrainFillMesh(tile);
    }
    surfaceTile.fill.update(tileProvider, frameState);
  }

  const mesh = surfaceTile.renderedMesh || surfaceTile.mesh;
  if (!mesh || !mesh.vertices || !mesh.indices) {
    if (shouldLog) {
      _webgpuTileDiagCount++;
      //>>includeStart('debug', pragmas.debug);
      console.warn(
        `[WebGPU:TileDraw] SKIP — no mesh data. ` +
          `hasSurfaceTile=${!!surfaceTile} ` +
          `hasRenderedMesh=${!!surfaceTile.renderedMesh} ` +
          `hasMesh=${!!surfaceTile.mesh} ` +
          `hasVertexArray=${!!surfaceTile.vertexArray} ` +
          `hasFill=${!!surfaceTile.fill} ` +
          `fillMesh=${!!surfaceTile.fill?.mesh} ` +
          `meshVertices=${!!mesh?.vertices} ` +
          `meshIndices=${!!mesh?.indices} ` +
          `level=${tile.level}`,
      );
      //>>includeEnd('debug');
    }
    noteDeferredTile(frameState);
    return;
  }

  const context = frameState.context;
  const device = context.device;
  if (!device) {
    if (shouldLog) {
      _webgpuTileDiagCount++;
      //>>includeStart('debug', pragmas.debug);
      console.warn("[WebGPU:TileDraw] SKIP — no device");
      //>>includeEnd('debug');
    }
    noteDeferredTile(frameState);
    return;
  }

  // Get shader code from the feature renderer (avoids direct WebGPU imports)
  const shaderCode = fr.getShaderCode ? fr.getShaderCode() : undefined;
  if (!shaderCode || shaderCode.length === 0) {
    if (shouldLog) {
      _webgpuTileDiagCount++;
      //>>includeStart('debug', pragmas.debug);
      console.warn(
        `[WebGPU:TileDraw] SKIP — no shader code. ` +
          `hasGetShaderCode=${typeof fr.getShaderCode} code=${typeof shaderCode} ` +
          `len=${shaderCode?.length}`,
      );
      //>>includeEnd('debug');
    }
    noteDeferredTile(frameState);
    return;
  }

  if (shouldLog) {
    _webgpuTileDiagCount++;
    //>>includeStart('debug', pragmas.debug);
    console.log(
      `[WebGPU:TileDraw] PROCEEDING — level=${tile.level} ` +
        `meshVerts=${mesh.vertices?.byteLength ?? "?"} ` +
        `meshIdx=${mesh.indices?.length ?? "?"}`,
    );
    //>>includeEnd('debug');
  }

  // Per-device renderer: avoids device mismatch in multi-context (split-screen)
  let _webgpuGlobeRenderer = _webgpuGlobeRenderers.get(device);
  if (!_webgpuGlobeRenderer || _webgpuGlobeRenderer.isDestroyed()) {
    _webgpuGlobeRenderer = new fr.RendererClass();
    const fmt =
      context.canvasFormat || navigator.gpu.getPreferredCanvasFormat();
    _webgpuGlobeRenderer.initialize(device, shaderCode, fmt);
    _webgpuGlobeRenderers.set(device, _webgpuGlobeRenderer);
  }

  // The renderer captures the opt-in counter sink once at construction.
  // Reading that field here avoids a global lookup per tile and guarantees the
  // adapter-command counters use the same sink as the renderer and its
  // resource helpers. Production renderers retain null.
  const logicalCounters = _webgpuGlobeRenderer._logicalCounters;

  // Publish the per-device globe renderer and tile provider so the
  // dynamic-environment-map scene-capture pass can build its own per-face globe
  // commands from the same visible tile set
  // (`tileProvider._quadtree._tilesToRender`). `runSceneCapture` runs in
  // `primitives.update`, ahead of this globe render path, so it reads the
  // previous frame's published references; the renderer instance is
  // frame-stable and the visible tile set barely moves between frames. Gated on
  // the context flag, so the default off state publishes nothing.
  if (context.sceneCaptureReflections === true) {
    publishWebGPUSceneCaptureSources(
      context,
      _webgpuGlobeRenderer,
      tileProvider,
      frameState,
    );
  }

  const uniformState = context.uniformState;

  // Wireframe debug mode uses line-list topology pipelines
  const useWireframe = tileProvider._debug && tileProvider._debug.wireframe;
  const cmdDescs = useWireframe
    ? _webgpuGlobeRenderer.createWireframeTileCommands(
        tile,
        surfaceTile,
        tileProvider,
        frameState,
        uniformState,
      )
    : _webgpuGlobeRenderer.createTileCommands(
        tile,
        surfaceTile,
        tileProvider,
        frameState,
        uniformState,
      );
  if (!cmdDescs || cmdDescs.length === 0) {
    // Empty `cmdDescs` from `createTileCommands` is both the WebGPU "pipeline
    // is still compiling asynchronously" signal and the WebGL "no commands to
    // emit" signal. The wakeup-on-pipeline-ready path lives in
    // `WebGPURenderPipelineCache` → `AsyncResourceMonitor` →
    // `Scene.requestRender()`, so this branch does not push an `afterRender`
    // callback of its own. WebGL has no asynchronous pipeline class, so empty
    // there genuinely means nothing to draw, and re-rendering would not change
    // that.
    //
    // The wakeup makes the tile appear on a LATER frame; it does not make THIS
    // frame complete. Record the tile as deferred so a caller polling
    // `Scene#renderReady` keeps rendering until it lands, instead of screen-
    // shotting the hole.
    noteDeferredTile(frameState);
    return;
  }

  const tileBR = surfaceTile.tileBoundingRegion;
  const globeTranslucencyState = frameState.globeTranslucencyState;
  const isTranslucent =
    globeTranslucencyState && globeTranslucencyState.translucent;

  // Check if we have a translucency feature renderer
  const translucencyFR = isTranslucent
    ? context.getFeatureRenderer(FeatureRendererKey.GLOBE_TRANSLUCENCY)
    : null;

  for (let p = 0; p < cmdDescs.length; p++) {
    const cmdDesc = cmdDescs[p];
    // In non-3D scene modes the per-command frustum cull must not use the
    // tile's 3D ECEF bounding volume. `tileBR.boundingSphere` /
    // `.boundingVolume` live in 3D ECEF space, centred ~6.4 Mm from the origin,
    // and culling them against the projected 2D or Columbus-view frustum
    // rejects every tile at regional zoom, because that small frustum's planes
    // are nowhere near the ECEF sphere. SCENE3D keeps the 3D volume for its
    // per-command cull.
    //
    // Dropping the bounding volume entirely is not the alternative: a command
    // with no volume forces `View.createPotentiallyVisibleSet` down its
    // worst-case branch, `commandNear = frustum.near` (1 in 2D) and
    // `commandFar = frustum.far` (500 Mm). That collapses the scene near to 1,
    // explodes the 2D multi-frustum split from one to roughly nine uniform
    // frustums, and bins the globe into all of them, since a command with no
    // volume matches every bin in `insertIntoBin`. Colour accumulates across
    // frustums while depth clears per frustum, so the opaque globe in the near
    // frustums overwrites the coplanar translucent billboard, point and label
    // commands that only bin into the far frustums, whose tight bounding
    // volumes sit ~12.76 Mm out.
    //
    // WebGL avoids both by always supplying a bounding volume and relying on
    // `command.cull = false`, rather than a missing volume, to skip the
    // 2D-frustum mismatch: `Scene.isVisible` short-circuits on `!command.cull`
    // before touching the volume. Mirror that here — supply the 2D-projected
    // bounding sphere so the near/far split and frustum count match WebGL's,
    // and set `cull = false` so the projected sphere can never wrongly reject a
    // tile. `addDrawCommandsForTile` in this file carries the reference
    // 2D bounding-sphere computation.
    const cmdListLen = frameState.commandList.length;
    const isPickPass = frameState.passes.pick === true;
    if (
      tileProvider._webgpuTileCommandFrame !== frameState.frameNumber ||
      tileProvider._webgpuTileCommandPick !== isPickPass ||
      (tileProvider._webgpuTileCommandPrevListLen ?? 0) > cmdListLen
    ) {
      tileProvider._webgpuTileCommandFrame = frameState.frameNumber;
      tileProvider._webgpuTileCommandPick = isPickPass;
      tileProvider._webgpuTileCommandCursor = 0;
    }
    tileProvider._webgpuTileCommandPrevListLen = cmdListLen;

    const cmdPool = (tileProvider._webgpuTileCommands ??= []);
    const cmdSlot = tileProvider._webgpuTileCommandCursor++;
    let command = cmdPool[cmdSlot];
    if (!command) {
      command = {
        isWebGPUDrawCommand: true,
        execute: executeWebGPUGlobeTileCommand,
        _non3dSphereScratch: new BoundingSphere(),
        _pickCommandScratch: null,
        _pickingDerivedScratch: { pickCommand: null },
      };
      cmdPool[cmdSlot] = command;
    }

    const non3D = frameState.mode !== SceneMode.SCENE3D;
    let non3DBoundingVolume;
    if (non3D && tileBR) {
      // Reuse per-command-slot scratch BoundingSphere (distinct per tile slot
      // within a frame, recycled across frames).
      non3DBoundingVolume = BoundingSphere.fromRectangleWithHeights2D(
        tile.rectangle,
        frameState.mapProjection,
        tileBR.minimumHeight,
        tileBR.maximumHeight,
        command._non3dSphereScratch,
      );
      Cartesian3.fromElements(
        non3DBoundingVolume.center.z,
        non3DBoundingVolume.center.x,
        non3DBoundingVolume.center.y,
        non3DBoundingVolume.center,
      );
      if (frameState.mode === SceneMode.MORPHING) {
        // Morphing draws both the 3D and 2D positions; union the spheres so
        // the command's extent covers the in-flight interpolated geometry.
        non3DBoundingVolume = BoundingSphere.union(
          tileBR.boundingSphere,
          non3DBoundingVolume,
          non3DBoundingVolume,
        );
      }
    }
    // Preserve `isWebGPUDrawCommand: true` so Scene.updateDerivedCommands skips WebGL cloning.
    command.isWebGPUDrawCommand = true;
    const routeToTranslucentPass =
      isTranslucent === true &&
      !isPickPass &&
      frameState.cameraUnderground !== true &&
      !useWireframe &&
      cmdDesc.globeOpaqueBackFace !== true;
    command.pass = routeToTranslucentPass ? Pass.TRANSLUCENT : Pass.GLOBE;
    command._globeTranslucentOrder = routeToTranslucentPass
      ? (cmdDesc.globeTranslucentOrder ?? 1)
      : undefined;
    command.owner = tile;
    command.cull = !non3D;
    command.enabled = true;
    command.boundingVolume = non3D
      ? non3DBoundingVolume
      : tileBR
        ? tileBR.boundingSphere
        : undefined;
    command.orientedBoundingBox = non3D
      ? undefined
      : tileBR
        ? tileBR.boundingVolume
        : undefined;
    command._pipeline = cmdDesc.pipeline;
    command._bindGroups = cmdDesc.bindGroups;
    command._bindGroup0DynamicOffsets = cmdDesc.bindGroup0DynamicOffsets;
    command._vertexBuffer = cmdDesc.vertexBuffer;
    command._indexBuffer = cmdDesc.indexBuffer;
    command._indexCount = cmdDesc.indexCount;
    command._indexFormat = cmdDesc.indexFormat;
    command._shadowCastLayout = cmdDesc.isQuantized
      ? "quantized12"
      : "terrainUncompressed";
    command._shadowCastTerrainUB = cmdDesc.shadowCastTerrainUB;
    command.vertexStride = cmdDesc.isQuantized
      ? 16
      : (cmdDesc.strideBytes ?? 24);
    command.execute = executeWebGPUGlobeTileCommand;
    command.derivedCommands = undefined;
    command.castShadows = false;
    command.receiveShadows = false;
    command._shadowCastPipeline = undefined;
    command._shadowCastBindGroup = undefined;
    command._shadowCastBindGroupHost = undefined;
    command._shadowCastTopology = undefined;
    command._shadowCastCullMode = undefined;
    configureWebGPUGlobeShadowCommand(
      command,
      tileProvider.shadows,
      isTranslucent,
      cmdDesc.shadowCastBindGroupCacheHost,
      useWireframe ? "line-list" : "triangle-list",
      tileProvider.backFaceCulling !== false &&
        frameState.cameraUnderground !== true,
    );
    if (logicalCounters) {
      logicalCounters.adapterCommandObjects =
        (logicalCounters.adapterCommandObjects ?? 0) + 1;
    }

    // Globe translucency: create derived commands for translucent globe.
    // Opaque back-face commands already carry their front-cull / opaque
    // pipeline and must execute once cleanly in Pass.GLOBE without iterating
    // front/back derived translucency descriptors.
    if (cmdDesc.globeOpaqueBackFace === true) {
      command._webgpuTranslucencyDerived = undefined;
      command._webgpuTranslucencyDerivedCount = 0;
    } else if (translucencyFR && translucencyFR.updateDerivedCommands) {
      translucencyFR.updateDerivedCommands(
        globeTranslucencyState,
        command,
        frameState,
      );
    }

    if (
      cmdDesc.pickPipeline &&
      (frameState.passes.pick || frameState.passes.pickVoxel)
    ) {
      let pickCommand = command._pickCommandScratch;
      if (!pickCommand) {
        pickCommand = {
          isWebGPUDrawCommand: true,
          pickOnly: true,
          execute: executeWebGPUGlobeTileCommand,
        };
        command._pickCommandScratch = pickCommand;
      }
      pickCommand.owner = tile;
      pickCommand._pipeline = cmdDesc.pickPipeline;
      pickCommand._bindGroups = cmdDesc.bindGroups;
      pickCommand._bindGroup0DynamicOffsets = cmdDesc.bindGroup0DynamicOffsets;
      pickCommand._vertexBuffer = cmdDesc.vertexBuffer;
      pickCommand._indexBuffer = cmdDesc.indexBuffer;
      pickCommand._indexCount = cmdDesc.indexCount;
      pickCommand._indexFormat = cmdDesc.indexFormat;
      if (logicalCounters) {
        logicalCounters.pickCommandObjects =
          (logicalCounters.pickCommandObjects ?? 0) + 1;
      }
      // Merge onto any existing derivedCommands (e.g. translucency) rather than
      // clobbering — mirrors `attachPickToColorCommand`.
      command._pickingDerivedScratch.pickCommand = pickCommand;
      if (command.derivedCommands) {
        command.derivedCommands.picking = command._pickingDerivedScratch;
      } else {
        command.derivedCommands = { picking: command._pickingDerivedScratch };
      }
    }

    frameState.commandList.push(command);
  }
}

/**
 * Determines whether a tile is wholly clipped away by inverse clipping. In
 * inverse mode a clipped tile with no polygon geometry lies entirely outside
 * every polygon, so all of it is clipped and it should not be drawn.
 * @param {GlobeSurfaceTileProvider} tileProvider
 * @param {GlobeSurfaceTile} surfaceTile
 * @returns {boolean}
 * @ignore
 */
function isTileClippedAwayByInversePolygons(tileProvider, surfaceTile) {
  const clippingPolygons = tileProvider._clippingPolygons;
  return (
    defined(clippingPolygons) &&
    clippingPolygons.enabled &&
    clippingPolygons.length > 0 &&
    clippingPolygons.inverse &&
    (surfaceTile.clippingPolygonData?.polygonRings.length ?? 0) === 0
  );
}

/**
 * Adds this tile's per-tile terrain and imagery credits to `creditDisplay`.
 * Scene Logic Extractor: this is shared scene-level bookkeeping, not WebGL
 * command building, so `addDrawCommandsForTile` calls it before the
 * `context.getFeatureRenderer` branch below rather than after — otherwise the
 * WebGPU path's early return skips it and per-tile Bing/ion/ArcGIS/WMS
 * attribution never reaches the credit bar on that backend.
 *
 * Walks the whole `surfaceTile.imagery` collection under the same
 * readiness/alpha/night-retirement conditions the WebGL day-texture loop
 * uses, so a layer contributes a credit here exactly when it would have
 * contributed one there — independent of `maxTextures`, since the WebGL path
 * consumes every entry across however many draw-command passes it takes.
 * @param {GlobeSurfaceTile} surfaceTile
 * @param {CreditDisplay} creditDisplay
 * @ignore
 */
function addPerTileCreditsForNextFrame(surfaceTile, creditDisplay) {
  const terrainData = surfaceTile.terrainData;
  if (defined(terrainData) && defined(terrainData.credits)) {
    const tileCredits = terrainData.credits;
    for (
      let tileCreditIndex = 0, tileCreditLength = tileCredits.length;
      tileCreditIndex < tileCreditLength;
      ++tileCreditIndex
    ) {
      creditDisplay.addCreditToNextFrame(tileCredits[tileCreditIndex]);
    }
  }

  const tileImageryCollection = surfaceTile.imagery;
  for (
    let imageryIndex = 0, imageryLen = tileImageryCollection.length;
    imageryIndex < imageryLen;
    ++imageryIndex
  ) {
    const tileImagery = tileImageryCollection[imageryIndex];
    const imagery = tileImagery.readyImagery;
    if (!defined(imagery) || imagery.imageryLayer.alpha === 0.0) {
      continue;
    }

    const imageryLayer = imagery.imageryLayer;
    if (nightImageryTileIsRetired(imageryLayer, tileImagery)) {
      continue;
    }

    if (defined(imagery.credits)) {
      const credits = imagery.credits;
      for (
        let creditIndex = 0, creditLength = credits.length;
        creditIndex < creditLength;
        ++creditIndex
      ) {
        creditDisplay.addCreditToNextFrame(credits[creditIndex]);
      }
    }
  }
}

function addDrawCommandsForTile(tileProvider, tile, frameState) {
  const surfaceTile = tile.data;

  if (isTileClippedAwayByInversePolygons(tileProvider, surfaceTile)) {
    return;
  }

  // Scene Logic Extractor: shared per-tile credit bookkeeping runs before the
  // backend branch so it reaches `creditDisplay` on both backends (AR-002).
  addPerTileCreditsForNextFrame(surfaceTile, frameState.creditDisplay);

  // Backend-specific rendering path
  const context = frameState.context;
  const fr = context.getFeatureRenderer(FeatureRendererKey.GLOBE_SURFACE);
  if (fr) {
    addWebGPUDrawCommandsForTile(tileProvider, tile, frameState, fr);
    return;
  }

  if (!defined(surfaceTile.vertexArray)) {
    if (surfaceTile.fill === undefined) {
      surfaceTile.fill = new TerrainFillMesh(tile);
    }
    surfaceTile.fill.update(tileProvider, frameState);
  }

  let maxTextures = context.limits.maximumTextureImageUnits;

  let waterMaskTexture = surfaceTile.waterMaskTexture;
  let waterMaskTranslationAndScale = surfaceTile.waterMaskTranslationAndScale;
  if (!defined(waterMaskTexture) && defined(surfaceTile.fill)) {
    waterMaskTexture = surfaceTile.fill.waterMaskTexture;
    waterMaskTranslationAndScale =
      surfaceTile.fill.waterMaskTranslationAndScale;
  }

  const cameraUnderground = frameState.cameraUnderground;

  const globeTranslucencyState = frameState.globeTranslucencyState;
  const translucent = globeTranslucencyState.translucent;
  const frontFaceAlphaByDistance =
    globeTranslucencyState.frontFaceAlphaByDistance;
  const backFaceAlphaByDistance =
    globeTranslucencyState.backFaceAlphaByDistance;
  const translucencyRectangle = globeTranslucencyState.rectangle;

  const undergroundColor =
    tileProvider.undergroundColor ?? defaultUndergroundColor;
  const undergroundColorAlphaByDistance =
    tileProvider.undergroundColorAlphaByDistance ??
    defaultUndergroundColorAlphaByDistance;
  const showUndergroundColor =
    isUndergroundVisible(tileProvider, frameState) &&
    frameState.mode === SceneMode.SCENE3D &&
    undergroundColor.alpha > 0.0 &&
    (undergroundColorAlphaByDistance.nearValue > 0.0 ||
      undergroundColorAlphaByDistance.farValue > 0.0);

  const lambertDiffuseMultiplier = tileProvider.lambertDiffuseMultiplier;
  const vertexShadowDarkness = tileProvider.vertexShadowDarkness;
  const terminatorGlowStrength = tileProvider.terminatorGlowStrength;
  const nightDarkness = tileProvider.nightDarkness ?? 1.0;
  // The enable and the value arrive as separate signals and are kept that way,
  // because the shader reads a negative slot as "the CPU configured nothing"
  // and Globe.nightIntensity is documented as no emission at zero. Folding the
  // two into one number would make off and default-on the same float.
  //
  // This is the WebGL half of one law. The WebGPU half is
  // `resolveGlobeTunable(nightLightsOn, nightIntensity, 0.0)` in
  // `WebGPUGlobeSurfaceTileUB`, reached through the same two mirrored
  // properties; the two are executed against each other over the whole
  // reachable (enable, value) grid rather than trusted to look alike.
  const nightLightsOn = tileProvider.enableNightLights !== false;
  const rawNightIntensity = tileProvider.nightIntensity;
  const nightIntensity = !nightLightsOn
    ? 0.0
    : typeof rawNightIntensity === "number" && isFinite(rawNightIntensity)
      ? rawNightIntensity
      : NIGHT_LIGHTS_UNSET;

  const hasWaterMask = tileProvider.hasWaterMask && defined(waterMaskTexture);
  const showReflectiveOcean = hasWaterMask && tileProvider.showWaterEffect;
  const oceanNormalMap = tileProvider.oceanNormalMap;
  const showOceanWaves = showReflectiveOcean && defined(oceanNormalMap);
  // The hydro-flow GLSL and its sampler compile only while flow advection is
  // on; a water-mask page without it compiles and budgets neither.
  const hydroFlowForWaves = tileProvider.hydroFlowClipmap;
  const applyHydroFlowAdvection =
    showOceanWaves &&
    tileProvider.flowAdvectionEnabled === true &&
    defined(hydroFlowForWaves) &&
    hydroFlowForWaves.enabled === true &&
    !hydroFlowForWaves.isDestroyed();
  const terrainProvider = tileProvider.terrainProvider;
  const hasVertexNormals =
    defined(terrainProvider) && tileProvider.terrainProvider.hasVertexNormals;
  const enableFog =
    frameState.fog.enabled && frameState.fog.renderable && !cameraUnderground;
  const showGroundAtmosphere =
    tileProvider.showGroundAtmosphere && frameState.mode === SceneMode.SCENE3D;
  const castShadows =
    ShadowMode.castShadows(tileProvider.shadows) && !translucent;
  const receiveShadows =
    ShadowMode.receiveShadows(tileProvider.shadows) && !translucent;

  const hueShift = tileProvider.hueShift;
  const saturationShift = tileProvider.saturationShift;
  const brightnessShift = tileProvider.brightnessShift;

  let colorCorrect = !(
    CesiumMath.equalsEpsilon(hueShift, 0.0, CesiumMath.EPSILON7) &&
    CesiumMath.equalsEpsilon(saturationShift, 0.0, CesiumMath.EPSILON7) &&
    CesiumMath.equalsEpsilon(brightnessShift, 0.0, CesiumMath.EPSILON7)
  );
  const baseColorCorrect = colorCorrect;

  let perFragmentGroundAtmosphere = false;
  let groundAtmosphereCompanionEnabled = false;
  if (showGroundAtmosphere) {
    const cameraDistance = Cartesian3.magnitude(frameState.camera.positionWC);
    const fadeOutDistance = tileProvider.nightFadeOutDistance;
    perFragmentGroundAtmosphere = cameraDistance > fadeOutDistance;
    groundAtmosphereCompanionEnabled = isGroundAtmosphereCompanionDistance(
      cameraDistance,
      fadeOutDistance,
    );
  }

  if (hasWaterMask) {
    --maxTextures;
  }
  if (showOceanWaves) {
    --maxTextures;
  }
  if (applyHydroFlowAdvection) {
    --maxTextures;
  }
  if (
    defined(frameState.shadowState) &&
    frameState.shadowState.shadowsEnabled
  ) {
    --maxTextures;
  }
  if (
    defined(tileProvider.clippingPlanes) &&
    tileProvider.clippingPlanes.enabled
  ) {
    --maxTextures;
  }
  if (
    defined(tileProvider.clippingPolygons) &&
    tileProvider.clippingPolygons.enabled
  ) {
    // Vector polygon clipping samples three textures: edges, per-edge
    // primitive indices, and the grid cell index header.
    maxTextures -= 3;
  }

  maxTextures -= VectorProvider.getTextureCount(surfaceTile.vectorData);
  maxTextures -= globeTranslucencyState.numberOfTextureUniforms;
  maxTextures = Math.max(maxTextures, 1);

  const mesh = surfaceTile.renderedMesh;
  let rtc = mesh.center;
  const encoding = mesh.encoding;
  const tileBoundingRegion = surfaceTile.tileBoundingRegion;

  const exaggeration = frameState.verticalExaggeration;
  const exaggerationRelativeHeight =
    frameState.verticalExaggerationRelativeHeight;
  const hasExaggeration = exaggeration !== 1.0;
  const hasGeodeticSurfaceNormals = encoding.hasGeodeticSurfaceNormals;

  const tileRectangle = tileRectangleScratch;

  let southLatitude = 0.0;
  let northLatitude = 0.0;
  let southMercatorY = 0.0;
  let oneOverMercatorHeight = 0.0;

  let useWebMercatorProjection = false;

  if (frameState.mode !== SceneMode.SCENE3D) {
    const projection = frameState.mapProjection;
    const southwest = projection.project(
      Rectangle.southwest(tile.rectangle),
      southwestScratch,
    );
    const northeast = projection.project(
      Rectangle.northeast(tile.rectangle),
      northeastScratch,
    );

    tileRectangle.x = southwest.x;
    tileRectangle.y = southwest.y;
    tileRectangle.z = northeast.x;
    tileRectangle.w = northeast.y;

    if (frameState.mode !== SceneMode.MORPHING) {
      rtc = rtcScratch;
      rtc.x = 0.0;
      rtc.y = (tileRectangle.z + tileRectangle.x) * 0.5;
      rtc.z = (tileRectangle.w + tileRectangle.y) * 0.5;
      tileRectangle.x -= rtc.y;
      tileRectangle.y -= rtc.z;
      tileRectangle.z -= rtc.y;
      tileRectangle.w -= rtc.z;
    }

    if (
      frameState.mode === SceneMode.SCENE2D &&
      encoding.quantization === TerrainQuantization.BITS12
    ) {
      const epsilon = (1.0 / (Math.pow(2.0, 12.0) - 1.0)) * 0.5;
      const widthEpsilon = (tileRectangle.z - tileRectangle.x) * epsilon;
      const heightEpsilon = (tileRectangle.w - tileRectangle.y) * epsilon;
      tileRectangle.x -= widthEpsilon;
      tileRectangle.y -= heightEpsilon;
      tileRectangle.z += widthEpsilon;
      tileRectangle.w += heightEpsilon;
    }

    if (projection instanceof WebMercatorProjection) {
      southLatitude = tile.rectangle.south;
      northLatitude = tile.rectangle.north;

      southMercatorY =
        WebMercatorProjection.geodeticLatitudeToMercatorAngle(southLatitude);

      oneOverMercatorHeight =
        1.0 /
        (WebMercatorProjection.geodeticLatitudeToMercatorAngle(northLatitude) -
          southMercatorY);

      useWebMercatorProjection = true;
    }
  }

  const surfaceShaderSetOptions = surfaceShaderSetOptionsScratch;
  surfaceShaderSetOptions.frameState = frameState;
  surfaceShaderSetOptions.surfaceTile = surfaceTile;
  surfaceShaderSetOptions.hasWaterMask = hasWaterMask;
  surfaceShaderSetOptions.showReflectiveOcean = showReflectiveOcean;
  surfaceShaderSetOptions.showOceanWaves = showOceanWaves;
  surfaceShaderSetOptions.applyHydroFlowAdvection = applyHydroFlowAdvection;
  surfaceShaderSetOptions.enableLighting = tileProvider.enableLighting;
  surfaceShaderSetOptions.dynamicAtmosphereLighting =
    tileProvider.dynamicAtmosphereLighting;
  surfaceShaderSetOptions.dynamicAtmosphereLightingFromSun =
    tileProvider.dynamicAtmosphereLightingFromSun;
  surfaceShaderSetOptions.showGroundAtmosphere = showGroundAtmosphere;
  surfaceShaderSetOptions.atmosphereLightIntensity =
    tileProvider.atmosphereLightIntensity;
  surfaceShaderSetOptions.atmosphereRayleighCoefficient =
    tileProvider.atmosphereRayleighCoefficient;
  surfaceShaderSetOptions.atmosphereMieCoefficient =
    tileProvider.atmosphereMieCoefficient;
  surfaceShaderSetOptions.atmosphereRayleighScaleHeight =
    tileProvider.atmosphereRayleighScaleHeight;
  surfaceShaderSetOptions.atmosphereMieScaleHeight =
    tileProvider.atmosphereMieScaleHeight;
  surfaceShaderSetOptions.atmosphereMieAnisotropy =
    tileProvider.atmosphereMieAnisotropy;
  surfaceShaderSetOptions.perFragmentGroundAtmosphere =
    perFragmentGroundAtmosphere;
  surfaceShaderSetOptions.groundAtmosphereCompanionEnabled =
    groundAtmosphereCompanionEnabled;
  surfaceShaderSetOptions.hasVertexNormals = hasVertexNormals;
  surfaceShaderSetOptions.useWebMercatorProjection = useWebMercatorProjection;
  surfaceShaderSetOptions.clippedByBoundaries = surfaceTile.clippedByBoundaries;
  surfaceShaderSetOptions.hasGeodeticSurfaceNormals = hasGeodeticSurfaceNormals;
  surfaceShaderSetOptions.enableEclipseGlobeShadow =
    frameState.eclipseGlobeShadow?.active === true;
  surfaceShaderSetOptions.hasExaggeration = hasExaggeration;
  surfaceShaderSetOptions.vectorAntialias =
    tileProvider.vectorProvider.antialias;

  const tileImageryCollection = surfaceTile.imagery;
  let imageryIndex = 0;
  const imageryLen = tileImageryCollection.length;

  const showSkirts =
    tileProvider.showSkirts && !cameraUnderground && !translucent;
  const backFaceCulling =
    tileProvider.backFaceCulling && !cameraUnderground && !translucent;
  const firstPassRenderState = backFaceCulling
    ? tileProvider._renderState
    : tileProvider._disableCullingRenderState;
  const otherPassesRenderState = backFaceCulling
    ? tileProvider._blendRenderState
    : tileProvider._disableCullingBlendRenderState;
  let renderState = firstPassRenderState;

  let initialColor = tileProvider._firstPassInitialColor;

  if (!defined(tileProvider._debug.boundingSphereTile)) {
    debugDestroyPrimitive();
  }

  const materialUniformMapChanged =
    tileProvider._materialUniformMap !== tileProvider.materialUniformMap;
  if (materialUniformMapChanged) {
    tileProvider._materialUniformMap = tileProvider.materialUniformMap;
    const drawCommandsLength = tileProvider._drawCommands.length;
    for (let i = 0; i < drawCommandsLength; ++i) {
      tileProvider._uniformMaps[i] = createTileUniformMap(
        frameState,
        tileProvider,
      );
    }
  }

  do {
    let numberOfDayTextures = 0;

    let command;
    let uniformMap;

    if (tileProvider._drawCommands.length <= tileProvider._usedDrawCommands) {
      command = new DrawCommand();
      command.owner = tile;
      command.cull = false;
      command.boundingVolume = new BoundingSphere();
      command.orientedBoundingBox = undefined;

      uniformMap = createTileUniformMap(frameState, tileProvider);

      tileProvider._drawCommands.push(command);
      tileProvider._uniformMaps.push(uniformMap);
    } else {
      command = tileProvider._drawCommands[tileProvider._usedDrawCommands];
      uniformMap = tileProvider._uniformMaps[tileProvider._usedDrawCommands];
    }

    command.owner = tile;

    ++tileProvider._usedDrawCommands;

    if (tile === tileProvider._debug.boundingSphereTile) {
      const obb = tileBoundingRegion.boundingVolume;
      const boundingSphere = tileBoundingRegion.boundingSphere;
      if (defined(obb)) {
        getDebugOrientedBoundingBox(obb, Color.RED).update(frameState);
      } else if (defined(boundingSphere)) {
        getDebugBoundingSphere(boundingSphere, Color.RED).update(frameState);
      }
    }

    const uniformMapProperties = uniformMap.properties;
    uniformMapProperties.eclipseGlobeShadow =
      frameState.eclipseGlobeShadow ?? defaultEclipseGlobeShadow;
    Cartesian4.clone(initialColor, uniformMapProperties.initialColor);
    uniformMapProperties.oceanNormalMap = oceanNormalMap;
    uniformMapProperties.lightingFadeDistance.x =
      tileProvider.lightingFadeOutDistance;
    uniformMapProperties.lightingFadeDistance.y =
      tileProvider.lightingFadeInDistance;
    uniformMapProperties.nightFadeDistance.x =
      tileProvider.nightFadeOutDistance;
    uniformMapProperties.nightFadeDistance.y = tileProvider.nightFadeInDistance;
    uniformMapProperties.atmosphereLightIntensity =
      tileProvider.atmosphereLightIntensity;
    uniformMapProperties.atmosphereRayleighCoefficient =
      tileProvider.atmosphereRayleighCoefficient;
    uniformMapProperties.atmosphereMieCoefficient =
      tileProvider.atmosphereMieCoefficient;
    uniformMapProperties.atmosphereRayleighScaleHeight =
      tileProvider.atmosphereRayleighScaleHeight;
    uniformMapProperties.atmosphereMieScaleHeight =
      tileProvider.atmosphereMieScaleHeight;
    uniformMapProperties.atmosphereMieAnisotropy =
      tileProvider.atmosphereMieAnisotropy;
    uniformMapProperties.zoomedOutOceanSpecularIntensity =
      tileProvider.zoomedOutOceanSpecularIntensity;
    // The wave clock, in scene seconds, mirrored from the same per-frame value
    // the WebGPU tile uniform buffer packs. `GlobeFS.glsl` scales it by the
    // nominal frame rate the two wave-speed constants were tuned against, so
    // one second of scene time advances the sea by what sixty frames did.
    uniformMapProperties.oceanWaveSeconds =
      tileProvider.oceanWaveSeconds ?? 0.0;
    const hydroFlow = tileProvider.hydroFlowClipmap;
    if (
      tileProvider.flowAdvectionEnabled &&
      defined(hydroFlow) &&
      hydroFlow.enabled &&
      !hydroFlow.isDestroyed()
    ) {
      const w = hydroFlow.webglAtlasWidth;
      const h = hydroFlow.webglAtlasHeight;
      const flowEntry = hydroFlowAtlasByContext.get(context);
      let flowTex = flowEntry?.texture;
      if (
        !defined(flowTex) ||
        flowTex.isDestroyed() ||
        flowTex.width !== w ||
        flowTex.height !== h
      ) {
        if (defined(flowTex) && !flowTex.isDestroyed()) {
          flowTex.destroy();
        }
        flowTex = new Texture({
          context: context,
          pixelFormat: PixelFormat.RGBA,
          pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
          source: {
            width: w,
            height: h,
            arrayBufferView: hydroFlow.getWebGLAtlasBytes(),
          },
          sampler: new Sampler({
            wrapS: TextureWrap.CLAMP_TO_EDGE,
            wrapT: TextureWrap.CLAMP_TO_EDGE,
            minificationFilter: TextureMinificationFilter.LINEAR,
            magnificationFilter: TextureMagnificationFilter.LINEAR,
          }),
          flipY: false,
        });
        hydroFlowAtlasByContext.set(context, {
          texture: flowTex,
          version: hydroFlow.version,
        });
      } else if (flowEntry.version !== hydroFlow.version) {
        flowTex.copyFrom({
          source: {
            width: w,
            height: h,
            arrayBufferView: hydroFlow.getWebGLAtlasBytes(),
          },
        });
        flowEntry.version = hydroFlow.version;
      }
      uniformMapProperties.hydroFlowClipmapTexture = flowTex;
      Cartesian4.fromElements(
        hydroFlow.ring1WestRad,
        hydroFlow.ring1SouthRad,
        hydroFlow.ring1InvSpanLon,
        hydroFlow.ring1InvSpanLat,
        uniformMapProperties.hydroFlowLocalRect,
      );
      Cartesian4.fromElements(
        1.0,
        hydroFlow.ring1Size / hydroFlow.webglAtlasHeight,
        hydroFlow.oceanFlowScale,
        hydroFlow.riverFlowScale,
        uniformMapProperties.hydroFlowControl,
      );
    } else {
      uniformMapProperties.hydroFlowClipmapTexture = undefined;
      Cartesian4.fromElements(
        0.0,
        0.0,
        0.0,
        0.0,
        uniformMapProperties.hydroFlowLocalRect,
      );
      Cartesian4.fromElements(
        0.0,
        0.0,
        1.0,
        1.0,
        uniformMapProperties.hydroFlowControl,
      );
    }

    const frontFaceAlphaByDistanceFinal = cameraUnderground
      ? backFaceAlphaByDistance
      : frontFaceAlphaByDistance;
    const backFaceAlphaByDistanceFinal = cameraUnderground
      ? frontFaceAlphaByDistance
      : backFaceAlphaByDistance;

    if (defined(frontFaceAlphaByDistanceFinal)) {
      Cartesian4.fromElements(
        frontFaceAlphaByDistanceFinal.near,
        frontFaceAlphaByDistanceFinal.nearValue,
        frontFaceAlphaByDistanceFinal.far,
        frontFaceAlphaByDistanceFinal.farValue,
        uniformMapProperties.frontFaceAlphaByDistance,
      );
      Cartesian4.fromElements(
        backFaceAlphaByDistanceFinal.near,
        backFaceAlphaByDistanceFinal.nearValue,
        backFaceAlphaByDistanceFinal.far,
        backFaceAlphaByDistanceFinal.farValue,
        uniformMapProperties.backFaceAlphaByDistance,
      );
    }

    Cartesian4.fromElements(
      undergroundColorAlphaByDistance.near,
      undergroundColorAlphaByDistance.nearValue,
      undergroundColorAlphaByDistance.far,
      undergroundColorAlphaByDistance.farValue,
      uniformMapProperties.undergroundColorAlphaByDistance,
    );
    Color.clone(undergroundColor, uniformMapProperties.undergroundColor);

    uniformMapProperties.lambertDiffuseMultiplier = lambertDiffuseMultiplier;
    uniformMapProperties.vertexShadowDarkness = vertexShadowDarkness;
    uniformMapProperties.terminatorGlowStrength = terminatorGlowStrength;

    const highlightFillTile =
      !defined(surfaceTile.vertexArray) &&
      defined(tileProvider.fillHighlightColor) &&
      tileProvider.fillHighlightColor.alpha > 0.0;
    if (highlightFillTile) {
      Color.clone(
        tileProvider.fillHighlightColor,
        uniformMapProperties.fillHighlightColor,
      );
    }

    uniformMapProperties.verticalExaggerationAndRelativeHeight.x = exaggeration;
    uniformMapProperties.verticalExaggerationAndRelativeHeight.y =
      exaggerationRelativeHeight;

    uniformMapProperties.center3D = mesh.center;
    Cartesian3.clone(rtc, uniformMapProperties.rtc);

    Cartesian4.clone(tileRectangle, uniformMapProperties.tileRectangle);
    uniformMapProperties.southAndNorthLatitude.x = southLatitude;
    uniformMapProperties.southAndNorthLatitude.y = northLatitude;
    uniformMapProperties.southMercatorYAndOneOverHeight.x = southMercatorY;
    uniformMapProperties.southMercatorYAndOneOverHeight.y =
      oneOverMercatorHeight;

    const localizedCartographicLimitRectangle =
      localizedCartographicLimitRectangleScratch;
    const cartographicLimitRectangle = clipRectangleAntimeridian(
      tile.rectangle,
      tileProvider.cartographicLimitRectangle,
    );

    const localizedTranslucencyRectangle =
      localizedTranslucencyRectangleScratch;
    const clippedTranslucencyRectangle = clipRectangleAntimeridian(
      tile.rectangle,
      translucencyRectangle,
    );

    Cartesian3.fromElements(
      hueShift,
      saturationShift,
      brightnessShift,
      uniformMapProperties.hsbShift,
    );

    const cartographicTileRectangle = tile.rectangle;
    const inverseTileWidth = 1.0 / cartographicTileRectangle.width;
    const inverseTileHeight = 1.0 / cartographicTileRectangle.height;
    localizedCartographicLimitRectangle.x =
      (cartographicLimitRectangle.west - cartographicTileRectangle.west) *
      inverseTileWidth;
    localizedCartographicLimitRectangle.y =
      (cartographicLimitRectangle.south - cartographicTileRectangle.south) *
      inverseTileHeight;
    localizedCartographicLimitRectangle.z =
      (cartographicLimitRectangle.east - cartographicTileRectangle.west) *
      inverseTileWidth;
    localizedCartographicLimitRectangle.w =
      (cartographicLimitRectangle.north - cartographicTileRectangle.south) *
      inverseTileHeight;

    Cartesian4.clone(
      localizedCartographicLimitRectangle,
      uniformMapProperties.localizedCartographicLimitRectangle,
    );

    localizedTranslucencyRectangle.x =
      (clippedTranslucencyRectangle.west - cartographicTileRectangle.west) *
      inverseTileWidth;
    localizedTranslucencyRectangle.y =
      (clippedTranslucencyRectangle.south - cartographicTileRectangle.south) *
      inverseTileHeight;
    localizedTranslucencyRectangle.z =
      (clippedTranslucencyRectangle.east - cartographicTileRectangle.west) *
      inverseTileWidth;
    localizedTranslucencyRectangle.w =
      (clippedTranslucencyRectangle.north - cartographicTileRectangle.south) *
      inverseTileHeight;

    Cartesian4.clone(
      localizedTranslucencyRectangle,
      uniformMapProperties.localizedTranslucencyRectangle,
    );

    const applyFog =
      enableFog &&
      CesiumMath.fog(tile._distance, frameState.fog.density) >
        CesiumMath.EPSILON3;
    colorCorrect = colorCorrect && (applyFog || showGroundAtmosphere);

    // The callback arguments are the same for every layer on this tile, so
    // the coordinates are built once rather than per property per layer.
    const tileCoordinates = { level: tile.level, x: tile.x, y: tile.y };

    let applyBrightness = false;
    let applyContrast = false;
    let applyHue = false;
    let applySaturation = false;
    let applyGamma = false;
    let applyAlpha = false;
    let applyDayNightAlpha = false;
    let applySplit = false;
    let applyCutout = false;
    let applyColorToAlpha = false;

    while (numberOfDayTextures < maxTextures && imageryIndex < imageryLen) {
      const tileImagery = tileImageryCollection[imageryIndex];
      const imagery = tileImagery.readyImagery;
      ++imageryIndex;

      if (!defined(imagery) || imagery.imageryLayer.alpha === 0.0) {
        continue;
      }

      const texture = tileImagery.useWebMercatorT
        ? imagery.textureWebMercator
        : imagery.texture;

      //>>includeStart('debug', pragmas.debug);
      if (!defined(texture)) {
        throw new DeveloperError("readyImagery is not actually ready!");
      }
      //>>includeEnd('debug');

      const imageryLayer = imagery.imageryLayer;

      if (!defined(tileImagery.textureTranslationAndScale)) {
        tileImagery.textureTranslationAndScale =
          imageryLayer._calculateTextureTranslationAndScale(tile, tileImagery);
      }

      // Below the deepest level the bundled night pyramid contains, a single
      // one of its texels covers the whole terrain tile and replaces the scene
      // under it with one flat colour. The magnification fade itself is a
      // per-fragment weight the shader resolves; this is the bound past which no
      // fragment of this tile can carry any, so the layer is not packed at all
      // and the tile renders exactly as it would with no night layer attached,
      // with the procedural fallback taking the night side back.
      if (nightImageryTileIsRetired(imageryLayer, tileImagery)) {
        continue;
      }

      uniformMapProperties.dayTextures[numberOfDayTextures] = texture;
      uniformMapProperties.dayTextureTranslationAndScale[numberOfDayTextures] =
        tileImagery.textureTranslationAndScale;
      uniformMapProperties.dayTextureTexCoordsRectangle[numberOfDayTextures] =
        tileImagery.textureCoordinateRectangle;
      uniformMapProperties.dayTextureUseWebMercatorT[numberOfDayTextures] =
        tileImagery.useWebMercatorT;

      uniformMapProperties.dayTextureAlpha[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.alpha,
          1.0,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyAlpha =
        applyAlpha ||
        uniformMapProperties.dayTextureAlpha[numberOfDayTextures] !== 1.0;

      uniformMapProperties.dayTextureNightAlpha[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.nightAlpha,
          1.0,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyDayNightAlpha =
        applyDayNightAlpha ||
        uniformMapProperties.dayTextureNightAlpha[numberOfDayTextures] !== 1.0;

      uniformMapProperties.dayTextureDayAlpha[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.dayAlpha,
          1.0,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyDayNightAlpha =
        applyDayNightAlpha ||
        uniformMapProperties.dayTextureDayAlpha[numberOfDayTextures] !== 1.0;

      // The tile size the layer's magnification fade is measured against. Zero
      // for every layer the globe did not attach itself, which is the sentinel
      // that leaves the shader's weight at exactly 1.0 for them.
      uniformMapProperties.dayTextureNightFadeTilePixels[numberOfDayTextures] =
        resolveNightImageryFadeTilePixels(imageryLayer);

      uniformMapProperties.dayTextureBrightness[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.brightness,
          ImageryLayer.DEFAULT_BRIGHTNESS,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyBrightness =
        applyBrightness ||
        uniformMapProperties.dayTextureBrightness[numberOfDayTextures] !==
          ImageryLayer.DEFAULT_BRIGHTNESS;

      uniformMapProperties.dayTextureContrast[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.contrast,
          ImageryLayer.DEFAULT_CONTRAST,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyContrast =
        applyContrast ||
        uniformMapProperties.dayTextureContrast[numberOfDayTextures] !==
          ImageryLayer.DEFAULT_CONTRAST;

      uniformMapProperties.dayTextureHue[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.hue,
          ImageryLayer.DEFAULT_HUE,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applyHue =
        applyHue ||
        uniformMapProperties.dayTextureHue[numberOfDayTextures] !==
          ImageryLayer.DEFAULT_HUE;

      uniformMapProperties.dayTextureSaturation[numberOfDayTextures] =
        resolveImageryLayerValue(
          imageryLayer.saturation,
          ImageryLayer.DEFAULT_SATURATION,
          frameState,
          imageryLayer,
          tileCoordinates,
        );
      applySaturation =
        applySaturation ||
        uniformMapProperties.dayTextureSaturation[numberOfDayTextures] !==
          ImageryLayer.DEFAULT_SATURATION;

      const gamma = resolveImageryLayerValue(
        imageryLayer.gamma,
        ImageryLayer.DEFAULT_GAMMA,
        frameState,
        imageryLayer,
        tileCoordinates,
      );
      uniformMapProperties.dayTextureOneOverGamma[numberOfDayTextures] =
        1.0 / gamma;
      applyGamma =
        applyGamma ||
        uniformMapProperties.dayTextureOneOverGamma[numberOfDayTextures] !==
          1.0 / ImageryLayer.DEFAULT_GAMMA;

      uniformMapProperties.dayTextureSplit[numberOfDayTextures] =
        imageryLayer.splitDirection;
      applySplit =
        applySplit ||
        uniformMapProperties.dayTextureSplit[numberOfDayTextures] !== 0.0;

      let dayTextureCutoutRectangle =
        uniformMapProperties.dayTextureCutoutRectangles[numberOfDayTextures];
      if (!defined(dayTextureCutoutRectangle)) {
        dayTextureCutoutRectangle =
          uniformMapProperties.dayTextureCutoutRectangles[numberOfDayTextures] =
            new Cartesian4();
      }

      Cartesian4.clone(Cartesian4.ZERO, dayTextureCutoutRectangle);
      if (defined(imageryLayer.cutoutRectangle)) {
        const cutoutRectangle = clipRectangleAntimeridian(
          cartographicTileRectangle,
          imageryLayer.cutoutRectangle,
        );
        const intersection = Rectangle.simpleIntersection(
          cutoutRectangle,
          cartographicTileRectangle,
          rectangleIntersectionScratch,
        );
        applyCutout = defined(intersection) || applyCutout;

        dayTextureCutoutRectangle.x =
          (cutoutRectangle.west - cartographicTileRectangle.west) *
          inverseTileWidth;
        dayTextureCutoutRectangle.y =
          (cutoutRectangle.south - cartographicTileRectangle.south) *
          inverseTileHeight;
        dayTextureCutoutRectangle.z =
          (cutoutRectangle.east - cartographicTileRectangle.west) *
          inverseTileWidth;
        dayTextureCutoutRectangle.w =
          (cutoutRectangle.north - cartographicTileRectangle.south) *
          inverseTileHeight;
      }

      let colorToAlpha =
        uniformMapProperties.colorsToAlpha[numberOfDayTextures];
      if (!defined(colorToAlpha)) {
        colorToAlpha = uniformMapProperties.colorsToAlpha[numberOfDayTextures] =
          new Cartesian4();
      }

      const hasColorToAlpha =
        defined(imageryLayer.colorToAlpha) &&
        imageryLayer.colorToAlphaThreshold > 0.0;
      applyColorToAlpha = applyColorToAlpha || hasColorToAlpha;

      if (hasColorToAlpha) {
        const color = imageryLayer.colorToAlpha;
        colorToAlpha.x = color.red;
        colorToAlpha.y = color.green;
        colorToAlpha.z = color.blue;
        colorToAlpha.w = imageryLayer.colorToAlphaThreshold;
      } else {
        colorToAlpha.w = -1.0;
      }

      // Per-tile credits for this imagery layer were already handed to
      // `creditDisplay` by `addPerTileCreditsForNextFrame`, above the
      // backend branch — see AR-002. Adding them again here would double
      // them on WebGL.

      ++numberOfDayTextures;
    }

    // trim texture array to the used length so we don't end up using old textures
    // which might get destroyed eventually
    uniformMapProperties.dayTextures.length = numberOfDayTextures;
    // Vectors draw over all imagery, so only the final blended pass applies them.
    const applyVectors =
      imageryIndex >= imageryLen && surfaceTile.vectorData?.show === true;
    uniformMapProperties.waterMask = waterMaskTexture;
    Cartesian4.clone(
      waterMaskTranslationAndScale,
      uniformMapProperties.waterMaskTranslationAndScale,
    );

    uniformMapProperties.minMaxHeight.x = encoding.minimumHeight;
    uniformMapProperties.minMaxHeight.y = encoding.maximumHeight;
    Matrix4.clone(encoding.matrix, uniformMapProperties.scaleAndBias);

    const clippingPlanes = tileProvider._clippingPlanes;
    const clippingPlanesEnabled =
      defined(clippingPlanes) && clippingPlanes.enabled && tile.isClipped;
    if (clippingPlanesEnabled) {
      uniformMapProperties.clippingPlanesEdgeColor = Color.clone(
        clippingPlanes.edgeColor,
        uniformMapProperties.clippingPlanesEdgeColor,
      );
      uniformMapProperties.clippingPlanesEdgeWidth = clippingPlanes.edgeWidth;
    }

    // update vector collections clamped to terrain
    const vectorData = surfaceTile.vectorData;
    if (defined(vectorData)) {
      uniformMapProperties.vectorSegmentTexture =
        vectorData.polylineSegmentTexture;
      uniformMapProperties.vectorWidthTexture = vectorData.widthTexture;
      uniformMapProperties.vectorColorTexture = vectorData.colorTexture;
      uniformMapProperties.vectorPickColorTexture = vectorData.pickColorTexture;
      uniformMapProperties.vectorSegmentPrimitiveIndicesTexture =
        vectorData.polylineSegmentPrimitiveIndicesTexture;
      uniformMapProperties.vectorGridCellIndicesTexture =
        vectorData.polylineGridCellIndicesTexture;
      uniformMapProperties.vectorPolygonEdgeTexture =
        vectorData.polygonEdgeTexture;
      uniformMapProperties.vectorPolygonEdgePrimitiveIndicesTexture =
        vectorData.polygonEdgePrimitiveIndicesTexture;
      uniformMapProperties.vectorPolygonGridCellIndicesTexture =
        vectorData.polygonGridCellIndicesTexture;
      Cartesian2.clone(
        vectorData.metersPerUv,
        uniformMapProperties.vectorMetersPerUv,
      );
    }

    const clippingPolygonData = surfaceTile.clippingPolygonData;
    if (defined(clippingPolygonData)) {
      uniformMapProperties.clippingEdgeTexture =
        clippingPolygonData.polygonEdgeTexture;
      uniformMapProperties.clippingEdgePrimitiveIndicesTexture =
        clippingPolygonData.polygonEdgePrimitiveIndicesTexture;
      uniformMapProperties.clippingGridCellIndicesTexture =
        clippingPolygonData.polygonGridCellIndicesTexture;
    }

    // update clipping polygons
    const clippingPolygons = tileProvider._clippingPolygons;
    const hasClippingPolygonGeometry =
      (clippingPolygonData?.polygonRings.length ?? 0) > 0;
    const clippingPolygonsEnabled =
      defined(clippingPolygons) &&
      clippingPolygons.enabled &&
      clippingPolygons.length > 0 &&
      tile.isClipped &&
      hasClippingPolygonGeometry;

    surfaceShaderSetOptions.numberOfDayTextures = numberOfDayTextures;
    surfaceShaderSetOptions.applyBrightness = applyBrightness;
    surfaceShaderSetOptions.applyContrast = applyContrast;
    surfaceShaderSetOptions.applyHue = applyHue;
    surfaceShaderSetOptions.applySaturation = applySaturation;
    surfaceShaderSetOptions.applyGamma = applyGamma;
    surfaceShaderSetOptions.applyAlpha = applyAlpha;
    surfaceShaderSetOptions.applyDayNightAlpha = applyDayNightAlpha;
    // The procedural night fallback is the complement of the layer path: it
    // supplies the share of the night side the layers leave uncovered, so the
    // night side is darkened once and a layer that half-covers it is topped up
    // rather than either doubled or ignored. The floor travels here; the share
    // the layers cover is resolved per FRAGMENT while they composite, because
    // the magnification fade producing it is a per-fragment weight and a value
    // folded from one tile's texel count steps across a terrain LOD seam. Full
    // coverage still resolves the shader's term to the multiplicative identity,
    // so a fragment a night layer covers is not darkened twice.
    uniformMapProperties.nightDarkness = nightDarkness;
    surfaceShaderSetOptions.applyNightDarkness = nightDarkness < 1.0;
    // City-light emission. The define is conjoined with the day/night alpha
    // condition because the emission gate compares a layer's night alpha
    // against its day alpha, and without that condition the generated call
    // sites pass the 1.0 literals - a pair that can never open the gate. So a
    // tile with no day/night layer compiles the shader upstream emits, which is
    // what keeps a globe with the night appearance switched off byte-identical.
    uniformMapProperties.nightIntensity = nightIntensity;
    surfaceShaderSetOptions.applyNightLights =
      nightLightsOn && applyDayNightAlpha;

    // The reduced celestial-water twin: the moonglade, on the water this
    // backend already reflects a Phong Sun in. The three controls are resolved
    // by the same law the WebGPU camera-UB tail uses, so an off state, a
    // clamped roughness or a floored intensity cannot mean two different
    // things on the two backends.
    //
    // The resolved direction is deliberately not packed: the shader reads
    // czm_moonDirectionEC, an ephemeris quantity UniformState recomputes every
    // frame and which therefore cannot go stale the way the frame-state vector
    // can. The direction is still handed to the resolver, because that is what
    // makes the illuminated fraction below zero out on a frame that draws no
    // Moon — the same guard the WebGPU tail relies on, reaching the shader
    // through the phase rather than through the bearing.
    //
    // The define is conjoined with showReflectiveOcean because the whole
    // function it lands in lives under SHOW_REFLECTIVE_OCEAN; without that
    // condition a tile with no water mask would compile a uniform and a
    // hundred lines of law that nothing calls, and stop being upstream's
    // shader while the feature is off.
    const celestialEnabled = tileProvider.oceanCelestialReflection === true;
    if (celestialEnabled) {
      celestialWaterControlsScratch.enabled = true;
      celestialWaterControlsScratch.roughness =
        tileProvider.oceanCelestialRoughness;
      celestialWaterControlsScratch.sunIntensity =
        tileProvider.oceanCelestialSunIntensity;
      celestialWaterControlsScratch.moonIntensity =
        tileProvider.oceanCelestialMoonIntensity;
    }
    const celestialTail = celestialEnabled
      ? resolveCelestialWaterTail(
          celestialWaterControlsScratch,
          frameState.moonDirectionWC,
          frameState.moonPhaseFraction,
        )
      : resolveCelestialWaterTail(undefined, undefined, undefined);
    Cartesian4.fromElements(
      celestialTail.roughness,
      celestialTail.moonIntensity,
      celestialTail.moonPhase,
      0.0,
      uniformMapProperties.oceanCelestialMoon,
    );
    surfaceShaderSetOptions.applyCelestialWater =
      celestialTail.enable > 0.0 && showReflectiveOcean;
    const resolvedWeathering = resolveGlobeSurfaceWeathering(
      tileProvider,
      frameState,
    );
    Cartesian4.fromElements(
      resolvedWeathering.snowCover,
      resolvedWeathering.wetness,
      resolvedWeathering.rainbowStrength,
      0.0,
      uniformMapProperties.surfaceWeathering,
    );
    surfaceShaderSetOptions.applySurfaceWeathering = resolvedWeathering.active;
    const resolvedTerrainPbr = resolveGlobeTerrainPbrSynthesis(
      tileProvider,
      frameState,
    );
    Cartesian4.fromElements(
      resolvedTerrainPbr.active ? resolvedTerrainPbr.cliffStrength : 0.0,
      resolvedTerrainPbr.snowlineMeters,
      resolvedTerrainPbr.wetShoreWidth,
      hasWaterMask ? 1.0 : 0.0,
      uniformMapProperties.terrainPbrParams,
    );
    if (resolvedTerrainPbr.active && tile.rectangle) {
      const oneOverTwoPi = 0.15915494309189535;
      const oneOverPi = 0.3183098861837907;
      const uOrigin = tile.rectangle.west * oneOverTwoPi + 0.5;
      const vOrigin = tile.rectangle.south * oneOverPi + 0.5;
      const spanU = Math.max(
        (tile.rectangle.east - tile.rectangle.west) * oneOverTwoPi,
        1.0e-7,
      );
      const spanV = Math.max(
        (tile.rectangle.north - tile.rectangle.south) * oneOverPi,
        1.0e-7,
      );
      const pU = uOrigin * TERRAIN_ENU_LON_CYCLES;
      const pV = vOrigin * TERRAIN_ENU_LAT_CYCLES;
      Cartesian4.fromElements(
        pU - Math.floor(pU),
        pV - Math.floor(pV),
        spanU * 200000.0,
        spanV * 100000.0,
        uniformMapProperties.terrainEnuPhase,
      );
    } else {
      Cartesian4.fromElements(
        0.0,
        0.0,
        1.0,
        1.0,
        uniformMapProperties.terrainEnuPhase,
      );
    }
    surfaceShaderSetOptions.applyTerrainPbrSynthesis =
      resolvedTerrainPbr.active;
    const enhancedOceanOn =
      tileProvider.enableEnhancedOcean === true && showReflectiveOcean;
    surfaceShaderSetOptions.applyEnhancedOcean = enhancedOceanOn;
    surfaceShaderSetOptions.applyOceanShoreDetail =
      tileProvider.enableOceanShoreDetail === true && showReflectiveOcean;
    if (enhancedOceanOn) {
      const deepColor = tileProvider.oceanDeepColor;
      Cartesian4.fromElements(
        deepColor?.x ?? deepColor?.red ?? 0.008,
        deepColor?.y ?? deepColor?.green ?? 0.045,
        deepColor?.z ?? deepColor?.blue ?? 0.12,
        tileProvider.oceanDarkening ?? 0.6,
        uniformMapProperties.enhancedOceanColor,
      );
      Cartesian4.fromElements(
        tileProvider.oceanFresnelPower ?? 5.0,
        tileProvider.oceanReflectivity ?? 0.04,
        tileProvider.oceanFoamThreshold ?? 0.35,
        0.0,
        uniformMapProperties.enhancedOceanParams,
      );
    }
    if (defined(tileProvider._globePickColor)) {
      Color.clone(
        tileProvider._globePickColor,
        uniformMapProperties.globePickColor,
      );
    } else {
      Color.clone(Color.TRANSPARENT, uniformMapProperties.globePickColor);
    }
    surfaceShaderSetOptions.applySplit = applySplit;
    surfaceShaderSetOptions.enableFog = applyFog;
    surfaceShaderSetOptions.enableClippingPlanes = clippingPlanesEnabled;
    surfaceShaderSetOptions.clippingPlanes = clippingPlanes;
    surfaceShaderSetOptions.enableClippingPolygons = clippingPolygonsEnabled;
    surfaceShaderSetOptions.clippingPolygons = clippingPolygons;
    surfaceShaderSetOptions.hasImageryLayerCutout = applyCutout;
    surfaceShaderSetOptions.colorCorrect = colorCorrect;
    surfaceShaderSetOptions.baseColorCorrect = baseColorCorrect;
    surfaceShaderSetOptions.fogCompanionEnabled =
      frameState.fog.configuredEnabled &&
      frameState.fog.renderable &&
      !cameraUnderground;
    surfaceShaderSetOptions.highlightFillTile = highlightFillTile;
    surfaceShaderSetOptions.colorToAlpha = applyColorToAlpha;
    surfaceShaderSetOptions.showUndergroundColor = showUndergroundColor;
    surfaceShaderSetOptions.translucent = translucent;
    surfaceShaderSetOptions.applyVectors = applyVectors;

    let count = surfaceTile.renderedMesh.indices.length;
    if (!showSkirts) {
      count = surfaceTile.renderedMesh.indexCountWithoutSkirts;
    }

    command.shaderProgram = tileProvider._surfaceShaderSet.getShaderProgram(
      surfaceShaderSetOptions,
    );
    // Draped vectors are picked through the surface on the final blended pass;
    // otherwise fall back to _globePickColor when present, or undefined to keep the globe unpickable.
    const hasGlobePick = defined(tileProvider._globePickColor);
    const globePickFallback = hasGlobePick ? "u_globePickColor" : "vec4(0.0)";
    command.pickId = applyVectors
      ? `vectorPickColorOver(${globePickFallback})`
      : hasGlobePick
        ? "u_globePickColor"
        : undefined;
    if (!defined(command.pickId) && defined(command.derivedCommands)) {
      command.derivedCommands.picking = undefined;
    }
    command.castShadows = castShadows;
    command.receiveShadows = receiveShadows;
    command.renderState = renderState;
    command.primitiveType = PrimitiveType.TRIANGLES;
    command.vertexArray =
      surfaceTile.vertexArray || surfaceTile.fill.vertexArray;
    command.count = count;
    command.uniformMap = uniformMap;
    command.pass = Pass.GLOBE;

    if (tileProvider._debug.wireframe) {
      createWireframeVertexArrayIfNecessary(context, tileProvider, tile);
      if (defined(surfaceTile.wireframeVertexArray)) {
        command.vertexArray = surfaceTile.wireframeVertexArray;
        command.primitiveType = PrimitiveType.LINES;
        command.count = count * 2;
      }
    }

    const boundingVolume = command.boundingVolume;
    const orientedBoundingBox = command.orientedBoundingBox;

    if (frameState.mode !== SceneMode.SCENE3D) {
      BoundingSphere.fromRectangleWithHeights2D(
        tile.rectangle,
        frameState.mapProjection,
        tileBoundingRegion.minimumHeight,
        tileBoundingRegion.maximumHeight,
        boundingVolume,
      );
      Cartesian3.fromElements(
        boundingVolume.center.z,
        boundingVolume.center.x,
        boundingVolume.center.y,
        boundingVolume.center,
      );

      if (frameState.mode === SceneMode.MORPHING) {
        BoundingSphere.union(
          tileBoundingRegion.boundingSphere,
          boundingVolume,
          boundingVolume,
        );
      }
    } else {
      command.boundingVolume = BoundingSphere.clone(
        tileBoundingRegion.boundingSphere,
        boundingVolume,
      );
      command.orientedBoundingBox = OrientedBoundingBox.clone(
        tileBoundingRegion.boundingVolume,
        orientedBoundingBox,
      );
    }

    const dirtyChanged =
      !command._globeDirtyInit ||
      command._globePrevShaderProgram !== command.shaderProgram ||
      command._globePrevRenderState !== command.renderState ||
      command._globePrevVertexArray !== command.vertexArray ||
      command._globePrevCount !== command.count ||
      command._globePrevPrimitiveType !== command.primitiveType ||
      command._globePrevUniformMap !== command.uniformMap ||
      command._globePrevPickId !== command.pickId ||
      command._globePrevCastShadows !== command.castShadows ||
      command._globePrevReceiveShadows !== command.receiveShadows ||
      command._globePrevPass !== command.pass ||
      command._globePrevOwner !== command.owner ||
      command._globePrevBoundingVolume !== command.boundingVolume ||
      command._globePrevOrientedBoundingBox !== command.orientedBoundingBox ||
      command._globeLastTranslucent !== translucent ||
      command._globeLastMode !== frameState.mode;

    if (dirtyChanged) {
      command.dirty = true;
      command._globeDirtyInit = true;
      command._globePrevShaderProgram = command.shaderProgram;
      command._globePrevRenderState = command.renderState;
      command._globePrevVertexArray = command.vertexArray;
      command._globePrevCount = command.count;
      command._globePrevPrimitiveType = command.primitiveType;
      command._globePrevUniformMap = command.uniformMap;
      command._globePrevPickId = command.pickId;
      command._globePrevCastShadows = command.castShadows;
      command._globePrevReceiveShadows = command.receiveShadows;
      command._globePrevPass = command.pass;
      command._globePrevOwner = command.owner;
      command._globePrevBoundingVolume = command.boundingVolume;
      command._globePrevOrientedBoundingBox = command.orientedBoundingBox;
      command._globeLastTranslucent = translucent;
      command._globeLastMode = frameState.mode;
    }

    if (translucent) {
      globeTranslucencyState.updateDerivedCommands(command, frameState);
    }

    pushCommand(command, frameState);

    renderState = otherPassesRenderState;
    initialColor = otherPassesInitialColor;
  } while (imageryIndex < imageryLen);
}

// Need a scratch Rectangle for cutout intersection inside addDrawCommandsForTile
const rectangleIntersectionScratch = new Rectangle();
const splitCartographicLimitRectangleScratch = new Rectangle();
const rectangleCenterScratch = new Cartographic();

function clipRectangleAntimeridian(tileRectangle, cartographicLimitRectangle) {
  if (cartographicLimitRectangle.west < cartographicLimitRectangle.east) {
    return cartographicLimitRectangle;
  }
  const splitRectangle = Rectangle.clone(
    cartographicLimitRectangle,
    splitCartographicLimitRectangleScratch,
  );
  const tileCenter = Rectangle.center(tileRectangle, rectangleCenterScratch);
  if (tileCenter.longitude > 0.0) {
    splitRectangle.east = CesiumMath.PI;
  } else {
    splitRectangle.west = -CesiumMath.PI;
  }
  return splitRectangle;
}

// Rebuild the WebGPU globe commands for a pick frame.
//
// `QuadtreePrimitive.render` only builds globe draw commands under
// `passes.render`; during a pick pass it calls `tileProvider.updateForPick`,
// which on WebGL re-pushes the cached `_drawCommands` array. The WebGPU globe
// never populates `_drawCommands` — it pushes inline command objects straight
// to `frameState.commandList` from `addWebGPUDrawCommandsForTile` — and its
// camera UB is baked into a per-frame ring buffer at build time, so a
// render-frame command cannot simply be re-pushed in the pick frame: its ring
// slice has already been recycled. Fresh commands are built instead, for the
// already-selected tiles, in the pick frame's ring page;
// `addWebGPUDrawCommandsForTile` attaches the pick command, which writes globe
// depth and the pick-ID colour into the pick framebuffer.
//
// Returns true when the WebGPU path handled the rebuild, so the caller skips
// the WebGL `_drawCommands` re-push, and false on WebGL.
function updateWebGPUForPick(tileProvider, frameState) {
  const context = frameState.context;
  const fr = context.getFeatureRenderer(FeatureRendererKey.GLOBE_SURFACE);
  if (!fr) {
    return false;
  }
  // Always rebuild the selected globe tiles for the pick mini-frame. When
  // `globe.pickable` is false the camera UBO's pick-color tail is zero, so the
  // draw changes only depth; when true it writes both depth and the Globe ID.
  // The depth-only case is required for terrain-classification picking and
  // matches WebGL's unconditional `_drawCommands` re-push below.
  const tilesToRenderByTextureCount = tileProvider._tilesToRenderByTextureCount;
  for (let i = 0; i < tilesToRenderByTextureCount.length; i++) {
    const tilesToRender = tilesToRenderByTextureCount[i];
    if (!defined(tilesToRender)) {
      continue;
    }
    for (let j = 0; j < tilesToRender.length; j++) {
      const tile = tilesToRender[j];
      // This loop reaches the WebGPU builder directly rather than through
      // addDrawCommandsForTile, so it has to repeat that function inverse-clip
      // cull itself. Without it a tile the render pass skipped would still be
      // pick-drawn, and a pick would report a globe hit where nothing is drawn.
      if (isTileClippedAwayByInversePolygons(tileProvider, tile.data)) {
        continue;
      }
      addWebGPUDrawCommandsForTile(tileProvider, tile, frameState, fr);
    }
  }
  return true;
}

export {
  addDrawCommandsForTile,
  configureWebGPUGlobeShadowCommand,
  publishWebGPUSceneCaptureSources,
  updateWebGPUForPick,
  updateTileBoundingRegion,
  createTileUniformMap,
  createWireframeVertexArrayIfNecessary,
  debugDestroyPrimitive,
  getDebugOrientedBoundingBox,
  getDebugBoundingSphere,
  pushCommand,
  createWebGLViewBoundGlobeCommand,
  pushWebGLViewBoundGlobeCommand,
  isUndergroundVisible,
  isGroundAtmosphereCompanionDistance,
  clipRectangleAntimeridian,
  warmUpGlobeRenderer,
  warmUpGlobePipelines,
  warmUpGlobePipelinesAhead,
};

// Namespace default export for build system barrel compatibility
const GlobeSurfaceTileProviderRendering = {
  addDrawCommandsForTile,
  updateTileBoundingRegion,
  createTileUniformMap,
  createWireframeVertexArrayIfNecessary,
  debugDestroyPrimitive,
  getDebugOrientedBoundingBox,
  getDebugBoundingSphere,
  pushCommand,
  createWebGLViewBoundGlobeCommand,
  pushWebGLViewBoundGlobeCommand,
  isUndergroundVisible,
  isGroundAtmosphereCompanionDistance,
  clipRectangleAntimeridian,
  warmUpGlobeRenderer,
  warmUpGlobePipelines,
  warmUpGlobePipelinesAhead,
};
export default GlobeSurfaceTileProviderRendering;
