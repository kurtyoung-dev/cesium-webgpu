// Rig record for the shadow switch cells: the Cesium Milk Truck on the bare
// WGS84 ellipsoid under a low morning sun, its shadow in the WebGPU far
// cascade.
//
// @purpose Rig record for the landing switch cell E-SW-csm - the scene of csm-truck-cascade3-pinned (the Cesium Milk Truck on the bare WGS84 ellipsoid, offline, grey ground, camera 20 m up and 52 m south at pitch -30 deg, clock pinned to 2026-06-21T14:30:00Z) with the shadow map on (`shadows`, a frame-sequence stage dial) and the cascaded shadow maps left at their default (off), both renderers, 1280x720.
// @status ACTIVE
//
// WHAT IT IS FOR. The cascaded shadow maps' switch pair needs a page whose
// shadow map is on and whose cascades are off: the off page of E-SW-csm
// draws the single shadow map, its on page the four cascades, and the
// on page is the one whose renderer statistics carry `csmShadows`.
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
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-csm`
// (lib/landing-switch-cells.mjs), on WebGPU (the switch's renderer).

export default Object.freeze({
  id: "shadow-truck-cascade3-pinned",
  tags: ["shadow"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "Cesium Milk Truck on the bare WGS84 ellipsoid (offline page: no terrain stream, no imagery, grey ground) at (-123.0744619, 44.0503706); the shadow map on, cascaded shadow maps at their default (off); camera 20 m up and 52 m south, heading north, pitch -30 deg (WebGPU cascade 3 spans 35.1-100.6 m along the view at the page's 0.1 m near plane, the truck at 55 m); clock pinned to 2026-06-21T14:30:00Z; 1280x720, both renderers.",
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
    shadows: true,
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
