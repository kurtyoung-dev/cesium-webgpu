// WebGPUHorizon3Pillar6AtmosphereSpec.mjs — Verifies Horizon 3 / Pillar 6
// atmosphere physics, optics, noise, LUT packing, AerialPerspective + froxel
// wiring, Naga v27 WGSL compilation, and default-off / R4 governance invariants.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
  repoRoot,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, defaultVariant } = await loadNagaAndPreprocess();

const {
  BODHAINE_RAYLEIGH_COEFFICIENTS,
  EARTH_DEFAULT_GROUND_ALBEDO,
  STANDARD_AIR_DEPOLARIZATION,
  bennettRefractionRadians,
  evaluateLimbAirglowProfile,
  evaluateZodiacalRadiance,
  hillaireMultiScatterSeries,
  rayleighPhaseWithDepolarization,
} = await importEngine("Scene/AtmosphereOptics.ts");

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Ellipsoid } = await importEngine("Core/Ellipsoid.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: SkyAtmosphere } = await importEngine("Scene/SkyAtmosphere.js");

const { dispatchAtmosphereLUT, ensureAtmosphereLUTResources } =
  await importBundledTs("Renderer/WebGPU/WebGPUAtmosphereLUT.ts");
const { AerialPerspectiveEffect } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAerialPerspectiveEffect.ts",
);
const { updateAerialPerspectiveFrameData } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessFrameData.ts",
);
const { updateWebGPUSkyAtmosphere } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js",
);

