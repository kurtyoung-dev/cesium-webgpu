// SSR water probe scene, cell E (cell B with the G-buffer normal overlay on).
//
// @purpose Rig record for the SSR water probe (probe-ssr-water.mjs) cell E, cell B with the scene's G-buffer normal overlay (debugShowGBufferNormals) on so the frame shows the normal-roughness target instead of the colour: a dark lit Water-material "lake" polygon at 240 m carrying the stock water normal map (Assets/Textures/waterNormals.jpg) with a bright extruded "wall" (240-400 m) north of it near Pittsburgh (-79.9959, 40.4406), camera 400 m up, 0.005 deg south, heading 0, pitch -15 deg, offline page with ellipsoid terrain and Natural Earth II imagery, globe lighting on, SSR on, deferredLighting off, ssrReflectionStrength 1, clock pinned to 2026-05-19T18:00Z, WebGPU, 1280x720, at least 400 settled frames. Signed Coldfells.
// @status ACTIVE
//
// The fifth rig of the SSR water probe's family: the four
// ssr-water-lake-wall-{ssr-off,ssr-on}-{deferred-off,deferred-on} rigs differ
// only in enableSSR and deferredLighting, and this one is the SSR-on,
// deferred-off rig plus the overlay dial, so the lake's pixels show whether the
// lit Water material wrote a normal of its own into the target SSR samples (a
// colour of its own with a ripple) or left the globe's normal under it (the open
// ground's colour, flat). The overlay forces `deferredLighting` on for the
// frame it draws (WebGPUDebugGBufferOverlay.ts), so the rig's
// `deferredLighting: false` is the scene's setting, not the frame's. The
// polygons are data (top-level `polygons`, built by lib/polygon-primitive-scene.mjs
// with the TEXTURED vertex format so the lit material writes the G-buffer
// normal); the scene dials are staged by lib/landing-cell-stage.mjs. Cell E's
// regions (the lake, the open ground) are derived from this geometry in
// probe-ssr-water.mjs and checked against it in ssr-gbuffer-overlay.spec.mjs.

export default Object.freeze({
  id: "ssr-water-lake-wall-ssr-on-gbuffer-normals",
  tags: ["ssr"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgpu"],
  description:
    "SSR water probe cell E (cell B with the G-buffer normal overlay on): lit Water-material lake polygon (240 m) with the stock water normal map and bright extruded wall (240-400 m) near Pittsburgh, low oblique camera (400 m, pitch -15 deg) on the offline ellipsoid page with Natural Earth II imagery, globe lighting on, SSR on, deferredLighting off, ssrReflectionStrength 1, debugShowGBufferNormals on, clock pinned to 2026-05-19T18:00Z.",
  declaredBy: "probe-ssr-water.mjs (water-kit round 3)",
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
    deferredLighting: false,
    ssrReflectionStrength: 1,
    debugShowGBufferNormals: true,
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
