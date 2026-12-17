/**
 * The water proof cells of the landing probe: the cells the water Edge job runs
 * to prove the water engine's repairs (its AFTER arm: main's tip plus the
 * water batch), each on the offline page, with the proof its verdicts read;
 * which arm runs each cell, and what the BEFORE arm (main's tip) records, is
 * the lane's Edge sheet's to say, not a marker here.
 * @purpose Cell-table piece for probe-landing-cells.mjs: WATER_PROOF_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs), the FFT-lid force-red cells on the ellipsoid, a geoid sea and a seabed, the dive pan with the submersible lamp on and off at 30 m and 200 m, the water column at two altitudes over one seabed with the depth test default and true (log depth on and off) judged over the whole frame and over the round-2 region, and against each page's log-depth twin on both, the 12 km rebase steps and the 12.5 km drive, the spectrum-model pair with the wave-height readback, the FFT ocean over the classic globe with the globe shown against hidden and a force-red positive control, the FFT ocean over a flat land 50 m above the sea at 600 m and 5 km (depth test default and true, log depth on and off; every page force-red, with the ocean on and off, and a seabed twin of each as the positive control), the four offline dive-gate cells over the synthetic terrain (geoid sea, a bluff reached idle and diving, an upsampled tile) and the terrain-own-mask identity cell; each row names its rig, kind, per-page variants, the page readers it needs (fftCore, geoidReceipt) and its `proof` block (metric, pages, pre-registered thresholds), all pure data.
 * @status ACTIVE
 *
 * FIELDS beyond the landing table's own (`lib/landing-cell-table.mjs`):
 * - `proof` - what `lib/landing-water-proof-verdicts.mjs` reads: `kind` names
 *   the metric family, the pages it pairs, the region, and the thresholds. A
 *   threshold marked `provisional: true` was not measured on a page of the
 *   repaired water engine (none existed when the cell was written): the Edge job records it
 *   and the seat registers the band; a provisional verdict is reported with the
 *   flag, never silently.
 * - `frustumSplits: true` - the page reads the frustum split of the captured
 *   frame after the capture (`lib/frustum-split-reader.mjs`, the steps piece
 *   calls it): a reading only, the column's verdict turns it into per-frustum
 *   row-band means with no verdict.
 * - `fftCore: true` - the page reads the FFT core's projected boundary after the
 *   capture (`lib/fft-core-reader.mjs`). TIP only: a tree without
 *   `frameState.oceanFftCoreRadiusM` reads `available: false` and the proof is
 *   NOT RUN "tip-only" (the lid does not exist there).
 * - `geoidReceipt: {pages}` - those pages compare the engine's geoid (and the
 *   ocean facade's undulation when the ocean is on) with the N the synthetic
 *   terrain baked, within 0.5 m, or the cell is NOT RUN
 *   (`lib/synthetic-terrain-provider.mjs` `pageGeoidReceipt`).
 * - `perfClockStepSeconds`, `perfFrozenPassFrames` (on E-FFT-ifft, in the
 *   landing table): the PF windows step the scene clock, and a frozen pass
 *   window follows (`lib/frame-timing-steps.mjs`).
 * - `readback: "ocean-displacement-hs"` - the displacement field is read after
 *   the capture as for E-FFT-ifft, but the cell is not a kernel pair (the
 *   kernel-identity comparison reads only `readback: "ocean-displacement"`).
 *
 * EVERY CELL RUNS OFFLINE. The page is the landing probe's offline page; the
 * only terrains are the ellipsoid and the synthetic provider. What each cell's
 * stand-in can and cannot prove is in the lane's `KIT_WATER_PALISOR.md` cell
 * table.
 *
 * @module Tools/visual-regression/lib/landing-water-proof-cells
 */

/** Red-dominant thresholds of every force-red proof (lib/metrics/red-fraction.mjs defaults). */
export const FORCE_RED_THRESHOLDS = Object.freeze({
  minRed: 96,
  margin: 48,
  maxFraction: 0,
});

/** The dive-gate pages of an offline proof cell: collision off (`dive`) and on (`control`). */
function gateVariants({ dive, divePath = null, controlPath = null }) {
  return Object.freeze({
    dive: Object.freeze({
      diveCollisionDisabled: true,
      diveGateExpected: dive,
      ...(divePath === null
        ? {}
        : { diveGatePathExpected: Object.freeze([...divePath]) }),
    }),
    control: Object.freeze({
      diveCollisionDisabled: false,
      diveGateExpected: "refuse",
      ...(controlPath === null
        ? {}
        : { diveGatePathExpected: Object.freeze([...controlPath]) }),
    }),
  });
}

