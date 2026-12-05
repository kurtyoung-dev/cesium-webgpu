#!/usr/bin/env node
// Probe: scene.sampleHeight and scene.clampToHeight honour objectsToExclude
// and width on WebGPU as on WebGL, on the shared runtime.
// @purpose Height-query parity probe on the shared runtime: on rig height-query-exclusions, both renderers answer sampleHeight and clampToHeight with an exclusion list (leg 1, WebGPU within 1 m of WebGL) and sampleHeight at widths 0.1 and 100 (leg 2, WebGL's own two-width delta quoted first, then WebGPU's delta held to it).
// @status ACTIVE
// @runtime lib/probe-runtime.mjs
//
// WHAT IT ASKS. The rig puts a small billboard 300 m above query point Q1 and
// another 300 m above a point 30 m east of query point Q2, on the ellipsoid
// globe. Leg 1: sampleHeight(Q1) without and with [billboard A], and
// clampToHeight(Q1 at 2,000 m, [billboard A]); WebGL's own pair is quoted
// first (it must differ by more than 10 m, or the leg cannot discriminate),
// then WebGPU's excluded answers must lie within 1 m of WebGL's. Leg 2:
// sampleHeight(Q2) at width 0.1 and at width 100; WebGL's delta is quoted
// first (more than 10 m), then WebGPU's delta must be at least WebGL's less
// the leg-1 tolerance of 1 m.
//
// HOW IT WAITS. WebGL answers synchronously. On WebGPU a query that excludes
// objects or sets a width casts the offscreen ray and is undefined until its
// readback lands, and a plain query reads back the live view; the page asks
// each query once per rendered frame until it is defined, for at most the
// rig's queryMaxFrames, and records how many frames it took. An answer to such
// a query is served only while its ray was launched at most two rendered
// frames ago, and an excluded hit takes two rays in turn, so with a readback of
// about a frame a query asked every frame can stay undefined throughout. A
// WebGPU query that never answered was not measured: its leg reports NOT RUN
// (and the run still exits non-zero), never PASS.
//
// The probe declares cells; the browser, the origin, the served-build
// preflight, the Edge slot, the deadline and the receipt belong to the runtime.
//
// Usage: node server.js --port 8094 --serve-built   (separate terminal, once)
//        node Tools/visual-regression/probe-height-query-exclusions.mjs
// Out:   Tools/visual-regression/output/height-query-exclusions/

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { buildPerformanceViewerUrl } from "./lib/performance-viewer-url.mjs";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { verdictResultLabel } from "./lib/probe-refusal.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import rig from "./rigs/height-query-exclusions.mjs";

/** The scene this probe builds and queries. */
export const RIG = rig;

/**
 * The page each backend loads: the CesiumViewer on its offline startup, which
 * builds the viewer with no base imagery layer and the ellipsoid terrain, so
 * the page requests no online resource before the scene is built.
 *
 * @param {string} origin The served build's origin.
 * @param {string} renderer `webgl` or `webgpu`.
 * @returns {string} The page URL.
 */
export function viewerPageUrl(origin, renderer) {
  return buildPerformanceViewerUrl(
    `${origin}/Apps/CesiumViewer/index.html`,
    renderer,
  ).href;
}

/** Leg 1: WebGPU's excluded answers lie within this many metres of WebGL's. */
export const PARITY_TOLERANCE_M = 1;

/** A leg discriminates only when WebGL's own pair differs by more than this. */
export const DISCRIMINATING_DELTA_M = 10;

/** The console noise the polyline and globe probes filter. */
export const KNOWN_NOISE = /AtmosphereLUT|default layout|atmosphereLUT/;

/** The canvas the scene draws into; the CesiumViewer page has exactly one. */
const SCENE_CANVAS = ".cesium-widget canvas";

/**
 * A bound on one backend's work: page load (90 s), the wait for
 * `window.viewer` (90 s), the settle loop and the five queries at most half a
 * second per frame, and the capture (30 s). A ceiling, not a measurement.
 */
const BACKEND_BUDGET_MS =
  90_000 +
  90_000 +
  (rig.readiness.maxFrames + 5 * rig.dials.queryMaxFrames) * 500 +
  30_000;

