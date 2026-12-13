import {
  defined,
  HeadingPitchRange,
  Math as CesiumMath,
  PerspectiveFrustum,
} from "@cesium/core";
import {
  GaussianSplatSorter,
  GaussianSplatTextureGenerator,
  RequestScheduler,
  ResourceCache,
  TaskProcessor,
} from "../../index.js";

import Cesium3DTilesTester from "../../../../Specs/Cesium3DTilesTester.js";
import createCanvas from "../../../../Specs/createCanvas.js";
import createScene from "../../../../Specs/createScene.js";
import pollToPromise from "../../../../Specs/pollToPromise.js";

// A task processor's web assembly module download is cancelled while it is in
// flight, the way a suite's beforeEach does with
// RequestScheduler.clearForSpecs; the module still initializes, and splats
// still load and render in the same page. The specs leave the splat holders'
// state to the holders.
describe(
  "Scene/GaussianSplatCancelledModuleDownload",
  function () {
    const tilesetUrl =
      "./Data/Cesium3DTiles/GaussianSplats/sh_unit_cube/tileset.json";

    const canvasSize = { width: 512, height: 512 };
    const samplePosition =
      ((canvasSize.width / 2) * canvasSize.height + canvasSize.width / 2) * 4;

    let scene;
    let processor;

    beforeAll(function () {
      scene = createScene({
        canvas: createCanvas(canvasSize.width, canvasSize.height),
      });
    });

    afterAll(function () {
      scene.destroyForSpecs();
    });

    beforeEach(function () {
      RequestScheduler.clearForSpecs();
      scene.morphTo3D(0.0);

      const camera = scene.camera;
      camera.frustum = new PerspectiveFrustum();
      camera.frustum.aspectRatio =
        scene.drawingBufferWidth / scene.drawingBufferHeight;
      camera.frustum.fov = CesiumMath.toRadians(60.0);
    });

    afterEach(function () {
      scene.primitives.removeAll();
      ResourceCache.clearForSpecs();
      if (defined(processor) && !processor.isDestroyed()) {
        processor.destroy();
      }
      processor = undefined;
    });

    it("initializes the splat module and renders splats after the module download was cancelled in flight", async function () {
      // The splat holders' processors, made on first use as the first splat of
      // a page makes them; when splats were drawn before, these are the
      // processors the page already holds, and nothing is downloaded for them.
      GaussianSplatTextureGenerator._getTextureTaskProcessor();
      GaussianSplatSorter._getSorterTaskProcessor();

      // A task processor of this spec's own, so that a download of the splat
      // module is in flight whatever the holders' state. The request is issued
      // synchronously and is not throttled.
      processor = new TaskProcessor("gaussianSplatSorter");
      const initialization = processor.initWebAssemblyModule({
        wasmBinaryFile: "ThirdParty/wasm_splats_bg.wasm",
      });

      RequestScheduler.clearForSpecs();

      await expectAsync(initialization).toBeResolvedTo(true);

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
      expect(tile.content).toBeDefined();

      const primitive = tileset.gaussianSplatPrimitive;
      expect(primitive).toBeDefined();

      await pollToPromise(
        function () {
          scene.renderForSpecs();
          return primitive.isStable;
        },
        { timeout: 15000 },
      );
      scene.renderForSpecs();
      expect(scene).toRenderAndCall(function (rgba) {
        expect(rgba[samplePosition + 0]).not.toBe(0);
        expect(rgba[samplePosition + 1]).not.toBe(0);
        expect(rgba[samplePosition + 2]).not.toBe(0);
      });
    });
  },
  "WebGL",
);