/** The eight pages of the water-column cell: altitude x depth test x log depth. */
function columnVariants() {
  const pages = {};
  for (const height of [40, 600]) {
    for (const log of [true, false]) {
      const suffix = log ? "" : "-nolog";
      pages[`h${height}-default${suffix}`] = Object.freeze({
        camera: Object.freeze({ height }),
        ...(log ? {} : { logarithmicDepthBuffer: false }),
      });
      pages[`h${height}-depthtest${suffix}`] = Object.freeze({
        camera: Object.freeze({ height }),
        globeDepthTestAgainstTerrain: true,
        ...(log ? {} : { logarithmicDepthBuffer: false }),
      });
    }
  }
  return Object.freeze(pages);
}

/** The relief cell's positive-control terrain: the column rig's seabed, 20 m under the sea. */
const RELIEF_SEABED = Object.freeze({
  kind: "synthetic",
  base: "flat",
  heightMeters: -20,
});

/** The eight settings of the relief cell: altitude x depth test x log depth. */
const RELIEF_SETTINGS = Object.freeze(
  [600, 5000].flatMap((height) =>
    [false, true].flatMap((depthTest) =>
      [true, false].map((log) =>
        Object.freeze({
          name: `h${height}-${depthTest ? "depthtest" : "default"}${log ? "" : "-nolog"}`,
          altitudeMeters: height,
          depthTestAgainstTerrain: depthTest,
          logDepth: log,
        }),
      ),
    ),
  ),
);

/**
 * The 32 pages of the relief cell, four per setting, every one force-red: the
 * land with the ocean on (`-land`) and off (`-land-off`), and the seabed with
 * the ocean on (`-sea`) and off (`-sea-off`).
 */
function reliefVariants() {
  const pages = {};
  for (const setting of RELIEF_SETTINGS) {
    const common = {
      camera: Object.freeze({ height: setting.altitudeMeters }),
      globeFragmentDebug: "force-red",
      ...(setting.depthTestAgainstTerrain
        ? { globeDepthTestAgainstTerrain: true }
        : {}),
      ...(setting.logDepth ? {} : { logarithmicDepthBuffer: false }),
    };
    const off = { waterOceanEnabled: false };
    const sea = { terrain: RELIEF_SEABED };
    pages[`${setting.name}-land`] = Object.freeze({ ...common });
    pages[`${setting.name}-land-off`] = Object.freeze({ ...common, ...off });
    pages[`${setting.name}-sea`] = Object.freeze({ ...common, ...sea });
    pages[`${setting.name}-sea-off`] = Object.freeze({
      ...common,
      ...sea,
      ...off,
    });
  }
  return Object.freeze(pages);
}

