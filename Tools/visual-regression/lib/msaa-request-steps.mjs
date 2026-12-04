/**
 * The globe family's step sequence for an msaaSamples request ladder: add one
 * of each collection kind whose pipelines bake the scene's sample count, then
 * set each requested rate in turn and read back what the context took.
 * @purpose Globe-family steps for probe-texture-lifetime.mjs --scene msaa: add billboards, labels, point primitives, a polyline and a ground polyline at the rig's site, walk the rig's msaaSamples ladder (2, 3, 8), settle after each request and record the scene's value, the context's effective sample count and the WebGPU error gate's count so far; plus the pure judgement of one such cell.
 * @status ACTIVE
 *
 * WHY THESE COLLECTIONS. Each of them builds render pipelines whose
 * multisample count is the scene target's, read from the context; a count the
 * device does not support, or one that differs from the pass's attachments,
 * is a validation error in the frame that draws them. The set is the one
 * `probe-collections-msaa.mjs` spawned for 4x MSAA, copied here so the steps
 * are data-driven and run on the shared runtime.
 *
 * WHAT IS JUDGED, in Node (`judgeMsaaRequestCell`). WebGPU accepts sample
 * counts 1 and 4 only, so every request above 1 must leave the context at the
 * rig's `expectedSampleCount` (4), and the whole ladder must raise no WebGPU
 * error, uncaptured or scoped, and must not lose the device.
 *
 * @module Tools/visual-regression/lib/msaa-request-steps
 */

import { pageSetMsaaSamples } from "./globe-resize-steps.mjs";

/**
 * Add the collections at a site and look at them. Runs in the page.
 *
 * @param {{moduleUrl: string, site: {lon: number, lat: number,
 *   height: number}}} args
 * @returns {Promise<Record<string, number>>} How many of each were added.
 */
export async function pageAddMsaaCollections({ moduleUrl, site }) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const C = await import(moduleUrl);
  const scene = viewer.scene;
  const { lon, lat, height } = site;

  const image = document.createElement("canvas");
  image.width = 32;
  image.height = 32;
  const context2d = image.getContext("2d");
  context2d.fillStyle = "yellow";
  context2d.fillRect(0, 0, 32, 32);

  const billboards = scene.primitives.add(new C.BillboardCollection());
  const labels = scene.primitives.add(new C.LabelCollection());
  const points = scene.primitives.add(new C.PointPrimitiveCollection());
  for (let i = -1; i <= 1; i++) {
    billboards.add({
      position: C.Cartesian3.fromDegrees(lon + i * 0.001, lat, height),
      image,
      width: 24,
      height: 24,
    });
    labels.add({
      position: C.Cartesian3.fromDegrees(lon + i * 0.001, lat + 0.0005, height),
      text: `L${i}`,
      font: "16px sans-serif",
      fillColor: C.Color.WHITE,
    });
    points.add({
      position: C.Cartesian3.fromDegrees(lon + i * 0.001, lat - 0.0005, height),
      color: C.Color.CYAN,
      pixelSize: 8,
    });
  }
  const polylines = scene.primitives.add(new C.PolylineCollection());
  polylines.add({
    positions: C.Cartesian3.fromDegreesArrayHeights([
      lon - 0.002,
      lat + 0.001,
      height,
      lon + 0.002,
      lat + 0.001,
      height,
    ]),
    width: 3,
    material: C.Material.fromType("Color", { color: C.Color.MAGENTA }),
  });
  scene.groundPrimitives.add(
    new C.GroundPolylinePrimitive({
      geometryInstances: new C.GeometryInstance({
        geometry: new C.GroundPolylineGeometry({
          positions: C.Cartesian3.fromDegreesArray([
            lon - 0.003,
            lat - 0.001,
            lon + 0.003,
            lat - 0.001,
          ]),
          width: 4.0,
        }),
        attributes: {
          color: C.ColorGeometryInstanceAttribute.fromColor(
            new C.Color(1.0, 0.5, 0.0, 1.0),
          ),
        },
      }),
      appearance: new C.PolylineColorAppearance(),
      asynchronous: false,
    }),
  );
  viewer.camera.setView({
    destination: C.Cartesian3.fromDegrees(lon, lat - 0.005, height + 500),
    orientation: { pitch: C.Math.toRadians(-30) },
  });
  return {
    billboards: billboards.length,
    labels: labels.length,
    points: points.length,
    polylines: polylines.length,
    groundPrimitives: scene.groundPrimitives.length,
  };
}

