// Rig record for the landing identity cells E-ID-tileset and
// E-ID-classification: the repository's sample 3D tileset on the bare
// ellipsoid, with a classification box over its centre.
//
// @purpose Rig record for the landing cells E-ID-tileset and E-ID-classification: the ten-building sample tileset (five batched tiles, additive refinement) at 75.61 W, 40.04 N on the WGS84 ellipsoid with no imagery, a translucent red ClassificationPrimitive box of 120 x 120 x 200 m over its centre classifying 3D tiles only, the camera 650 m south and 320 m up looking north at 23 degrees down, the clock pinned, 1280x720, both renderers.
// @status ACTIVE
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ID-tileset` and
// `--cells E-ID-classification`, through the subject dials of
// `lib/landing-subject-dials.mjs`. Each cell's control page lays `null` over
// the subject it measures (the tileset cell over both dials, the
// classification cell over the classification alone), so the probe's
// variant-control diff says how much of the frame the subject draws.
//
// THE DATA IS THE REPOSITORY'S. The tileset is the sample under
// `Apps/SampleData/Cesium3DTiles/Tilesets/Tileset/`, served by the build; the
// box is geometry built in the page. The ground is the ellipsoid and there is
// no imagery, so no frame waits on streamed tiles of the globe.
//
// THE CAMERA. The tileset's root region spans 400 m by 400 m about
// (-75.6120943, 40.0425306) from 0 to 88 m; the camera stands 650 m south of
// that centre at 320 m and looks north at the centre's 44 m height.

export default Object.freeze({
  id: "tileset-classification-pinned",
  tags: ["saved-view"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "The ten-building sample 3D tileset at 75.61 W, 40.04 N on the bare WGS84 ellipsoid with no imagery, a translucent red classification box of 120 by 120 by 200 m over its centre that colours 3D tiles only, seen from 650 m south and 320 m up looking north, clock pinned to 2026-06-21T18:00:00Z, 1280x720, both renderers.",
  camera: {
    lon: -75.6120943,
    lat: 40.0366721,
    height: 320,
    heading: 0,
    pitch: -0.401545,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: {
    terrain: "ellipsoid",
    imagery: "none",
    tileset: {
      url: "/Apps/SampleData/Cesium3DTiles/Tilesets/Tileset/tileset.json",
    },
    classification: {
      boxes: [
        {
          lon: -75.6120943,
          lat: 40.0425306,
          height: 44,
          dimensions: [120, 120, 200],
          color: [1, 0, 0, 0.6],
        },
      ],
    },
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 120,
  },
});
