// Globe family rig "height-query-exclusions": the ellipsoid globe with two small billboard Entities 300 m up, on which probe-height-query-exclusions asks scene.sampleHeight and scene.clampToHeight with an exclusion list and with two widths, on WebGL and WebGPU.
//
// @purpose Globe family rig "height-query-exclusions": the ellipsoid globe with two small billboard Entities 300 m up, on which probe-height-query-exclusions asks scene.sampleHeight and scene.clampToHeight with an exclusion list and with two widths, on WebGL and WebGPU.
// @status ACTIVE

export default Object.freeze({
  id: "height-query-exclusions",
  tags: ["globe"],
  page: null,
  renderers: ["webgl", "webgpu"],
  description:
    "The globe on the ellipsoid (the offline CesiumViewer page, which builds no base imagery layer and the ellipsoid terrain, so the page requests no online resource; grey base colour), sky hidden, seen straight down from 2,000 m over 105 W 40 N. Billboard A (8 px, white) sits 300 m above query point Q1; billboard B sits 300 m above a point 30 m east of query point Q2. Leg 1 asks sampleHeight and clampToHeight at Q1 excluding billboard A; leg 2 asks sampleHeight at Q2 with width 0.1 and with width 100, where only the wide offscreen ray reaches B (a 1x1 offscreen viewport rasterises a surface only under the ray, so a screen-space target beside the ray is what a width changes). No page renders this rig from its data yet; the probe builds it in the page.",
  camera: {
    lon: -105,
    lat: 40,
    height: 2000,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: null,
  dials: {
    hide: ["skyBox", "sun", "moon", "skyAtmosphere"],
    terrain: "ellipsoid",
    billboardPixels: 8,
    billboards: [
      { id: "height-query-billboard-a", lon: -105, lat: 40, height: 300 },
      {
        id: "height-query-billboard-b",
        // 30 m east of Q2 at 40 N: 30 / (6378137 * cos(40 deg)) radians.
        lon: -104.99611,
        lat: 40,
        height: 300,
      },
    ],
    queries: {
      q1: { lon: -105, lat: 40 },
      q2: { lon: -104.996462, lat: 40 },
      clampHeight: 2000,
      narrowWidth: 0.1,
      wideWidth: 100,
    },
    // Frames a WebGPU query may stay undefined while its readback lands.
    queryMaxFrames: 180,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 60,
    maxFrames: 600,
  },
});
