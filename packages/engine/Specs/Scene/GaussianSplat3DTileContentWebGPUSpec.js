import { defined, HeadingPitchRange } from "@cesium/core";
import {
  GaussianSplat3DTileContent,
  RendererType,
  RequestScheduler,
  ResourceCache,
} from "../../index.js";

import Cesium3DTilesTester from "../../../../Specs/Cesium3DTilesTester.js";
import createCanvas from "../../../../Specs/createCanvas.js";
import createSceneAsync from "../../../../Specs/createSceneAsync.js";
import {
  describeRequiresWebGPU,
  recordWebGPUAdapterTier,
} from "../../../../Specs/webgpuPolicy.js";

// The WebGPU counterpart of the geometryByteLength spec in
// GaussianSplat3DTileContentSpec.js, which runs on WebGL. The suite name does
// not contain "GaussianSplat3DTileContent", so an --includeName filter for the
// WebGL suite does not select this one.
//
// A 16x16 canvas rather than the harness default of 1x1, as in
// SceneWebGPUSpec.js: the default forces msaaSamples = 1.
const CANVAS_SIZE = 16;

describeRequiresWebGPU(
  "Scene/Gaussian splat tile memory on WebGPU",
  function () {
    // One tile with content: the root.
    const tilesetUrl = "./Data/Cesium3DTiles/GaussianSplats/tower/tileset.json";

    let scene;

    beforeAll(async function () {
      scene = await createSceneAsync({
        canvas: createCanvas(CANVAS_SIZE, CANVAS_SIZE),
      });
      recordWebGPUAdapterTier(scene.context.adapter?.info);
    });

    afterAll(function () {
      if (defined(scene) && !scene.isDestroyed()) {
        scene.destroyForSpecs();
      }
    });

    beforeEach(function () {
      RequestScheduler.clearForSpecs();
    });

    afterEach(function () {
      scene.primitives.removeAll();
      ResourceCache.clearForSpecs();
    });

    it("the loaded root tile reports the bytes of the distinct arrays it holds, and the tileset statistics carry them", async function () {
      expect(scene.context.rendererType).toBe(RendererType.WEBGPU);

      const tileset = await Cesium3DTilesTester.loadTileset(scene, tilesetUrl, {
        cullRequestsWhileMoving: false,
        maximumScreenSpaceError: 1,
      });
      scene.camera.lookAt(
        tileset.boundingSphere.center,
        new HeadingPitchRange(0.0, -1.57, tileset.boundingSphere.radius),
      );
      const tile = await Cesium3DTilesTester.waitForTileContentReady(
        scene,
        tileset.root,
      );
      const content = tile.content;
      expect(content instanceof GaussianSplat3DTileContent).toBe(true);

      // Every distinct array the content holds for its splats, each once.
      const heldArrays = new Set(
        [
          ...content.gltfPrimitive.attributes.map(
            (attribute) => attribute.typedArray,
          ),
          content.positions,
          content.rotations,
          content.scales,
          content.packedSphericalHarmonicsData,
        ].filter((array) => array !== undefined),
      );
      let heldBytes = 0;
      for (const array of heldArrays) {
        heldBytes += array.byteLength;
      }

      // The bytes one splat costs at each spherical-harmonics degree: the
      // position, rotation, scale and color attributes (44), the transformed
      // copies of position, rotation and scale (40), one f32 vec3 attribute per
      // coefficient triple (0, 36, 96, 180) and the packed coefficients
      // (0, 24, 64, 120).
      const bytesPerSplatByDegree = [84, 144, 244, 384];

      expect(content.geometryByteLength).toBeGreaterThan(0);
      expect(content.geometryByteLength).toBe(heldBytes);
      expect(content.geometryByteLength).toBe(
        content.pointsLength *
          bytesPerSplatByDegree[content.sphericalHarmonicsDegree],
      );

      // The root is the only tile with content, so while it is loaded the
      // tileset's geometry statistic is exactly its count, and the total the
      // tile cache compares with cacheBytes includes it.
      expect(tile.contentReady).toBe(true);
      expect(tileset.statistics.geometryByteLength).toBe(
        content.geometryByteLength,
      );
      expect(tileset.totalMemoryUsageInBytes).toBeGreaterThanOrEqual(
        content.geometryByteLength,
      );
    });
  },
);
