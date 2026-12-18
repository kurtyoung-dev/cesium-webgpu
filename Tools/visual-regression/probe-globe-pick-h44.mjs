#!/usr/bin/env node
// Probe (DP-H44, Batch 360): WebGPU globe terrain picking, opt-in behind
// `globe.pickable`.
// @purpose Gates opt-in WebGPU globe terrain picking (globe.pickable): default stays unpickable, foreground picks unaffected, WebGL leg unaffected by the flag; with --rigs globe-clip-drape-pick, runs the draped-vector pick scene over a globe cut by a clipping plane (lib/globe-clip-scene.mjs) and requires WebGL's answers to be the ones the rig declares and WebGPU's to equal WebGL's
// @status ACTIVE
//
// What it asserts (WebGPU leg):
//  1. pickable=false (default): pickAsync over the globe does NOT return the
//     globe (undefined) — WebGL parity.
//  2. pickable=false: a foreground Point primitive in front of the globe IS
//     pickable (the globe stays OUT of the pick pass when not pickable, so it
//     does not occlude foreground primitives — the "didn't break existing
//     picking" regression guard).
//  3. pickable=true: pickAsync over the globe returns an object whose
//     `.primitive === scene.globe`.
//  4. Zero console errors / WebGPU validation errors.
//
// WebGL reference leg:
//  5. pickAsync over the globe returns the globe in NEITHER pickable state
//     (the WebGL globe path has no pick ID — confirms `pickable` is a
//     WebGPU-only opt-in and the WebGL globe is unaffected by the flag).
//
// pickPosition over the globe is covered by probe-pickposition-webgpu.mjs and
// is NOT touched by this change (it reads the main-pass globe-depth texture,
// not the pick FBO).
//
// Uses pickAsync everywhere (sync scene.pick leaves the WebGPU pick buffer
// mapped, breaking subsequent picks — see probe-pick-basic.mjs).
//
// The scene is the rig `globe-pick-h44`.
//
// ON THE SHARED RUNTIME (probe-kit harvest, globe family). The browser, the
// origin (`--port`, a governed Edge port, never 8080), the served-build
// preflight, the Edge slot and the receipt belong to `lib/probe-runtime.mjs`.
// WebGPU validation errors are read from the shared error gate
// (`Tools/lib/webgpu-error-gate.mjs`, the device's `onuncapturederror`), which
// replaces the private `[GPUERR]` console hook this probe installed; console
// errors are still every `console.error` plus page errors, as before. This
// probe captures no pixels.
//
// DRAPE SCENE (`--rigs globe-clip-drape-pick`). Instead of the DP-H44 legs,
// the probe stages the rig `globe-clip-drape-pick` on WebGL and then WebGPU
// through the kit's globe clip cell body (`lib/globe-clip-scene.mjs`: a solid
// ellipsoid globe cut by one clipping plane, a draped polygon and two draped
// polylines, five pick points), captures each frame, and asks every pick
// point PICK_ATTEMPTS times. Verdicts: each renderer staged the rig's plane and
// its draped subjects; at every point both renderers' modal answers are stable
// and WebGPU's equals WebGL's; WebGL's answers are the ones the rig declares
// per point (`expectedPick`), so a run where nothing resolves fails; WebGPU
// reports no validation error and keeps its device. The receipt carries each
// point's answers per renderer, so the runs of two trees compare field by
// field.
//
// Usage: node Tools/visual-regression/probe-globe-pick-h44.mjs [--port 8094] [--rigs globe-clip-drape-pick]
// @runtime lib/probe-runtime.mjs

import fs from "node:fs";
import path from "node:path";

import {
  armWebGPUDevices,
  collectGateErrors,
  errorGateInit,
} from "../lib/webgpu-error-gate.mjs";
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_READINESS_TIMEOUT_MS,
} from "./lib/capture-vocabulary.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import { makeGlobeClipCellWork } from "./lib/globe-clip-scene.mjs";
import { ProbeRefusal, isEntryPoint, runProbe } from "./lib/probe-runtime.mjs";
import DRAPE_RIG from "./rigs/globe-clip-drape-pick.mjs";

const LON = -75.0;
const LAT = 40.0;
const HEIGHT = 2_000_000.0;