/**
 * The scene's requested rate, the context's effective count and the error
 * gate so far. Runs in the page.
 *
 * @returns {{sceneMsaaSamples: number|null, contextMsaaSamples: number|null,
 *   gateErrors: number|null, deviceLost: unknown}}
 */
export function pageReadMsaaState() {
  const root = /** @type {any} */ (globalThis);
  const scene = root.viewer.scene;
  const gate = root.__webgpuGate;
  return {
    sceneMsaaSamples: scene.msaaSamples ?? null,
    contextMsaaSamples: scene.context?._msaaSamples ?? null,
    gateErrors: gate ? gate.errors.length : null,
    deviceLost: gate ? gate.deviceLost : null,
  };
}

/**
 * Add the collections, then walk the rig's msaaSamples ladder.
 *
 * @param {object} args
 * @param {{evaluate: Function}} args.page
 * @param {object} args.rig A rig carrying `dials.site`, `dials.msaaLadder`
 *   and `dials.settleFramesPerStep`.
 * @param {(frames: number) => Promise<unknown>} args.settle Renders that many
 *   frames in the page.
 * @param {string} [args.moduleUrl] The engine module the page serves.
 * @returns {Promise<{collections: Record<string, number>, before: object,
 *   steps: Array<object>}>} What each step requested and what the page held
 *   after it settled.
 */
export async function runMsaaRequestSteps({
  page,
  rig,
  settle,
  moduleUrl = "/Build/CesiumUnminified/index.js",
}) {
  const { site, msaaLadder, settleFramesPerStep } = rig.dials;
  const collections = await page.evaluate(pageAddMsaaCollections, {
    moduleUrl,
    site,
  });
  await settle(settleFramesPerStep);
  const before = await page.evaluate(pageReadMsaaState);
  const steps = [];
  for (const requested of msaaLadder) {
    await page.evaluate(pageSetMsaaSamples, { samples: requested });
    await settle(settleFramesPerStep);
    steps.push({ requested, ...(await page.evaluate(pageReadMsaaState)) });
  }
  return { collections, before, steps };
}

/**
 * Judge one msaa cell from its record: each request above 1 leaves the context
 * at the expected count, and the ladder raises no WebGPU error and keeps the
 * device. Pure.
 *
 * @param {{run: number, renderer: string, steps: {steps?: Array<object>},
 *   uncapturedErrors: {count: number, first: string[]}, scopedFaults:
 *   {count: number, first: string[]}, deviceLost: unknown}} record The cell's
 *   capture record.
 * @param {{dials: {msaaLadder: number[], expectedSampleCount: number}}} rig
 * @returns {Array<{id: string, claim: string, pass: boolean, detail: object}>}
 */
export function judgeMsaaRequestCell(record, rig) {
  const { msaaLadder, expectedSampleCount } = rig.dials;
  const steps = Array.isArray(record?.steps?.steps) ? record.steps.steps : [];
  const verdicts = msaaLadder.map((requested) => {
    const step = steps.find((s) => s.requested === requested);
    const effective = step?.contextMsaaSamples ?? null;
    return {
      id: `msaa-${requested}-effective-count-run${record.run}`,
      claim: `msaaSamples ${requested} on ${record.renderer}: the context's sample count is ${effective} (expected ${expectedSampleCount})`,
      pass: effective === expectedSampleCount,
      detail: { step: step ?? null },
    };
  });
  const uncaptured = record?.uncapturedErrors?.count ?? null;
  const scoped = record?.scopedFaults?.count ?? null;
  const deviceLost = record?.deviceLost ?? null;
  verdicts.push({
    id: `msaa-no-webgpu-error-run${record.run}`,
    claim: `msaaSamples ${msaaLadder.join(", ")} on ${record.renderer}: ${uncaptured} uncaptured and ${scoped} scoped WebGPU errors, device ${deviceLost ? "lost" : "kept"}`,
    pass: uncaptured === 0 && scoped === 0 && !deviceLost,
    detail: {
      uncaptured: record?.uncapturedErrors?.first ?? [],
      scoped: record?.scopedFaults?.first ?? [],
      deviceLost,
    },
  });
  return verdicts;
}
