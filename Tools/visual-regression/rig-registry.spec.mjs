// rig-registry.spec.mjs — DX-101. Pure Node: no browser, no GPU.
//
// @purpose Drives the real rig-registry.mjs over the real rigs/ directory: every rig validates, ids are unique, tags are in vocabulary, replayKeyFor is stable and sensitive, and generateScenesJson reproduces scenes.json byte-for-byte.
// @status ACTIVE
//
// EVERY ASSERTION HERE READS OUTPUT FROM THE REAL MODULES — `loadRigs()`
// dynamically imports the actual files under `rigs/`, `validateRig` is the
// actual validator, and `generateScenesJson` is compared against the actual
// `scenes.json` bytes on disk. A grep of rig source text would only prove a
// string was written somewhere, not that the loader, the validator or the
// generator agree with it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  RIG_TAGS,
  generateScenesJson,
  loadRigs,
  replayKeyFor,
  scenesJsonPath,
  validateRig,
} from "./lib/rig-registry.mjs";

// THE registry census, and the only one left in the tree. Adding or removing a
// rig is a reviewed act: update this object in the same commit as the rig
// file; no other spec pins the count. Size and per-tag split are two fields
// of ONE constant rather than two literals a later author can update one of.
//
// Until 2026-09-19 the size was pinned in three files across two runners. The
// third — a contact-sheet test whose real subject was the rigId grammar, not
// the count — was the one nobody found when the registry grew, and it held
// CI's `guards` job red for six batches. The rule that replaced it: a spec
// pins the registry's size only where the size IS the contract it asserts;
// everywhere else it takes a non-vacuity floor and asserts the property.
//
// Deliberately not exported — importing a spec file from another spec file
// re-registers its tests in the importer's run. A spec that needs the registry
// should call `loadRigs()` and assert a property of what comes back.
const REGISTRY_CENSUS = {
  // The ten weather-dial rigs joined: three weather (cloud-wx-workers, -interpolation, -vertical) and seven cloud (cloud-wx-populations, cloud-wx-all-dials, the four cloud-eon-*-wx copies, the weather flight rig).
  // Four more: cloud-shadow-noon-cov055, cloud-2d-default and cloud-morph-default (cloud) and sky-cubemap-model (skybox).
  // Eleven more: the water proof rigs (rigs/water-proof-*.mjs), all tagged water.
  // One more: the SSR water probe's G-buffer normal overlay rig, tagged ssr.
  // Two more: the river-mask-on twins of the coast and orbit-disc rigs, tagged water.
  // One more: the frame-sequence cells' seabed rig (rigs/water-proof-seq-column-seabed.mjs), tagged water.
  // Two more: the TAA cells' sky-and-bars rig (rigs/taa-sky-bars.mjs) and the same scene for the TAA negative control (rigs/taa-sky-bars-control.mjs), tagged taa.
  // Three more: the single-deck specialisation rigs of landing cells E-ON-full, E-ON-full-night and E-ON-full-orbit (cloud).
  // Two more: the subject identity cells' tileset-and-classification rig and cumulus rig, tagged saved-view.
  // Two more: the billboard and label placement grid (rigs/billboard-label-placement-grid.mjs, tagged billboard) and the msaaSamples request ladder (rigs/globe-msaa-request-ladder.mjs, tagged globe).
  // Three more: the transmission cell's glass cube over a flat ground (rigs/khr-transmission-backdrop.mjs), tagged transmission;
  // the polyline entity pick scene (rigs/polyline-entity-pick.mjs, polyline) and the height-query exclusion scene (rigs/height-query-exclusions.mjs, globe).
  // One more: the async pipeline warmup latency rig (rigs/globe-pipeline-warmup-latency.mjs), tagged globe.
  // One more: the Wave 10 regional cloud/weather storm rig (rigs/globe-cloud-regional-weather.mjs), tagged cloud, weather, and globe.
  // One more: the Wave 11 realism parity rig (rigs/wave11-realism-parity.mjs), tagged water, weather, and globe.
  // One more: the Wave 12 8-biome global verification matrix rig (rigs/wave12-multi-biome-matrix.mjs), tagged water, weather, globe, and cloud.
  // One more: the Wave 14 HTML/Canvas2D billboard parity rig (rigs/wave14-tech-parity.mjs), tagged globe.
  // One more: the Wave 15 perf and 9-biome visual gauntlet rig (rigs/wave15-perf-visual-gauntlet.mjs), tagged globe, weather, water, and cloud.
  // Four more: permissive-license real-GIS MSFS showcase rigs (msfs-alpine-dawn-terrain-pbr, msfs-coastal-surf-reef, msfs-urban-twilight-night, msfs-global-cloud-front-orbit).
  // One more: the globe-material-lighting switch cell's Grid globe material rig (rigs/globe-material-grid.mjs), tagged globe.
  // One more: the Draco truck and label of the Draco loader and settled-scan switch cells (rigs/draco-truck-label-pinned.mjs), tagged billboard.
  // One more: the relief cell's land 50 m above the sea (rigs/water-proof-fft-relief-land.mjs, landing cell E-FFT-relief), tagged water.
  // One more: the full Moon from the ground (rigs/moon-full-pinned.mjs, landing cell E-ID-moon), tagged saved-view.
  // Two more: a legacy point cloud with Draco oct-encoded normals, without and with eye-dome lighting (rigs/pointcloud-draco-normals.mjs and pointcloud-draco-normals-edl.mjs), tagged wave-end.
  // One more: default-2d-pinned across the antimeridian, so the 2D frame renders as two viewport halves (rigs/default-2d-antimeridian-pinned.mjs), tagged saved-view.
  // One more: a legacy point cloud whose western half has zero normals (rigs/pointcloud-zero-normals.mjs), tagged wave-end.
  // Two more: the shadow switch cells' milk truck with its shadow in the far cascade (rigs/csm-truck-cascade3-pinned.mjs and rigs/shadow-truck-cascade3-pinned.mjs), tagged shadow.
  // One more: the white-furnace model-shading rig (rigs/model-white-furnace.mjs), tagged model-shading.
  // One more: the far-cascade amortization cell's milk truck with the shadow map and the cascades on (rigs/csm-amortize-truck-cascade3-pinned.mjs), tagged shadow.
  // Four more: the scene quality preset cells' rigs, the default view, orbit, flight and ground with the preset "high" (rigs/quality-preset-high-*.mjs), tagged quality-preset.
  // Three more: the SSR water lake wall with aerial perspective and unified linear HDR on, and its SSR-off and AP-off variants (rigs/ssr-water-lake-wall-ap-unified-hdr*.mjs).
  // One more: the model light-colour rig (rigs/model-light-color.mjs, landing cell E-MODEL-light-color), tagged model-shading.
  // Seven more, the scenes of the moonlight, shorebreak, river raster and wind-tensor switch cells: the night cloud underside under a full, a half and a crescent Moon (rigs/cloud-underside-moonlit-*-cov055.mjs), tagged cloud; Kauai's north shore from 12 m and from 110 m (rigs/shorebreak-kauai-beach-*.mjs) and the St. Lawrence from 1,500 m (rigs/river-flow-raster-st-lawrence.mjs), tagged water; the weather-map deck from orbit (rigs/cloud-wind-tensor-orbit-wx.mjs), tagged weather.
  total: 362,
  byTag: {
    "wave-end": 13,
    // The seeded set DX-101 names had 15 cloud rigs. The cloud count reached 17
    // when `orbital-fulldisc-6608km` and its `-imagery` sibling joined it:
    // the orbital full-disc recipe camera every banded orbital capture on
    // record was taken at, and the same camera with the globe left alone.
    // Neither carries the `wave-end` tag, so `generateScenesJson` does not see
    // them — the byte-identity case below is what proves that rather than
    // this sentence.
    //
    // It is 39 because the cloud family's probe-kit harvest (round 1) added
    // 22: the scenes of the ten probes that round archived and of the six it
    // moved onto the runtime, each re-declared as data. None is `wave-end`.
    //
    // It is 44 because the single-sample orbital rig for landing cell
    // E-O-msaa1 joined the 4x MSAA one.
    //
    // It is 49 because five rigs for the W4 cache cells joined the cloud set:
    // four copies of cloud-underside-noon-cov055 (cloud-eon-occupancy, -density,
    // -shadow and -lighting, one per cache family) and the flight rig with every
    // family on (cloud-flight-multideck-hdr-1080p-eon), each adding an
    // experimental block and nothing else.
    //
    // It is 63 because Wave 15 perf/visual gauntlet rig joined it.
    // It is 66 because the single-deck specialisation rigs of landing cells
    // E-ON-full, E-ON-full-night and E-ON-full-orbit joined it.
    // Four MSFS showcase rigs added msfs-global-cloud-front-orbit (+1).
    // It is 70 because the moonlight switch cells' three moonlit copies of
    // cloud-underside-night-cov055 joined it (full, half and crescent Moon).
    cloud: 70,
    // The polar family's harvest re-declared every scene its probes captured
    // or measured, for the kept probe and the archived ones alike, so a
    // retired probe's scene stays on record: one rig per capture, with the
    // fragment-debug sweeps reduced to the two modes that carried the
    // conclusion.
    polar: 27,
    "orbital-ladder": 4,
    // default-2d-pinned and default-columbus-pinned (the identity rigs for
    // landing cells E-ID-2d and E-ID-cv) joined the three default views.
    // moon-full-pinned (landing cell E-ID-moon) joined them.
    // default-2d-antimeridian-pinned, the 2D view wrapping the antimeridian,
    // joined them.
    "saved-view": 11,
    // The Sandcastle2 Video demo joined the three legacy-gallery demos for
    // `probe-stub-texture-uploads.mjs`.
    // The Sandcastle2 global water and weather demo (lane A salvage of the
    // water-w5 rework), also tagged water: counted in both buckets.
    sandcastle: 6,
    aurora: 4,
    // The wgs84 family's three CesiumViewer-page views (home, close, polar),
    // written by its probe-kit harvest for `probe-wgs84.mjs`.
    wgs84: 3,
    // The polyline family's harvest (DX-108): one rig per scene its ten
    // probes build in the page, all `page: null` because no page renders them
    // from data yet. The nineteenth, `polyline-nearclip`, is the first built
    // from its dials alone (`lib/polyline-rig-scene.mjs`), captured by
    // `probe-polyline-appearance-primitive.mjs --rigs polyline-nearclip`.
    // The twentieth, `polyline-entity-pick`, is the entity scene of
    // `probe-polyline-appearance-pick.mjs --rigs polyline-entity-pick`.
    polyline: 20,
    // The clustered-lighting family's harvest (DX-108): one rig per scene or
    // synthetic input set its ten probes drive.
    clustered: 10,
    // The probe-kit harvest's c11 family (DX-108): one rig per scene the ten
    // kept Campaign 11 acceptance probes load; c11-rigs.spec.mjs ties each to
    // its probe's constants.
    c11: 7,
    // The SSR pass's rig and its SSR-off control, declared with the fix to the
    // pass's coverage, screen frame and refinement as its Edge leg's scene.
    // The SSR water probe's four lake + wall cells (enableSSR x
    // deferredLighting), declared when probe-ssr-water.mjs moved onto the
    // runtime (lane A salvage). A fifth lake + wall rig joined them: cell B
    // with the G-buffer normal overlay on (ssr-water-lake-wall-ssr-on-gbuffer-normals).
    // Three more: cell C of that probe with HDR, unified linear HDR and
    // aerial perspective on and the clouds pinned off
    // (ssr-water-lake-wall-ap-unified-hdr) and its two liveness controls
    // (-ssr-off, -ap-off), the probe's HDR cell set.
    ssr: 11,
    // The label glyph atlas that grows in a later frame, for
    // `probe-stub-texture-uploads.mjs`.
    "texture-atlas": 1,
    // The framebuffer census globe and model cells, for
    // `probe-stub-texture-uploads.mjs --scene framebuffer-census`.
    "framebuffer-census": 2,
    // The voxel family's harvest: one rig per distinct scene and view its
    // eleven probes measure. The wave-end `voxel-box-procedural` scene keeps
    // its single `wave-end` tag, so it is counted there and not here.
    voxel: 21,
    // The weather family's harvest: one rig per banked evidence pose of its
    // probes (sweep ends, stations, seam and pole views, the regional tail,
    // the weather-map wide pair, the Inspector demo's presets and controls).
    // The W3 job's four E-W weather-state rigs (ground and 30 km, SDR and HDR)
    // joined it when the landing probe took the E-W cells in from the
    // out-of-tree instrument that had run them.
    // The Wave 11 realism parity probe added one weather rig; Wave 12 8-biome matrix adds one more; Wave 15 gauntlet adds one more; MSFS showcase rigs add two more.
    // The wind-tensor switch cells' orbital weather-map rig adds one (rigs/cloud-wind-tensor-orbit-wx.mjs).
    weather: 46,
    // The globe family's harvest (probe-kit wave 1, DX-108) declared one rig
    // per scene its sixteen probes capture or measure: kept, migrated and
    // retired probes alike, so a retired probe's scene stays on record.
    // The resource-lifetime leg added one globe rig (the default globe at 4x
    // MSAA through a resize ladder) and the first skybox rig (the default sky
    // box with its sources swapped twice in place). The msaaSamples request
    // ladder of `probe-texture-lifetime.mjs` and the height-query exclusion scene of
    // `probe-height-query-exclusions.mjs` added two globe rigs.
    // The async pipeline warmup latency probe added one globe rig (rigs/globe-pipeline-warmup-latency.mjs).
    // The Wave 10 regional cloud/weather probe added one globe rig (rigs/globe-cloud-regional-weather.mjs).
    // The Wave 11 realism parity probe added one globe rig (rigs/wave11-realism-parity.mjs).
    // The Wave 12 8-biome matrix probe added one globe rig (rigs/wave12-multi-biome-matrix.mjs).
    // The Wave 14 tech parity probe added one globe rig (rigs/wave14-tech-parity.mjs).
    // The Wave 15 perf/visual gauntlet probe added one globe rig (rigs/wave15-perf-visual-gauntlet.mjs).
    // The four MSFS real-GIS showcase rigs add 4 globe rigs.
    // The globe-material-lighting switch cell's Grid material rig adds one (rigs/globe-material-grid.mjs).
    globe: 54,
    skybox: 2,
    // The landing cells' teardown and device-loss scene for the water landing
    // (E-T in E11): the coast camera the water lane's job sheet names, with the
    // enhanced ocean and the HIGH water tier on so the water's GPU owners are
    // alive when the scene is torn down.
    // Lane A salvage of the water-w5 rework added 13: the FFT ocean probe's
    // four nadir rigs (on/off, globe shown/hidden), seven gallery-bookmark
    // rigs (one of them the Sandcastle2 demo, also counted under sandcastle)
    // and the enhanced-ocean ON/OFF pair over the Kauai shelf.
    // The globe-material landing cell (E-M-water) adds one rig that is both: the
    // water-coast scene with the WaterMask globe material and the water effect off.
    // The dive-gate cells (E-DG-geiranger, -ontario, -deathvalley, -ellipsoid,
    // -upsampled) add five: one place each for the camera controller's water
    // dive gate.
    // The water proof cells (lib/landing-water-proof-cells.mjs) add eleven:
    // the lid on a geoid sea and on a seabed, the 30 m dive pan, the water
    // column, the 12 km rebase and drive, four offline dive-gate rigs and the
    // own-water-mask identity rig.
    // The river-mask-on twins of the leg-2 coast and orbit-disc rigs add two
    // (rigs/water-coast-50km-rivers.mjs, rigs/water-orbit-disc-rivers.mjs).
    // The frame-sequence cells' seabed rig adds one
    // (rigs/water-proof-seq-column-seabed.mjs).
    // The Wave 11 realism parity rig adds one (rigs/wave11-realism-parity.mjs).
    // The Wave 12 8-biome matrix rig adds one (rigs/wave12-multi-biome-matrix.mjs).
    // The Wave 15 perf/visual gauntlet rig adds one (rigs/wave15-perf-visual-gauntlet.mjs).
    // MSFS showcase rig msfs-coastal-surf-reef adds 1 water rig.
    // The relief cell's rig adds one (rigs/water-proof-fft-relief-land.mjs).
    // The shorebreak switch cells' two Kauai shore rigs and the river raster
    // switch cell's St. Lawrence rig add three (rigs/shorebreak-kauai-beach-ground.mjs,
    // rigs/shorebreak-kauai-beach-low-flight.mjs, rigs/river-flow-raster-st-lawrence.mjs).
    water: 55,
    // The TAA cells' rig, six green bars over the sky box, and the control's own copy of it (lib/landing-taa-cells.mjs).
    taa: 2,
    // The placement grid, and the Draco truck with its label of the switch
    // cells (rigs/draco-truck-label-pinned.mjs).
    billboard: 2,
    // The transmission cell's rig, a glass cube over a flat ground (lib/landing-transmission-cells.mjs).
    transmission: 1,
    // The shadow switch cells' rigs: the milk truck with cascaded shadow maps
    // asked for (E-SW-shadow-map) and with the shadow map on (E-SW-csm), and
    // the far-cascade amortization cell's, with both on (E-CSM-amortize).
    shadow: 3,
    // The white-furnace cell's rig, white spheres in a uniform white environment (lib/landing-furnace-cells.mjs),
    // and the model light-colour cell's Wood Tower (lib/landing-model-light-cells.mjs).
    "model-shading": 2,
    // The scene quality preset cells' rigs (lib/landing-quality-preset-cells.mjs).
    "quality-preset": 4,
  },
};

