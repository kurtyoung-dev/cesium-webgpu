// @purpose Executes the real cloud renderer's quality-block derivation for a half-resolution tier and the cinematic tier in 3D and in a morphing scene, and shows the per-pixel jitter bit follows the realized half-resolution plus temporal history, with an inertness mutant that lets a morphing frame keep temporal accumulation.
// @status ACTIVE
//
// WHAT IT PINS. `cloud-temporal-jitter.spec.mjs` runs `buildCloudQualityBlock`
// over hand-written runtime facts. The facts themselves come from the renderer:
// `temporalActive` is the tier's request, the realized half-resolution target and
// `temporalReprojectionSupported`, which is false for an orthographic projection
// or a morphing scene. That derivation is what decides, for a default-configured
// viewer, whether the lower tiers keep their per-pixel jitter in 2D and during a
// scene-mode morph. This spec drives the real renderer's prepare step through the
// shared central-hook harness and reads the quality flags it packs.
//
// WHERE THE GUARD LIVES. `WebGPUCloudUniformLayout.ts`
// (`supportsCloudTemporalReprojection`, which the uniform packer asks for
// `temporalReprojectionSupported`) and `WebGPUCloudTierPresets.ts`
// (`buildCloudQualityBlock`). The preset rule is the unit's change; the renderer
// is a file the unit shares with the W5/W6 wave, so a tree without the unit's
// preset rule fails the morphing case here.
//
// ORTHOGRAPHIC BRANCH. The renderer decides orthographic by `instanceof` against
// the frustum classes of its own bundle, which the shared harness does not
// export. The orthographic tests therefore load the renderer with one extra
// line appended in memory that publishes those two classes on `globalThis`, and
// build the camera frustum from them. Three further mutants make the
// orthographic clause, the orthographic frustum class and the off-center class
// each unreachable; the first mutant still removes both branches together.
import assert from "node:assert/strict";
import test from "node:test";
import {
  loadCentral,
  fixture,
  prepare,
  late,
} from "./cloud-root-central.support.mjs";

Error.stackTraceLimit = 0;
const SCENE3D = 3;
const MORPHING = 0;
const HALF_RES = 1 << 1;
const TEMPORAL = 1 << 2;
const JITTER = 1 << 3;
const SCENE2D = 2;
// The packer asks `supportsCloudTemporalReprojection` in this module.
const RULE_FILE = "WebGPUCloudUniformLayout.ts";
const ORTHOGRAPHIC_CLASS = "!(frustum instanceof OrthographicFrustum) &&";
const OFF_CENTER_CLASS =
  "!(frustum instanceof OrthographicOffCenterFrustum) &&";
const ORTHOGRAPHIC_CLAUSE = `${ORTHOGRAPHIC_CLASS}\n    ${OFF_CENTER_CLASS}`;
const MORPH_CLAUSE = "frameState.mode !== SceneMode.MORPHING";
const SUPPORT_RULE = `${ORTHOGRAPHIC_CLAUSE}\n    ${MORPH_CLAUSE}`;
let loads = 0;
// A distinct load number in the published object keeps every bundle a fresh
// module: the bundler folds `true && x` to `x`, so two different edits can emit
// one bundle, which would import as the module already evaluated.
const publishFrustums = () =>
  [
    "",
    "(globalThis as Record<string, unknown>).__landrovalFrustums = {",
    "  OrthographicFrustum,",
    "  OrthographicOffCenterFrustum,",
    `  load: ${++loads},`,
    "};",
    "",
  ].join(String.fromCharCode(10));

function measure(engine, { quality, mode, frustum }) {
  const f = fixture(engine, false);
  f.config.cloudQuality = 64;
  f.config.cloudVolumetricQuality = quality;
  f.frameState.mode = mode;
  if (frustum) f.frameState.camera.frustum = frustum;
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(engine, f, outcome), true);
  const flags = f.context._cloudCache.uniformData[74];
  return {
    half: (flags & HALF_RES) !== 0,
    temporal: (flags & TEMPORAL) !== 0,
    jitter: (flags & JITTER) !== 0,
  };
}

// The contract a morphing frame must meet at a half-resolution tier.
function assertMorphingContract(engine) {
  const sceneThreeD = measure(engine, { quality: "medium", mode: SCENE3D });
  assert.deepEqual(sceneThreeD, { half: true, temporal: true, jitter: true });
  const morphing = measure(engine, { quality: "medium", mode: MORPHING });
  assert.equal(morphing.half, true, "the half-resolution march still runs");
  assert.equal(morphing.temporal, false, "no history accumulates in a morph");
  assert.equal(
    morphing.jitter,
    false,
    "the temporal-only phase is not animated",
  );
}

const engine = await loadCentral();

test("a half-resolution tier keeps jitter only while history accumulates; a morphing frame keeps the half-resolution march without either", () => {
  assertMorphingContract(engine);
});

