// Rig record for the shadow switch cells: the Cesium Milk Truck on the bare
// WGS84 ellipsoid under a low morning sun, its shadow in the WebGPU far
// cascade.
//
// @purpose Rig record for the landing switch cell E-SW-shadow-map and the WebGPU cascaded-shadow legs - the Cesium Milk Truck on the bare WGS84 ellipsoid with no imagery (offline page) at (-123.0744619, 44.0503706) over a grey ground, cascaded shadow maps asked for (`useCascadedShadowMaps`, a frame-sequence stage dial) and the shadow map left at its default (off), camera 20 m up and 52 m south looking north at pitch -30 deg so the truck and its shadow lie in cascade 3 (35.1 to 100.6 m along the view at the page's 0.1 m near plane), clock pinned to 2026-06-21T14:30:00Z (sun about 19 deg up, east-north-east), both renderers, 1280x720.
// @status ACTIVE
//
// WHAT IT IS FOR. The cascades act only while the shadow map is on, so this
// rig asks for them and leaves the shadow map to its switch cell: the off
// page of E-SW-shadow-map draws no shadow on either renderer, its on page
// draws the WebGPU cascaded shadow maps (and WebGL's own shadow map). A probe
// of the cascades lays `shadows: true` over this rig.
//
// THE SCENE. The page is CesiumViewer with `offline=true` (no world terrain,
// no base layer); the dials pin the ellipsoid, no imagery and a grey ground
// (the globe's base colour), so the only shadow caster is the truck and the
// only receivers are the truck and the flat ground. The truck (Cesium Milk
// Truck, about 3 m tall) stands with its base on the ellipsoid at
// (-123.0744619, 44.0503706), the framebuffer census truck's place. The clock
// is pinned to 2026-06-21T14:30:00Z: the sun is about 19 deg up at azimuth
// about 75 deg (east-north-east), so the truck's shadow falls about 9 m to the
// west-south-west, across the view at the truck's own depth.
//
// THE CASCADES. The camera stands 52 m south of the truck and 20 m up, looking
// north at pitch -30 deg; at 1280x720 the frustum's vertical field of view is
// 36 deg (60 deg on the wider axis). The WebGPU cascade split
// (WebGPUCSMRenderer computeVisibleGroundFar and computeSplits: four
// cascades, lambda 0.7, the camera frustum's near plane, far 1.1 times the
// farthest frame-corner ray that meets the ellipsoid) takes the near plane
// the page has: 0.1 m, which Scene.js sets on the camera while the
// logarithmic depth buffer is on (its default; these rigs leave it alone).
// The splits are then 8.0, 17.3, 35.1 and 100.6 m along the view (the last
// is 1.1 times the 91.4 m of the farthest corner ray). The truck is 55.0 m along the view and its shadow's far
// end 53.1 m, both in cascade 3; the bottom edge of the frame meets the
// ground 25.6 m along the view, and the truck stands about a quarter of the
// way down the frame. The pose keeps every frame corner below the horizon:
// from 20 m up at 16:9, a pitch above about -18 deg puts the top corners over
// the horizon, the split then ends at 1.1 times the bottom edge's distance,
// and only a strip at the bottom of the frame has any cascade.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-shadow-map`
// (lib/landing-switch-cells.mjs), on both renderers.

export default Object.freeze({
  id: "csm-truck-cascade3-pinned",
  tags: ["shadow"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "Cesium Milk Truck on the bare WGS84 ellipsoid (offline page: no terrain stream, no imagery, grey ground) at (-123.0744619, 44.0503706); cascaded shadow maps asked for, the shadow map at its default (off); camera 20 m up and 52 m south, heading north, pitch -30 deg, so the truck and its shadow lie in WebGPU cascade 3 (35.1-100.6 m along the view at the page's 0.1 m near plane); clock pinned to 2026-06-21T14:30:00Z; 1280x720, both renderers.",
  camera: Object.freeze({
    lon: -123.0744619,
    lat: 44.04990269,
    height: 20,
    heading: 0,
    pitch: -0.5235987755982988,
    roll: 0,
  }),
  clock: "2026-06-21T14:30:00Z",
  asset: "Apps/SampleData/models/CesiumMilkTruck/CesiumMilkTruck.glb",
  dials: Object.freeze({
    terrain: "ellipsoid",
    imagery: "none",
    pinClock: true,
    cameraInputs: false,
    globeBaseColor: "rgb(128,128,128)",
    useCascadedShadowMaps: true,
    model: Object.freeze({
      lon: -123.0744619,
      lat: 44.0503706,
      height: 0,
      heading: 0,
    }),
  }),
  viewport: Object.freeze({
    width: 1280,
    height: 720,
  }),
  readiness: Object.freeze({
    kind: "settleFrames",
    frames: 120,
  }),
});
