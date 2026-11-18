/**
 * The landing stage's `flatQuads` dial: vertical quads of one flat colour,
 * opaque and unlit, built on the staged page and read back as one dial.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs): `QUAD_DIAL`, `buildFlatQuads` (self-contained, shipped into the page as `FLAT_QUADS_SOURCE`: one `Primitive` of `WallGeometry` quads with a flat, opaque `PerInstanceColorAppearance`, built synchronously, added to `scene.primitives`), the Node-side check `quadDialViolations` (the same validation against a stub namespace, so a dial the page would refuse is refused before a browser) and `applyQuadDial`, which records {requested, observed: {names}, applied, reason?}.
 * @status ACTIVE
 *
 * THE DIAL. `flatQuads` on a rig or a variant: a list of
 * `{name, positionsDegrees: [westLon, lat, eastLon, lat], minimumHeight,
 * maximumHeight, color: [r, g, b, 1]}`, each a wall from the west to the east
 * point between the two heights (metres), so a quad standing on a parallel
 * faces a camera that looks north or south. The quads are added after the
 * stage's own dials and stay for the page's life.
 *
 * WHY THIS APPEARANCE. `PerInstanceColorAppearance` with `flat: true` and
 * `translucent: false` draws each pixel whose centre the quad covers in the
 * instance colour, unlit, in the opaque pass (`translucent` defaults to true
 * and would send it to the translucent pass). Its vertex format is position
 * only, which the WebGPU renderer draws with its basic colour shader and WebGL
 * with the flat per-instance programs: no engine change is involved.
 *
 * FAILS CLOSED. An entry with a bad name, a position list that is not four
 * finite numbers with one latitude in [-90, 90] and the west point west of the
 * east one, heights that are not finite with the minimum below the maximum, or
 * a colour that is not four numbers in [0, 1] with alpha 1 throws a TypeError
 * before anything is added, so a rig typo never renders a different scene.
 *
 * @module Tools/visual-regression/lib/landing-quad-dial
 */

/** The dial's name on a rig or a variant. */
export const QUAD_DIAL = "flatQuads";

/**
 * PAGE SIDE (and the Node-side check, against a stub namespace). Builds the
 * quads `dials.flatQuads` declares as one primitive on `viewer.scene`.
 * Self-contained: everything it uses arrives in its arguments.
 *
 * @param {object} Cesium The Cesium module namespace.
 * @param {{scene: {primitives: {add: Function}}}} viewer
 * @param {{flatQuads: object[]}} dials
 * @returns {{primitive: object, names: string[]}}
 */
export function buildFlatQuads(Cesium, viewer, dials) {
  const quads = dials.flatQuads;
  if (!Array.isArray(quads) || quads.length === 0) {
    throw new TypeError("flatQuads must be a non-empty list");
  }
  const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
  const names = new Set();
  quads.forEach((q, i) => {
    const at = `flatQuads[${i}]`;
    if (q === null || typeof q !== "object") {
      throw new TypeError(`${at} must be an object`);
    }
    if (
      typeof q.name !== "string" ||
      q.name.length === 0 ||
      names.has(q.name)
    ) {
      throw new TypeError(`${at}.name must be a unique non-empty string`);
    }
    names.add(q.name);
    const p = q.positionsDegrees;
    if (
      !Array.isArray(p) ||
      p.length !== 4 ||
      !p.every(isNumber) ||
      p[1] !== p[3] ||
      Math.abs(p[1]) > 90 ||
      !(p[0] < p[2])
    ) {
      throw new TypeError(
        `${at}.positionsDegrees must be [westLon, lat, eastLon, lat] with one latitude in [-90, 90] and the west point west of the east`,
      );
    }
    if (
      !isNumber(q.minimumHeight) ||
      !isNumber(q.maximumHeight) ||
      !(q.minimumHeight < q.maximumHeight)
    ) {
      throw new TypeError(
        `${at}: minimumHeight and maximumHeight must be finite, the minimum below the maximum`,
      );
    }
    const c = q.color;
    if (
      !Array.isArray(c) ||
      c.length !== 4 ||
      !c.every((v) => isNumber(v) && v >= 0 && v <= 1) ||
      c[3] !== 1
    ) {
      throw new TypeError(
        `${at}.color must be four numbers in [0, 1] with alpha 1 (opaque)`,
      );
    }
  });
  const instances = quads.map(
    (q) =>
      new Cesium.GeometryInstance({
        id: q.name,
        geometry: Cesium.WallGeometry.fromConstantHeights({
          positions: Cesium.Cartesian3.fromDegreesArray(q.positionsDegrees),
          minimumHeight: q.minimumHeight,
          maximumHeight: q.maximumHeight,
          vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
        }),
        attributes: {
          color: Cesium.ColorGeometryInstanceAttribute.fromColor(
            new Cesium.Color(q.color[0], q.color[1], q.color[2], q.color[3]),
          ),
        },
      }),
  );
  const primitive = viewer.scene.primitives.add(
    new Cesium.Primitive({
      geometryInstances: instances,
      appearance: new Cesium.PerInstanceColorAppearance({
        flat: true,
        translucent: false,
      }),
      asynchronous: false,
    }),
  );
  return { primitive, names: quads.map((q) => q.name) };
}

