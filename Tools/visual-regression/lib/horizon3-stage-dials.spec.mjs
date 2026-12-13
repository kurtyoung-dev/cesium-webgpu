// horizon3-stage-dials.spec.mjs — Pure Node checks for Horizon 3 extension dials.
//
// @purpose Verifies horizon3DialViolations domain validation and pageApplyHorizon3Dials round-trip/missing-property handling against a mock viewer.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";

import {
  HORIZON3_STAGE_DIALS,
  horizon3DialViolations,
  pageApplyHorizon3Dials,
} from "./horizon3-stage-dials.mjs";

test("horizon3DialViolations accepts valid dials and rejects out-of-range values", () => {
  assert.deepEqual(
    horizon3DialViolations({
      skyAtmosphereImprovedMiePhase: true,
      skyAtmosphereRayleighDepolarization: 0.035,
      skyAtmosphereRayMarchJitterStrength: 1.0,
      skyAtmosphereAerosolNoiseStrength: 0.25,
      skyAtmosphereTwilightAirglowStrength: 0.3,
      skyAtmosphereGroundAlbedo: 0.3,
      skyAtmosphereAerialPerspectiveEnabled: true,
      skyAtmosphereAerialPerspectiveFroxel: true,
      skyAtmosphereAerialPerspectiveStrength: 1.2,
      sceneFxaaEnabled: true,
      sceneToneMapping: "AGX",
      sceneColorGradingEnabled: true,
      scenePostProcessFusionEnabled: true,
      waterShallowWaterEnabled: true,
      waterCdlodEnabled: true,
      waterGpuIndirectCull: false,
    }),
    [],
  );

  const bad = horizon3DialViolations({
    skyAtmosphereImprovedMiePhase: "yes",
    skyAtmosphereRayleighDepolarization: 1.5,
    skyAtmosphereAerosolNoiseStrength: -0.1,
    sceneToneMapping: "INVALID_OP",
    waterShallowWaterEnabled: 1,
  });
  assert.equal(bad.length, 5);
  assert.ok(HORIZON3_STAGE_DIALS.length >= 15);
});

test("pageApplyHorizon3Dials applies supported properties and marks absent properties without throwing", async () => {
  const prevViewer = globalThis.viewer;
  globalThis.viewer = {
    scene: {
      skyAtmosphere: {
        improvedMiePhase: false,
        rayleighDepolarization: 0,
        airglowIntensity: 0,
      },
      aerialPerspective: false,
      aerialPerspectiveFroxel: false,
      postProcessStages: {
        fxaa: { enabled: true },
        tonemapper: "PBR_NEUTRAL",
      },
      useHDRCanvasOutput: false,
      globe: {
        water: {
          ocean: {
            coastalSweEnabled: false,
          },
        },
      },
    },
  };
  try {
    const res = await pageApplyHorizon3Dials({
      dials: {
        skyAtmosphereImprovedMiePhase: true,
        skyAtmosphereRayleighDepolarization: 0.035,
        skyAtmosphereTwilightAirglowStrength: 0.25,
        skyAtmosphereAerialPerspectiveEnabled: true,
        skyAtmosphereAerialPerspectiveFroxel: true,
        skyAtmosphereAerialPerspectiveStrength: 1.5,
        sceneColorGradingEnabled: true,
        sceneToneMapping: "AGX",
        waterShallowWaterEnabled: true,
        waterCdlodEnabled: true,
      },
    });
    assert.equal(res.dials.skyAtmosphereImprovedMiePhase.applied, true);
    assert.equal(res.dials.skyAtmosphereTwilightAirglowStrength.applied, true);
    assert.equal(
      res.dials.skyAtmosphereAerialPerspectiveStrength.applied,
      true,
    );
    assert.equal(res.dials.sceneColorGradingEnabled.applied, true);
    assert.equal(res.dials.sceneToneMapping.applied, true);
    assert.equal(res.dials.waterShallowWaterEnabled.applied, true);
    // Missing on fake ocean -> applied: false cleanly
    assert.equal(res.dials.waterCdlodEnabled.applied, false);
    assert.deepEqual(res.notApplied, ["waterCdlodEnabled"]);
  } finally {
    if (prevViewer !== undefined) {
      globalThis.viewer = prevViewer;
    } else {
      delete globalThis.viewer;
    }
  }
});

test("skyAtmosphereLutFollowsAtmosphereCoefficients sets the sky's lutFollowsAtmosphereCoefficients and takes only a boolean", async () => {
  assert.ok(
    HORIZON3_STAGE_DIALS.includes(
      "skyAtmosphereLutFollowsAtmosphereCoefficients",
    ),
  );
  assert.equal(
    horizon3DialViolations({
      skyAtmosphereLutFollowsAtmosphereCoefficients: "yes",
    }).length,
    1,
  );
  const prevViewer = globalThis.viewer;
  const skyAtmosphere = { lutFollowsAtmosphereCoefficients: false };
  globalThis.viewer = { scene: { skyAtmosphere } };
  try {
    const res = await pageApplyHorizon3Dials({
      dials: { skyAtmosphereLutFollowsAtmosphereCoefficients: true },
    });
    assert.equal(
      res.dials.skyAtmosphereLutFollowsAtmosphereCoefficients.applied,
      true,
      "the stage dial reaches lutFollowsAtmosphereCoefficients",
    );
    assert.equal(skyAtmosphere.lutFollowsAtmosphereCoefficients, true);
  } finally {
    if (prevViewer !== undefined) {
      globalThis.viewer = prevViewer;
    } else {
      delete globalThis.viewer;
    }
  }
});