export const WATER_PROOF_CELLS = Object.freeze({
  // The force-red twin of E-FFT-ifft (ellipsoid, 35 m): no globe fragment may
  // survive below the core's boundary row; the plain page's line census is
  // recorded beside it.
  "E-FFT-lid": Object.freeze({
    rig: "ocean-fft-patch-rebase",
    kind: "capture",
    waitPipelines: true,
    fftCore: true,
    variants: Object.freeze({
      plain: Object.freeze({}),
      "force-red": Object.freeze({ globeFragmentDebug: "force-red" }),
    }),
    proof: Object.freeze({
      kind: "fft-lid",
      plainPage: "plain",
      redPage: "force-red",
      region: "below-core-boundary",
      red: FORCE_RED_THRESHOLDS,
      // Recorded, not judged: on the archived pre-repair frames no census setting reads 0
      // on the lattice-free sea while still reading the lattice
      // (LINE_CENSUS_CALIBRATION in lib/metrics/water-proof-metrics.mjs).
      lines: Object.freeze({ radius: 2, threshold: 6, judged: false }),
    }),
  }),
  // The lid on a geoid sea (N + 300 m, nadir, the whole frame inside the
  // 2,100 m core) and its ellipsoid twin at 300 m, both force-red.
  "E-FFT-lid-geoid": Object.freeze({
    rig: "water-proof-fft-lid-geoid",
    kind: "capture",
    waitPipelines: true,
    fftCore: true,
    geoidReceipt: Object.freeze({ pages: Object.freeze(["geoid-red"]) }),
    variants: Object.freeze({
      "geoid-red": Object.freeze({}),
      "ellipsoid-red": Object.freeze({
        terrain: "ellipsoid",
        camera: Object.freeze({ height: 300 }),
      }),
    }),
    proof: Object.freeze({
      kind: "red-pages",
      pages: Object.freeze(["geoid-red", "ellipsoid-red"]),
      region: "below-core-boundary",
      red: FORCE_RED_THRESHOLDS,
    }),
  }),
  // The lid over a real seabed (-20 m, datum ELLIPSOID, nadir 300 m): the sea
  // surface and the skirts stop drawing in the core, the seabed keeps drawing,
  // so the force-red page must DIFFER from the plain page there.
  "E-FFT-lid-seabed": Object.freeze({
    rig: "water-proof-fft-lid-seabed",
    kind: "capture",
    waitPipelines: true,
    fftCore: true,
    variants: Object.freeze({
      plain: Object.freeze({}),
      "force-red": Object.freeze({ globeFragmentDebug: "force-red" }),
    }),
    proof: Object.freeze({
      kind: "seabed-drawn",
      plainPage: "plain",
      redPage: "force-red",
      region: "below-core-boundary",
      tolerance: 8,
      minChangedFraction: 0.01,
      provisional: true,
      red: FORCE_RED_THRESHOLDS,
    }),
  }),
  // A dive with the submersible lamp, panned east 0/2/4/6/8 m at the frozen
  // clock and the rig's pinned wave epoch, each pose taken with the lamp on and
  // with it off: the lamp's own contribution to the ROI (on minus off) must not
  // flicker. The ROI itself moves under the pan wherever the seabed is
  // world-locked (that is the water batch's intended change), so each page's
  // own ROI range is a reading only. The lamp cones belong to the submerged
  // composite's abyssal layer, which opens with the dive depth between 35 m and
  // 140 m in water no deeper than 60 m: at 30 m the lamp is not drawn, and that
  // pair reads NOT RUN by its own control; the 200 m pair measures the lamp.
  // A second control refuses the pair where the lamp-off page's ROI itself
  // ranges more than `maxFloorRange` under the pan: the floor then moves under
  // the lamp, so the contribution carries the floor's albedo and the lamp is
  // not told from it. Judging the lamp there takes a floor of uniform albedo,
  // which the kit does not build; until then both pairs can read NOT RUN, with
  // every contribution, mean and range kept as a reading. "Lamp off" is a
  // quarter lamp in the shader, so a contribution is the lamp's three
  // quarters.
  "E-DIVE-30": Object.freeze({
    rig: "water-proof-dive-30-pan",
    kind: "camera-steps",
    waitPipelines: true,
    variants: Object.freeze({
      scene: Object.freeze({}),
      "lamp-off": Object.freeze({ waterSubmersibleLight: false }),
      deep: Object.freeze({ waterDiveDepthMeters: 200 }),
      "deep-lamp-off": Object.freeze({
        waterDiveDepthMeters: 200,
        waterSubmersibleLight: false,
      }),
    }),
    proof: Object.freeze({
      kind: "lamp-contribution",
      pairs: Object.freeze([
        Object.freeze({ name: "30m", onPage: "scene", offPage: "lamp-off" }),
        Object.freeze({
          name: "200m",
          onPage: "deep",
          offPage: "deep-lamp-off",
        }),
      ]),
      roi: Object.freeze({ x0: 540, y0: 260, x1: 740, y1: 460 }),
      maxRange: 1,
      minContribution: 0.5,
      maxFloorRange: 1,
      provisional: true,
    }),
  }),
  // The water column over one flat seabed (-20 m) at 40 m and 600 m, the
  // default depth test against depth-test-against-terrain, log depth on and off.
  // Each pair is judged over the WHOLE frame (`roi` null) AND over the round-2
  // region (`readingRoi`, the lower middle), and fails when either reads over
  // the limit: the camera's frustum is split in four at 40 m (the splits lie at
  // 100 m, 1e5 m and 1e8 m), so a region of the frame lies in one frustum and
  // cannot see a defect in another, and the whole frame dilutes a difference the
  // region reads. A page with the log depth off is also judged against its
  // log-depth twin on the same two domains, which catches a defect both
  // depth-test settings share. The page
  // record carries the frustum split of the captured frame (`frustumSplits`,
  // lib/frustum-split-reader.mjs) and the verdict reads per-frustum row-band
  // means from it as readings.
  "E-FFT-column": Object.freeze({
    rig: "water-proof-fft-column-seabed",
    kind: "capture",
    waitPipelines: true,
    frustumSplits: true,
    variants: columnVariants(),
    proof: Object.freeze({
      kind: "altitude-agreement",
      groups: Object.freeze([
        Object.freeze({
          name: "log-depth",
          pairs: Object.freeze([
            Object.freeze({
              altitudeMeters: 40,
              defaultPage: "h40-default",
              depthTestPage: "h40-depthtest",
            }),
            Object.freeze({
              altitudeMeters: 600,
              defaultPage: "h600-default",
              depthTestPage: "h600-depthtest",
            }),
          ]),
        }),
        Object.freeze({
          name: "no-log-depth",
          pairs: Object.freeze([
            Object.freeze({
              altitudeMeters: 40,
              defaultPage: "h40-default-nolog",
              depthTestPage: "h40-depthtest-nolog",
            }),
            Object.freeze({
              altitudeMeters: 600,
              defaultPage: "h600-default-nolog",
              depthTestPage: "h600-depthtest-nolog",
            }),
          ]),
        }),
      ]),
      twins: Object.freeze([
        Object.freeze({
          name: "log-twin",
          pairs: Object.freeze([
            Object.freeze({
              label: "default-40",
              altitudeMeters: 40,
              noLogPage: "h40-default-nolog",
              logPage: "h40-default",
            }),
            Object.freeze({
              label: "depthtest-40",
              altitudeMeters: 40,
              noLogPage: "h40-depthtest-nolog",
              logPage: "h40-depthtest",
            }),
            Object.freeze({
              label: "default-600",
              altitudeMeters: 600,
              noLogPage: "h600-default-nolog",
              logPage: "h600-default",
            }),
            Object.freeze({
              label: "depthtest-600",
              altitudeMeters: 600,
              noLogPage: "h600-depthtest-nolog",
              logPage: "h600-depthtest",
            }),
          ]),
        }),
      ]),
      // The whole frame is judged, and so is the round-2 region.
      roi: null,
      readingRoi: Object.freeze({ x0: 440, y0: 400, x1: 840, y1: 680 }),
      maxMeanAbsDelta: 2,
      provisional: true,
    }),
  }),
  // The 12 km anchor rebase at nadir 80 m, frozen clock: poses O, O+11998,
  // O+11999, O+12000.5, O+12001.5 m along the origin's true east (the cascade
  // metric reads each pair in the ocean patch's own frame), once with the default cascade
  // lengths and once with a non-default set. The per-metre luma ratio across the
  // rebase pair (`maxRatio`) is a reading, not a verdict: on this rig it cannot go
  // red on either engine (the frame change across the pair is within the other
  // pairs' on a tree that rebases wrongly and on one that rebases right), so the
  // ratio is recorded with its limit and nothing is judged from it. The cascade
  // offsets and the foam are the verdicts.
  //
  // (Measured by the water Edge job's fourth diagnosis: the ratio reads 1.19 on
  // main, whose rebase jumps, and 0.667 and 0.695 on the water batch's engine
  // with its repair unreachable and in place, against the limit of 2.)
  "E-FFT-rebase": Object.freeze({
    rig: "water-proof-fft-rebase-80m",
    kind: "camera-steps",
    waitPipelines: true,
    variants: Object.freeze({
      default: Object.freeze({}),
      "cascades-alt": Object.freeze({
        waterOceanCascadeLengths: Object.freeze([300, 50, 9]),
      }),
    }),
    proof: Object.freeze({
      kind: "rebase",
      rebaseStepIndex: 3,
      maxRatio: 2,
      maxCascadeResidual: 0.02,
      provisional: true,
    }),
  }),
  // A 12.5 km drive along the origin's true east over 750 frames: an ocean
  // command on every frame.
  "E-FFT-drive": Object.freeze({
    rig: "water-proof-fft-drive-12km",
    kind: "camera-steps",
    waitPipelines: true,
    proof: Object.freeze({ kind: "census" }),
  }),
  // The spectrum-model pair on the E-FFT-ifft rig; the wave height from the
  // array-aware readback. The band is the repair lane's (ROUND2_ROTHINZIL.md,
  // "Edge rows owed": [0.80, 1.20] of 3.35 m; Phillips about 2.50 m), and no
  // ruling, sheet or spec of this tree registers it: the water batch's engine
  // spec pins a realised-over-expected band of [0.9, 1.1] at 3.35 m
  // (ocean-fft-physics-refraction-rebase.spec.mjs) and its Edge sheet 3 % of
  // 3.4428 m, so the verdict is provisional until the seat registers one.
  "E-FFT-spectrum": Object.freeze({
    rig: "ocean-fft-patch-rebase",
    kind: "capture",
    waitPipelines: true,
    readback: "ocean-displacement-hs",
    variants: Object.freeze({
      jonswap: Object.freeze({ waterOceanSpectrumModel: "jonswap" }),
      phillips: Object.freeze({ waterOceanSpectrumModel: "phillips" }),
    }),
    proof: Object.freeze({
      kind: "hs-ratio",
      jonswapPage: "jonswap",
      phillipsPage: "phillips",
      expectedHsM: 3.35,
      band: Object.freeze([0.8, 1.2]),
      minRelDifference: 0.1,
      provisional: true,
    }),
  }),
  // The offline dive-gate cells over the synthetic terrain (no own mask, the
  // global mask on). The gate verdicts are the dive-gate kind's own; the path
  // verdict is the proof's.
  "E-DG-geoid-sea": Object.freeze({
    rig: "water-proof-dg-geoid-sea",
    kind: "dive-gate",
    geoidReceipt: Object.freeze({
      pages: Object.freeze(["dive", "control"]),
    }),
    variants: gateVariants({ dive: "allow" }),
  }),
  "E-DG-bluff-idle": Object.freeze({
    rig: "water-proof-dg-bluff-idle",
    kind: "dive-gate",
    geoidReceipt: Object.freeze({
      pages: Object.freeze(["dive", "control"]),
    }),
    variants: gateVariants({
      dive: "refuse",
      divePath: ["allow", "refuse"],
      controlPath: ["refuse", "refuse"],
    }),
    proof: Object.freeze({ kind: "dive-gate-path" }),
  }),
  "E-DG-bluff-diving": Object.freeze({
    rig: "water-proof-dg-bluff-diving",
    kind: "dive-gate",
    geoidReceipt: Object.freeze({
      pages: Object.freeze(["dive", "control"]),
    }),
    variants: gateVariants({
      dive: "allow",
      divePath: ["allow", "refuse"],
      controlPath: ["refuse", "refuse"],
    }),
    proof: Object.freeze({ kind: "dive-gate-path" }),
  }),
  "E-DG-upsampled-offline": Object.freeze({
    rig: "water-proof-dg-upsampled",
    kind: "dive-gate",
    geoidReceipt: Object.freeze({
      pages: Object.freeze(["dive", "control"]),
    }),
    variants: gateVariants({ dive: "allow" }),
  }),
  // A terrain that brings its own water mask, every water feature off, both
  // renderers: the default globe's water-mask update path, main against TIP.
  "E-OWNMASK-id": Object.freeze({
    rig: "water-proof-own-mask-identity",
    kind: "capture",
    identity: true,
    waitPipelines: true,
  }),
  // The FFT ocean over the CLASSIC globe (no enhanced ocean, no water mask: the
  // probe-fft-ocean nadir rig, ellipsoid, 600 m), the globe shown against hidden.
  // The ocean's frame must not depend on the globe drawn under it: `ctx` and
  // `iso` agree on every pixel within the tolerance, and with the globe painted
  // red (`ctx-red`) no red-dominant pixel shows through the water. The same
  // pair is judged with the enhanced ocean's in-core lid on (`ctx-lid`,
  // `iso-lid`: enhanced ocean + global mask). The control that makes a pass
  // mean something is `globe-red`, the globe alone (ocean off) painted red: if
  // it shows no red the globe is not drawn at all, every verdict of the cell
  // reads NOT RUN, and an agreement of two frames without the globe is not
  // taken for a proof. `ctx-depthtest` (the hardware depth test against the
  // globe) is a reading page: no verdict reads it, its frame and its
  // displacement field are recorded. The displacement field's significant wave
  // height is read on every page, so a difference between pages is shown to be,
  // or not to be, in the field. WebGPU only (the FFT ocean does not run on
  // WebGL).
  "E-FFT-nadir-globe": Object.freeze({
    rig: "fft-ocean-nadir-on",
    kind: "capture",
    waitPipelines: true,
    readback: "ocean-displacement-hs",
    variants: Object.freeze({
      ctx: Object.freeze({}),
      iso: Object.freeze({ globeShow: false }),
      "ctx-red": Object.freeze({ globeFragmentDebug: "force-red" }),
      "globe-red": Object.freeze({
        waterOceanEnabled: false,
        globeFragmentDebug: "force-red",
      }),
      "ctx-depthtest": Object.freeze({ globeDepthTestAgainstTerrain: true }),
      "ctx-lid": Object.freeze({
        enableEnhancedOcean: true,
        globalWaterMask: true,
      }),
      "iso-lid": Object.freeze({
        enableEnhancedOcean: true,
        globalWaterMask: true,
        globeShow: false,
      }),
    }),
    proof: Object.freeze({
      kind: "globe-independence",
      // The positive control: the globe alone, painted red, must read red over
      // at least this fraction of the frame, or the globe is not drawn.
      controlPage: "globe-red",
      controlMinFraction: 0.5,
      pairs: Object.freeze([
        Object.freeze({
          name: "classic",
          shownPage: "ctx",
          hiddenPage: "iso",
        }),
        Object.freeze({
          name: "lid",
          shownPage: "ctx-lid",
          hiddenPage: "iso-lid",
        }),
      ]),
      // Per-channel tolerance and the changed pixels allowed between the shown
      // and the hidden frame.
      tolerance: 2,
      maxChangedPx: 0,
      // The globe painted red must not show through the ocean: red-dominant
      // fraction within FORCE_RED_THRESHOLDS.maxFraction (0) over the frame.
      redPage: "ctx-red",
      red: FORCE_RED_THRESHOLDS,
      // Frames recorded with no verdict.
      readingPages: Object.freeze(["ctx-depthtest"]),
      provisional: true,
    }),
  }),
  // The FFT ocean against terrain that rises above the water, from above the
  // refraction-capture altitude (450 m): a flat land at +50 m, the sea at 0 m
  // (datum ELLIPSOID), the global water mask open sea, so only the ocean's
  // depth and terrain tests keep it off the land. Every page paints the globe
  // red. At 600 m and 5 km, the default depth test and
  // depth-test-against-terrain, log depth on and off, the frame with the ocean
  // on must equal the frame with it off, and the land must stay red. Two
  // controls per setting make a pass mean something: the land with the ocean
  // off must read red (the globe is drawn), and over the column rig's seabed
  // (-20 m) the frame with the ocean on must differ from the frame with it off
  // (the ocean is drawn and the verdict can fail). If a setting's control does
  // not hold, that setting's land frame is not judged.
  "E-FFT-relief": Object.freeze({
    rig: "water-proof-fft-relief-land",
    kind: "capture",
    waitPipelines: true,
    variants: reliefVariants(),
    proof: Object.freeze({
      kind: "relief-ocean-hidden",
      pairs: Object.freeze(
        RELIEF_SETTINGS.map((setting) =>
          Object.freeze({
            ...setting,
            landPage: `${setting.name}-land`,
            landOffPage: `${setting.name}-land-off`,
            seaPage: `${setting.name}-sea`,
            seaOffPage: `${setting.name}-sea-off`,
          }),
        ),
      ),
      // The globe control: the land with the ocean off reads red over at least
      // this fraction of the frame.
      controlMinFraction: 0.5,
      // The ocean control: over the seabed the ocean changes at least this
      // fraction of the frame by more than this per-channel tolerance.
      seaTolerance: 8,
      seaMinChangedFraction: 0.01,
      // The land: the ocean-on frame differs from the ocean-off frame on at
      // most `maxChangedPx` pixels beyond `tolerance` per channel, and loses no
      // red-dominant pixel (FORCE_RED_THRESHOLDS.maxFraction of the frame).
      tolerance: 2,
      maxChangedPx: 0,
      red: FORCE_RED_THRESHOLDS,
      provisional: true,
    }),
  }),
});

/** The readback kinds a capture page reads the ocean field for. */
export const OCEAN_FIELD_READBACKS = Object.freeze([
  "ocean-displacement",
  "ocean-displacement-hs",
]);
