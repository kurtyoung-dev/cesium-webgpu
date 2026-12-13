// WebGPURound6PerfAndRteCullSpec.mjs — Verifies Batch 3 Round 6 improvements:
// 1. evaluateFrustumSlice + frustumHasPostOceanCommands gating of trailing
//    Scene Framebuffer Render Pass opens after ocean draws.
// 2. Whole-Earth FP64 RTE frustum culling plane/sphere packing accuracy at
//    R = 6,378,137 m vs raw f32 ECEF snapping.
// 3. FrustumCull.wgsl validation through Naga v27.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

const { naga, defaultVariant } = await loadNagaAndPreprocess();
const { default: Pass } = await importEngine("Renderer/Pass.js");
const { evaluateFrustumSlice, frustumHasPostOceanCommands } =
  await importBundledTs(
    "Renderer/WebGPU/WebGPUSceneRendererFrustumSlicePlan.ts",
  );
const { packBoundingSpheresRTE, packFrustumPlanesRTE } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGPUCuller.ts",
);

describe("Round 6 Step 1 & Step 3: Frustum Slice Plan and FP64 RTE Culling", () => {
  it("detects post-ocean commands only when post-ocean passes or underwater composite exist", () => {
    const makeFrustum = (counts) => {
      const indices = new Uint32Array(20);
      for (const [k, v] of Object.entries(counts)) {
        indices[Number(k)] = v;
      }
      return { indices };
    };

    const empty = makeFrustum({ [Pass.GLOBE]: 4, [Pass.OPAQUE]: 1 });
    assert.equal(frustumHasPostOceanCommands(empty, false), false);
    assert.equal(frustumHasPostOceanCommands(empty, true), true);

    const sliceNoPost = evaluateFrustumSlice(
      empty,
      { camera: { positionCartographic: { height: 100 } } },
      false,
      0,
      1,
    );
    assert.equal(sliceNoPost.globeCount, 4);
    assert.equal(sliceNoPost.hasPostOceanCommands, false);

    const withTranslucent = makeFrustum({
      [Pass.GLOBE]: 4,
      [Pass.TRANSLUCENT]: 2,
    });
    const sliceWithPost = evaluateFrustumSlice(
      withTranslucent,
      { camera: { positionCartographic: { height: 100 } } },
      false,
      0,
      1,
    );
    assert.equal(sliceWithPost.hasPostOceanCommands, true);
  });

  it("preserves sub-millimeter signed plane distance at Earth radius R = 6,378,137 m via FP64 RTE packing", () => {
    const camWC = { x: 6378136.5, y: 1200.25, z: -340.75 };
    const sphereCenterWC = { x: 6378137.05, y: 1200.25, z: -340.75 };
    // Plane x = 6,378,137.00 => normal (1,0,0), d = -6,378,137.00.
    // Exact signed distance from sphereCenterWC to plane = +0.05 m.
    const planesWC = [
      { x: 1, y: 0, z: 0, w: -6378137.0 },
      { x: 0, y: 1, z: 0, w: -1000.0 },
      { x: 0, y: 0, z: 1, w: 0.0 },
      { x: -1, y: 0, z: 0, w: 6379000.0 },
      { x: 0, y: -1, z: 0, w: 2000.0 },
      { x: 0, y: 0, z: -1, w: 1000.0 },
    ];
    const commands = [
      {
        boundingVolume: {
          center: sphereCenterWC,
          radius: 0.02,
        },
      },
    ];

    const { buffer: sphereRTE, hasSpheres } = packBoundingSpheresRTE(
      commands,
      1,
      camWC,
    );
    assert.equal(hasSpheres, true);
    const planeRTE = packFrustumPlanesRTE(planesWC, camWC);

    const distRTE =
      planeRTE[0] * sphereRTE[0] +
      planeRTE[1] * sphereRTE[1] +
      planeRTE[2] * sphereRTE[2] +
      planeRTE[3];
    assert.ok(
      Math.abs(distRTE - 0.05) < 1e-4,
      `Expected FP64 RTE signed distance ~0.05 m, got ${distRTE}`,
    );

    // Raw f32 WC loses 0.05 m offset completely at R = 6,378,137 m (ULP ~0.5 m).
    const rawF32Center = Math.fround(sphereCenterWC.x);
    const rawF32PlaneW = Math.fround(-6378137.0);
    assert.equal(rawF32Center + rawF32PlaneW, 0);
  });

  it("validates FrustumCull.wgsl through Naga v27", () => {
    const raw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Compute/FrustumCull.wgsl"),
      "utf8",
    );
    // Strip the optional subgroup helper block just like WebGPUGPUCuller on non-subgroup devices.
    const clean = defaultVariant(raw).replace(
      /\/\/>>SUBGROUP_START[\s\S]*?\/\/>>SUBGROUP_END/g,
      "",
    );
    assert.doesNotThrow(() => naga.validate_wgsl(clean));
  });
});