/** The drape scenes `--rigs` can name, keyed by rig id. */
export const DRAPE_SCENES = Object.freeze({ [DRAPE_RIG.id]: DRAPE_RIG });

/**
 * The drape scene a run takes, from the `--rigs` value, or `null` when
 * `--rigs` is absent (the DP-H44 legs run instead).
 *
 * @param {string|undefined} rigsOption The `--rigs` value, if any.
 * @returns {object|null} The rig.
 */
export function selectDrapeScene(rigsOption) {
  if (rigsOption === undefined) {
    return null;
  }
  const ids = rigsOption
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (ids.length !== 1) {
    throw new TypeError(
      `--rigs names one drape scene per run (got ${ids.length})`,
    );
  }
  const scene = DRAPE_SCENES[ids[0]];
  if (scene === undefined) {
    throw new TypeError(
      `--rigs: no drape scene "${ids[0]}" (this probe has: ${Object.keys(DRAPE_SCENES).join(", ")})`,
    );
  }
  return scene;
}

/**
 * The cell `lib/globe-clip-scene.mjs` stages one renderer's drape scene from:
 * the rig's page on the run's origin with the renderer in the query (the URL
 * `capture()` plans for a single-viewer page), the rig's viewport and settle,
 * and the capture seam's default timeouts. Pure.
 *
 * @param {object} input The scene and where it runs.
 * @param {object} input.rig The drape rig.
 * @param {string} input.renderer `webgl` or `webgpu`.
 * @param {string} input.origin The served build's origin.
 * @param {string} input.outputDirectory The run's output directory.
 * @param {number} input.run The run index.
 * @returns {object} The cell.
 */
export function drapeCellFor({ rig, renderer, origin, outputDirectory, run }) {
  const url = new URL(captureUrlFor({ rig, origin }));
  url.searchParams.set("renderer", renderer);
  const slot = `run${run}`;
  return {
    key: `${rig.id}|${renderer}|${slot}`,
    rigId: rig.id,
    renderer,
    slot,
    origin,
    url: url.href,
    pageKind: "single-viewer",
    selector: "canvas",
    viewport: { width: rig.viewport.width, height: rig.viewport.height },
    readiness: rig.readiness,
    navigationTimeoutMs: DEFAULT_NAVIGATION_TIMEOUT_MS,
    readinessTimeoutMs: DEFAULT_READINESS_TIMEOUT_MS,
    captureName: slot,
    outputDirectory: path.join(outputDirectory, rig.id, renderer),
  };
}

/**
 * Stages the drape scene on WebGL and then WebGPU, each in its own browser
 * context, and reads back what the cell body recorded beside each frame.
 *
 * @param {object} input The browser, origin, run, output directory and rig.
 * @returns {Promise<{webgl: object, webgpu: object}>} Per renderer: the
 *   frame's digest, what the page staged, the pick summaries and the error gate.
 */
async function runDrapeScene({ browser, origin, run, outputDirectory, rig }) {
  const cellWork = makeGlobeClipCellWork([rig]);
  const legs = {};
  for (const renderer of ["webgl", "webgpu"]) {
    const cell = drapeCellFor({ rig, renderer, origin, outputDirectory, run });
    const frame = await cellWork(cell, { browser, now: Date.now });
    const record = JSON.parse(
      fs.readFileSync(
        path.join(cell.outputDirectory, `${cell.captureName}.cell.json`),
        "utf8",
      ),
    );
    legs[renderer] = {
      frameSha256: frame.sha256,
      staged: record.staged,
      picks: record.picks,
      gate: record.gate,
    };
  }
  return legs;
}

async function runLeg(browser, origin, renderer) {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
  });
  try {
    return await measureLeg(context, origin, renderer);
  } finally {
    await context.close();
  }
}