/**
 * Builds the rig's scene in the page, settles it, and asks the five height
 * queries. Self-contained: `page.evaluate` ships this function's SOURCE, so
 * everything it reads arrives in `data`.
 *
 * @param {object} page Playwright page.
 * @returns {Promise<object>} `{ready, frames, sampleHeightSupported, results}`.
 */
async function measureHeightQueries(page) {
  return page.evaluate(
    async (data) => {
      const C = await import("/Build/CesiumUnminified/index.js");
      const v = window.viewer,
        s = v.scene;
      const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
      for (const name of data.hide) {
        if (s[name]) s[name].show = false;
      }
      v.imageryLayers.removeAll();
      s.globe.baseColor = C.Color.GRAY;
      s.terrainProvider = new C.EllipsoidTerrainProvider();

      const size = data.billboardPixels;
      const image = document.createElement("canvas");
      image.width = size;
      image.height = size;
      const g = image.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, size, size);
      const entities = {};
      for (const b of data.billboards) {
        entities[b.id] = v.entities.add({
          id: b.id,
          position: C.Cartesian3.fromDegrees(b.lon, b.lat, b.height),
          billboard: { image, width: size, height: size },
        });
      }

      const cam = data.camera;
      v.camera.setView({
        destination: C.Cartesian3.fromDegrees(cam.lon, cam.lat, cam.height),
        orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
      });
      let frames = 0;
      while (
        frames < data.maxFrames &&
        (frames < data.frames || !s.globe.tilesLoaded)
      ) {
        s.render();
        await nextFrame();
        frames++;
      }

      const ask = async (query) => {
        for (let f = 0; f < data.queryMaxFrames; f++) {
          const value = query();
          if (value !== undefined) {
            return { value, frames: f, answered: true };
          }
          s.render();
          await nextFrame();
        }
        return { value: null, frames: data.queryMaxFrames, answered: false };
      };
      const q = data.queries;
      const at = (point) => C.Cartographic.fromDegrees(point.lon, point.lat);
      const excludeA = [entities[data.billboards[0].id]];
      const results = {
        sampleBare: await ask(() => s.sampleHeight(at(q.q1))),
        // A new array each call: the same members, as an application would.
        sampleExcluded: await ask(() =>
          s.sampleHeight(at(q.q1), [...excludeA]),
        ),
        clampExcluded: await ask(() => {
          const clamped = s.clampToHeight(
            C.Cartesian3.fromDegrees(q.q1.lon, q.q1.lat, q.clampHeight),
            [...excludeA],
          );
          return clamped === undefined
            ? undefined
            : [clamped.x, clamped.y, clamped.z];
        }),
        sampleNarrow: await ask(() =>
          s.sampleHeight(at(q.q2), undefined, q.narrowWidth),
        ),
        sampleWide: await ask(() =>
          s.sampleHeight(at(q.q2), undefined, q.wideWidth),
        ),
      };
      return {
        ready: s.globe.tilesLoaded === true,
        frames,
        sampleHeightSupported: s.sampleHeightSupported === true,
        results,
      };
    },
    {
      ...rig.dials,
      camera: rig.camera,
      frames: rig.readiness.frames,
      maxFrames: rig.readiness.maxFrames,
    },
  );
}

/**
 * One backend: a fresh browser context, the viewer chrome removed, the scene
 * built and queried, one element capture for the record.
 *
 * @param {object} options Inputs.
 * @returns {Promise<{res: object, errs: string[]}>} The backend's record.
 */
async function runBackend({
  browser,
  origin,
  renderer,
  run,
  outputDirectory,
  captures,
}) {
  const context = await browser.newContext({ viewport: { ...rig.viewport } });
  try {
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page, {
      filter: (record) =>
        record.type === "error" || record.type === "pageerror",
    });
    await page.goto(viewerPageUrl(origin, renderer), {
      waitUntil: "networkidle",
      timeout: 90000,
    });
    await page.waitForFunction(() => !!window.viewer, null, {
      timeout: 90000,
    });
    const strip = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
    if (strip.leftovers.length > 0) {
      throw new ProbeRefusal(
        "viewer-chrome-over-canvas",
        `${rig.id}/${renderer}: elements still overlap the scene canvas after the widget strip (${strip.leftovers.join(", ")}), so an element capture would score them`,
        { rig: rig.id, renderer, ...strip },
      );
    }
    const res = await measureHeightQueries(page);
    await captureElement({
      page,
      selector: SCENE_CANVAS,
      name: `${rig.id}-${renderer}-run${run}`,
      outputDirectory,
      captures,
    });
    const errs = [...diagnostics.console, ...diagnostics.errors]
      .sort((a, b) => a.seq - b.seq)
      .map((record) =>
        record.type === "pageerror" ? `PAGEERR:${record.text}` : record.text,
      );
    return {
      res,
      errs: errs.filter((e) => !KNOWN_NOISE.test(e)),
      widgetsRemoved: strip.removed,
    };
  } finally {
    await context.close();
  }
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Whether the page asked a query for its whole budget and never got an answer. */
function unanswered(result) {
  return result.answered === false || result.value === null;
}

