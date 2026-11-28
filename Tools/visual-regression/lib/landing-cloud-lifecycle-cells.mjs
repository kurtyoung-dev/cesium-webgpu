/**
 * The landing cells that read a cloud scene's lifecycle on the page: its
 * teardown, its first cloud frame on a cold page, and the experimental spatial
 * proxy switched on.
 * @purpose Cell table piece spread into LANDING_CELLS (lib/landing-cell-table.mjs): E-CLOUD-teardown (the E-G scene, the managed cloud collection switched off, then the viewer destroyed while a second holder keeps the pooled device, with the cloud resource rows of the GPU device census read at each step), E-CLOUD-cold (the E-G scene read frame by frame from the first frame with the clouds on, its settled frame diffed against the same run's E-G frame) and E-ON-spatial (the w3-ew-ground scene with experimental.cloudSpatialHlod or cloudSpatialImpostor on, and a page with both explicitly off diffed against the same run's E-W-ground frame); the `cloudLifecycle` field names the step of lib/cloud-lifecycle-steps.mjs a cell runs and lib/cloud-lifecycle-verdicts.mjs judges; data only.
 * @status ACTIVE
 *
 * WHY A FILE OF ITS OWN. The cell table is at its size limit, so these rows
 * live here and the table spreads them in; nothing here imports the table, so
 * the table can import this file without a cycle.
 *
 * THE FIELDS THIS FILE ADDS. `cloudLifecycle` is one of
 * {@link CLOUD_LIFECYCLE_STEPS}: lib/landing-init-scripts.mjs installs the
 * cloud lifecycle recorder before a page of such a cell loads and reads the
 * step's record after the capture into the page record's `cloudLifecycle`.
 * `settledPeer` names the existing cell whose `scene` frame of the same run
 * and renderer a page of this cell must equal: the one page of E-CLOUD-cold,
 * and the page of E-ON-spatial that switches no spatial dial on.
 *
 * RUN THE PEER IN THE SAME INVOCATION. A peer comparison reads the peer's page
 * from the same run, so `--cells E-G,E-CLOUD-cold` and
 * `--cells E-W-ground,E-ON-spatial --renderer webgpu`; a run without the peer
 * reads that verdict NOT RUN, naming the peer.
 *
 * @module Tools/visual-regression/lib/landing-cloud-lifecycle-cells
 */

/** The steps a cloud lifecycle cell runs, by its `cloudLifecycle` field. */
export const CLOUD_LIFECYCLE_STEPS = Object.freeze({
  TEARDOWN: "teardown",
  COLD_START: "cold-start",
  SPATIAL: "spatial",
});

/** The experimental dials that switch the spatial proxy on. */
export const SPATIAL_PROXY_DIALS = Object.freeze([
  "cloudSpatialHlod",
  "cloudSpatialImpostor",
]);

// Both pages view the same fixed sky. Seed 13 puts a high-coverage synoptic
// system east of the camera. The control uses uniform coverage in that sky.
function startupWeatherScene(cloudWeatherMap) {
  return Object.freeze({
    rig: "cloud-underside-noon-cov055",
    kind: "capture",
    variants: Object.freeze({
      scene: Object.freeze({
        cloudWeatherMap,
        cloudWeatherSeed: 13,
        cloudWindSpeed: 0,
        cloudProgressiveStartup: true,
      }),
    }),
  });
}

