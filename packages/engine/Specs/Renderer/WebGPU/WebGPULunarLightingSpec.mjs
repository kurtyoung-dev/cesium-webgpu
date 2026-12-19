// @purpose Pin moonlight on by default and its strength following the Moon's brightness with phase: the published law over a sweep of phase angles, always-full with the phase switch off, the guards (no light from a frame that carries no Moon bearing or no lit fraction), the eclipse factor, and the sky packer's slot.
// @status ACTIVE
//
// The cloud packer's slot 95 is asserted through the real packer in
// Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs, and
// the ocean probe's moon term through the real probe in
// Tools/visual-regression/ocean-cloud-reflection.spec.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  importMutatedModule,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();

const lunarPath = "Renderer/WebGPU/WebGPULunarLighting.ts";
const conditionsPath = "Scene/AtmosphericConditions.js";
const lunar = await importBundledTs(lunarPath);
const { default: AtmosphericConditions } = await importEngine(conditionsPath);
const { default: defined } = await importEngine("Core/defined.js");
const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");

const readEngine = (relative) =>
  readFileSync(path.join(engineSourceDir, relative), "utf8").replace(
    /\r\n/g,
    "\n",
  );

// The published law, written out here and never taken from the engine: the
// Moon's integrated magnitude rises by 0.026 |a| + 4e-9 a^4 with the phase
// angle a in degrees (Allen, "Astrophysical Quantities"; Krisciunas and
// Schaefer, PASP 103, 1033 (1991)). The engine removes what the curve leaves
// at 180 degrees, so a new Moon gives exactly nothing.
const publishedFlux = (degrees) =>
  10 ** (-0.4 * (0.026 * degrees + 4e-9 * degrees ** 4));
const expectedBrightness = (degrees) =>
  (publishedFlux(degrees) - publishedFlux(180)) / (1 - publishedFlux(180));
const litFractionAt = (degrees) =>
  (1 + Math.cos((degrees * Math.PI) / 180)) / 2;

const MOON = Object.freeze({ x: 0.6, y: 0, z: 0.8 });
const INTENSITY = 0.05;

function frameAt(litFraction, lighting) {
  return {
    moonDirectionWC: { ...MOON },
    moonPhaseFraction: litFraction,
    atmosphericConditions: {
      lighting: lighting ?? { enableMoonLight: true, moonIntensity: INTENSITY },
    },
  };
}