test("the cinematic tier keeps its spatial jitter in 3D and in a morph, with no half-resolution or history", () => {
  for (const mode of [SCENE3D, MORPHING]) {
    assert.deepEqual(measure(engine, { quality: "high", mode }), {
      half: false,
      temporal: false,
      jitter: true,
    });
  }
});

test("inertness mutant: a renderer that supports reprojection in a morph fails the morphing contract", async () => {
  let replaced = 0;
  const mutant = await loadCentral((text, name) => {
    if (name !== RULE_FILE) return text;
    replaced = text.split(SUPPORT_RULE).length - 1;
    assert.equal(replaced, 1, "the support rule occurs once in the renderer");
    return text.replace(SUPPORT_RULE, () => "true");
  });
  assert.equal(replaced, 1);
  assert.throws(() => assertMorphingContract(mutant), assert.AssertionError);
});

// Loads the renderer with a source edit and the frustum classes published, and
// returns the engine with those classes (the renderer's own, not the repository's).
async function loadWithFrustums(edit = (text) => text) {
  let replaced = 0;
  delete globalThis.__landrovalFrustums;
  const loaded = await loadCentral((text, name) => {
    if (name !== RULE_FILE) return text;
    replaced++;
    return edit(text) + publishFrustums();
  });
  const frustums = globalThis.__landrovalFrustums;
  delete globalThis.__landrovalFrustums;
  assert.equal(replaced, 1, "the renderer is loaded exactly once");
  assert.equal(typeof frustums?.OrthographicFrustum, "function");
  assert.equal(typeof frustums?.OrthographicOffCenterFrustum, "function");
  return { engine: loaded, frustums };
}

// The contract an orthographic frustum must meet at a half-resolution tier:
// the half-resolution march still runs, with no history and no animated phase,
// for both orthographic frustum classes, in 2D and with a 3D scene mode.
function assertOrthographicContract({ engine, frustums }) {
  for (const Frustum of [
    frustums.OrthographicFrustum,
    frustums.OrthographicOffCenterFrustum,
  ]) {
    for (const quality of ["low", "medium"]) {
      for (const mode of [SCENE2D, SCENE3D]) {
        const label = `${Frustum.name} ${quality} mode ${mode}`;
        const flags = measure(engine, {
          quality,
          mode,
          frustum: new Frustum(),
        });
        assert.equal(flags.half, true, `${label}: half-resolution march runs`);
        assert.equal(flags.temporal, false, `${label}: no history accumulates`);
        assert.equal(
          flags.jitter,
          false,
          `${label}: temporal phase not animated`,
        );
      }
    }
  }
}

// Loaded once and shared by the contract and the negative control.
const orthographic = await loadWithFrustums();

test("an orthographic frustum keeps the half-resolution march at tiers 1-2 with no temporal history and no jitter bit", () => {
  assertOrthographicContract(orthographic);
});

test("negative control: the same frustum-bearing fixture with a perspective frustum keeps history and jitter at tiers 1-2, and the cinematic tier keeps its spatial jitter under an orthographic frustum", () => {
  const loaded = orthographic;
  for (const quality of ["low", "medium"]) {
    assert.deepEqual(
      measure(loaded.engine, { quality, mode: SCENE3D, frustum: {} }),
      { half: true, temporal: true, jitter: true },
      `${quality}: a non-orthographic frustum object is not mistaken for one`,
    );
  }
  for (const Frustum of [
    loaded.frustums.OrthographicFrustum,
    loaded.frustums.OrthographicOffCenterFrustum,
  ]) {
    assert.deepEqual(
      measure(loaded.engine, {
        quality: "high",
        mode: SCENE2D,
        frustum: new Frustum(),
      }),
      { half: false, temporal: false, jitter: true },
    );
  }
});

test("inertness mutants: an orthographic clause, an orthographic class or an off-center class made unreachable fails the orthographic contract", async () => {
  const mutants = [
    ["orthographic clause", ORTHOGRAPHIC_CLAUSE, "true &&"],
    ["orthographic class", ORTHOGRAPHIC_CLASS, "true &&"],
    ["off-center class", OFF_CENTER_CLASS, "true &&"],
    ["whole support rule", SUPPORT_RULE, MORPH_CLAUSE],
  ];
  for (const [label, before, after] of mutants) {
    let matches = 0;
    const mutant = await loadWithFrustums((text) => {
      matches = text.split(before).length - 1;
      assert.equal(
        matches,
        1,
        `${label}: the subject occurs once in the renderer`,
      );
      return text.replace(before, () => after);
    });
    assert.equal(matches, 1);
    // The failure must be the contract's own message, not a harness error.
    assert.throws(
      () => assertOrthographicContract(mutant),
      (error) =>
        error instanceof assert.AssertionError &&
        /: (no history accumulates|temporal phase not animated)/.test(
          error.message,
        ),
      `${label}: the orthographic contract must fail`,
    );
  }
});
