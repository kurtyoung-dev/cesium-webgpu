/**
 * Shared scene queries and frame preparation.
 *
 * @private
 */
import {
  BoundingSphere,
  Cartographic,
  defined,
  JulianDate,
  Occluder,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import SceneMode from "./SceneMode.js";
import PrimitiveCollection from "./PrimitiveCollection.js";

const scratchOccluderBoundingSphere = new BoundingSphere();
let scratchOccluder;

function getOccluder(scene) {
  if (
    scene._mode !== SceneMode.SCENE3D ||
    !scene.globe?.show ||
    scene._cameraUnderground ||
    scene._globeTranslucencyState.translucent
  ) {
    return undefined;
  }

  scratchOccluderBoundingSphere.radius =
    scene.ellipsoid.minimumRadius + scene.frameState.minimumTerrainHeight;
  scratchOccluder = Occluder.fromBoundingSphere(
    scratchOccluderBoundingSphere,
    scene.camera.positionWC,
    scratchOccluder,
  );

  return scratchOccluder;
}

function updateFrameNumber(scene, frameNumber, time) {
  const frameState = scene._frameState;
  frameState.frameNumber = frameNumber;
  frameState.time = JulianDate.clone(time, frameState.time);
}

/**
 * Snapshot the active provider and central-body transform for all views of
 * this frame before a lighting consumer can read the ephemeris.
 *
 * @param {Scene} scene Scene that owns the provider.
 * @param {FrameState} frameState Frame shared by the views.
 * @private
 */
function selectFrameEphemeris(scene, frameState) {
  if (
    (scene._activeCelestialEphemerisProvider !==
      scene._celestialEphemerisProvider ||
      scene._activeCelestialEphemerisProviderIsImplicit !==
        scene._celestialEphemerisProviderIsImplicit) &&
    scene._celestialEphemerisProviderSetFrameNumber !== frameState.frameNumber
  ) {
    scene._activeCelestialEphemerisProvider = scene._celestialEphemerisProvider;
    scene._activeCelestialEphemerisProviderIsImplicit =
      scene._celestialEphemerisProviderIsImplicit;
  }

  // The central-body transform is a documented override point. The
  // Scene-owned Simon provider is Earth-fixed, so an override must retain
  // the built-in Earth-fixed derivation instead of publishing those Earth
  // coordinates as central-body coordinates. Snapshot the decision once
  // per logical frame so a mid-frame override/restoration cannot split main,
  // pick, and offscreen Views across two lineages. User-supplied providers
  // remain authoritative ECEF inputs regardless of this override hook.
  if (
    scene._celestialEphemerisTransformFrameNumber !== frameState.frameNumber
  ) {
    scene._celestialEphemerisTransformFrameNumber = frameState.frameNumber;
    const centralBodyTransform = Transforms.computeIcrfToCentralBodyFixedMatrix;
    scene._activeCelestialEphemerisLegacyTransformActive =
      scene._activeCelestialEphemerisProviderIsImplicit &&
      scene._activeCelestialEphemerisProvider ===
        scene._implicitCelestialEphemerisProvider &&
      centralBodyTransform !==
        Transforms._computeIcrfToCentralBodyFixedMatrixDefault;
    scene._activeCelestialEphemerisLegacyTransform =
      scene._activeCelestialEphemerisLegacyTransformActive
        ? centralBodyTransform
        : undefined;
  }
}

function getGlobeHeight(scene) {
  if (scene.mode === SceneMode.MORPHING) {
    return;
  }
  const cartographic = scene.camera.positionCartographic;
  return scene.getHeight(cartographic);
}

function getMaxPrimitiveHeight(primitive, cartographic, scene) {
  let maxHeight = Number.NEGATIVE_INFINITY;

  if (primitive instanceof PrimitiveCollection) {
    const length = primitive.length;
    for (let i = 0; i < length; ++i) {
      const subPrimitive = primitive.get(i);
      const subHeight = getMaxPrimitiveHeight(
        subPrimitive,
        cartographic,
        scene,
      );
      if (defined(subHeight) && subHeight > maxHeight) {
        maxHeight = subHeight;
      }
    }
  } else if (
    primitive.isCesium3DTileset &&
    primitive.show &&
    primitive.enableCollision
  ) {
    const result = primitive.getHeight(cartographic, scene);
    if (defined(result) && result > maxHeight) {
      return result;
    }
  }

  return maxHeight;
}

const updateHeightScratchCartographic = new Cartographic();

function isCameraUnderground(scene) {
  const camera = scene.camera;
  const mode = scene._mode;
  const cameraController = scene._screenSpaceCameraController;
  const cartographic = camera.positionCartographic;

  if (!defined(cartographic)) {
    return false;
  }

  if (!cameraController.onMap() && cartographic.height < 0.0) {
    return true;
  }

  if (mode === SceneMode.SCENE2D || mode === SceneMode.MORPHING) {
    return false;
  }

  const globeHeight = scene._globeHeight;
  return defined(globeHeight) && cartographic.height < globeHeight;
}

function callAfterRenderFunctions(scene) {
  const functions = scene._frameState.afterRender;
  const functionsCpy = functions.slice();
  functions.length = 0;

  for (let i = 0; i < functionsCpy.length; ++i) {
    const shouldRequestRender = functionsCpy[i]();
    if (shouldRequestRender) {
      scene.requestRender();
    }
  }
}

export {
  callAfterRenderFunctions,
  selectFrameEphemeris,
  getGlobeHeight,
  getMaxPrimitiveHeight,
  getOccluder,
  isCameraUnderground,
  updateFrameNumber,
  updateHeightScratchCartographic,
};

// Namespace default export for build system barrel compatibility
const SceneUtilities = {
  callAfterRenderFunctions,
  getGlobeHeight,
  getMaxPrimitiveHeight,
  getOccluder,
  isCameraUnderground,
  updateFrameNumber,
  updateHeightScratchCartographic,
};
export default SceneUtilities;