describe("Horizon 3 Pillar 6: Atmosphere Physics, Optics & Noise", () => {
  it("validates all four modified atmosphere WGSL shaders through Naga v27", () => {
    const shaderPaths = [
      "Shaders/WebGPU/Environment/SkyAtmosphere.wgsl",
      "Shaders/WebGPU/Compute/AtmosphereLUT.wgsl",
      "Shaders/WebGPU/PostProcess/AerialPerspective.wgsl",
      "Shaders/WebGPU/Compute/AerialPerspectiveFroxel.wgsl",
    ];
    for (const rel of shaderPaths) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      const wgsl = defaultVariant(raw);
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgsl),
        `${rel} failed Naga v27 validation`,
      );
    }
  });

  it("verifies King depolarization Rayleigh phase normalization and Bodhaine constants", () => {
    assert.equal(STANDARD_AIR_DEPOLARIZATION, 0.0279);
    assert.equal(EARTH_DEFAULT_GROUND_ALBEDO, 0.3);
    assert.ok(
      Math.abs(BODHAINE_RAYLEIGH_COEFFICIENTS.x - 5.802e-6) < 1e-12 &&
        Math.abs(BODHAINE_RAYLEIGH_COEFFICIENTS.y - 13.558e-6) < 1e-12 &&
        Math.abs(BODHAINE_RAYLEIGH_COEFFICIENTS.z - 33.1e-6) < 1e-12,
    );

    const classicAt90 = rayleighPhaseWithDepolarization(0.0, 0.0);
    const expectedClassic90 = 3.0 / (16.0 * Math.PI);
    assert.ok(Math.abs(classicAt90 - expectedClassic90) < 1e-12);

    const depolAt90 = rayleighPhaseWithDepolarization(
      0.0,
      STANDARD_AIR_DEPOLARIZATION,
    );
    assert.ok(depolAt90 > classicAt90);

    // Integrate P(cosTheta) * 2*pi d(cosTheta) over [-1, 1] -> 1.0 sr^-1 sphere norm
    const steps = 2000;
    const dMu = 2.0 / steps;
    for (const rho of [0.0, STANDARD_AIR_DEPOLARIZATION, 0.25]) {
      let integral = 0.0;
      for (let i = 0; i < steps; i++) {
        const mu = -1.0 + (i + 0.5) * dMu;
        integral +=
          2.0 * Math.PI * rayleighPhaseWithDepolarization(mu, rho) * dMu;
      }
      assert.ok(
        Math.abs(integral - 1.0) < 1e-4,
        `Rayleigh integral drifted for rho=${rho}: ${integral}`,
      );
    }
  });

  it("verifies Bennett 1982 horizon refraction, Hillaire multi-scatter closure, airglow, and zodiacal physics", () => {
    const seaHorizon = bennettRefractionRadians(0.0, 0.0);
    const horizonArcmin = (seaHorizon * 180.0 * 60.0) / Math.PI;
    assert.ok(horizonArcmin > 28.0 && horizonArcmin < 36.0);

    const mid45 = bennettRefractionRadians(Math.PI / 4.0, 0.0);
    const mid45Arcmin = (mid45 * 180.0 * 60.0) / Math.PI;
    assert.ok(mid45Arcmin > 0.8 && mid45Arcmin < 1.2);

    const highAltHorizon = bennettRefractionRadians(0.0, 8500.0);
    assert.ok(Math.abs(highAltHorizon / seaHorizon - Math.exp(-1.0)) < 1e-5);
    assert.equal(bennettRefractionRadians((89.95 * Math.PI) / 180.0, 0.0), 0.0);

    assert.ok(Math.abs(hillaireMultiScatterSeries(0.5, 0.2) - 0.625) < 1e-9);
    assert.ok(Math.abs(hillaireMultiScatterSeries(0.5, 0.99) - 10.0) < 1e-9);

    const peakGreen = evaluateLimbAirglowProfile(95000.0);
    assert.ok(Math.abs(peakGreen.green5577 - 1.0) < 1e-12);
    const peakRed = evaluateLimbAirglowProfile(240000.0);
    assert.ok(Math.abs(peakRed.red6300 - 1.0) < 1e-12);
    const farAirglow = evaluateLimbAirglowProfile(10000.0);
    assert.ok(farAirglow.green5577 < 1e-6 && farAirglow.red6300 < 1e-6);

    const eclipticSunward = evaluateZodiacalRadiance(0.85, 0.0);
    const gegenschein = evaluateZodiacalRadiance(-1.0, 0.0);
    const offEcliptic = evaluateZodiacalRadiance(0.0, 1.0);
    assert.ok(eclipticSunward > gegenschein * 0.5);
    assert.ok(gegenschein > offEcliptic);
    assert.ok(offEcliptic >= 0.0 && offEcliptic < 1e-3);
  });

  it("packs observerAltitude, groundAlbedo, and phaseControl into WebGPUAtmosphereLUT cleanly", () => {
    const fake = createFakeGpuDevice();
    fake.device.createSampler = (desc) => ({ label: desc?.label ?? "sampler" });
    const host = {
      _context: { supportsComputeShaders: true },
      _atmosphereLutResources: null,
      _atmosphereLutParams: null,
      _perfMgrDispatches: [],
      dispatchCompute(...args) {
        const [, taskType, bgs, wx, wy, wz, pipelineOpts] = args;
        this._perfMgrDispatches.push({
          taskType,
          wx,
          wy,
          wz,
          pipelineOpts,
          bgs,
        });
      },
    };

    const res = ensureAtmosphereLUTResources(host, fake.device);
    assert.ok(res);

    const encoder = fake.device.createCommandEncoder();
    const okDefault = dispatchAtmosphereLUT(
      host,
      encoder,
      fake.device,
      {
        innerRadius: 6378137,
        outerRadius: 6438137,
        rayleighScaleHeight: 8000,
        mieScaleHeight: 1200,
        mieAnisotropy: 0.76,
        intensity: 50,
        rayleighCoefficient: [5.5e-6, 13e-6, 28.4e-6],
        mieCoefficient: [21e-6, 21e-6, 21e-6],
        sunDirection: [0, 1, 0],
      },
      "sun",
    );
    assert.equal(okDefault, true);
    const lutRes = host._atmosphereLutResources;
    assert.ok(lutRes);
    const defaultWrite = Array.from(lutRes.paramsData);
    assert.equal(defaultWrite.length, 24);
    assert.equal(defaultWrite[11], 0.0);
    assert.ok(Math.abs(defaultWrite[15] - 0.3) < 1e-6);
    assert.equal(defaultWrite[23], 0.0);

    const okOptIn = dispatchAtmosphereLUT(
      host,
      encoder,
      fake.device,
      {
        innerRadius: 6378137,
        outerRadius: 6438137,
        rayleighScaleHeight: 8500,
        mieScaleHeight: 1200,
        mieAnisotropy: 0.8,
        intensity: 50,
        rayleighCoefficient: [5.802e-6, 13.558e-6, 33.1e-6],
        mieCoefficient: [21e-6, 21e-6, 21e-6],
        sunDirection: [0.2, 0.9, 0.1],
        observerAltitude: 32000,
        groundAlbedo: 0.0,
        improvedMiePhase: true,
        sphericalMultiScatter: true,
        rayleighDepolarization: 0.0279,
      },
      "sun",
    );
    assert.equal(okOptIn, true);
    assert.equal(lutRes.paramsData[11], 32000);
    assert.equal(lutRes.paramsData[15], 0.0);
    assert.ok(Math.abs(lutRes.paramsData[23] - 3.0279) < 1e-6);
  });

  it("packs AerialPerspective and 256-byte Froxel uniforms including jitter, aerosol noise, depolarization, and Draine phase", () => {
    const fake = createFakeGpuDevice();
    fake.device.createSampler = (desc) => ({ label: desc?.label ?? "sampler" });
    fake.device.createComputePipelineAsync = async (desc) => ({
      kind: "compute",
      label: desc.label,
      desc,
    });
    fake.device.createRenderPipelineAsync = async (desc) => ({
      kind: "render",
      label: desc.label,
      desc,
    });

    const effect = new AerialPerspectiveEffect({
      froxel: true,
      rayMarchJitterStrength: 0.75,
      aerosolNoiseStrength: 0.35,
      rayleighDepolarization: 0.0279,
      improvedMiePhase: true,
    });
    effect.initialize(fake.device, 128, 128, "rgba16float");
    assert.ok(effect._froxelUniforms);
    assert.equal(effect._froxelUniformData.length, 84);

    effect.setFrameData({
      cameraPositionWC: [6378137, 0, 0],
      sunDirectionWC: [0, 1, 0],
      innerRadius: 6378137,
      atmosphereThickness: 111000,
      near: 1,
      far: 1e7,
      lightIntensity: 50,
      rayleighCoefficient: [5.5e-6, 13e-6, 28.4e-6],
      rayleighScaleHeight: 8000,
      mieCoefficient: [21e-6, 21e-6, 21e-6],
      mieScaleHeight: 1200,
      mieAnisotropy: 0.76,
      inverseProjection: new Array(16)
        .fill(0)
        .map((...args) => (args[1] % 5 === 0 ? 1 : 0)),
      inverseView: new Array(16)
        .fill(0)
        .map((...args) => (args[1] % 5 === 0 ? 1 : 0)),
    });

    const mainF32 = fake.bufferUploads.get("AerialPerspective-Uniforms");
    const froxelF32 = fake.bufferUploads.get(
      "AerialPerspective-Froxel-Uniforms",
    );
    assert.ok(mainF32, "expected AerialPerspective Uniforms writeBuffer");
    assert.ok(
      froxelF32,
      "expected AerialPerspective Froxel Uniforms writeBuffer",
    );
    assert.equal(mainF32.length, 84);
    assert.ok(Math.abs(mainF32[75] - 0.35) < 1e-6); // cloudShadowControl.w = aerosolNoiseStrength
    assert.ok(Math.abs(mainF32[83] - 0.75) < 1e-6); // froxelParams.w = rayMarchJitterStrength
    assert.equal(froxelF32.length, 84);
    assert.ok(Math.abs(froxelF32[60] - 0.35) < 1e-6); // aerosolParams.x
    assert.ok(Math.abs(froxelF32[61] - 0.0279) < 1e-6); // aerosolParams.y
    assert.equal(froxelF32[62], 1.0); // aerosolParams.z

    // Verify Scene -> WebGPUPostProcessFrameData forwards skyAtmosphere Pillar 6 flags
    let pushedFrameData = null;
    updateAerialPerspectiveFrameData(
      {
        aerialPerspectiveEffect: {
          setTransmittanceView() {},
          setSkyViewView() {},
          setMultipleScatterView() {},
          setUseMultiScatterLut() {},
          setHillaireLutViews() {},
          setFroxelEnabled() {},
          setIntensity() {},
          setInscatterScale() {},
          setCloudShadowView() {},
          setFrameData(fd) {
            pushedFrameData = fd;
          },
        },
      },
      {
        context: {
          uniformState: {
            cameraPosition: { x: 6378137, y: 0, z: 0 },
            sunDirectionWC: { x: 0, y: 1, z: 0 },
            inverseProjection: new Array(16).fill(0),
            inverseView: new Array(16).fill(0),
          },
        },
        camera: { frustum: { near: 1, far: 1e7 } },
        skyAtmosphere: {
          atmosphereLightIntensity: 50,
          rayMarchJitterStrength: 0.65,
          aerosolNoiseStrength: 0.45,
          rayleighDepolarization: 0.0279,
          improvedMiePhase: true,
          // Depolarization and the Draine phase reach the haze with the extended
          // scattering the sky opts into.
          lutExtendedScattering: true,
        },
      },
    );
    assert.ok(pushedFrameData);
    assert.equal(pushedFrameData.rayMarchJitterStrength, 0.65);
    assert.equal(pushedFrameData.aerosolNoiseStrength, 0.45);
    assert.equal(pushedFrameData.rayleighDepolarization, 0.0279);
    assert.equal(pushedFrameData.improvedMiePhase, true);

    effect.destroy();
  });

  it("enforces default-off parity on SkyAtmosphere, LUT constant parity, and keeps aurora R4 gate closed", () => {
    const sky = new SkyAtmosphere(Ellipsoid.WGS84);
    assert.equal(sky.ditherStrength, 0.0);
    assert.equal(sky.rayMarchJitterStrength, 0.0);
    assert.equal(sky.horizonRefraction, false);
    assert.equal(sky.earthShadowTwilightStrength, 0.0);
    assert.equal(sky.airglowIntensity, 0.0);
    assert.equal(sky.zodiacalIntensity, 0.0);
    assert.equal(sky.aerosolNoiseStrength, 0.0);
    assert.equal(sky.rayleighDepolarization, 0.0);
    assert.equal(sky.altitudeAwareSkyView, false);
    assert.equal(sky.groundAlbedo, 0.3);

    // Exercise WebGPUSkyAtmosphereRenderer uniform packing & LUT forwarding
    const fake = createFakeGpuDevice();
    fake.device.createSampler = (desc) => ({ label: desc?.label ?? "sampler" });
    fake.device.queue.submit = () => {};
    const forwardedLutCalls = [];
    const lutTex = fake.device.createTexture({
      label: "dummyLut",
      size: [4, 4, 1],
      format: "rgba16float",
      usage: 4,
    });
    const fakeView = lutTex.createView();
    const perfMgr = {
      shouldRecomputeAtmosphereLUT: () => true,
      shouldRecomputeMoonAtmosphereLUT: () => false,
      ensureAtmosphereLUTResources: () => ({
        transmittanceView: fakeView,
        inscatterView: fakeView,
        moonTransmittanceView: fakeView,
        moonInscatterView: fakeView,
        multipleScatterView: fakeView,
        skyViewView: fakeView,
      }),
      getAtmosphereLUTResources: () => ({
        transmittanceView: fakeView,
        inscatterView: fakeView,
        moonTransmittanceView: fakeView,
        moonInscatterView: fakeView,
        multipleScatterView: fakeView,
        skyViewView: fakeView,
      }),
      getAtmosphereLUTParams: () => ({
        rayleighScaleHeight: 9100,
        mieScaleHeight: 1500,
        mieAnisotropy: 0.82,
        observerAltitude: 45000,
        groundAlbedo: 0.55,
        improvedMiePhase: true,
        rayleighDepolarization: 0.0279,
      }),
      dispatchAtmosphereLUT(...args) {
        const params = args[2];
        const light = args[3];
        forwardedLutCalls.push({ light, params });
        return true;
      },
      dispatchAtmosphereExtendedLUT() {},
      invalidateAtmosphereLUT() {},
      invalidateMoonAtmosphereLUT() {},
    };

    const customSky = new SkyAtmosphere(Ellipsoid.WGS84);
    // The LUT bake follows the sky's coefficients and phase options only when
    // the page opts in.
    customSky.lutFollowsAtmosphereCoefficients = true;
    customSky.lutExtendedScattering = true;
    customSky.atmosphereRayleighCoefficient = new Cartesian3(
      6e-6,
      14e-6,
      34e-6,
    );
    customSky.atmosphereMieCoefficient = new Cartesian3(24e-6, 24e-6, 24e-6);
    customSky.atmosphereRayleighScaleHeight = 9100;
    customSky.atmosphereMieScaleHeight = 1500;
    customSky.atmosphereMieAnisotropy = 0.82;
    customSky.improvedMiePhase = true;
    customSky.rayleighDepolarization = 0.0279;
    customSky.altitudeAwareSkyView = true;
    customSky.groundAlbedo = 0.55;
    customSky.ditherStrength = 0.8;
    customSky.rayMarchJitterStrength = 0.9;
    customSky.horizonRefraction = true;
    customSky.earthShadowTwilightStrength = 0.7;
    customSky.airglowIntensity = 0.6;
    customSky.zodiacalIntensity = 0.4;
    customSky.aerosolNoiseStrength = 0.5;

    const frameState = {
      frameNumber: 7,
      mode: 3,
      passes: { render: true },
      sunDirectionWC: new Cartesian3(0, 1, 0),
      camera: {
        positionWC: new Cartesian3(Ellipsoid.WGS84.maximumRadius + 45000, 0, 0),
        positionCartographic: { height: 45000 },
        viewMatrix: Matrix4.IDENTITY,
        frustum: {
          near: 1,
          far: 1e7,
          left: -1,
          right: 1,
          bottom: -1,
          top: 1,
          projectionMatrix: Matrix4.IDENTITY,
        },
      },
      cullingVolume: {},
      context: {
        device: fake.device,
        presentationFormat: "bgra8unorm",
        depthFormat: "depth24plus-stencil8",
        scenePipelineFormat: "bgra8unorm",
        _msaaSamples: 1,
        _scenePipelineFormatGeneration: 0,
        supportsComputeShaders: true,
        uniformState: {
          view3D: Matrix4.IDENTITY,
          projection: Matrix4.IDENTITY,
          viewRotation3D: Matrix4.IDENTITY,
        },
        performanceManager: perfMgr,
      },
    };

    updateWebGPUSkyAtmosphere(customSky, frameState);
    assert.equal(forwardedLutCalls.length, 1);
    const lutP = forwardedLutCalls[0].params;
    assert.equal(lutP.rayleighScaleHeight, 9100);
    assert.equal(lutP.mieScaleHeight, 1500);
    assert.equal(lutP.mieAnisotropy, 0.82);
    assert.equal(lutP.observerAltitude, 45000);
    assert.equal(lutP.groundAlbedo, 0.55);
    assert.equal(lutP.improvedMiePhase, true);
    assert.equal(lutP.rayleighDepolarization, 0.0279);
    assert.ok(Math.abs(lutP.rayleighCoefficient[0] - 6e-6) < 1e-12);
    assert.ok(Math.abs(lutP.mieCoefficient[0] - 24e-6) < 1e-12);

    const f32 = customSky._webgpuCache?.uniformData;
    assert.ok(f32);
    assert.equal(f32.length, 124); // 496 bytes preserved
    assert.ok(Math.abs(f32[19] - 0.8) < 1e-6);
    assert.ok(Math.abs(f32[23] - 0.9) < 1e-6);
    assert.equal(f32[27], 1.0);
    assert.ok(Math.abs(f32[31] - 0.7) < 1e-6);
    assert.ok(Math.abs(f32[47] - 0.6) < 1e-6);
    assert.ok(Math.abs(f32[51] - 0.4) < 1e-6);
    assert.ok(Math.abs(f32[55] - 7) < 1e-6);
    assert.ok(Math.abs(f32[59] - 0.5) < 1e-6);
    assert.ok(Math.abs(f32[107] - 0.0279) < 1e-6);
    assert.equal(f32[115], 0.0);
    assert.equal(f32[117], 0.0);
    assert.equal(f32[118], 0.0);
    assert.equal(f32[119], 0.0);
    assert.equal(f32[123], 0.0);

    // Governance: AtmosphericConditions untouched and no aurora GPU renderer
    const rendererSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js",
      ),
      "utf8",
    );
    assert.ok(rendererSrc.includes("const UNIFORM_BUFFER_SIZE = 496;"));
    assert.equal(
      readFileSync(
        path.join(engineSourceDir, "Scene/AtmosphericConditions.js"),
        "utf8",
      ).includes("airglow"),
      false,
    );

    const opticsSrc = readFileSync(
      path.join(engineSourceDir, "Scene/AtmosphereOptics.ts"),
      "utf8",
    );
    const specSrc = readFileSync(
      path.join(
        repoRoot,
        "packages/engine/Specs/Renderer/WebGPU/WebGPUHorizon3Pillar6AtmosphereSpec.mjs",
      ),
      "utf8",
    );
    assert.ok(opticsSrc.split("\n").length <= 999);
    assert.ok(specSrc.split("\n").length <= 550);
  });
});
