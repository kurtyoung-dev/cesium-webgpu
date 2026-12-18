// SSR water probe scene, cell H (cell F with aerial perspective off).
//
// @purpose Rig record for the SSR water probe (probe-ssr-water.mjs) cell H, one of its HDR cell set (--cells hdr): cell C's scene (a dark lit Water-material "lake" polygon at 240 m with the stock water normal map and a bright extruded "wall" (240-400 m) north of it near Pittsburgh, camera 400 m up, pitch -15 deg, offline page on the ellipsoid with Natural Earth II imagery, globe lighting on, deferredLighting on, ssrReflectionStrength 1, clock pinned to 2026-05-19T18:00Z, WebGPU, 1280x720, at least 400 settled frames) with highDynamicRange and unifiedLinearHdr on and the volumetric clouds pinned off, SSR on and aerial perspective off; cell F's aerial-perspective liveness control.
// @status ACTIVE
//
// One of three rigs (ssr-water-lake-wall-ap-unified-hdr, and the same with
// -ssr-off or -ap-off) that put cell C's lake and wall through the pre-tonemap
// HDR path: the scene renders into a float target, the environmental effects
// composite before the tone map (unifiedLinearHdr), and aerial perspective
// hazes the frame. Each is cell C (ssr-water-lake-wall-ssr-on-deferred-on)
// with highDynamicRange and unifiedLinearHdr true, an aerialPerspective dial
// (false only in -ap-off; enableSSR is false only in -ssr-off), and
// cloudsEnabled false so no default cloud enters the frame; the landing stage
// reads every one of those dials back, and the probe refuses a cell whose dials
// did not all apply (an HDR the canvas refuses reads back false). The probe
// stages the three alone, as its HDR cell set (--cells hdr), each page holding
// the Viewer's render loop so the lake's wave phase starts at frame 0.
//
// Cell F's aerial-perspective liveness control: F against H must differ for
// aerial perspective to be live on the frame.

export default Object.freeze({
  id: "ssr-water-lake-wall-ap-unified-hdr-ap-off",
  tags: ["ssr"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgpu"],
  description:
    "SSR water probe cell C's scene (lit Water-material lake polygon at 240 m with the stock water normal map and bright extruded wall at 240-400 m near Pittsburgh, low oblique camera at 400 m and pitch -15 deg, offline ellipsoid page with Natural Earth II imagery, globe lighting on, deferredLighting on, ssrReflectionStrength 1, clock pinned to 2026-05-19T18:00Z) with highDynamicRange and unifiedLinearHdr on and cloudsEnabled false, SSR on, aerialPerspective off (cell F's aerial-perspective liveness control).",
  declaredBy:
    "probe-ssr-water.mjs (cell C with HDR and unified linear HDR on, clouds pinned off, aerial perspective off, SSR on)",
  camera: {
    lon: -79.9959,
    lat: 40.4356,
    height: 400,
    heading: 0,
    pitch: -0.2617993877991494,
    roll: 0,
  },
  clock: "2026-05-19T18:00:00Z",
  dials: {
    pinClock: true,
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globeEnableLighting: true,
    enableSSR: true,
    deferredLighting: true,
    ssrReflectionStrength: 1,
    highDynamicRange: true,
    unifiedLinearHdr: true,
    aerialPerspective: false,
    cloudsEnabled: false,
  },
  polygons: [
    {
      id: "lake",
      degrees: [
        -79.9989, 40.4391, -79.9929, 40.4391, -79.9929, 40.4421, -79.9989,
        40.4421,
      ],
      height: 240,
      material: {
        type: "Water",
        uniforms: {
          baseWaterColor: [0.05, 0.1, 0.2, 1],
          blendColor: [0.05, 0.1, 0.2, 1],
          frequency: 10,
          animationSpeed: 0.01,
          amplitude: 1,
          specularIntensity: 0.5,
          fadeFactor: 1,
          normalMap: "Assets/Textures/waterNormals.jpg",
        },
      },
    },
    {
      id: "wall",
      degrees: [
        -79.9969, 40.4426, -79.9949, 40.4426, -79.9949, 40.4431, -79.9969,
        40.4431,
      ],
      height: 240,
      extrudedHeight: 400,
      color: [1, 0.7, 0.1, 1],
    },
  ],
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 400,
  },
});