test("every rig loads and validates with zero violations", async () => {
  const rigs = await loadRigs();
  const violationsByRig = rigs.map((rig) => [rig.id, validateRig(rig)]);
  const failing = violationsByRig.filter(([, v]) => v.length > 0);
  assert.deepEqual(
    failing,
    [],
    `expected zero violations, got: ${JSON.stringify(failing, null, 2)}`,
  );

  const countsByTag = {};
  for (const rig of rigs) {
    for (const tag of rig.tags) {
      countsByTag[tag] = (countsByTag[tag] ?? 0) + 1;
    }
  }
  // The seeded set DX-101 names: 10 wave-end, 15 cloud, 4 orbital-ladder,
  // 3 saved-view, 3 sandcastle, 4 aurora. Why the cloud count moved off the
  // seeded 15 is recorded beside its field in REGISTRY_CENSUS, where the next
  // author to move it will see it.
  assert.deepEqual(
    countsByTag,
    REGISTRY_CENSUS.byTag,
    "the per-tag census moved: update REGISTRY_CENSUS at the top of this file (byTag, and total if the rig count moved), in the same commit as the rig that moved it",
  );
  assert.equal(
    rigs.length,
    REGISTRY_CENSUS.total,
    "the registry size moved: update REGISTRY_CENSUS.total at the top of this file, in the same commit as the rig that moved it — no other spec pins the size (a wave-end rig also regenerates scenes.json, which the byte-identity case enforces)",
  );
});