/**
 * Marks a WebGPU verdict NOT RUN when one of its queries never answered: no
 * value was read, so the leg was not measured. It stays a non-pass, so the run
 * still exits non-zero, and it can never be reported as PASS.
 *
 * @param {{pass: boolean, detail: object}} verdict The verdict.
 * @param {...{value: unknown, answered?: boolean}} results Its WebGPU queries.
 * @returns {object} The verdict.
 */
function notRunWhenUnanswered(verdict, ...results) {
  if (results.some(unanswered)) {
    verdict.pass = false;
    verdict.notRun = true;
    verdict.detail.neverAnswered = true;
  }
  return verdict;
}

/**
 * The probe's checks over one run, pure and exported so
 * `height-query-exclusions-verdicts.spec.mjs` can drive it. WebGL's own
 * deltas are quoted before WebGPU is judged against them, and a leg whose
 * WebGL pair does not discriminate fails as such rather than passing vacuously.
 * A WebGPU leg whose query never answered is NOT RUN, never PASS.
 *
 * @param {{webgpu: {res: object, errs: string[]}, webgl: {res: object, errs: string[]}}} run One run's results.
 * @returns {Array<{id: string, claim: string, pass: boolean, notRun?: boolean, detail: object}>} Verdicts.
 */
export function evaluateHeightQueries({ webgpu, webgl }) {
  const gl = webgl.res.results;
  const gpu = webgpu.res.results;
  const verdicts = [];

  const glExclusionDelta =
    isNumber(gl.sampleBare.value) && isNumber(gl.sampleExcluded.value)
      ? gl.sampleBare.value - gl.sampleExcluded.value
      : null;
  verdicts.push({
    id: "leg1-webgl-exclusion-quoted",
    claim: `WebGL quoted first: excluding billboard A changes sampleHeight(Q1) by more than ${DISCRIMINATING_DELTA_M} m`,
    pass:
      glExclusionDelta !== null &&
      Math.abs(glExclusionDelta) > DISCRIMINATING_DELTA_M,
    detail: {
      bare: gl.sampleBare.value,
      excluded: gl.sampleExcluded.value,
      delta: glExclusionDelta,
    },
  });
  verdicts.push(
    notRunWhenUnanswered(
      {
        id: "leg1-sample-excluded",
        claim: `WebGPU sampleHeight(Q1, [billboard A]) within ${PARITY_TOLERANCE_M} m of WebGL`,
        pass:
          isNumber(gpu.sampleExcluded.value) &&
          isNumber(gl.sampleExcluded.value) &&
          Math.abs(gpu.sampleExcluded.value - gl.sampleExcluded.value) <=
            PARITY_TOLERANCE_M,
        detail: {
          webgpu: gpu.sampleExcluded,
          webgl: gl.sampleExcluded.value,
        },
      },
      gpu.sampleExcluded,
    ),
  );
  const clampOk =
    Array.isArray(gpu.clampExcluded.value) &&
    Array.isArray(gl.clampExcluded.value);
  verdicts.push(
    notRunWhenUnanswered(
      {
        id: "leg1-clamp-excluded",
        claim: `WebGPU clampToHeight(Q1, [billboard A]) within ${PARITY_TOLERANCE_M} m of WebGL`,
        pass:
          clampOk &&
          distance(gpu.clampExcluded.value, gl.clampExcluded.value) <=
            PARITY_TOLERANCE_M,
        detail: {
          webgpu: gpu.clampExcluded,
          webgl: gl.clampExcluded.value,
          metres: clampOk
            ? distance(gpu.clampExcluded.value, gl.clampExcluded.value)
            : null,
        },
      },
      gpu.clampExcluded,
    ),
  );

  const glWidthDelta =
    isNumber(gl.sampleWide.value) && isNumber(gl.sampleNarrow.value)
      ? gl.sampleWide.value - gl.sampleNarrow.value
      : null;
  const gpuWidthDelta =
    isNumber(gpu.sampleWide.value) && isNumber(gpu.sampleNarrow.value)
      ? gpu.sampleWide.value - gpu.sampleNarrow.value
      : null;
  verdicts.push({
    id: "leg2-webgl-width-quoted",
    claim: `WebGL quoted first: sampleHeight(Q2) at width 100 and 0.1 differ by more than ${DISCRIMINATING_DELTA_M} m`,
    pass: glWidthDelta !== null && glWidthDelta > DISCRIMINATING_DELTA_M,
    detail: {
      narrow: gl.sampleNarrow.value,
      wide: gl.sampleWide.value,
      delta: glWidthDelta,
    },
  });
  verdicts.push(
    notRunWhenUnanswered(
      {
        id: "leg2-width",
        claim: `WebGPU's two-width delta at Q2 is at least WebGL's, less ${PARITY_TOLERANCE_M} m`,
        pass:
          glWidthDelta !== null &&
          gpuWidthDelta !== null &&
          gpuWidthDelta >= glWidthDelta - PARITY_TOLERANCE_M,
        detail: {
          webgpuNarrow: gpu.sampleNarrow,
          webgpuWide: gpu.sampleWide,
          webgpuDelta: gpuWidthDelta,
          webglDelta: glWidthDelta,
        },
      },
      gpu.sampleNarrow,
      gpu.sampleWide,
    ),
  );
  verdicts.push({
    id: "webgpu-no-new-errors",
    claim: "no NEW webgpu errors (AtmosphereLUT filtered)",
    pass: webgpu.errs.length === 0,
    detail: { errors: webgpu.errs.slice(0, 4) },
  });
  return verdicts;
}

