// Polyline family rig "polyline-entity-pick": two colour-material polyline Entities, which the entity layer batches into one PolylineColorAppearance Primitive, and one PolylineDash Entity on a PolylineMaterialAppearance Primitive, picked with scene.pickAsync by probe-polyline-appearance-pick --rigs polyline-entity-pick.
//
// @purpose Polyline family rig "polyline-entity-pick": two colour-material polyline Entities, which the entity layer batches into one PolylineColorAppearance Primitive, and one PolylineDash Entity on a PolylineMaterialAppearance Primitive, picked with scene.pickAsync by probe-polyline-appearance-pick --rigs polyline-entity-pick.
// @status ACTIVE

export default Object.freeze({
  id: "polyline-entity-pick",
  tags: ["polyline"],
  page: null,
  renderers: ["webgl", "webgpu"],
  description:
    "Three straight width-14 polyline Entities (arcType NONE) on black with the globe and sky hidden, on the offline CesiumViewer page (no base imagery layer, the ellipsoid terrain, no online request), seen straight down from 400 km: a red one at 34.6 N and a blue one at 35.4 N, both with a colour material so the entity layer puts them in one batched Primitive, and a yellow PolylineDash one at 35.0 N. The probe samples each colour class in the capture, asks scene.pickAsync at each sample, and asks once more at an empty pixel. No page renders this rig from its data yet; the probe builds it in the page.",
  camera: null,
  clock: null,
  dials: {
    kind: "entities",
    hide: ["globe", "skyBox", "sun", "moon", "skyAtmosphere"],
    entities: [
      {
        id: "polyline-entity-red",
        positionsDegrees: [-74.6, 34.6, -71.4, 34.6],
        width: 14,
        color: [1, 0, 0, 1],
      },
      {
        id: "polyline-entity-blue",
        positionsDegrees: [-74.6, 35.4, -71.4, 35.4],
        width: 14,
        color: [0, 0, 1, 1],
      },
      {
        id: "polyline-entity-dash",
        positionsDegrees: [-74.6, 35.0, -71.4, 35.0],
        width: 14,
        dash: { color: [1, 1, 0, 1], dashLength: 24 },
      },
    ],
    lookAt: {
      lon: -73,
      lat: 35,
      height: 0,
      headingDegrees: 0,
      pitchDegrees: -90,
      rangeMetres: 400000,
    },
    pick: {
      method: "async",
      samplesPerClass: 8,
      // A pixel well away from every line, as a fraction of the canvas.
      emptyFraction: [0.5, 0.06],
    },
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 120,
  },
});
