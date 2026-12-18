// Rig record for the far-cascade amortization cell: the Cesium Milk Truck on
// the bare WGS84 ellipsoid under a low morning sun, the shadow map and the
// WebGPU cascaded shadow maps both on, its shadow in the far cascade.
//
// @purpose Rig record for the landing cell E-CSM-amortize (lib/landing-csm-amortize-cells.mjs) - the scene of csm-truck-cascade3-pinned (the Cesium Milk Truck on the bare WGS84 ellipsoid with no imagery, offline page, at (-123.0744619, 44.0503706) over a grey ground, camera 20 m up and 52 m south looking north at pitch -30 deg so the truck and its shadow lie in WebGPU cascade 3, clock pinned to 2026-06-21T14:30:00Z) with the shadow map on (`shadows`) and the cascaded shadow maps on (`useCascadedShadowMaps`), both frame-sequence stage dials, the camera 12 m west of that rig's so the cell's 24 m pan east centres on the truck; WebGPU only, 1280x720.
// @status ACTIVE
//
// WHAT IT IS FOR. Scene#cascadedShadowMapAmortizeFarCascades acts only on
// frames drawn with cascades: the scene publishes it into the frame state
// only while the cascades are on in 3D (Scene.js, updateFrameState), and the
// cascade cast pass that reads it runs only while the shadow map is on and the
// cascade renderer exists (WebGPUContext executeShadowMapCastCommands). This
// rig turns both on and leaves the amortization switch to the cell's pages.
// WebGL ignores the switch, so the rig is WebGPU only.
//
// THE SCENE AND THE CASCADES. Those of csm-truck-cascade3-pinned: the truck
// (about 3 m tall) with its base on the ellipsoid, the sun about 19 deg up at
// azimuth about 75 deg so the shadow falls about 9 m to the west-south-west,
// and the cascade splits at 8.0, 17.3, 35.1 and 100.6 m along the view at the
// page's 0.1 m near plane (the logarithmic depth buffer left on), the truck
// 55 m along the view and its shadow in cascade 3. The camera stands 12 m west
// of that rig's (one metre is 1/80,139 deg of longitude here), so the truck
// starts 12 m east of the view's centre line; the cell's pan of 2 m a frame
// east for 12 frames ends 12 m west of it. At 55 m along the view the frame
// is about 64 m wide, so the truck and its shadow stay in the frame. A pan
// keeps the pose over the ground, so the splits do not move with it.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-CSM-amortize`
// (lib/landing-csm-amortize-cells.mjs), on WebGPU.

export default Object.freeze({
  id: "csm-amortize-truck-cascade3-pinned",
  tags: ["shadow"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgpu"],
  description:
    "Cesium Milk Truck on the bare WGS84 ellipsoid (offline page: no terrain stream, no imagery, grey ground) at (-123.0744619, 44.0503706); the shadow map and the WebGPU cascaded shadow maps on; camera 20 m up, 52 m south and 12 m west of the truck, heading north, pitch -30 deg (cascade 3 spans 35.1-100.6 m along the view at the page's 0.1 m near plane, the truck at 55 m); clock pinned to 2026-06-21T14:30:00Z; 1280x720, WebGPU only.",
  camera: Object.freeze({
    lon: -123.0746116,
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