/** The descriptor the shared runtime executes. */
export const descriptor = {
  name: "height-query-exclusions",
  title:
    "AR-764: sampleHeight / clampToHeight honour objectsToExclude and width on WebGPU",
  outputSubdirectory: "height-query-exclusions",
  receiptEnvelope: "runtime",
  servedArtifacts: ["Build/CesiumUnminified/index.js"],
  workBudgetMs: () => 2 * BACKEND_BUDGET_MS,
  async cells({ browser, run, options, origin, outputDirectory, captures }) {
    if (
      !options.renderers.includes("webgl") ||
      !options.renderers.includes("webgpu")
    ) {
      throw new ProbeRefusal(
        "renderer-pair-required",
        `the legs quote WebGL before judging WebGPU, so both renderers are required (got ${options.renderers.join(",")})`,
        { renderers: options.renderers },
      );
    }
    const shared = { browser, origin, run, outputDirectory, captures };
    const webgl = await runBackend({ ...shared, renderer: "webgl" });
    const webgpu = await runBackend({ ...shared, renderer: "webgpu" });
    for (const [name, backend] of [
      ["webgl", webgl],
      ["webgpu", webgpu],
    ]) {
      if (!backend.res.sampleHeightSupported) {
        throw new ProbeRefusal(
          "sample-height-unsupported",
          `${name}: scene.sampleHeightSupported is false, so the queries cannot be asked`,
          { renderer: name },
        );
      }
    }
    console.log("WEBGL :", JSON.stringify(webgl.res));
    console.log("WEBGPU:", JSON.stringify(webgpu.res));
    console.log("  errs:", webgpu.errs.slice(0, 4));
    return [{ run, webgpu, webgl }];
  },
  verdicts(cells) {
    return cells.flatMap((cell) =>
      evaluateHeightQueries(cell).map((verdict) => ({
        ...verdict,
        id: `${verdict.id}/run${cell.run}`,
      })),
    );
  },
  receipt(cells, context) {
    for (const verdict of context.verdicts) {
      console.log(`  [${verdictResultLabel(verdict)}] ${verdict.claim}`);
    }
    return { rig: rig.id, cells, verdicts: context.verdicts };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