/** `buildFlatQuads` as source, for `page.evaluate`. */
export const FLAT_QUADS_SOURCE = String(buildFlatQuads);

/** A namespace whose constructors build nothing: validation only. */
const STUB_NAMESPACE = Object.freeze({
  GeometryInstance: class {},
  WallGeometry: { fromConstantHeights: () => ({}) },
  Cartesian3: { fromDegreesArray: () => [] },
  PerInstanceColorAppearance: class {
    static FLAT_VERTEX_FORMAT = {};
  },
  ColorGeometryInstanceAttribute: { fromColor: () => ({}) },
  Color: class {},
  Primitive: class {},
});

const STUB_VIEWER = Object.freeze({
  scene: { primitives: { add: (primitive) => primitive } },
});

/**
 * PURE. What is wrong with a `flatQuads` dial; empty when nothing is.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function quadDialViolations(value) {
  try {
    buildFlatQuads(STUB_NAMESPACE, STUB_VIEWER, { flatQuads: value });
    return [];
  } catch (error) {
    return [
      `${QUAD_DIAL} (${String(error && error.message ? error.message : error)})`,
    ];
  }
}

/**
 * PAGE SIDE. Build the quads with the source the caller ships in.
 * Self-contained apart from its two arguments.
 *
 * @param {Function} build {@link buildFlatQuads}.
 * @param {{moduleUrl: string, flatQuads: object[]}} input
 * @returns {Promise<{requested: number, observed: object|undefined,
 *   applied: boolean, reason?: string}>}
 */
export async function pageBuildQuadDial(build, input) {
  const requested = Array.isArray(input.flatQuads) ? input.flatQuads.length : 0;
  try {
    const C = await import(input.moduleUrl);
    const built = build(C, globalThis.viewer, { flatQuads: input.flatQuads });
    return {
      requested,
      observed: { names: built.names },
      applied: built.names.length === requested,
      ...(built.names.length === requested
        ? {}
        : { reason: `${built.names.length} of ${requested} quads were built` }),
    };
  } catch (error) {
    return {
      requested,
      observed: undefined,
      applied: false,
      reason: `the quads were not built: ${String(error && error.message ? error.message : error)}`,
    };
  }
}

/**
 * NODE SIDE. Build a rig's quads on the page; the answer is the dial's
 * read-back entry.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, flatQuads: object[]}} input
 * @returns {Promise<object>}
 */
export function applyQuadDial(page, { moduleUrl, flatQuads }) {
  return page.evaluate(
    `(${pageBuildQuadDial})(${FLAT_QUADS_SOURCE}, ${JSON.stringify({ moduleUrl, flatQuads })})`,
  );
}

export default {
  FLAT_QUADS_SOURCE,
  QUAD_DIAL,
  applyQuadDial,
  buildFlatQuads,
  pageBuildQuadDial,
  quadDialViolations,
};
