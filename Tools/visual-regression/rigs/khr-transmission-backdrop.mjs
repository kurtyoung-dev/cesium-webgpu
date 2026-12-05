// Rig record for the transmission family: a glass cube (KHR_materials_
// transmission with KHR_materials_volume, alpha mode OPAQUE) standing on the
// flat WGS84 ellipsoid, seen straight down, over a ground of one flat colour.
//
// @purpose Rig record for the WebGPU transmissive list of the frustum loop - the TestKhrVolume glass cube (40 m, transmission 1, OPAQUE, so it draws in Pass.OPAQUE) on the bare WGS84 ellipsoid with no imagery (offline page), ground the globe's base colour rgb(128,128,128), ground atmosphere and globe lighting off, TAA and FXAA off, a nadir camera 200 m up over the cube, both renderers, 960x540; the subject of the E-KHR-transmission cell (lib/landing-transmission-cells.mjs).
// @status ACTIVE
//
// WHAT IT IS FOR. A transmissive surface in Pass.OPAQUE samples a capture of
// the scene drawn before it. The frustum loop holds such a command out of the
// opaque pass and draws it after a capture taken in the same frame, together
// with the commands that must stay ordered against it (its model's silhouette,
// and the opaque commands that write no depth and follow it, such as labels).
// The cell over this rig shows four things in the frame: the glass shows a
// change of the ground behind it in the frame the ground changes; a silhouetted
// glass draws its silhouette only as a rim; a label in front of the glass stays
// on top of it; and a frame without glass is the base build's, byte for byte.
//
// THE ASSET. `TestKhrVolume.gltf` is a unit cube ([-0.5, 0.5] on each axis)
// with one material, `TintedGlass`: transmission 1, alpha mode OPAQUE (the
// glTF default), roughness 0, volume thickness 2 and attenuation colour
// (0.2, 0.8, 0.4) over 5, so the refracted backdrop passes at
// colour^(2/5) = (0.53, 0.91, 0.69) per channel. `TestKhrTransmission.gltf` is
// alpha-blended (BLEND), so it draws in Pass.TRANSLUCENT, which has its own
// capture; it is not this rig's subject. The cube is placed at scale 40 with
// its centre 20 m up, so it stands on the ellipsoid, 40 m on a side.
//
// THE FRAME. The camera is 200 m above the cube's centre, pitched straight
// down, heading north. The cube's top face (40 m up, 160 m from the camera)
// projects through the 60 degree horizontal field of view to a square of about
// 208 px centred in the 960x540 frame (x 376-584, y 166-374); the side walls
// lie inside it. The cell finds the footprint from its frames (the glass page
// against the page without the model) rather than from these numbers, which
// are the reason the frame is laid out this way: the footprint is far from
// the frame's edges and from the ground patch the cell reads (x 4-20 %, y
// 6-26 % of the frame).
//
// THE GROUND IS ONE COLOUR. The page is CesiumViewer with `offline=true`: no
// world terrain, no base layer. With `imagery: "none"` the ground is the
// globe's base colour, set here through the stage's own `globeBaseColor`;
// ground atmosphere and globe lighting off keep it flat across the frame, so a
// change of the base colour moves every ground pixel by the same amount. The
// cell's change page switches the colour between two frames through the frame
// sequence's change dial of the same name (lib/frame-sequence-dials.mjs).
//
// NOTHING TEMPORAL. TAA would blend each frame with its history and spread a
// one-frame change over many frames; it is off, and so is FXAA. MSAA and HDR
// keep the page's defaults, the configuration the transmissive list runs in.
// The clock is pinned to the June solstice at 18:00 UTC.

export default Object.freeze({
  id: "khr-transmission-backdrop",
  tags: ["transmission"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "TestKhrVolume glass cube (transmission 1, alpha mode OPAQUE), 40 m on a side, standing on the bare WGS84 ellipsoid (offline page: no terrain stream, no imagery) at 100 W, 40 N; ground the globe's base colour rgb(128,128,128), ground atmosphere and globe lighting off; nadir camera 200 m up, heading north; TAA and FXAA off; 960x540, clock pinned to the June solstice at 18:00 UTC. The cube's top face is a square of about 208 px at the frame's centre.",
  camera: Object.freeze({
    lon: -100,
    lat: 40,
    height: 200,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  }),
  clock: "2026-06-21T18:00:00Z",
  asset: "Apps/SampleData/models/TestKHRExtensions/TestKhrVolume.gltf",
  dials: Object.freeze({
    terrain: "ellipsoid",
    imagery: "none",
    pinClock: true,
    cameraInputs: false,
    globeBaseColor: "rgb(128,128,128)",
    showGroundAtmosphere: false,
    globeEnableLighting: false,
    taaEnabled: false,
    fxaaEnabled: false,
    model: Object.freeze({
      lon: -100,
      lat: 40,
      height: 20,
      heading: 0,
      scale: 40,
    }),
  }),
  viewport: Object.freeze({
    width: 960,
    height: 540,
  }),
  readiness: Object.freeze({
    kind: "settleFrames",
    frames: 60,
  }),
});