test("the orbital full-disc pair differs only in how the globe is drawn", async () => {
  const rigs = await loadRigs();
  const black = rigs.find((rig) => rig.id === "orbital-fulldisc-6608km");
  const imagery = rigs.find(
    (rig) => rig.id === "orbital-fulldisc-6608km-imagery",
  );
  assert.ok(
    black && imagery,
    "the orbital full-disc pair is not in the registry",
  );

  // Same camera, same clock, same viewport, same optics: a single-variable pair.
  assert.deepEqual(black.camera, imagery.camera);
  assert.equal(black.clock, imagery.clock);
  assert.deepEqual(black.viewport, imagery.viewport);
  assert.deepEqual(black.readiness, imagery.readiness);
  for (const key of [
    "focalPixels",
    "planetRadiusMetres",
    "nadirMetresPerPixel",
    "limbInFrame",
  ]) {
    assert.equal(black.disc[key], imagery.disc[key], `disc.${key} differs`);
  }

  // THE ONE DISC FIELD THAT DIFFERS, AND IT IS DERIVED HERE RATHER THAN
  // TRANSCRIBED. WGS84 is oblate, so the silhouette at this camera is an
  // ellipse: the blacked-out rig may state the equatorial radius because a
  // black globe puts no luminance step at either edge, but the imagery rig
  // draws a planet, and a hard edge INSIDE the measured disc is what the
  // banding metric's detrend cannot remove. Its radius must therefore be the
  // POLAR silhouette — the smallest one.
  const cameraDistance = black.disc.planetRadiusMetres + black.altitudeMetres;
  const silhouette = (radiusMetres) =>
    Math.tan(Math.asin(radiusMetres / cameraDistance)) * black.disc.focalPixels;
  const WGS84_POLAR_RADIUS_METRES = 6356752.314245179;
  assert.ok(
    Math.abs(silhouette(black.disc.planetRadiusMetres) - 1000) < 1e-6,
    "the equatorial silhouette is no longer 1,000 px at this camera",
  );
  assert.ok(
    Math.abs(
      imagery.disc.discRadiusPixels - silhouette(WGS84_POLAR_RADIUS_METRES),
    ) < 1e-6,
    `the imagery rig states ${imagery.disc.discRadiusPixels} px, not the polar silhouette ${silhouette(WGS84_POLAR_RADIUS_METRES)} px`,
  );
  assert.ok(
    imagery.disc.discRadiusPixels < black.disc.discRadiusPixels,
    "the drawn-globe rig must measure inside the smallest silhouette",
  );

  // And the cloud dials agree, so the only difference is the globe treatment.
  const cloudDials = (rig) =>
    Object.fromEntries(
      Object.entries(rig.dials).filter(([key]) => key.startsWith("cloud")),
    );
  assert.deepEqual(cloudDials(black), cloudDials(imagery));
  assert.equal(black.dials.removeImageryLayers, true);
  assert.equal(imagery.dials.removeImageryLayers, false);

  // A different globe treatment is a different render, so the replay keys must
  // not collide — that is what makes two receipts distinguishable.
  assert.notEqual(replayKeyFor(black), replayKeyFor(imagery));

  // The disc fits the frame, which is what the banding metric requires of it.
  for (const rig of [black, imagery]) {
    assert.ok(rig.disc.discRadiusPixels * 2 <= rig.viewport.width);
    assert.ok(rig.disc.discRadiusPixels * 2 <= rig.viewport.height);
  }
});