const mapOn = startupWeatherScene(true);
const mapOff = startupWeatherScene(false);
export const CLOUD_LIFECYCLE_CELLS = Object.freeze({
  // Not in DEFAULT_CELLS: the E-G scene captured, then the managed cloud
  // collection switched off (it is configuration on the globe, never a scene
  // primitive, so switching it off is how a page removes it) and frames
  // rendered until the device reports the work done, then a second widget made
  // on the pooled device and the viewer destroyed, the device's work awaited,
  // and the holder released. PASS RULE: 0 WebGPU validation errors and 0
  // console errors over the whole page; the switch read back off and the
  // viewer destroyed without a throw; with the device still held after the
  // destruction, every cloud texture and buffer row of the GPU device census
  // back to its live count before the clouds were switched on (and at least
  // one such row live in the scene, or the teardown proves nothing). Run it
  // without --readers: the readers read the destroyed viewer.
  "E-CLOUD-teardown": Object.freeze({
    rig: "cloud-underside-noon-cov055",
    kind: "capture",
    cloudLifecycle: CLOUD_LIFECYCLE_STEPS.TEARDOWN,
  }),
  // Not in DEFAULT_CELLS: the E-G scene on a fresh page, every frame recorded
  // from the first one rendered with the clouds on: whether the cloud march
  // drew pixels, and whether the baked noise was resident. PASS RULE: a first
  // frame with clouds drawn exists (its cloud-frame count, frame number and
  // milliseconds recorded); no frame drew clouds while the baked noise was not
  // resident (the page has no reading of whether the tier asked for baked
  // noise apart from the frame's quality flags, so that ask is not judged);
  // the settled frame equals the same run's E-G frame (0
  // changed pixels, or within E-G's own run-to-run band when the run repeats);
  // 0 WebGPU validation errors.
  "E-CLOUD-cold": Object.freeze({
    rig: "cloud-underside-noon-cov055",
    kind: "capture",
    cloudLifecycle: CLOUD_LIFECYCLE_STEPS.COLD_START,
    settledPeer: "E-G",
  }),
  // Each first composited frame is banked with --cloud-startup-trace. The
  // same-run peer scores its settled image. Map-on versus map-off first
  // images compare the weather response with identical camera and clock.
  "E-WX-map-on-peer": mapOn,
  "E-WX-map-off-peer": mapOff,
  "E-WX-cold-map-on": Object.freeze({
    ...mapOn,
    cloudLifecycle: CLOUD_LIFECYCLE_STEPS.COLD_START,
    settledPeer: "E-WX-map-on-peer",
  }),
  "E-WX-cold-map-off": Object.freeze({
    ...mapOff,
    cloudLifecycle: CLOUD_LIFECYCLE_STEPS.COLD_START,
    settledPeer: "E-WX-map-off-peer",
  }),
  // Not in DEFAULT_CELLS: the weather-map scene of E-W-ground (the spatial
  // proxy reads the published weather) once with both spatial dials set off,
  // once with experimental.cloudSpatialHlod on and once with
  // experimental.cloudSpatialImpostor on. WebGPU pages only (pass --renderer
  // webgpu). PASS RULE, dial on: clouds drawn, 0 validation errors, and the
  // spatial path built: the cloud cache's root bridge constructed, its modules
  // loaded, its unit built and at least one spatial consumer pipeline created
  // with none rejected (creation, not a draw: the engine names no spatial pass;
  // the dial-on frames' difference against the off page is the reading that
  // the path reached pixels). Dials off: clouds drawn, 0 validation errors, no
  // spatial pipeline or resource in the census, no proxy shader module and no
  // bridge, and the frame
  // equal to the same run's E-W-ground frame within E-W-ground's run-to-run
  // band. A tree without the dials reads the stage NOT RUN, and so does every
  // verdict here.
  "E-ON-spatial": Object.freeze({
    rig: "w3-ew-ground",
    kind: "capture",
    cloudLifecycle: CLOUD_LIFECYCLE_STEPS.SPATIAL,
    controlPage: "off",
    settledPeer: "E-W-ground",
    variants: Object.freeze({
      off: Object.freeze({
        experimental: Object.freeze({
          cloudSpatialHlod: false,
          cloudSpatialImpostor: false,
        }),
      }),
      hlod: Object.freeze({
        experimental: Object.freeze({ cloudSpatialHlod: true }),
      }),
      impostor: Object.freeze({
        experimental: Object.freeze({ cloudSpatialImpostor: true }),
      }),
    }),
  }),
});
