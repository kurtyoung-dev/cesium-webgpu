// WebGPUCloudRegionalCouplingSpec.mjs — Wave 10 Round-2 input sanitization, @binding(12) clamp-to-edge sampler, 3D orthographic cloud ray, and non-destructive live weather coupling contracts + runtime esbuild mutants.
// @purpose Pins Wave 10 regional weather input sanitization (finite float16 condensate & UBO), @binding(12) clamp-to-edge regional array sampling across main and shadow passes, WebGPU [0, 1] 3D orthographic cloud ray/footprint math, and non-destructive buildWeatherConfig + terrain surface weathering coupling with runtime esbuild inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createFakeGpuDevice,
  importMutatedModule,
  readLf,
} from "./WebGPUCloudRegionalTestSupport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Wave 10 Round-2 & Round-3 Regional Hardening & Live Coupling Contracts", () => {
  let sharedWgslHarness = null;
  it("sanitizes incomplete formation/condensate inputs so NaN voxels, NaN UBO floats, and zero-tendency wipeouts cannot occur", async () => {
    const {
      CLOUD_CONDENSATE_UNIFORM_FLOATS,
      RegionalWeatherResidency,
      packCloudCondensateFrameUniform,
      packRegionalCondensateFloat16,
      packRegionalWeatherArrayLayers,
    } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const { CloudRegionalResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudRegionalResources.ts");

    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    const res = new RegionalWeatherResidency(4);
    res.ingestEpoch({
      timeMs: 1000,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 1000,
        coverage: new Float32Array(16).fill(0.8),
      },
      // Malformed formation missing low/mid/highTendency & support: must pack support=0 (neutral), never [0,0,0,255].
      formation: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 1000,
      },
      // Malformed condensate missing minHeightMeters & maxHeightMeters: must never emit 0x7e00 (NaN) or NaN UBO floats.
      condensate: {
        bounds,
        width: 4,
        height: 4,
        depth: 4,
        timeMs: 1000,
        liquidKgKg: new Float32Array(64).fill(0.001),
        iceKgKg: new Float32Array(64).fill(0.0004),
      },
    });
    const bracket = res.resolveBracket(1000, true);
    const layers = packRegionalWeatherArrayLayers(
      bracket.epoch0,
      bracket.epoch1,
    );
    const planeBytes = 4 * 4 * 4;
    // Layer 2 alpha (support) must be 0 so formation factor defaults to neutral 1.0 instead of 0.0 wipeout.
    assert.equal(layers.bytes[2 * planeBytes + 3], 0);

    const voxels = packRegionalCondensateFloat16(bracket.epoch0.condensate);
    assert.equal(
      voxels.some((w) => (w & 0x7fff) > 0x7c00),
      false,
      "0 NaN float16 words in packed condensate volume",
    );

    const ubo = new Float32Array(CLOUD_CONDENSATE_UNIFORM_FLOATS);
    packCloudCondensateFrameUniform(ubo, bracket, 4, 4, 0.3);
    assert.equal(
      ubo.every((v) => Number.isFinite(v)),
      true,
      "all 180 CloudCondensateFrame floats finite",
    );

    const fake = createFakeGpuDevice();
    const mgr = new CloudRegionalResources(fake.device, {});
    mgr.prepare(fake.device, bracket, {
      requestCoverage: true,
      requestCondensate: true,
      requestFormation: true,
      cloudTopRelief: 0.3,
    });
    assert.equal(mgr.lastUniformFinite, true);
  });

  it("samples @binding(29) regionalWeatherArrayTex exclusively with clamp-to-edge cloudLutSampler (@binding(12)) across main and shadow passes", async () => {
    const wgsl = readLf(
      "Shaders/WebGPU/Environment/CloudWeatherTransition.wgsl",
    );
    const regTaps = [
      ...wgsl.matchAll(
        /textureSampleLevel\(\s*regionalWeatherArrayTex\s*,\s*(\w+)/g,
      ),
    ].map((m) => m[1]);
    assert.equal(regTaps.length, 6);
    assert.deepEqual(
      regTaps,
      new Array(6).fill("cloudLutSampler"),
      "all 6 regionalWeatherArrayTex taps must use clamp-to-edge cloudLutSampler",
    );

    const { ensureShadowResources } = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
      /$^/,
      (s) => s,
    );
    const fake = createFakeGpuDevice();
    const cache = {
      // CloudCache.device: the shadow pipeline request installs a resolved
      // pipeline only into a cache built on the device that compiled it.
      device: fake.device,
      openPreparationLease: null,
      shadowTexture: null,
      shadowView: null,
      shadowSize: 0,
      shadowUniformBuffer: null,
      shadowPipeline: null,
      shadowBindGroupLayout: null,
      maskShaderModule: { label: "mask" },
    };
    assert.equal(ensureShadowResources(fake.device, cache), true);
    assert.equal(
      cache.shadowBindGroupLayout.entries.some((e) => e.binding === 12),
      true,
      "CloudShadow BGL includes @binding(12) clamp-to-edge LUT sampler",
    );
  });

  it("executes primary view-ray CLOUD_REGIONAL_CONDENSATE over clear sky with exact off-center RTE camera subtraction and executes 3D OrthographicFrustum marchDeck without lateral column collapse", async () => {
    const { pathToFileURL } = await import("node:url");
    const {
      Cartesian3,
      ClipSpaceConvention,
      Ellipsoid,
      EncodedCartesian3,
      Matrix4,
      OrthographicFrustum,
      PerspectiveFrustum,
    } = await import("@cesium/core");
    const UniformState = (
      await import("../../../Source/Renderer/UniformState.js")
    ).default;
    const SceneMode = (await import("../../../Source/Scene/SceneMode.js"))
      .default;
    const { ShaderDefineExt, ShaderDefineHi } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderDefines.ts");
    const { preprocess } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderPreprocessor.ts");
    const { cloudMarchDefinesExt } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudMarchRecipe.ts");
    const { ensureCloudCache } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudBindGroupFactory.ts");
    const { packAndUploadCloudFrameUniforms } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts");
    const { prepareCloudRegionalFrame } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudRegionalResources.ts");
    const {
      RegionalWeatherResidency,
      CLOUD_CONDENSATE_UNIFORM_FLOATS,
      packCloudCondensateFrameUniform,
    } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const numericMod = await import(
      pathToFileURL(
        path.resolve(
          __dirname,
          "../../../../../Tools/visual-regression/cloud-realized-preview/numeric-support.mjs",
        ),
      ).href
    );
    const shaderSrcMod = await import(
      pathToFileURL(
        path.resolve(
          __dirname,
          "../../../../../Tools/visual-regression/lib/engine-shader-source.mjs",
        ),
      ).href
    );

    const numPrep = await numericMod.prepareNumeric();
    const composed = shaderSrcMod.composeRendererTemplate(
      "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
      "PROCEDURAL_CLOUDS_SOURCE",
      (rel) => readLf(rel),
    );
    const baseHi =
      ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
      ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY |
      ShaderDefineHi.CLOUD_LIGHTING_PREVIEW;

    // 1. Real UniformState + OrthographicFrustum (default far=5e8) & PerspectiveFrustum negative controls across WEBGL, WEBGPU, WEBGPU_REVERSE_Z
    const camZ = 6356752.314245179 + 8000.0;
    const viewMat = Matrix4.fromTranslation(
      new Cartesian3(0, 0, -camZ),
      new Matrix4(),
    );
    const invView = Matrix4.fromTranslation(
      new Cartesian3(0, 0, camZ),
      new Matrix4(),
    );
    const encPolarCam = EncodedCartesian3.fromCartesian(
      new Cartesian3(0, 0, camZ),
    );
    const orthoWgsl = preprocess(
      composed,
      0,
      baseHi,
      ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE |
        ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
    );
    const makeCamera = (frustum) => ({
      positionWC: new Cartesian3(0, 0, camZ),
      directionWC: new Cartesian3(0, 0, -1),
      upWC: new Cartesian3(0, 1, 0),
      rightWC: new Cartesian3(1, 0, 0),
      positionCartographic: {
        longitude: 0,
        latitude: Math.PI / 2,
        height: 8000,
      },
      viewMatrix: viewMat,
      inverseViewMatrix: invView,
      frustum,
    });
    const packViaRealUniformState = (us, camera) => {
      const fake = createFakeGpuDevice();
      const ctx = {
        id: "ortho-spec",
        device: fake.device,
        drawingBufferWidth: 1024,
        _canvas: { width: 1024, height: 768 },
        _canvasFormat: "bgra8unorm",
        uniformState: us,
      };
      const fsObj = {
        frameNumber: 1,
        mode: SceneMode.SCENE3D,
        camera,
        context: ctx,
      };
      const cache = ensureCloudCache(ctx);
      cache.noiseBaked = true;
      cache.noise = { shapeView: {}, detailView: {}, sampler: {} };
      cache.uniformBuffer = fake.device.createBuffer({
        label: "u",
        size: 1024,
      });
      cache.weatherTexture = fake.device.createTexture({
        label: "w",
        size: [1, 1],
        format: "rgba8unorm",
      });
      cache.weatherView = cache.weatherTexture.createView();
      packAndUploadCloudFrameUniforms(
        ctx,
        fake.device,
        fsObj,
        null,
        cache,
        { cloudLayerBottom: 1500, cloudLayerTop: 4000, cloudCoverage: 0.85 },
        false,
        undefined,
        () => {},
        (packed) => {
          prepareCloudRegionalFrame(
            ctx,
            fake.device,
            cache,
            { cloudLayerBottom: 1500, cloudLayerTop: 4000 },
            packed.weatherProvider,
          );
          return { ready: true };
        },
      );
      return cache;
    };
    const runOrthoPixel = (
      wgslSrc,
      uCoord,
      sceneDepthVal,
      projMat,
      nearP = 1.0,
      farP = 500000000.0,
      cloudOverrides = {},
    ) => {
      const w = numericMod.numericWitness(numPrep, wgslSrc, { coverage: 0.85 });
      const { cloud, vec, vec2, vec4 } = w;
      w.g.regionalWeatherArrayTex = { kind: "regionalArray" };
      w.g.cloudLutSampler = { kind: "lut" };
      w.g.cloudCondensateFrame = {
        coverageBounds: vec4(0, 0, 1, 1),
        coverageParams: vec4(0, 0, 0, 0),
        formationBounds: vec4(0, 0, 1, 1),
        formationParams: vec4(0, 0, 0, 0),
        condensateBounds: vec4(0, 0, 1, 1),
        condensateDims: vec4(1, 1, 1, 0),
        condensateFlags: vec4(0, 0, 0, 0),
        columnCenterHigh: vec4(0, 0, 0, 1),
        columnCenterLow: vec4(0, 0, 0, 0),
        lonEdgePlanes: [],
        latEdgePlanes: [],
      };
      Object.assign(cloud, {
        encodedCameraHigh: vec(
          encPolarCam.high.x,
          encPolarCam.high.y,
          encPolarCam.high.z,
        ),
        encodedCameraLow: vec(
          encPolarCam.low.x,
          encPolarCam.low.y,
          encPolarCam.low.z,
        ),
        cameraPosition: vec(0, 0, camZ),
        cameraGeodeticHeight: 8000,
        cloudLayerBottom: 1500,
        cloudLayerTop: 4000,
        maxSteps: 32,
        marchStepGrowth: 1.01,
        maxRayDistance: 0,
        sunDirection: vec(0.3, 0.2, 0.93),
        sunIntensity: 1,
        cloudBaseColor: vec(0.4, 0.45, 0.5),
        cloudTopColor: vec(0.9, 0.95, 1),
        skyAmbientColor: vec(0.3, 0.4, 0.5),
        groundAmbientColor: vec(0.15, 0.1, 0.05),
        ambientIntensity: 1,
        ambientFloor: 0.01,
        exposure: 1,
        powderStrength: 0.5,
        silverLiningIntensity: 0.1,
        absorptionCoeff: 0.02,
        resolution: vec2(1024, 768),
        nearPlane: nearP,
        farPlane: farP,
        aerialStrength: 0,
        inverseProjection: { __mat4: Array.from(projMat) },
        inverseView: { __mat4: Array.from(invView) },
      });
      Object.assign(cloud, cloudOverrides);
      const isOrtho = w.f.cloudIsOrthographicProjection();
      const rayDir = w.f.getWorldRay(vec2(uCoord, 0.5));
      const res = w.f.marchDeck(
        cloud.cameraPosition,
        rayDir,
        Math.fround(sceneDepthVal),
        1500,
        4000,
        2,
        vec(-encPolarCam.high.x, -encPolarCam.high.y, -encPolarCam.high.z),
        vec(-encPolarCam.low.x, -encPolarCam.low.y, -encPolarCam.low.z),
        Math.fround(0.5),
      );
      return {
        isOrtho,
        res,
        shapeReads: w.trace.filter((r) => r.texture === "shape"),
      };
    };

    const conventions = [
      ClipSpaceConvention.WEBGL,
      ClipSpaceConvention.WEBGPU,
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    ];
    let revZPackedOrtho = null;
    for (const conv of conventions) {
      const us = new UniformState();
      us._mode = SceneMode.SCENE3D;
      us._ellipsoid = Ellipsoid.WGS84;
      us.setClipSpaceConvention(conv);
      const orthoCam = makeCamera(
        new OrthographicFrustum({
          width: 4000,
          aspectRatio: 4 / 3,
          near: 1.0,
          far: 500000000.0,
        }),
      );
      us.updateCamera(orthoCam);
      assert.equal(us.orthographicIn3D, true);
      assert.equal(
        Matrix4.toArray(us.inverseProjection).every((v) => v === 0),
        true,
        "real UniformState publishes Matrix4.ZERO inverseProjection in 3D ortho",
      );
      const cache = packViaRealUniformState(us, orthoCam);
      assert.equal(cache.orthographicFrustumActive, true);
      assert.equal(
        cloudMarchDefinesExt(cache.uniformData, {}, false, 0) &
          ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE,
        ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE,
      );
      const fp = cache.regionalResources.lastShellFootprint;
      assert.equal(fp.orthographic, true);
      assert.equal(fp.hitCount, 49);
      assert.ok(fp.metersPerPixel > 3.5 && fp.metersPerPixel < 4.5);
      const packedProj = cache.uniformData.slice(0, 16);
      if (conv === ClipSpaceConvention.WEBGPU_REVERSE_Z) {
        revZPackedOrtho = packedProj;
      }
      const leftPx = runOrthoPixel(orthoWgsl, 0.15, 0.0, packedProj);
      const rightPx = runOrthoPixel(orthoWgsl, 0.85, 0.0, packedProj);
      assert.equal(leftPx.isOrtho, true);
      assert.ok(leftPx.res.alpha > 0.05 && rightPx.res.alpha > 0.05);
      const coordDelta = Math.hypot(
        leftPx.shapeReads[0].coordinates[0] -
          rightPx.shapeReads[0].coordinates[0],
        leftPx.shapeReads[0].coordinates[1] -
          rightPx.shapeReads[0].coordinates[1],
        leftPx.shapeReads[0].coordinates[2] -
          rightPx.shapeReads[0].coordinates[2],
      );
      assert.ok(coordDelta > 0.1 && leftPx.shapeReads[0].mip === 0);

      // Negative controls: real PerspectiveFrustum (near=0.1 & near=1.0, finite & infinite) must NEVER be classified orthographic!
      for (const near of [0.1, 1.0]) {
        const pCam = makeCamera(
          new PerspectiveFrustum({
            fov: Math.PI / 3,
            aspectRatio: 4 / 3,
            near,
            far: 1.0e8,
          }),
        );
        us.updateCamera(pCam);
        const pCache = packViaRealUniformState(us, pCam);
        assert.equal(pCache.orthographicFrustumActive, false);
        assert.equal(
          cloudMarchDefinesExt(pCache.uniformData, {}, false, 0) &
            ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE,
          0,
        );
        assert.equal(
          runOrthoPixel(orthoWgsl, 0.5, 0.0, pCache.uniformData.slice(0, 16))
            .isOrtho,
          false,
        );
        const infInv = new Float32Array(
          Matrix4.inverse(us.infiniteProjection, new Matrix4()),
        );
        const infUbo = new Float32Array(196);
        infUbo.set(infInv, 0);
        infUbo[74] = 1 | 4096 | 8192;
        assert.equal(
          cloudMarchDefinesExt(infUbo, {}, false, 0) &
            ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE,
          0,
        );
        assert.equal(runOrthoPixel(orthoWgsl, 0.5, 0.0, infInv).isOrtho, false);
      }
    }
    const occludedDepth = Math.fround((500000000.0 - 2500.0) / 499999999.0);
    assert.equal(
      runOrthoPixel(orthoWgsl, 0.5, occludedDepth, revZPackedOrtho).res.alpha,
      0,
      "linear orthographic Reverse-Z depth at far=5e8 in front of cloud deck occludes marchDeck completely",
    );

    // 2. Primary view-ray CLOUD_REGIONAL_CONDENSATE (ext[17]) over clear sky (coverage=0.0) with displaced camera!
    const deg = Math.PI / 180;
    const centerLon = -97.5 * deg;
    const centerLat = 35.2 * deg;
    const camLon = -97.85 * deg; // displaced ~32 km west of columnCenter!
    const camPos = Cartesian3.fromRadians(camLon, centerLat, 2400.0);
    const colTarget = Cartesian3.fromRadians(centerLon, centerLat, 2400.0);
    const viewDirToCenter = Cartesian3.normalize(
      Cartesian3.subtract(colTarget, camPos, new Cartesian3()),
      new Cartesian3(),
    );
    const encCam = EncodedCartesian3.fromCartesian(camPos);

    const residency = new RegionalWeatherResidency(4);
    const bounds = {
      west: (-97.9 * Math.PI) / 180,
      south: (34.8 * Math.PI) / 180,
      east: (-97.1 * Math.PI) / 180,
      north: (35.6 * Math.PI) / 180,
    };
    residency.ingestEpoch({
      timeMs: 1000,
      condensate: {
        bounds,
        width: 4,
        height: 4,
        depth: 4,
        minHeightMeters: 1500,
        maxHeightMeters: 4000,
        policyMode: 1,
        timeMs: 1000,
        liquidKgKg: new Float32Array(64).fill(0.25),
        iceKgKg: new Float32Array(64).fill(0.05),
      },
    });
    const ubo = new Float32Array(CLOUD_CONDENSATE_UNIFORM_FLOATS);
    packCloudCondensateFrameUniform(
      ubo,
      residency.resolveBracket(1000, true),
      4,
      4,
    );

    const condWgsl = preprocess(
      composed,
      0,
      baseHi,
      ShaderDefineExt.CLOUD_REGIONAL_CONDENSATE,
    );
    const runCondensateMarch = (wgslSrc) => {
      const w = numericMod.numericWitness(numPrep, wgslSrc, {
        clear: true,
        coverage: 0.0,
      });
      const { cloud, vec, vec2, vec4 } = w;
      w.g.regionalCondensateTex = { kind: "condensate" };
      w.g.cloudLutSampler = { kind: "lut" };
      w.g.cloudCondensateFrame = {
        coverageBounds: vec4(...ubo.slice(0, 4)),
        coverageParams: vec4(...ubo.slice(4, 8)),
        formationBounds: vec4(...ubo.slice(8, 12)),
        formationParams: vec4(...ubo.slice(12, 16)),
        condensateBounds: vec4(...ubo.slice(16, 20)),
        condensateDims: vec4(...ubo.slice(20, 24)),
        condensateFlags: vec4(...ubo.slice(24, 28)),
        columnCenterHigh: vec4(...ubo.slice(28, 32)),
        columnCenterLow: vec4(...ubo.slice(32, 36)),
        lonEdgePlanes: [],
        latEdgePlanes: [],
      };
      const baseSampleLevel = w.g.__functions.textureSampleLevel;
      w.g.__functions.textureSampleLevel = (
        tex,
        samp,
        coords,
        mip,
        ...rest
      ) => {
        if (tex.kind === "condensate") {
          const uvw = w.laneValues(coords);
          w.trace.push({
            texture: "condensate",
            sampler: samp.kind,
            coordinates: uvw,
            mip,
          });
          return vec4(0.004, 0.0008, 0.0048, 1.0);
        }
        return baseSampleLevel(tex, samp, coords, mip, ...rest);
      };
      Object.assign(cloud, {
        coverage: 0.0,
        encodedCameraHigh: vec(encCam.high.x, encCam.high.y, encCam.high.z),
        encodedCameraLow: vec(encCam.low.x, encCam.low.y, encCam.low.z),
        cameraPosition: vec(camPos.x, camPos.y, camPos.z),
        cameraGeodeticHeight: 2400,
        cloudLayerBottom: 1500,
        cloudLayerTop: 4000,
        maxSteps: 32,
        marchStepGrowth: 1.01,
        maxRayDistance: 60000,
        sunDirection: vec(0.2, 0.3, 0.93),
        sunIntensity: 1,
        cloudBaseColor: vec(0.4, 0.45, 0.5),
        cloudTopColor: vec(0.9, 0.95, 1),
        skyAmbientColor: vec(0.3, 0.4, 0.5),
        groundAmbientColor: vec(0.15, 0.1, 0.05),
        ambientIntensity: 1,
        ambientFloor: 0.01,
        exposure: 1,
        powderStrength: 0.5,
        silverLiningIntensity: 0.1,
        absorptionCoeff: 0.0008,
        resolution: vec2(1280, 720),
        nearPlane: 1,
        farPlane: 1e7,
        aerialStrength: 0,
        inverseProjection: {
          __mat4: [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, -1e-7, 0, 0, -1, 0],
        },
        inverseView: { __mat4: Array.from(invView) },
      });
      const res = w.f.marchDeck(
        cloud.cameraPosition,
        vec(viewDirToCenter.x, viewDirToCenter.y, viewDirToCenter.z),
        1.0,
        1500,
        4000,
        2,
        vec(-encCam.high.x, -encCam.high.y, -encCam.high.z),
        vec(-encCam.low.x, -encCam.low.y, -encCam.low.z),
        Math.fround(0.5),
      );
      const relAtCenter = Cartesian3.subtract(
        colTarget,
        camPos,
        new Cartesian3(),
      );
      const secondaryDensity = w.f.cloudDensityRelativeWithFootprint(
        vec(relAtCenter.x, relAtCenter.y, relAtCenter.z),
        vec(-encCam.high.x, -encCam.high.y, -encCam.high.z),
        vec(-encCam.low.x, -encCam.low.y, -encCam.low.z),
        0.5,
        1500,
        4000,
        20,
      );
      const condReads = w.trace.filter((r) => r.texture === "condensate");
      return { res, secondaryDensity, condReads };
    };

    const condRun = runCondensateMarch(condWgsl);
    assert.ok(
      condRun.res.alpha > 0.2,
      `primary view-ray marchDeck must render non-zero 3D condensate over clear sky (alpha=${condRun.res.alpha})`,
    );
    assert.ok(
      condRun.secondaryDensity > 0.5,
      `secondary RTE density at displaced columnCenter must hit condensate sector center (density=${condRun.secondaryDensity})`,
    );
    assert.ok(condRun.condReads.length > 2);
    const lastCondUv =
      condRun.condReads[condRun.condReads.length - 1].coordinates;
    assert.ok(
      Math.abs(lastCondUv[0] - 0.5) < 0.05 &&
        Math.abs(lastCondUv[1] - 0.5) < 0.05,
      `RTE subtraction at displaced camera must map columnCenter to sector UV ~(0.5, 0.5), got (${lastCondUv[0]}, ${lastCondUv[1]})`,
    );
    sharedWgslHarness = {
      orthoWgsl,
      condWgsl,
      runOrthoPixel,
      runCondensateMarch,
      invProj: revZPackedOrtho,
      invView,
      camZ,
    };
  });

  it("forwards scene.weatherCloudBaseMeters through buildWeatherConfig and preserves user globe.surfaceWetness & scene.enableWeather across coupling toggle", async () => {
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const { resolveGlobeSurfaceWeathering } =
      await import("../../../Source/Scene/GlobeSurfaceWeathering.ts");
    const { applyWeatherColumnCoupling, clearWeatherColumnCoupling } =
      await importMutatedModule("Scene/AtmosphericEffects.ts", /$^/, (s) => s);
    const { buildWeatherConfig } = await importMutatedModule(
      "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
      /$^/,
      (s) => s,
    );
    const { updateWeatherParticles } =
      await import("../../../Source/Renderer/WebGPU/WebGPUWeatherRenderer.ts");

    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    const res = new RegionalWeatherResidency(4);
    res.ingestEpoch({
      timeMs: 1000,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 1000,
        coverage: new Float32Array(16).fill(0.9),
        precipitationMmHr: new Float32Array(16).fill(22.0),
        cloudBaseMeters: new Float32Array(16).fill(1500.0),
      },
    });
    const bracket = res.resolveBracket(1000, true);

    const tileProvider = { surfaceWetness: 0.72, snowCover: 0.0 };
    const weatherFacade = {
      get surfaceWetness() {
        return tileProvider.surfaceWetness;
      },
      set surfaceWetness(v) {
        tileProvider.surfaceWetness = v;
      },
    };
    const scene = {
      _enableWeather: false,
      get enableWeather() {
        return this._enableWeather;
      },
      set enableWeather(v) {
        this._enableWeather = Boolean(v);
      },
      weatherType: 0,
      weatherIntensity: 0.1,
      weatherWindSpeed: 3.0,
      globe: {
        atmosphericConditions: { weather: weatherFacade },
      },
    };

    // 1. Dry column outside sector: user's surfaceWetness=0.72 is NOT overwritten to 0.
    const dryCoupled = applyWeatherColumnCoupling(scene, {
      longitudeRad: 1.2,
      latitudeRad: 0.0,
      altitudeMeters: 300,
      bracket,
    });
    assert.equal(tileProvider.surfaceWetness, 0.72);
    assert.equal(
      resolveGlobeSurfaceWeathering(tileProvider, {
        coupledWeatherState: dryCoupled,
      }).wetness,
      0.72,
    );

    // 2. Wet column inside storm above cloud base (alt=2500 > base=1500): buildWeatherConfig forwards cloudBaseMeters -> 0 particle intensity!
    const aboveCoupled = applyWeatherColumnCoupling(scene, {
      longitudeRad: 0.0,
      latitudeRad: 0.0,
      altitudeMeters: 500,
      bracket,
    });
    assert.equal(scene.enableWeather, true);
    assert.equal(scene.weatherCloudBaseMeters, 1500.0);
    assert.equal(
      tileProvider.surfaceWetness,
      0.72,
      "user dial never mutated by coupling",
    );
    assert.ok(
      resolveGlobeSurfaceWeathering(tileProvider, {
        coupledWeatherState: aboveCoupled,
      }).wetness > 0.72,
      "coupled wetness elevates resolved terrain wetness non-destructively",
    );

    const cfg = buildWeatherConfig(scene);
    assert.equal(cfg.cloudBaseMeters, 1500.0);
    const fake = createFakeGpuDevice();
    updateWeatherParticles(
      { _device: fake.device },
      {
        camera: {
          positionWC: { x: 6380637, y: 0, z: 0 },
          positionCartographic: { longitude: 0, latitude: 0, height: 2500 },
        },
        deltaTime: 0.016,
      },
      cfg,
    );
    assert.equal(
      fake.bufferWrites[0].snapshot[17],
      0.0,
      "end-to-end buildWeatherConfig -> updateWeatherParticles gates intensity above cloudBaseMeters",
    );

    // 3. Turning coupling off restores scene.enableWeather=false & clears weatherCloudBaseMeters while keeping user surfaceWetness=0.72!
    clearWeatherColumnCoupling(scene);
    assert.equal(scene.enableWeather, false);
    assert.equal(scene.weatherCloudBaseMeters, undefined);
    assert.equal(tileProvider.surfaceWetness, 0.72);
  });

  it("RW-7..RW-12 runtime inertness mutants fail when B1/B2/B3/B4/Cirdan-B1 guards are disabled", async () => {
    assert.ok(sharedWgslHarness, "shared WGSL harness initialized");
    // RW-7: disabling finite minHeightMeters guard in packCloudCondensateFrameUniform leaks NaN into UBO
    const MutRes = await importMutatedModule(
      "Scene/Weather/WeatherRegionalResidency.ts",
      /WeatherRegionalResidency\.ts$/,
      (s) =>
        s.replace(
          "const condMinH = Number.isFinite(cond.minHeightMeters)",
          "const condMinH = (true || Number.isFinite(cond.minHeightMeters))",
        ),
    );
    const r = new MutRes.RegionalWeatherResidency(2);
    r.ingestEpoch({
      timeMs: 0,
      condensate: {
        bounds: { west: -0.1, south: -0.1, east: 0.1, north: 0.1 },
        width: 2,
        height: 2,
        depth: 2,
        timeMs: 0,
        liquidKgKg: new Float32Array(8),
        iceKgKg: new Float32Array(8),
      },
    });
    const ubo = new Float32Array(MutRes.CLOUD_CONDENSATE_UNIFORM_FLOATS);
    MutRes.packCloudCondensateFrameUniform(
      ubo,
      r.resolveBracket(0, true),
      2,
      2,
    );
    assert.equal(
      Number.isNaN(ubo[23]),
      true,
      "RW-7 mutant leaked NaN into UBO[23]",
    );

    // RW-8: disabling orthographic 3D noise phase offset in ProceduralClouds.wgsl collapses left/right ortho pixels to one column
    // Run in still air. cloudSampleWindNoise moves each sample's material point
    // by the change of its local East-North-Up frame from the camera's, times
    // windSpeed * time; the two pixels straddle the pole, where those frames
    // differ most, so with wind they stay apart by that term alone. With no
    // wind only the orthographic phase offsets separate the two columns.
    const stillAir = { windSpeed: 0 };
    const orthoMutant = sharedWgslHarness.orthoWgsl
      .replace("orthoShapePhaseOffset +", "vec3<f32>(0.0) +")
      .replace("orthoWarpPhaseOffset +", "vec3<f32>(0.0) +");
    assert.notEqual(orthoMutant, sharedWgslHarness.orthoWgsl);
    const [stillL, stillR] = [0.15, 0.85].map(
      (u) =>
        sharedWgslHarness.runOrthoPixel(
          sharedWgslHarness.orthoWgsl,
          u,
          0.0,
          sharedWgslHarness.invProj,
          1.0,
          500000000.0,
          stillAir,
        ).shapeReads[0].coordinates,
    );
    assert.ok(
      Math.hypot(
        stillL[0] - stillR[0],
        stillL[1] - stillR[1],
        stillL[2] - stillR[2],
      ) > 0.1,
      "in still air the orthographic phase offsets alone keep the two columns apart",
    );
    const mutL = sharedWgslHarness.runOrthoPixel(
      orthoMutant,
      0.15,
      0.0,
      sharedWgslHarness.invProj,
      1.0,
      500000000.0,
      stillAir,
    ).shapeReads[0].coordinates;
    const mutR = sharedWgslHarness.runOrthoPixel(
      orthoMutant,
      0.85,
      0.0,
      sharedWgslHarness.invProj,
      1.0,
      500000000.0,
      stillAir,
    ).shapeReads[0].coordinates;
    assert.ok(
      Math.hypot(mutL[0] - mutR[0], mutL[1] - mutR[1], mutL[2] - mutR[2]) <
        0.01,
      "RW-8 mutant collapsed laterally separated orthographic pixels onto the same 3D noise column",
    );

    // RW-9: disabling orthographic branch in computeRegionalShellFootprint collapses metersPerPixel
    const MutReg = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudRegionalResources.ts",
      /WebGPUCloudRegionalResources\.ts$/,
      (s) =>
        s.replace(
          "Math.abs((inverseProjection[15] ?? 0.0) - 1.0) < 1.0e-3 &&",
          "false && Math.abs((inverseProjection[15] ?? 0.0) - 1.0) < 1.0e-3 &&",
        ),
    );
    const badFp = MutReg.computeRegionalShellFootprint(
      sharedWgslHarness.invProj,
      sharedWgslHarness.invView,
      { x: 0, y: 0, z: sharedWgslHarness.camZ },
      2750,
      1024,
    );
    assert.notEqual(
      Math.round(badFp.metersPerPixel * 10),
      39,
      "RW-9 mutant broke orthographic footprint scale",
    );

    // RW-10: dropping cloudBaseMeters in buildWeatherConfig leaks precipitation above clouds
    const MutEnv = await importMutatedModule(
      "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
      /WebGPUSceneRendererEnvironmentalEffects\.ts$/,
      (s) =>
        s.replace(
          "cloudBaseMeters: scene.weatherCloudBaseMeters,",
          "cloudBaseMeters: false ? scene.weatherCloudBaseMeters : undefined,",
        ),
    );
    const { updateWeatherParticles } =
      await import("../../../Source/Renderer/WebGPU/WebGPUWeatherRenderer.ts");
    const fake = createFakeGpuDevice();
    const badCfg = MutEnv.buildWeatherConfig({
      _enableWeather: true,
      weatherType: 0,
      weatherIntensity: 0.8,
      weatherCloudBaseMeters: 1200,
    });
    updateWeatherParticles(
      { _device: fake.device },
      {
        camera: {
          positionWC: { x: 6381137, y: 0, z: 0 },
          positionCartographic: { longitude: 0, latitude: 0, height: 3500 },
        },
        deltaTime: 0.016,
      },
      badCfg,
    );
    assert.ok(
      fake.bufferWrites[0].snapshot[17] > 0.0,
      "RW-10 mutant spawned rain above cloudBaseMeters",
    );

    // RW-11: disabling primary view-ray condensate reachability or inverting RTE sign wipes condensate over clear sky
    const condBlindMutant = sharedWgslHarness.condWgsl.replace(
      "if (rayReachesCondensate) {",
      "if (false && rayReachesCondensate) {",
    );
    assert.notEqual(condBlindMutant, sharedWgslHarness.condWgsl);
    assert.equal(
      sharedWgslHarness.runCondensateMarch(condBlindMutant).res.alpha,
      0,
      "RW-11a mutant made primary view-ray marchDeck blind to 3D condensate over clear sky",
    );
    const condBadRteMutant = sharedWgslHarness.condWgsl.replace(
      "coordinates.canonical / CLOUD_DENSITY_WORLD_TO_NOISE,",
      "(worldPos + cloud.encodedCameraHigh) + cloud.encodedCameraLow,",
    );
    assert.notEqual(condBadRteMutant, sharedWgslHarness.condWgsl);
    assert.equal(
      sharedWgslHarness.runCondensateMarch(condBadRteMutant).secondaryDensity,
      0,
      "RW-11b inverted +encodedCameraHigh RTE sign shifted condensate lookup ~12,748 km outside sector",
    );

    // RW-12: disabling UniformState Matrix4.ZERO fallback (12a) or affine-inverse perspective guards (12b) breaks 3D ortho & perspective
    const {
      ClipSpaceConvention,
      Matrix4,
      OrthographicFrustum,
      PerspectiveFrustum,
    } = await import("@cesium/core");
    // resolveCloudInverseProjection lives in WebGPUCloudUniformLayout.ts; the
    // packer imports it from there, calls it, and re-exports it.
    const MutNoFallback = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts",
      /WebGPUCloudUniformLayout\.ts$/,
      (s) => s.replace("if (rawZero) {", "if (false && rawZero) {"),
    );
    const orthoProj = new OrthographicFrustum({
      width: 4000,
      aspectRatio: 4 / 3,
      near: 1.0,
      far: 500000000.0,
    }).getProjectionMatrix(ClipSpaceConvention.WEBGPU_REVERSE_Z);
    const zeroOut = new Float32Array(16);
    assert.equal(
      MutNoFallback.resolveCloudInverseProjection(
        { inverseProjection: Matrix4.ZERO, projection: orthoProj },
        zeroOut,
        true,
      ),
      false,
      "RW-12a mutant left 3D OrthographicFrustum inverseProjection all-zero",
    );
    const MutNoPerspGuard = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts",
      /WebGPUCloudUniformLayout\.ts$/,
      (s) =>
        s
          .replace(
            "Math.abs(src[11] ?? 1.0) < 1.0e-5 &&",
            "(true || Math.abs(src[11] ?? 1.0) < 1.0e-5) &&",
          )
          .replace(
            "Math.abs(src[10] ?? 0.0) > 1.0e-3 &&",
            "(true || Math.abs(src[10] ?? 0.0) > 1.0e-3) &&",
          ),
    );
    const perspProj = new PerspectiveFrustum({
      fov: Math.PI / 3,
      aspectRatio: 4 / 3,
      near: 1.0,
      far: 1.0e8,
    }).getProjectionMatrix(ClipSpaceConvention.WEBGPU);
    const perspInv = Matrix4.inverse(perspProj, new Matrix4());
    assert.equal(
      MutNoPerspGuard.resolveCloudInverseProjection(
        { inverseProjection: perspInv, projection: perspProj },
        new Float32Array(16),
        true,
      ),
      true,
      "RW-12b mutant misclassified near=1.0 WEBGPU PerspectiveFrustum as orthographic",
    );
  });
});