test("rig ids are unique across the whole registry", async () => {
  const rigs = await loadRigs();
  assert.equal(new Set(rigs.map((rig) => rig.id)).size, rigs.length);
});

test("every tag of every rig is drawn from RIG_TAGS", async () => {
  const rigs = await loadRigs();
  for (const rig of rigs) {
    for (const tag of rig.tags) {
      assert.ok(
        RIG_TAGS.includes(tag),
        `${rig.id} carries unknown tag ${String(tag)}`,
      );
    }
  }
});

test("replayKeyFor is stable across calls and key order, sensitive to determinism-relevant fields, insensitive to description", async () => {
  const rigs = await loadRigs();
  const rig = rigs.find((r) => r.id === "plains-fairweather-cumulus");
  assert.ok(rig, "fixture rig plains-fairweather-cumulus must exist");

  // Stable: two independent calls agree.
  assert.equal(replayKeyFor(rig), replayKeyFor(rig));

  // Stable: a key-reordered deep clone hashes the same (stableStringify
  // sorts object keys before hashing).
  function reorderKeysDeep(value) {
    if (Array.isArray(value)) {
      return value.map(reorderKeysDeep);
    }
    if (value && typeof value === "object") {
      const out = {};
      for (const key of Object.keys(value).reverse()) {
        out[key] = reorderKeysDeep(value[key]);
      }
      return out;
    }
    return value;
  }
  assert.equal(replayKeyFor(rig), replayKeyFor(reorderKeysDeep(rig)));

  // Sensitive: camera height (determinism-relevant) changes the key.
  const cameraChanged = {
    ...rig,
    camera: { ...rig.camera, height: rig.camera.height + 1 },
  };
  assert.notEqual(replayKeyFor(rig), replayKeyFor(cameraChanged));

  // Sensitive: clock (determinism-relevant) changes the key.
  const clockChanged = { ...rig, clock: "2099-01-01T00:00:00Z" };
  assert.notEqual(replayKeyFor(rig), replayKeyFor(clockChanged));

  // Insensitive: description (non-determinism, purely documentary) does not.
  const descriptionChanged = { ...rig, description: "unrelated text" };
  assert.equal(replayKeyFor(rig), replayKeyFor(descriptionChanged));
});

