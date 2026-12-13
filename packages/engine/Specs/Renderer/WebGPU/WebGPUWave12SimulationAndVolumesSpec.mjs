// WebGPUWave12SimulationAndVolumesSpec.mjs — Wave 12 physics, volumetric plume, ambient probe volume, and diagnostics spec + 10 mutants.
// @purpose Verifies Naga WGSL validation of all 4 Wave 12 WGSL shaders, f64 ECEF 6-DOF FlightDynamicsController & ISA 1976 atmosphere, 120 Hz MaritimeBuoyancyController + OceanVesselWakePacker parity, WebGPUVolumetricPlumeRenderer & WebGPUAmbientProbeVolumeRenderer compute/raymarch pipelines + OIT/Reverse-Z contracts, FrameGraph COPY_SRC bisection toggle, and 10 in-memory esbuild mutants.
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
  importMutatedModule,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga } = await loadNagaAndPreprocess();

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: Ellipsoid } = await importEngine("Core/Ellipsoid.js");
const { default: FeatureRendererKey } = await importEngine(
  "Renderer/FeatureRendererKey.js",
);
const {
  FlightDynamicsController,
  isaAtmosphereAtAltitudeMeters,
  computeAerodynamicForces,
} = await importEngine("Scene/Simulation/FlightDynamicsController.js");
const {
  MaritimeBuoyancyController,
  MARITIME_FIXED_DT,
  evaluateAnalyticalOceanSurfaceHeight,
  computeBuoyancyPontoonForces,
} = await importEngine("Scene/Simulation/MaritimeBuoyancyController.js");
const { packOceanVesselWakes } = await importEngine(
  "Scene/OceanVesselWakePacker.js",
);
const { default: VolumetricPlumePrimitive } = await importEngine(
  "Scene/VolumetricPlumePrimitive.js",
);
const { default: AmbientProbeVolume } = await importEngine(
  "Scene/AmbientProbeVolume.js",
);
const { WebGPUPostProcessFrameGraph } = await importEngine(
  "Renderer/WebGPU/WebGPUPostProcessFrameGraph.js",
);
const { updateWebGPUVolumetricPlume, destroyWebGPUVolumetricPlumeResources } =
  await importBundledTs("Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts");
const {
  updateWebGPUAmbientProbeVolume,
  destroyWebGPUAmbientProbeVolumeResources,
} = await importBundledTs(
  "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
);
const { registerWave12FeatureRenderers } = await importBundledTs(
  "Renderer/WebGPU/WebGPUWave12FeatureRenderers.ts",
);

describe("Wave 12 Naga WGSL Validation & FeatureRenderer Registry", () => {
  it("validates all 4 standalone Wave 12 WGSL shaders via Naga", () => {
    for (const rel of [
      "Shaders/WebGPU/Compute/PlumeFluidSim.wgsl",
      "Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.wgsl",
      "Shaders/WebGPU/Compute/AmbientProbeRelight.wgsl",
      "Shaders/WebGPU/Primitive/AmbientProbeApply.wgsl",
    ]) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `Naga failed Wave 12 shader ${rel}`,
      );
    }
  });

  it("registers VOLUMETRIC_PLUME (55) and AMBIENT_PROBE_VOLUME (56) with COUNT === 60", () => {
    assert.equal(FeatureRendererKey.VOLUMETRIC_PLUME, 55);
    assert.equal(FeatureRendererKey.AMBIENT_PROBE_VOLUME, 56);
    assert.equal(FeatureRendererKey.COUNT, 60);
    const map = new Map();
    registerWave12FeatureRenderers({
      registerFeatureRenderer(key, impl) {
        map.set(key, impl);
      },
    });
    assert.ok(map.has(FeatureRendererKey.VOLUMETRIC_PLUME));
    assert.ok(map.has(FeatureRendererKey.AMBIENT_PROBE_VOLUME));
  });
});

