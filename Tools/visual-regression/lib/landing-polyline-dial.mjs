/**
 * The landing stage's `polylines` dial: the polylines a rig declares, built on
 * the staged page by lib/polyline-rig-scene.mjs and read back as one dial.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs): `POLYLINE_DIAL`, the Node-side check of a rig's `polylines` (`polylineDialViolations`, which runs lib/polyline-rig-scene.mjs's own validation against a stub namespace, so a dial that stage would refuse is refused before a browser), and `applyPolylineDial`, which ships that stage's source into the page with the page's Cesium module and records {requested, observed: {collections, names}, applied, reason?}.
 * @status ACTIVE
 *
 * THE DIAL. `polylines` on a rig or a variant: the list lib/polyline-rig-scene.mjs
 * builds (`{name, collection, positionsDegreesHeights, width, material}` per
 * entry, a "PolylineCollection" or "BufferPolylineCollection", a "Color"
 * material). The collections are added to `scene.primitives` after the stage's
 * own dials and stay for the page's life.
 *
 * WHY THE STUB. buildPolylineRigScene validates every entry before it touches
 * the namespace it is given, and throws a TypeError for the first entry it
 * cannot build. Run against a namespace whose constructors do nothing, that
 * validation is the Node-side check, and it cannot drift from the page's.
 *
 * @module Tools/visual-regression/lib/landing-polyline-dial
 */

import {
  POLYLINE_RIG_SCENE_SOURCE,
  buildPolylineRigScene,
} from "./polyline-rig-scene.mjs";

/** The dial's name on a rig or a variant. */
export const POLYLINE_DIAL = "polylines";

/** A namespace whose constructors build nothing: validation only. */
const STUB_NAMESPACE = Object.freeze({
  PolylineCollection: class {
    add() {}
  },
  BufferPolylineCollection: class {
    add() {}
  },
  BufferPolylineMaterial: class {},
  Color: class {},
  Material: { fromType: () => ({}) },
  Cartesian3: { fromDegreesArrayHeights: () => [] },
});

const STUB_VIEWER = Object.freeze({
  scene: { primitives: { add() {}, remove() {} } },
});

/**
 * PURE. What is wrong with a `polylines` dial; empty when nothing is.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function polylineDialViolations(value) {
  try {
    buildPolylineRigScene(STUB_NAMESPACE, STUB_VIEWER, { polylines: value });
    return [];
  } catch (error) {
    return [
      `${POLYLINE_DIAL} (${String(error && error.message ? error.message : error)})`,
    ];
  }
}

/**
 * PAGE SIDE. Build the polylines with the stage source the caller ships in.
 * Self-contained apart from its two arguments.
 *
 * @param {Function} build lib/polyline-rig-scene.mjs's buildPolylineRigScene.
 * @param {{moduleUrl: string, polylines: object[]}} input
 * @returns {Promise<{requested: number, observed: object|undefined,
 *   applied: boolean, reason?: string}>}
 */
export async function pageBuildPolylineDial(build, input) {
  const requested = Array.isArray(input.polylines) ? input.polylines.length : 0;
  try {
    const C = await import(input.moduleUrl);
    const built = build(C, globalThis.viewer, { polylines: input.polylines });
    const names = built.collections.flatMap((c) => c.names);
    return {
      requested,
      observed: { collections: built.collections.length, names },
      applied: names.length === requested,
      ...(names.length === requested
        ? {}
        : { reason: `${names.length} of ${requested} polylines were built` }),
    };
  } catch (error) {
    return {
      requested,
      observed: undefined,
      applied: false,
      reason: `the polylines were not built: ${String(error && error.message ? error.message : error)}`,
    };
  }
}

/**
 * NODE SIDE. Build a rig's polylines on the page; the answer is the dial's
 * read-back entry.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, polylines: object[]}} input
 * @returns {Promise<object>}
 */
export function applyPolylineDial(page, { moduleUrl, polylines }) {
  return page.evaluate(
    `(${pageBuildPolylineDial})(${POLYLINE_RIG_SCENE_SOURCE}, ${JSON.stringify({ moduleUrl, polylines })})`,
  );
}