test("generateScenesJson(loadRigs()) is byte-identical to scenes.json on disk", async () => {
  const rigs = await loadRigs();
  const generated = generateScenesJson(rigs);
  const onDisk = readFileSync(scenesJsonPath(), "utf8");
  assert.equal(
    generated,
    onDisk,
    "regenerated scenes.json text must equal the file byte-for-byte",
  );
});

test("validateRig: `reconstruction` is admitted only as true, and any other value is exactly one named violation", async () => {
  const rigs = await loadRigs();
  const base = rigs.find(
    (rig) => rig.id === "cloud-reconstruction-medium-1080p",
  );
  assert.ok(base, "the reconstruction rig is registered");
  assert.equal(base.reconstruction, true);
  assert.deepEqual(validateRig(base), [], "declared true is sound");
  const { reconstruction: _declared, ...without } = base;
  assert.deepEqual(validateRig(without), [], "absent is sound");
  const violation = `${base.id}: reconstruction must be true when declared`;
  for (const value of [false, "yes", 1, null, "true", {}]) {
    assert.deepEqual(
      validateRig({ ...base, reconstruction: value }),
      [violation],
      `reconstruction: ${JSON.stringify(value)}`,
    );
  }
});

/**
 * The passes the engine's 2D frame takes on a rig's camera: the bundled
 * `execute2DViewportCommands` run with a recording viewport executor. The
 * camera is what `setView2D` (`Scene/CameraHelpers.js`) leaves after
 * `Camera.setView` in 2D: the destination projected, its x and y in
 * `camera.position`, the orthographic frustum as wide as the height with the
 * viewport's aspect; `positionWC` goes through `Camera.TRANSFORM_2D`
 * (`Scene/Camera.js`), the transform a 2D camera with an identity transform
 * renders through.
 *
 * @param {object} engine The bundled module namespace.
 * @param {object} rig A 2D rig.
 * @returns {Array<{first: boolean, x: number, width: number, split: boolean}>}
 *   One entry per viewport pass.
 */