describe("Wave 12A f64 ECEF 6-DOF Flight & 120 Hz Maritime Buoyancy", () => {
  it("computes ISA 1976 atmosphere and 6-DOF ECEF RK4 trajectory without f32 jitter", () => {
    const sea = isaAtmosphereAtAltitudeMeters(0);
    const cruise = isaAtmosphereAtAltitudeMeters(11000);
    assert.ok(Math.abs(sea.density - 1.225) < 0.01);
    assert.ok(cruise.density < sea.density * 0.35);

    const aero = computeAerodynamicForces({
      bodyVelX: 95,
      bodyVelY: 0,
      bodyVelZ: 5,
      angularVelBody: [0, 0, 0],
      densityKgM3: sea.density,
      wingAreaM2: 18,
      wingspanM: 12,
      chordM: 1.6,
      throttle: 0.75,
      maxThrustN: 24000,
      aileron: 0,
      elevator: 0.05,
      rudder: 0,
      flaps: 0,
    });
    assert.ok(aero.fx > -5000 && aero.fz < 0);

    const flight = new FlightDynamicsController({
      position: Cartesian3.fromDegrees(-122.4, 37.8, 3500),
      velocityEcef: new Cartesian3(0, 85, 0),
    });
    const s0 = flight.getSnapshot();
    const s1 = flight.step(0.05, { throttle: 0.82, elevator: 0.04 });
    const distMoved = Cartesian3.distance(s0.position, s1.position);
    assert.ok(distMoved > 2.0 && distMoved < 30.0);
    assert.ok(Cartesian3.magnitude(s1.position) > 6_370_000);
  });

  it("steps 120 Hz fixed-timestep maritime buoyancy deterministically and packs OceanVesselWake", () => {
    const sea = {
      windSpeedMps: 14,
      windDirectionRad: 0.5,
      coastalShelterFactor: 0.9,
      timeSeconds: 2.0,
    };
    const hOpen = evaluateAnalyticalOceanSurfaceHeight(10, 20, sea);
    const hSheltered = evaluateAnalyticalOceanSurfaceHeight(10, 20, {
      ...sea,
      coastalShelterFactor: 0.12,
    });
    assert.ok(Math.abs(hSheltered) < Math.abs(hOpen) * 0.25);

    const pontoon = computeBuoyancyPontoonForces({
      waterHeightM: 1.5,
      pontoonZ: 0.2,
      pontoonVerticalVelMps: 0.0,
      pontoonAreaM2: 40,
      pontoonHeightM: 4.0,
    });
    assert.ok(pontoon.buoyancyForceN > 100000);

    const ship = new MaritimeBuoyancyController({
      longitudeRad: -2.1,
      latitudeRad: 0.65,
    });
    const snap = ship.step(MARITIME_FIXED_DT * 4, sea, {
      engineThrottle: 0.8,
      rudder: 0.1,
    });
    assert.equal(snap.substepsExecuted, 4);
    assert.equal(snap.wakeSource.vesselWakeEnabled, true);

    const packed = packOceanVesselWakes({
      globeWater: snap.wakeSource,
      cameraWC: snap.position,
      anchor: snap.position,
      east: Cartesian3.UNIT_X,
      north: Cartesian3.UNIT_Y,
      simulationSeconds: 2.0,
      ellipsoid: Ellipsoid.WGS84,
    });
    assert.equal(packed, 1);
  });
});

describe("Wave 12A VolumetricPlumePrimitive, AmbientProbeVolume & FrameGraph COPY_SRC", () => {
  it("dispatches 3D compute passes and pushes OIT-safe Pass.TRANSLUCENT WebGPU commands", () => {
    const fake = createFakeGpuDevice();
    const camPos = Cartesian3.fromDegrees(-122.41, 37.81, 600);
    const frameState = {
      context: {
        device: fake.device,
        _scenePipelineFormat: "bgra8unorm",
        _msaaSamples: 1,
        _logDepthWriteEnabled: true,
        uniformState: {
          viewProjection: Matrix4.IDENTITY,
          sunDirectionWC: new Cartesian3(0.3, 0.4, 0.86),
        },
      },
      camera: { positionWC: camPos, frustum: { near: 0.5, far: 1e7 } },
      commandList: [],
      useLogDepth: true,
    };

    const plume = new VolumetricPlumePrimitive({
      origin: Cartesian3.fromDegrees(-122.41, 37.81, 30),
    });
    updateWebGPUVolumetricPlume(plume, frameState);
    assert.equal(fake.computePasses.length, 1);
    assert.deepEqual(fake.computePasses[0].dispatches[0], [12, 12, 16]);
    assert.equal(frameState.commandList.length, 1);
    assert.equal(frameState.commandList[0]._shaderCode, undefined);
    assert.ok(frameState.commandList[0].boundingVolume);

    const volume = new AmbientProbeVolume({
      origin: Cartesian3.fromDegrees(-122.41, 37.81, 45),
    });
    updateWebGPUAmbientProbeVolume(volume, frameState);
    assert.equal(fake.computePasses.length, 2);
    assert.deepEqual(fake.computePasses[1].dispatches[0], [4, 4, 2]);
    assert.equal(frameState.commandList.length, 2);
    assert.equal(frameState.commandList[1]._shaderCode, undefined);
    assert.ok(frameState.commandList[1].boundingVolume);

    const sample = volume.sampleIrradianceAtEcef(
      volume.origin,
      new Cartesian3(0.3, 0.4, 0.86),
    );
    assert.ok(sample.red > 0 && sample.blue > 0);

    destroyWebGPUVolumetricPlumeResources(plume);
    destroyWebGPUAmbientProbeVolumeResources(volume);
    assert.ok(fake.textures.every((t) => t.destroyed));
  });

  it("enables GPUTextureUsage.COPY_SRC on pooled FrameGraph targets when bisecting", () => {
    const fake = createFakeGpuDevice();
    const fg = new WebGPUPostProcessFrameGraph();
    const s0 = fg.acquireFullResTarget(fake.device, 64, 64, "rgba8unorm", []);
    assert.equal(
      (s0.desc.usage & globalThis.GPUTextureUsage.COPY_SRC) !== 0,
      false,
    );
    fg.releaseView(s0.view);

    fg.setEnableCopySrcForBisect(true);
    const s1 = fg.acquireHalfResTarget(fake.device, 64, 64, "rgba16float", []);
    assert.equal(
      (s1.desc.usage & globalThis.GPUTextureUsage.COPY_SRC) !== 0,
      true,
    );
    fg.destroyTransientPool();
  });
});

