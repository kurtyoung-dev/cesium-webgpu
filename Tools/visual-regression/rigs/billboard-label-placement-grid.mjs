// Rig record for a grid of billboards and labels that covers every horizontal
// and vertical origin and the other placement inputs, one sprite per cell.
//
// @purpose Rig record for the billboard and label placement cell: 31 sprites on an 8x4 grid over black, each anchored at its cell's centre 1,000 km in front of the camera, covering the twelve horizontal x vertical origins for billboards and for labels plus pixel offset, eye offset, size in metres, rotation, a non-uniform scale and a label background, captured on both renderers at 1280x720.
// @status ACTIVE
//
// WHO RENDERS IT. `probe-billboard-placement.mjs`, through the step module
// `lib/billboard-placement-scene.mjs`; the metric is
// `lib/metrics/sprite-placement.mjs`. This record holds only data.
//
// THE GRID. 8 columns x 4 rows of 160 x 180 CSS pixels. Each sprite sits on
// the pick ray through its cell's centre, `anchorDistance` metres from the
// camera, so its anchor projects to that centre on both renderers and the
// globe (hidden) plays no part. Sprites fill the cells in row-major order.
//
// THE SIZES. The camera's 60 degree horizontal field of view over 1280 CSS
// pixels gives about 1,108 pixels per radian, so at 1,000 km one pixel is
// about 902 m: an eye offset of (24,000, 12,000, 0) m moves its billboard
// about 27 px right and 13 px up, and a 28,880 x 14,440 m billboard in
// metres draws at about 32 x 16 px, the size of the pixel billboards. Every
// sprite with its inputs stays inside its cell.
//
// THE IMAGE. A solid white 32 x 16 canvas: not square, so an origin or a
// rotation applied to the wrong axis shows. The scaled billboard is drawn at
// 24 x 24 px before its scale of 1.5: x 0.75 and y 1.5 against the image, so
// a width or height that is dropped or swapped shows. Labels are white "Ag"
// (an ascender and a descender, so BASELINE and BOTTOM differ) in bold 24 px
// monospace.
//
// THE PASS BAR is the probe's (3 device pixels on every box edge); its reasons
// are in `probe-billboard-placement.mjs`.

export default Object.freeze({
  id: "billboard-label-placement-grid",
  tags: ["billboard"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "31 billboards and labels on an 8x4 grid over black, one per cell, covering every horizontal x vertical origin plus pixel offset, eye offset, size in metres, rotation, a non-uniform scale and a label background; nadir camera on (0, 0) from 10,000 km, anchors 1,000 km in front of it, 1280x720, both renderers.",
  camera: {
    lon: 0,
    lat: 0,
    height: 10000000,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: null,
  dials: {
    grid: { columns: 8, rows: 4 },
    anchorDistance: 1000000,
    image: { width: 32, height: 16 },
    font: "bold 24px monospace",
    text: "Ag",
    sprites: [
      { kind: "billboard", horizontalOrigin: "LEFT", verticalOrigin: "TOP" },
      { kind: "billboard", horizontalOrigin: "CENTER", verticalOrigin: "TOP" },
      { kind: "billboard", horizontalOrigin: "RIGHT", verticalOrigin: "TOP" },
      { kind: "billboard", horizontalOrigin: "LEFT", verticalOrigin: "CENTER" },
      {
        kind: "billboard",
        horizontalOrigin: "CENTER",
        verticalOrigin: "CENTER",
      },
      {
        kind: "billboard",
        horizontalOrigin: "RIGHT",
        verticalOrigin: "CENTER",
      },
      {
        kind: "billboard",
        horizontalOrigin: "LEFT",
        verticalOrigin: "BASELINE",
      },
      {
        kind: "billboard",
        horizontalOrigin: "CENTER",
        verticalOrigin: "BASELINE",
      },
      {
        kind: "billboard",
        horizontalOrigin: "RIGHT",
        verticalOrigin: "BASELINE",
      },
      { kind: "billboard", horizontalOrigin: "LEFT", verticalOrigin: "BOTTOM" },
      {
        kind: "billboard",
        horizontalOrigin: "CENTER",
        verticalOrigin: "BOTTOM",
      },
      {
        kind: "billboard",
        horizontalOrigin: "RIGHT",
        verticalOrigin: "BOTTOM",
      },
      {
        kind: "billboard",
        horizontalOrigin: "LEFT",
        verticalOrigin: "BOTTOM",
        pixelOffset: [20, 12],
      },
      {
        kind: "billboard",
        horizontalOrigin: "CENTER",
        verticalOrigin: "CENTER",
        eyeOffset: [24000, 12000, 0],
      },
      {
        kind: "billboard",
        horizontalOrigin: "RIGHT",
        verticalOrigin: "TOP",
        sizeInMeters: true,
        width: 28880,
        height: 14440,
      },
      {
        kind: "billboard",
        horizontalOrigin: "LEFT",
        verticalOrigin: "BOTTOM",
        rotation: 0.5235987755982988,
      },
      {
        kind: "billboard",
        horizontalOrigin: "RIGHT",
        verticalOrigin: "CENTER",
        width: 24,
        height: 24,
        scale: 1.5,
      },
      { kind: "label", horizontalOrigin: "LEFT", verticalOrigin: "TOP" },
      { kind: "label", horizontalOrigin: "CENTER", verticalOrigin: "TOP" },
      { kind: "label", horizontalOrigin: "RIGHT", verticalOrigin: "TOP" },
      { kind: "label", horizontalOrigin: "LEFT", verticalOrigin: "CENTER" },
      { kind: "label", horizontalOrigin: "CENTER", verticalOrigin: "CENTER" },
      { kind: "label", horizontalOrigin: "RIGHT", verticalOrigin: "CENTER" },
      { kind: "label", horizontalOrigin: "LEFT", verticalOrigin: "BASELINE" },
      { kind: "label", horizontalOrigin: "CENTER", verticalOrigin: "BASELINE" },
      { kind: "label", horizontalOrigin: "RIGHT", verticalOrigin: "BASELINE" },
      { kind: "label", horizontalOrigin: "LEFT", verticalOrigin: "BOTTOM" },
      { kind: "label", horizontalOrigin: "CENTER", verticalOrigin: "BOTTOM" },
      { kind: "label", horizontalOrigin: "RIGHT", verticalOrigin: "BOTTOM" },
      {
        kind: "label",
        horizontalOrigin: "LEFT",
        verticalOrigin: "BASELINE",
        pixelOffset: [8, -10],
        eyeOffset: [12000, 16000, 0],
      },
      {
        kind: "label",
        horizontalOrigin: "CENTER",
        verticalOrigin: "BOTTOM",
        showBackground: true,
      },
    ],
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 30,
  },
});