function splitPassesFor(engine, rig) {
  const {
    BoundingRectangle,
    Cartesian3,
    Cartographic,
    GeographicProjection,
    Matrix4,
    OrthographicOffCenterFrustum,
  } = engine;
  const { width, height } = rig.viewport;
  const projection = new GeographicProjection();
  const projected = projection.project(
    Cartographic.fromDegrees(rig.camera.lon, rig.camera.lat, rig.camera.height),
  );
  const frustum = new OrthographicOffCenterFrustum();
  frustum.right = projected.z * 0.5;
  frustum.left = -frustum.right;
  frustum.top = frustum.right * (height / width);
  frustum.bottom = -frustum.top;
  frustum.near = 1.0;
  frustum.far = 2.0 * rig.camera.height;
  // Camera.TRANSFORM_2D, row by row.
  const transform2D = Matrix4.fromRowMajorArray([
    0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1,
  ]);
  const camera = {
    position: new Cartesian3(projected.x, projected.y, rig.camera.height),
    direction: new Cartesian3(0, 0, -1),
    up: new Cartesian3(0, 1, 0),
    right: new Cartesian3(1, 0, 0),
    transform: Matrix4.clone(Matrix4.IDENTITY),
    frustum,
    _setTransform() {},
    get positionWC() {
      return Matrix4.multiplyByPoint(
        transform2D,
        this.position,
        new Cartesian3(),
      );
    },
    get directionWC() {
      return Matrix4.multiplyByPointAsVector(
        transform2D,
        this.direction,
        new Cartesian3(),
      );
    },
    get upWC() {
      return Matrix4.multiplyByPointAsVector(
        transform2D,
        this.up,
        new Cartesian3(),
      );
    },
  };
  const scene = {
    camera,
    mapProjection: projection,
    frameState: { cullingVolume: undefined },
    context: { uniformState: { update() {} } },
  };
  const passState = { viewport: new BoundingRectangle(0, 0, width, height) };
  const passes = [];
  engine.execute2DViewportCommands(scene, passState, (first, live, state) => {
    passes.push({
      first,
      x: state.viewport.x,
      width: state.viewport.width,
      split: live._is2DViewportSplit,
    });
  });
  return passes;
}