describe("Wave 12 Mutation Suite (10 In-Memory Mutants)", () => {
  const RUN_MUTANTS = [
    {
      name: "M1: FlightDynamicsController ISA troposphere lapse sign flip",
      file: "Scene/Simulation/FlightDynamicsController.ts",
      find: "temperatureK = 288.15 - 0.0065 * h;",
      replace:
        "temperatureK = 288.15; if (false) { temperatureK -= 0.0065 * h; }",
      async test(mod) {
        const sea = mod.isaAtmosphereAtAltitudeMeters(0);
        const mid = mod.isaAtmosphereAtAltitudeMeters(8000);
        assert.ok(mid.temperatureK < sea.temperatureK - 40);
      },
    },
    {
      name: "M2: FlightDynamicsController RK4 integration zeroed",
      file: "Scene/Simulation/FlightDynamicsController.ts",
      find: "s0[key] += h6 * (k1[key] + 2 * k2[key] + 2 * k3[key] + k4[key]);",
      replace:
        "if (false) s0[key] += h6 * (k1[key] + 2 * k2[key] + 2 * k3[key] + k4[key]);",
      async test(mod) {
        const f = new mod.FlightDynamicsController({
          velocityEcef: new Cartesian3(0, 85, 0),
        });
        const a = f.getSnapshot().position;
        const b = f.step(0.05, { throttle: 0.9 }).position;
        assert.ok(Cartesian3.distance(a, b) > 1.0);
      },
    },
    {
      name: "M3: MaritimeBuoyancyController coastalShelterFactor suppression dropped",
      file: "Scene/Simulation/MaritimeBuoyancyController.ts",
      find: "const hs = 0.022 * wind * wind * shelter;",
      replace: "const hs = 0.022 * wind * wind; if (false) { void shelter; }",
      async test(mod) {
        const s = {
          windSpeedMps: 14,
          timeSeconds: 1.5,
          coastalShelterFactor: 1.0,
        };
        const a = mod.evaluateAnalyticalOceanSurfaceHeight(5, 5, s);
        const b = mod.evaluateAnalyticalOceanSurfaceHeight(5, 5, {
          ...s,
          coastalShelterFactor: 0.1,
        });
        assert.ok(Math.abs(b) < Math.abs(a) * 0.25);
      },
    },
    {
      name: "M4: MaritimeBuoyancyController zero buoyancy force",
      file: "Scene/Simulation/MaritimeBuoyancyController.ts",
      find: "const buoyancyForceN = WATER_DENSITY_KG_M3 * GRAVITY_M_S2 * volume;",
      replace: "const buoyancyForceN = 0; if (false) { void volume; }",
      async test(mod) {
        const p = mod.computeBuoyancyPontoonForces({
          waterHeightM: 2.0,
          pontoonZ: 0.5,
          pontoonVerticalVelMps: 0,
          pontoonAreaM2: 20,
          pontoonHeightM: 3.0,
        });
        assert.ok(p.buoyancyForceN > 10000);
      },
    },
    {
      name: "M5: VolumetricPlumeRenderer workgroup Z collapsed to 1",
      file: "Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts",
      find: "const gz = Math.ceil(dims[2] / 4);",
      replace: "const gz = 1; // if (false)",
      async test(mod) {
        const fake = createFakeGpuDevice();
        const plume = new VolumetricPlumePrimitive();
        mod.updateWebGPUVolumetricPlume(plume, {
          context: {
            device: fake.device,
            uniformState: { viewProjection: Matrix4.IDENTITY },
          },
          camera: { positionWC: Cartesian3.ZERO },
          commandList: [],
        });
        assert.deepEqual(fake.computePasses[0].dispatches[0], [12, 12, 16]);
      },
    },
    {
      name: "M6: VolumetricPlumeRenderer pingIndex not toggled after dispatch",
      file: "Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts",
      find: "state.pingIndex = state.pingIndex === 0 ? 1 : 0;",
      replace: "if (false) { state.pingIndex = 1; }",
      async test(mod) {
        const fake = createFakeGpuDevice();
        const plume = new VolumetricPlumePrimitive();
        const fs = {
          context: {
            device: fake.device,
            uniformState: { viewProjection: Matrix4.IDENTITY },
          },
          camera: { positionWC: Cartesian3.ZERO },
          commandList: [],
        };
        mod.updateWebGPUVolumetricPlume(plume, fs);
        assert.equal(plume._webgpuState.pingIndex, 1);
      },
    },
    {
      name: "M7: AmbientProbeVolumeRenderer depthWriteEnabled accidentally enabled",
      file: "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
      find: "depthWriteEnabled: false,",
      replace: "depthWriteEnabled: true,",
      async test(mod) {
        const fake = createFakeGpuDevice();
        const vol = new AmbientProbeVolume();
        mod.updateWebGPUAmbientProbeVolume(vol, {
          context: {
            device: fake.device,
            uniformState: { viewProjection: Matrix4.IDENTITY },
          },
          camera: { positionWC: Cartesian3.ZERO },
          commandList: [],
        });
        const renderPipe = fake.pipelines.find((p) => p.kind === "render");
        assert.equal(renderPipe.desc.depthStencil.depthWriteEnabled, false);
      },
    },
    {
      name: "M8: AmbientProbeVolumeRenderer OVR_REVERSE_Z override omitted",
      file: "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
      find: "constants: { OVR_REVERSE_Z: reverseZFlag },",
      replace: "constants: undefined,",
      async test(mod) {
        const fake = createFakeGpuDevice();
        const vol = new AmbientProbeVolume();
        mod.updateWebGPUAmbientProbeVolume(vol, {
          context: {
            device: fake.device,
            uniformState: { viewProjection: Matrix4.IDENTITY },
          },
          camera: { positionWC: Cartesian3.ZERO },
          commandList: [],
        });
        const renderPipe = fake.pipelines.find((p) => p.kind === "render");
        assert.ok(
          renderPipe.desc.vertex.constants &&
            "OVR_REVERSE_Z" in renderPipe.desc.vertex.constants,
        );
      },
    },
    {
      name: "M9: FrameGraph COPY_SRC bisect flag ignored",
      file: "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
      find: "this._enableCopySrcForBisect ? baseUsage | copySrcBit : baseUsage",
      replace: "baseUsage",
      async test(mod) {
        const fake = createFakeGpuDevice();
        const fg = new mod.WebGPUPostProcessFrameGraph();
        fg.setEnableCopySrcForBisect(true);
        const slot = fg.acquireFullResTarget(
          fake.device,
          32,
          32,
          "rgba8unorm",
          [],
        );
        assert.ok(
          (slot.desc.usage & globalThis.GPUTextureUsage.COPY_SRC) !== 0,
        );
      },
    },
    {
      name: "M10: Wave12FeatureRenderers skips AMBIENT_PROBE_VOLUME registration",
      file: "Renderer/WebGPU/WebGPUWave12FeatureRenderers.ts",
      find: "context.registerFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME, {",
      replace:
        "if (false) context.registerFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME, {",
      async test(mod) {
        const map = new Map();
        mod.registerWave12FeatureRenderers({
          registerFeatureRenderer(k, v) {
            map.set(k, v);
          },
        });
        assert.ok(map.has(FeatureRendererKey.AMBIENT_PROBE_VOLUME));
      },
    },
  ];

  for (const m of RUN_MUTANTS) {
    it(`kills ${m.name}`, async () => {
      const baseName = path.basename(m.file).replace(".", "\\.");
      const mod = await importMutatedModule(
        m.file,
        new RegExp(`${baseName}$`),
        (src) => {
          assert.ok(
            src.includes(m.find),
            `Mutant target not found in ${m.file}: ${m.find}`,
          );
          return src.replace(m.find, m.replace);
        },
      );
      await assert.rejects(
        async () => m.test(mod),
        `Mutant survived: ${m.name}`,
      );
    });
  }
});