function near(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: got ${actual}, expected ${expected} within ${tolerance}`,
  );
}

function checkPhaseLaw(implementation) {
  const strength = (litFraction) =>
    implementation.lunarLightStrength(frameAt(litFraction));
  // A lit fraction of exactly 1 gives the configured intensity, bit for bit.
  assert.equal(strength(1), INTENSITY);
  for (const intensity of [0.02, 0.12, 0.34, 1.7]) {
    assert.equal(
      implementation.lunarLightStrength(
        frameAt(1, { enableMoonLight: true, moonIntensity: intensity }),
      ),
      intensity,
    );
  }
  // New Moon gives nothing.
  assert.equal(strength(0), 0);

  // Over the phase angle: the published value, strictly falling, never above
  // full, never negative, and no step between neighbouring angles.
  const step = 0.25;
  let previous = strength(1);
  for (let degrees = step; degrees <= 180; degrees += step) {
    const value = strength(litFractionAt(degrees));
    near(
      value,
      INTENSITY * expectedBrightness(degrees),
      INTENSITY * 1e-9,
      `strength at a phase angle of ${degrees} degrees`,
    );
    assert.ok(value < previous, `falling at ${degrees} degrees`);
    assert.ok(
      value <= INTENSITY && value >= 0,
      `bounded at ${degrees} degrees`,
    );
    assert.ok(
      previous - value < INTENSITY * 0.01,
      `no step at ${degrees} degrees: ${previous} to ${value}`,
    );
    previous = value;
  }
  // The two ends are approached, not jumped to.
  assert.ok(INTENSITY - strength(1 - 1e-12) < INTENSITY * 1e-4);
  const sliver = strength(1e-12);
  assert.ok(sliver >= 0 && sliver < INTENSITY * 1e-6, `sliver ${sliver}`);

  // Half-lit is about a tenth of full, and a thin crescent a few thousandths.
  const half = strength(0.5) / INTENSITY;
  assert.ok(half > 0.05 && half < 0.15, `half-lit gives ${half} of full`);
  const crescent = strength(0.05) / INTENSITY;
  assert.ok(
    crescent > 0.001 && crescent < 0.01,
    `a disc 5 % lit gives ${crescent} of full`,
  );
}

function checkGuardsAndEclipse(implementation) {
  const strength = (frame) => implementation.lunarLightStrength(frame);
  const lit = (extra) => ({ ...frameAt(0.5), ...extra });
  assert.ok(strength(lit()) > 0);
  // No direction, or one that is not a unit vector.
  assert.equal(strength(lit({ moonDirectionWC: undefined })), 0);
  assert.equal(strength(lit({ moonDirectionWC: { x: 0.6, y: 0, z: 0.9 } })), 0);
  assert.equal(strength(lit({ moonDirectionWC: { x: NaN, y: 0, z: 1 } })), 0);
  // An intensity that is not finite and positive.
  for (const moonIntensity of [0, -0.05, NaN, Infinity]) {
    assert.equal(
      strength(frameAt(0.5, { enableMoonLight: true, moonIntensity })),
      0,
      `intensity ${moonIntensity}`,
    );
  }
  // A lit fraction outside (0, 1], and a frame that carries none.
  for (const fraction of [0, -0.2, 1.5, NaN, undefined]) {
    assert.equal(strength(frameAt(fraction)), 0, `fraction ${fraction}`);
  }
  // A page that sets nothing and never published a Moon: moonlight is on by
  // default, and the frame carries neither a bearing nor a lit fraction.
  const unpublished = {
    atmosphericConditions: {
      lighting: new AtmosphericConditions({}, {}).lighting,
    },
  };
  assert.equal(strength(unpublished), 0);
  assert.deepEqual(skySlots(implementation, unpublished), {
    strength: 0,
    ready: 0,
  });
  // The switch: off, missing on a hand-built frame, or no lighting at all.
  assert.equal(
    strength(frameAt(0.5, { enableMoonLight: false, moonIntensity: 0.05 })),
    0,
  );
  assert.equal(strength(frameAt(0.5, { moonIntensity: 0.05 })), 0);
  assert.equal(strength(lit({ atmosphericConditions: undefined })), 0);

  // The lunar eclipse factor still multiplies, at every phase.
  for (const degrees of [0, 40, 90]) {
    const fraction = degrees === 0 ? 1 : litFractionAt(degrees);
    const eclipsed = strength({
      ...frameAt(fraction),
      lunarEclipse: { inProgress: true, discLuminanceFactor: 0.25 },
    });
    near(
      eclipsed,
      INTENSITY * expectedBrightness(degrees) * 0.25,
      INTENSITY * 1e-9,
      `eclipsed strength at ${degrees} degrees`,
    );
  }
  assert.equal(
    strength({
      ...frameAt(1, {
        enableMoonLight: true,
        moonIntensity: INTENSITY,
        enableLunarEclipse: false,
      }),
      lunarEclipse: { inProgress: true, discLuminanceFactor: 0.25 },
    }),
    INTENSITY,
  );
}

// The sky packer's slot 114 is the strength, and slot 115 its ready flag.
function skySlots(implementation, frame) {
  const data = new Float32Array(128);
  implementation.packSkyMoonlight(data, frame, true, false, true);
  return { strength: data[114], ready: data[115] };
}

function checkSkyReader(implementation) {
  const dual = { enableMoonLight: true, moonIntensity: INTENSITY };
  assert.deepEqual(skySlots(implementation, frameAt(1, dual)), {
    strength: Math.fround(INTENSITY),
    ready: 1,
  });
  const half = skySlots(implementation, frameAt(0.5, dual));
  near(
    half.strength,
    INTENSITY * expectedBrightness(90),
    1e-9,
    "the sky slot at half-lit",
  );
  assert.equal(half.ready, 1);
  assert.deepEqual(skySlots(implementation, frameAt(0, dual)), {
    strength: 0,
    ready: 0,
  });
  // The Moon's own sky view is baked for a lit Moon and not for a new one.
  const position = { x: 0, y: 0, z: 6378137 };
  const cosine = (frame) =>
    implementation.moonSkyViewCosine(frame, position, -0.5, 0, 6356752);
  near(cosine(frameAt(0.5, dual)), MOON.z, 1e-12, "the Moon's zenith cosine");
  assert.equal(cosine(frameAt(0, dual)), undefined);
}

function checkDefault(Conditions, implementation) {
  const lighting = new Conditions({}, {}).lighting;
  // A page that sets nothing.
  assert.equal(lighting.enableMoonLight, true);
  assert.equal(lighting.enableMoonPhase, true);
  assert.equal(lighting.moonIntensity, 0.05);
  assert.equal(implementation.lunarLightStrength(frameAt(1, lighting)), 0.05);
  assert.equal(
    skySlots(implementation, frameAt(1, lighting)).strength > 0,
    true,
  );
  // A page that turns it off gets no moonlight in any reader of the strength.
  lighting.enableMoonLight = false;
  assert.equal(implementation.lunarLightStrength(frameAt(1, lighting)), 0);
  assert.deepEqual(skySlots(implementation, frameAt(1, lighting)), {
    strength: 0,
    ready: 0,
  });
  lighting.enableMoonLight = true;
  assert.equal(implementation.lunarLightStrength(frameAt(1, lighting)), 0.05);
}

// The statements of Moon.update that publish the lit fraction, run as they
// are written, with the Sun on +x and the Moon at a chosen elongation.
function publishedLitFraction(elongationDegrees, enableMoonPhase) {
  const source = readEngine("Scene/Moon.js");
  const start = source.indexOf("    let phaseFraction = 1.0;");
  const endLine = "    frameState.moonPhaseFraction = phaseFraction;";
  const end = source.indexOf(endLine, start);
  assert.ok(start >= 0 && end > start, "Moon.update publishes the fraction");
  const publish = new Function(
    "defined",
    "Cartesian3",
    "frameState",
    "moonDirWC",
    "translation",
    source.slice(start, end + endLine.length),
  );
  const radians = (elongationDegrees * Math.PI) / 180;
  const moonDirWC = new Cartesian3(Math.cos(radians), Math.sin(radians), 0);
  const frameState = {
    context: { uniformState: { sunDirectionWC: new Cartesian3(1, 0, 0) } },
    atmosphericConditions: {
      lighting: {
        enableMoonLight: true,
        enableMoonPhase,
        moonIntensity: INTENSITY,
      },
    },
  };
  publish(defined, Cartesian3, frameState, moonDirWC, moonDirWC);
  return frameState;
}

function checkPublishedPhase(implementation) {
  for (const elongation of [180, 150, 90, 37, 12]) {
    // The phase angle at the Moon is the supplement of its elongation.
    const phased = publishedLitFraction(elongation, true);
    near(
      implementation.lunarLightStrength(phased),
      INTENSITY * expectedBrightness(180 - elongation),
      INTENSITY * 1e-9,
      `the published Moon at an elongation of ${elongation} degrees`,
    );
    // With the phase switch off the Moon is always full.
    const always = publishedLitFraction(elongation, false);
    assert.equal(always.moonPhaseFraction, 1);
    assert.equal(implementation.lunarLightStrength(always), INTENSITY);
  }
}

// The Moon against an observer's horizon. The observer stands on the +z axis
// at a height above a sphere, so the Moon's elevation is its angle above the
// plane through the observer at right angles to +z, and the horizon the
// observer sees lies below that plane by the dip at that height.
const EARTH_RADIUS = 6371000;
const observerAt = (height) => ({ x: 0, y: 0, z: EARTH_RADIUS + height });
const moonAtElevation = (degrees) => {
  const radians = (degrees * Math.PI) / 180;
  return { x: Math.cos(radians), y: 0, z: Math.sin(radians) };
};
const horizonDip = (height) =>
  (Math.acos(EARTH_RADIUS / (EARTH_RADIUS + height)) * 180) / Math.PI;

function checkMoonHorizon(implementation) {
  const share = (degrees, height = 0) =>
    implementation.moonHorizonVisibility(
      moonAtElevation(degrees),
      observerAt(height),
      height,
    );
  // Clearly below the horizon there is exactly nothing: from 2.3 degrees down
  // on the ground, and at 800 m with the Moon 5.9 degrees down.
  for (const degrees of [-2.3, -3, -5.9, -20, -90]) {
    assert.equal(share(degrees), 0, `the Moon ${degrees} degrees up`);
  }
  assert.equal(share(-5.9, 800), 0);
  // On or above the horizon the share is exactly 1, so the strength a reader
  // multiplies by it keeps its bits.
  for (const degrees of [0, 0.5, 5, 23.2, 24.1, 53, 90]) {
    assert.equal(share(degrees), 1, `the Moon ${degrees} degrees up`);
  }
  // The horizon is the one the observer sees: the dip at its height counts.
  for (const height of [800, 10000, 400000]) {
    const dip = horizonDip(height);
    assert.equal(share(0.01 - dip, height), 1, `on the horizon at ${height} m`);
    assert.equal(share(-dip - 3, height), 0, `set at ${height} m`);
  }
  // Between the two it rises with the Moon, with no step.
  let previous = 0;
  for (let degrees = -2.4; degrees <= 0.1; degrees += 0.01) {
    const value = share(degrees);
    assert.ok(value >= previous && value <= 1, `rising at ${degrees}`);
    assert.ok(value - previous < 0.01, `no step at ${degrees}`);
    previous = value;
  }
  assert.equal(previous, 1);
  // Half of it is left where the sine of the Moon's depth is 0.02.
  const halfway = (-Math.asin(0.02) * 180) / Math.PI;
  near(share(halfway), 0.5, 1e-9, "the share halfway down");
  // Without a Moon direction or an observer there is no horizon to test.
  assert.equal(
    implementation.moonHorizonVisibility(undefined, observerAt(0), 0),
    1,
  );
  assert.equal(
    implementation.moonHorizonVisibility(moonAtElevation(-30), undefined, 0),
    1,
  );
}

const lunarMutant = (anchor, replacement) =>
  importMutatedModule(lunarPath, /WebGPULunarLighting\.ts$/, (source) => {
    assert.equal(source.split(anchor).length - 1, 1, anchor);
    return source.replace(anchor, replacement);
  });

test("the clouds' share of moonlight is nothing with the Moon below the horizon, everything with it above, and continuous between", async () => {
  checkMoonHorizon(lunar);
  // Inertness, one mutant for each property the check names.
  const fade = "const above = (cosine + dip) / MOONSET_FADE_SINE + 1;";
  for (const [anchor, replacement] of [
    // The Moon below the horizon still lights the clouds.
    [fade, "const above = 1;"],
    // The Moon on the horizon is already dimmed.
    [fade, "const above = (cosine + dip) / MOONSET_FADE_SINE + 0.5;"],
    // The light goes out at once.
    ["return above * above * (3 - 2 * above);", "return 1;"],
    // The horizon ignores the observer's height.
    [
      "const ratio = height > 0 ? Math.max(0, distance - height) / distance : 1;",
      "const ratio = 1;",
    ],
  ]) {
    const mutant = await lunarMutant(anchor, replacement);
    assert.throws(() => checkMoonHorizon(mutant), assert.AssertionError);
  }
});

test("moonlight strength follows the published phase law over a sweep of phase angles", async () => {
  checkPhaseLaw(lunar);
  // Inertness: with the law unreachable the strength is the lit fraction.
  const linear = await importMutatedModule(
    lunarPath,
    /WebGPULunarLighting\.ts$/,
    (source) => {
      const anchor = "computeMoonPhaseBrightness(phase) *";
      assert.equal(source.split(anchor).length - 1, 1);
      return source.replace(anchor, "phase *");
    },
  );
  assert.equal(linear.lunarLightStrength(frameAt(0.5)), INTENSITY * 0.5);
  assert.throws(() => checkPhaseLaw(linear), assert.AssertionError);
});

test("the strength keeps its guards and the lunar eclipse factor", async () => {
  checkGuardsAndEclipse(lunar);
  // Inertness: with a frame that carries no lit fraction read as a full Moon,
  // a Moon that was never published gives light.
  const assumedFull = await importMutatedModule(
    lunarPath,
    /WebGPULunarLighting\.ts$/,
    (source) => {
      const anchor = "frame.moonPhaseFraction ?? 0;";
      assert.equal(source.split(anchor).length - 1, 1);
      return source.replace(anchor, "frame.moonPhaseFraction ?? 1;");
    },
  );
  assert.throws(
    () => checkGuardsAndEclipse(assumedFull),
    assert.AssertionError,
  );
});

test("the Moon that Moon.update publishes lights by its phase angle, and always as full with the phase switch off", async () => {
  checkPublishedPhase(lunar);
  const linear = await importMutatedModule(
    lunarPath,
    /WebGPULunarLighting\.ts$/,
    (source) =>
      source.replace("computeMoonPhaseBrightness(phase) *", "phase *"),
  );
  assert.throws(() => checkPublishedPhase(linear), assert.AssertionError);
});

test("the sky packer is handed the phase-law strength", async () => {
  checkSkyReader(lunar);
  const linear = await importMutatedModule(
    lunarPath,
    /WebGPULunarLighting\.ts$/,
    (source) =>
      source.replace("computeMoonPhaseBrightness(phase) *", "phase *"),
  );
  assert.throws(() => checkSkyReader(linear), assert.AssertionError);
});

test("moonlight is on for a page that sets nothing, and off when the page turns it off", async () => {
  checkDefault(AtmosphericConditions, lunar);
  // Inertness: with the default back to off the page that sets nothing is dark.
  const off = await importMutatedModule(
    conditionsPath,
    /AtmosphericConditions\.js$/,
    (source) => {
      const anchor = "enableMoonLight: true,";
      assert.equal(source.split(anchor).length - 1, 1);
      return source.replace(anchor, "enableMoonLight: false,");
    },
  );
  assert.throws(() => checkDefault(off.default, lunar), assert.AssertionError);
});