test("default-2d-antimeridian-pinned: the engine's 2D frame on the rig's camera renders as two halves meeting at the antimeridian, and default-2d-pinned's renders as one", async () => {
  // Imported here, not at the top: the bundler reads the core package's
  // generated barrel when it loads, so only this case needs a built tree.
  const { bundle } = await import("./lib/engine-stub-bundler.mjs");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const engine = await bundle({
    path: path.join(root, "packages/engine/Source/Scene/__wrap2dRigSpec.js"),
    source: [
      'export { execute2DViewportCommands } from "./ViewportExecutor.js";',
      'export { BoundingRectangle, Cartesian3, Cartographic, GeographicProjection, Matrix4, OrthographicOffCenterFrustum } from "@cesium/core";',
      "",
    ].join("\n"),
    real: ["ViewportExecutor", "Transforms", "Pass", "SceneMode"],
    realDir: path.join(root, "packages/engine/Source/Core"),
  });
  const rigs = await loadRigs();
  const wrap = rigs.find((rig) => rig.id === "default-2d-antimeridian-pinned");
  const pinned = rigs.find((rig) => rig.id === "default-2d-pinned");
  assert.ok(wrap && pinned, "both 2D rigs are registered");
  assert.equal(wrap.dials.sceneMode, "SCENE2D");
  assert.deepEqual(
    splitPassesFor(engine, wrap),
    [
      { first: true, x: 0, width: 654, split: true },
      { first: false, x: 654, width: wrap.viewport.width - 654, split: true },
    ],
    "default-2d-antimeridian-pinned must render as two viewport halves meeting at column 654, the antimeridian's window column at this camera",
  );
  // The control: the same harness on default-2d-pinned's camera (lon 0, an
  // easting of exactly 0) takes the single full-viewport pass.
  assert.deepEqual(
    splitPassesFor(engine, pinned),
    [{ first: true, x: 0, width: pinned.viewport.width, split: false }],
    "default-2d-pinned renders as one pass",
  );
});
