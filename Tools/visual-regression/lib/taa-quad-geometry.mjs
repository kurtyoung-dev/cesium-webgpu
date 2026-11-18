/**
 * Where a vertical object of a TAA rig lands on the screen of a level camera,
 * from the rig's geometry alone: the screen column of a point, the screen
 * extent of a bar and of a flat quad beside it, and the M1 a flat quad must
 * add at each camera heading.
 * @purpose Geometry piece for the TAA cells (lib/landing-taa-cells.mjs, judged by lib/landing-taa-verdicts.mjs): the WGS84 position of a point in degrees and metres, its east-north-up offset from a camera, its screen column for a level camera of a given heading and horizontal field of view (`screenColumn`), the bar and quad extents of one heading (`quadExtents`), and the expected M1 net growth of a frame (`expectedQuadGrowth`: each quad's screen width weighted by its bar's screen rows); pure arithmetic, no Cesium.
 * @status ACTIVE
 *
 * WHY IT IS KNOWN. A flat quad drawn opaque and unlit with MSAA 1 covers a
 * pixel exactly when the pixel's centre falls inside it, so a row of a quad
 * whose screen width is w covers floor or ceil of w pixels, w on average over
 * the sub-pixel places. The bar raster is the same on the quad page and on the
 * TAA-off reference, so M1's net growth over a bar's window is the quad's
 * covered pixels per row. A level camera keeps a vertical line vertical on
 * screen, so a row's count is the quad's width at that heading.
 *
 * THE PROJECTION. Cesium's perspective frustum takes its field of view on the
 * wider axis: for a frame wider than it is tall the focal length is
 * (width / 2) / tan(fov / 2) px. A level camera at heading psi (clockwise from
 * north) looks along (sin psi, cos psi) in its east and north; a point's
 * screen column is width / 2 + f (p . right) / (p . forward), right =
 * (cos psi, -sin psi), in px from the frame's left edge.
 *
 * @module Tools/visual-regression/lib/taa-quad-geometry
 */

/** WGS84 semi-major axis, m. */
const WGS84_A = 6378137;

/** WGS84 first eccentricity squared. */
const WGS84_E2 = 6.69437999014e-3;

const RADIANS = Math.PI / 180;

/**
 * Earth-centred position of a geodetic point. Pure.
 *
 * @param {number} lon Degrees.
 * @param {number} lat Degrees.
 * @param {number} height Metres above the ellipsoid.
 * @returns {[number, number, number]}
 */
export function ecefOf(lon, lat, height) {
  const l = lon * RADIANS;
  const p = lat * RADIANS;
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * Math.sin(p) ** 2);
  return [
    (n + height) * Math.cos(p) * Math.cos(l),
    (n + height) * Math.cos(p) * Math.sin(l),
    (n * (1 - WGS84_E2) + height) * Math.sin(p),
  ];
}

/**
 * The east, north and up offset of `point` from `camera`, in the camera's own
 * local frame. Pure.
 *
 * @param {{lon: number, lat: number, height: number}} camera
 * @param {{lon: number, lat: number, height: number}} point
 * @returns {{east: number, north: number, up: number}}
 */
export function enuOffset(camera, point) {
  const c = ecefOf(camera.lon, camera.lat, camera.height);
  const q = ecefOf(point.lon, point.lat, point.height);
  const d = [q[0] - c[0], q[1] - c[1], q[2] - c[2]];
  const l = camera.lon * RADIANS;
  const p = camera.lat * RADIANS;
  return {
    east: -Math.sin(l) * d[0] + Math.cos(l) * d[1],
    north:
      -Math.sin(p) * Math.cos(l) * d[0] -
      Math.sin(p) * Math.sin(l) * d[1] +
      Math.cos(p) * d[2],
    up:
      Math.cos(p) * Math.cos(l) * d[0] +
      Math.cos(p) * Math.sin(l) * d[1] +
      Math.sin(p) * d[2],
  };
}

/**
 * The focal length in px of a frame `width` px wide whose field of view
 * `fovDegrees` is taken on that axis. Pure.
 *
 * @param {number} width
 * @param {number} fovDegrees
 * @returns {number}
 */
export function focalLength(width, fovDegrees) {
  return width / 2 / Math.tan((fovDegrees * RADIANS) / 2);
}

/**
 * The screen column (px from the left edge) and the depth (m along the view)
 * of `point` for a level camera at `heading` radians. Pure.
 *
 * @param {{camera: object, width: number, fovDegrees: number}} view
 * @param {number} heading
 * @param {{lon: number, lat: number, height: number}} point
 * @returns {{x: number, depth: number}}
 */
export function screenColumn(view, heading, point) {
  const p = enuOffset(view.camera, point);
  const depth = p.east * Math.sin(heading) + p.north * Math.cos(heading);
  const across = p.east * Math.cos(heading) - p.north * Math.sin(heading);
  const f = focalLength(view.width, view.fovDegrees);
  return { x: view.width / 2 + (f * across) / depth, depth };
}

/**
 * One bar and the flat quad beside it at one heading: the bar's centre and
 * its trailing edge (`barHalfWidth` px east of the centre), the quad's near
 * and far columns, its width, and the bar's screen rows (the bar's height
 * span over its depth). Pure.
 *
 * @param {{camera: object, width: number, fovDegrees: number}} view
 * @param {number} heading
 * @param {{lon: number, lat: number, bottom: number, top: number,
 *   halfWidth: number, quad: {west: number, east: number}}} bar Degrees and
 *   metres; `quad.west` and `quad.east` are the quad's longitudes.
 * @returns {{centre: number, edge: number, near: number, far: number,
 *   width: number, rows: number}}
 */
export function quadExtents(view, heading, bar) {
  const f = focalLength(view.width, view.fovDegrees);
  const centre = screenColumn(view, heading, {
    lon: bar.lon,
    lat: bar.lat,
    height: bar.bottom,
  });
  const near = screenColumn(view, heading, {
    lon: bar.quad.west,
    lat: bar.lat,
    height: bar.bottom,
  }).x;
  const far = screenColumn(view, heading, {
    lon: bar.quad.east,
    lat: bar.lat,
    height: bar.bottom,
  }).x;
  const low = enuOffset(view.camera, {
    lon: bar.lon,
    lat: bar.lat,
    height: bar.bottom,
  });
  const high = enuOffset(view.camera, {
    lon: bar.lon,
    lat: bar.lat,
    height: bar.top,
  });
  return {
    centre: centre.x,
    edge: centre.x + bar.halfWidth,
    near,
    far,
    width: far - near,
    rows: (f * (high.up - low.up)) / centre.depth,
  };
}

/**
 * The M1 net growth a frame's flat quads must add at `heading`: each quad's
 * screen width, weighted by its bar's rows (M1 is a mean over the bars' rows).
 * Pure.
 *
 * @param {{camera: object, width: number, fovDegrees: number}} view
 * @param {number} heading
 * @param {object[]} bars As {@link quadExtents}.
 * @returns {number} px.
 */
export function expectedQuadGrowth(view, heading, bars) {
  let rows = 0;
  let sum = 0;
  for (const bar of bars) {
    const q = quadExtents(view, heading, bar);
    rows += q.rows;
    sum += q.rows * q.width;
  }
  return sum / rows;
}

export default {
  ecefOf,
  enuOffset,
  expectedQuadGrowth,
  focalLength,
  quadExtents,
  screenColumn,
};