async function measureLeg(context, origin, renderer) {
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(`PAGEERROR: ${e.message}`));
  await page.addInitScript(errorGateInit);

  await page.goto(
    `${origin}/Apps/CesiumViewer/index.html?renderer=${renderer}`,
    {
      waitUntil: "networkidle",
      timeout: 90000,
    },
  );
  await page.waitForFunction(() => !!window.viewer, { timeout: 90000 });
  await armWebGPUDevices(page);

  const out = await page.evaluate(
    async ({ LON, LAT, HEIGHT }) => {
      const C = await import("/Build/CesiumUnminified/index.js");
      const v = window.viewer;
      const scene = v.scene;
      v.terrainProvider = new C.EllipsoidTerrainProvider();
      v.camera.setView({
        destination: C.Cartesian3.fromDegrees(LON, LAT, HEIGHT),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
      const center = new C.Cartesian2(
        Math.floor(scene.canvas.clientWidth / 2),
        Math.floor(scene.canvas.clientHeight / 2),
      );
      const renderN = async (n) => {
        for (let i = 0; i < n; i++) {
          scene.render();
          await new Promise((r) => requestAnimationFrame(r));
        }
      };
      const describePick = (p) => {
        if (!C.defined(p)) return { defined: false };
        return {
          defined: true,
          isGlobe: p.primitive === scene.globe,
          primCtor: p.primitive?.constructor?.name ?? null,
          id: typeof p.id === "string" ? p.id : (p.id?.id ?? null),
        };
      };
      const pickStable = async () => {
        let last;
        for (let i = 0; i < 8; i++) {
          scene.render();
          const r = await scene.pickAsync(center, 3, 3);
          if (C.defined(r)) return describePick(r);
          last = r;
          await new Promise((rr) => requestAnimationFrame(rr));
        }
        return describePick(last);
      };

      await renderN(150);

      // ── A) pickable=false (default): globe NOT picked ──
      scene.globe.pickable = false;
      await renderN(3);
      const pickGlobeFalse = await pickStable();

      // ── B) pickable=false: foreground point IS pickable (regression guard) ──
      v.entities.add({
        id: "fg-point",
        position: C.Cartesian3.fromDegrees(LON, LAT, 500_000.0),
        point: {
          pixelSize: 40,
          color: C.Color.YELLOW,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
      await renderN(5);
      const pickPoint = await pickStable();
      v.entities.removeById("fg-point");
      await renderN(3);

      // ── C) pickable=true: globe IS picked ──
      scene.globe.pickable = true;
      await renderN(5);
      const pickGlobeTrue = await pickStable();

      return {
        rendererType: scene.context?.rendererType,
        pickGlobeFalse,
        pickPoint,
        pickGlobeTrue,
      };
    },
    { LON, LAT, HEIGHT },
  );

  const gate = await collectGateErrors(page);
  const gpuErrors = [
    ...gate.errors,
    ...(gate.deviceLost ? [gate.deviceLost] : []),
  ];
  return { ...out, errors: [...errors], gpuErrors };
}

function printLeg(name, leg) {
  console.log(`\n=== ${name} (${leg.rendererType}) ===`);
  console.log(`  pickable=false globe : ${JSON.stringify(leg.pickGlobeFalse)}`);
  console.log(`  pickable=false point : ${JSON.stringify(leg.pickPoint)}`);
  console.log(`  pickable=true  globe : ${JSON.stringify(leg.pickGlobeTrue)}`);
  console.log(
    `  console errors: ${leg.errors.length}  gpuErrors: ${leg.gpuErrors.length}`,
  );
  leg.errors.slice(0, 6).forEach((e) => console.log("   ERR:", e));
  leg.gpuErrors.slice(0, 4).forEach((e) => console.log("   ", e));
}
/**
 * The DP-H44 clauses over one run's two legs, with the original bars: on
 * WebGPU the default leaves the globe unpicked, a foreground point stays
 * pickable, `pickable=true` returns the globe, and there are no console or
 * validation errors; on WebGL the globe is never returned in either state, the
 * point is pickable, and there are no console errors.
 *
 * Pure and exported so `globe-probe-verdicts.spec.mjs` can drive every clause
 * without a browser.
 *
 * @param {Array<{run: number, webgl: object, webgpu: object}>} cells
 * @returns {Array<object>} Verdicts in the runtime's shape.
 */
export function evaluatePickH44(cells) {
  const verdicts = [];
  for (const { run, webgl, webgpu } of cells) {
    const suffix = `run${run}`;
    const pointOk = (leg) =>
      leg.pickPoint.defined === true && leg.pickPoint.id === "fg-point";
    verdicts.push(
      {
        id: `webgpu-default-unpickable/${suffix}`,
        claim: "WebGPU pickable=false does not return the globe",
        pass: !webgpu.pickGlobeFalse.isGlobe,
        detail: { pick: webgpu.pickGlobeFalse },
      },
      {
        id: `webgpu-foreground-point-pickable/${suffix}`,
        claim: "WebGPU foreground point pickable with pickable=false",
        pass: pointOk(webgpu),
        detail: { pick: webgpu.pickPoint },
      },
      {
        id: `webgpu-pickable-returns-globe/${suffix}`,
        claim: "WebGPU pickable=true returns the globe",
        pass:
          webgpu.pickGlobeTrue.defined === true &&
          webgpu.pickGlobeTrue.isGlobe === true,
        detail: { pick: webgpu.pickGlobeTrue },
      },
      {
        id: `webgpu-console-errors/${suffix}`,
        claim: `WebGPU console errors: ${webgpu.errors.length}`,
        pass: webgpu.errors.length === 0,
        detail: { errors: webgpu.errors.slice(0, 6) },
      },
      {
        id: `webgpu-validation-errors/${suffix}`,
        claim: `WebGPU validation errors: ${webgpu.gpuErrors.length}`,
        pass: webgpu.gpuErrors.length === 0,
        detail: { errors: webgpu.gpuErrors.slice(0, 4) },
      },
      {
        id: `webgl-never-returns-globe/${suffix}`,
        claim: "WebGL never returns the globe from scene.pick",
        pass: !webgl.pickGlobeFalse.isGlobe && !webgl.pickGlobeTrue.isGlobe,
        detail: { off: webgl.pickGlobeFalse, on: webgl.pickGlobeTrue },
      },
      {
        id: `webgl-foreground-point-pickable/${suffix}`,
        claim: "WebGL foreground point pickable",
        pass: pointOk(webgl),
        detail: { pick: webgl.pickPoint },
      },
      {
        id: `webgl-console-errors/${suffix}`,
        claim: `WebGL console errors: ${webgl.errors.length}`,
        pass: webgl.errors.length === 0,
        detail: { errors: webgl.errors.slice(0, 6) },
      },
    );
  }
  return verdicts;
}

/**
 * The drape scene's clauses over one run: each renderer staged the rig's
 * clipping planes and draped subjects; at every pick point both renderers'
 * modal answers are stable (`classifyPick` reads "hit") and WebGPU's equals
 * WebGL's; WebGL's answers are the ones the rig declares (`expectedPick`);
 * WebGPU reports no validation error and no device loss.
 *
 * Pure and exported so `globe-probe-verdicts.spec.mjs` can drive every clause
 * without a browser.
 *
 * @param {{run: number, rig: string, webgl: object, webgpu: object}} cell
 * @returns {Array<object>} Verdicts in the runtime's shape.
 */
export function evaluateDrapePick({ run, rig: rigId, webgl, webgpu }) {
  const rig = DRAPE_SCENES[rigId];
  const suffix = `run${run}`;
  const planes = rig.dials.clippingPlanes?.planes?.length ?? 0;
  const subjects = [
    ...(rig.dials.drape?.polygons ?? []),
    ...(rig.dials.drape?.polylines ?? []),
  ].map((subject) => subject.id);
  const verdicts = [];
  for (const [renderer, leg] of [
    ["webgl", webgl],
    ["webgpu", webgpu],
  ]) {
    verdicts.push({
      id: `${renderer}-drape-staged/${suffix}`,
      claim: `${renderer}: the page staged ${planes} clipping plane(s) and the subjects ${subjects.join(", ")}`,
      pass:
        leg.staged?.clippingPlaneCount === planes &&
        JSON.stringify(leg.staged?.subjects) === JSON.stringify(subjects),
      detail: { staged: leg.staged ?? null },
    });
  }
  const pickAt = (leg, id) =>
    (leg.picks ?? []).find((pick) => pick.id === id) ?? null;
  const brief = (pick) =>
    pick === null
      ? null
      : {
          modal: pick.modal,
          counts: pick.counts ?? null,
          stability: pick.stability,
        };
  for (const point of rig.dials.pickPoints ?? []) {
    const gl = pickAt(webgl, point.id);
    const gpu = pickAt(webgpu, point.id);
    verdicts.push({
      id: `drape-${point.id}-webgpu-answers-as-webgl/${suffix}`,
      claim: `${point.id}: WebGPU's stable pick answer equals WebGL's`,
      pass:
        gl?.stability === "hit" &&
        gpu?.stability === "hit" &&
        gpu.modal === gl.modal,
      detail: { webgl: brief(gl), webgpu: brief(gpu) },
    });
  }
  // WebGL's answers against the ones the rig declares: the positive control
  // that fails a run where neither renderer resolves a subject at all.
  const points = rig.dials.pickPoints ?? [];
  const undeclared = points
    .filter((point) => typeof point.expectedPick !== "string")
    .map((point) => point.id);
  const differs = points
    .filter((point) => {
      const gl = pickAt(webgl, point.id);
      return gl?.stability !== "hit" || gl.modal !== point.expectedPick;
    })
    .map((point) => ({
      id: point.id,
      expected: point.expectedPick ?? null,
      webgl: brief(pickAt(webgl, point.id)),
    }));
  verdicts.push({
    id: `webgl-drape-answers-as-declared/${suffix}`,
    claim:
      "WebGL's stable pick answer at every point is the rig's expectedPick",
    pass: points.length > 0 && undeclared.length === 0 && differs.length === 0,
    detail: { undeclared, differs },
  });
  const errors = webgpu.gate?.errors;
  verdicts.push({
    id: `webgpu-drape-validation-errors/${suffix}`,
    claim: `WebGPU validation errors on the drape scene: ${Array.isArray(errors) ? errors.length : "not read"}`,
    pass:
      Array.isArray(errors) && errors.length === 0 && !webgpu.gate.deviceLost,
    detail: {
      errors: Array.isArray(errors) ? errors.slice(0, 4) : null,
      deviceLost: webgpu.gate?.deviceLost ?? null,
    },
  });
  return verdicts;
}

/** The descriptor the shared runtime executes. */
export const descriptor = {
  name: "globe-pick-h44",
  title: "DP-H44 — opt-in WebGPU globe terrain picking (globe.pickable)",
  outputSubdirectory: "globe-pick-h44",
  // No JSON receipt was banked before the migration.
  receiptEnvelope: "runtime",
  // The CesiumViewer page and every in-page import here read this module.
  servedArtifacts: ["Build/CesiumUnminified/index.js"],
  args: {
    extraOptions: [{ flag: "--rigs", key: "rigs", kind: "string" }],
  },
  async cells({ browser, run, options, origin, outputDirectory }) {
    if (
      !options.renderers.includes("webgl") ||
      !options.renderers.includes("webgpu")
    ) {
      throw new ProbeRefusal(
        "renderer-unavailable",
        "DP-H44 judges the WebGPU opt-in against the WebGL reference leg, so " +
          `both renderers are required (got ${options.renderers.join(",")})`,
        { renderers: options.renderers },
      );
    }
    let drapeRig;
    try {
      drapeRig = selectDrapeScene(options.rigs);
    } catch (error) {
      throw new ProbeRefusal("rig-unknown", error.message, {
        rigs: options.rigs,
      });
    }
    if (drapeRig !== null) {
      const legs = await runDrapeScene({
        browser,
        origin,
        run,
        outputDirectory,
        rig: drapeRig,
      });
      for (const [renderer, leg] of Object.entries(legs)) {
        console.log(`\n=== ${drapeRig.id} (${renderer}) ===`);
        for (const pick of leg.picks) {
          console.log(`  ${pick.id}: ${pick.modal} (${pick.stability})`);
        }
        console.log(`  gpuErrors: ${leg.gate?.errors?.length ?? "not read"}`);
      }
      return [{ run, rig: drapeRig.id, kind: "drape", ...legs }];
    }
    const webgl = await runLeg(browser, origin, "webgl");
    const webgpu = await runLeg(browser, origin, "webgpu");
    printLeg("WebGL", webgl);
    printLeg("WebGPU", webgpu);
    return [{ run, webgl, webgpu }];
  },
  verdicts(cells) {
    return [
      ...evaluatePickH44(cells.filter((cell) => cell.kind !== "drape")),
      ...cells
        .filter((cell) => cell.kind === "drape")
        .flatMap((cell) => evaluateDrapePick(cell)),
    ];
  },
  receipt(cells, context) {
    for (const verdict of context.verdicts) {
      console.log(`  [${verdict.pass ? "PASS" : "FAIL"}] ${verdict.claim}`);
    }
    return { cells, verdicts: context.verdicts };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
