// synthetic-terrain-provider.mjs - an offline heightmap terrain provider whose sea is not at 0 m, built in the page from the real engine classes.
// @purpose Validate a synthetic-terrain rig dial in Node, bake the EGM2008 undulation around the camera from the bundled grid, build the provider in the page (geoid sea or flat seabed, circular plateaus, a data limit, an optional own water mask) and check in the page that the engine's geoid agrees with the baked heights.
// @status ACTIVE
// @module synthetic-terrain-provider
//
// WHY THIS EXISTS. A machine without Cesium ion access has only the ellipsoid
// for terrain, and an ellipsoid terrain puts the sea at 0 m. Several water
// repairs can only be told apart on a terrain whose sea is somewhere else: a
// geoid sea (heights equal the EGM2008 undulation N), a flat seabed, plateaus
// above the sea for a dive gate, an upsampled tile, and a terrain that brings
// its own water mask.
//
// WHAT IT CAN PROVE. That the engine consumes a heightmap terrain provider
// whose heights are N the way it consumes any non-ellipsoid provider (the datum
// resolves to GEOID, `Core/VerticalDatum.js:94-104`), that a tile deeper than
// `maxLevel` is upsampled (the data's `childTileMask` is 0 at the limit,
// `Core/HeightmapTerrainData.js:609-625`), and that a terrain's own water mask
// (`terrainData.waterMask`) reaches the water-mask update path and the dive
// gate's read of it.
//
// WHAT IT CANNOT PROVE. It cannot prove that Cesium World Terrain's heights
// equal N: the stand-in is defined to equal N, so it says nothing about the
// real asset. It says nothing about coastal tiles: the sea here is exact and
// the shore is a circular bluff. It does not exercise the World Terrain own-mask
// path: that terrain is quantized mesh, and this provider hands the engine a
// heightmap.
//
// PATCH COVERAGE. The baked geoid patch covers a box around the camera
// (default +/- 1 degree). Inside the box the page's bilinear equals the
// engine's over the whole grid. A tile sample outside the box takes the value
// at the nearest box point (a clamp, never an extrapolation), and a box
// clamped by the grid edge does not wrap across the antimeridian or a pole.
// A camera closer to the antimeridian than the half span therefore has a patch
// that stops at +/-180 degrees.
//
// PLATEAUS. Distance is the haversine great-circle distance on the sphere of
// the globe ellipsoid's mean radius (2a + b) / 3; a point is on a plateau when
// the distance is <= `radiusMeters`. Where plateaus overlap, the first in list
// order wins.
//
// ENGINE FIELDS READ OR COPIED (file:line at the working tree, then at MAIN):
//   Core/EllipsoidTerrainProvider.js:26-170 (constructor :27-45, requestTileGeometry :62-72,
//     getLevelMaximumGeometricError :80-82, getTileDataAvailable :92, the getters :119-170)
//     - MAIN: same lines.
//   Core/HeightmapTerrainData.js: options `waterMask` :41 / :132, `childTileMask` :109,
//     `isChildAvailable` :609-625, getter `waterMask` :654 - MAIN: same lines.
//   Core/TerrainProvider.js:513-525 `getEstimatedLevelZeroGeometricErrorForAHeightmap` - MAIN: same.
//   Core/GeoidUndulationGrid.js: header :52-100, `sampleDegrees` :143-189, `loadEgm2008Async` :234,
//     `getEgm2008` :270 - MAIN: same lines.
//   Core/VerticalDatum.js:94-104 `fromTerrainProvider` - MAIN: same lines.
//   Scene/GlobeSurfaceTile.js: `updateTileWaterMask` :811-934 (`terrainProvider.hasWaterMask`
//     :813-816, `terrainHasOwnMask` :841-842, upload :893-900, `_waterMaskFromProvider` :905,
//     ancestor adoption :907-918), `resolveWaterMaskForTile` reads `terrainData.waterMask`
//     :1199-1201 - MAIN: `updateTileWaterMask` reads the same two fields (`hasWaterMask` :795-797,
//     `terrainHasOwnMask` :817-818, `resolveWaterMaskForTile` :1142).
//   Scene/GlobeWaterDiveGate.js:92-257 `sampleRenderedTileWaterAtCamera` (`fromProvider` :132-136;
//     the dive gate's own use of it, `evaluateDiveAtSurfaceHeight` :418-454, is stateless) - absent at MAIN.
//   Scene/GlobeWaterOcean.js:599-605 `geoidUndulationMeters` (reads `_primitive`) - MAIN :573-579.
//   Scene/GlobeWater.js `_ocean` / Scene/Globe.js `_water`: the receipt reads `globe._water._ocean`
//     without the lazy public accessors, so reading it creates no facade - MAIN has both fields.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A `data:` copy of this module (an inertness mutant) has no directory to
// resolve against; the kit's specs run from the repository root.
const MODULE_DIR = import.meta.url.startsWith("file:")
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.resolve(process.cwd(), "Tools", "visual-regression", "lib");

/** Absolute path of the bundled EGM2008 grid the engine's `GeoidUndulationGrid` reads. */
export const GEOID_ASSET = path.resolve(
  MODULE_DIR,
  "../../../packages/engine/Source/Assets/Geoid/egm2008-0p5deg.i16",
);

/** Little-endian uint32 of the ASCII bytes "EGM1" (`GeoidUndulationGrid.MAGIC`). */
const GEOID_MAGIC = 0x314d4745;

const SPEC_KEYS = [
  "kind",
  "base",
  "heightMeters",
  "plateaus",
  "maxLevel",
  "ownWaterMask",
  "heightmapSize",
];
const PLATEAU_KEYS = [
  "id",
  "lon",
  "lat",
  "radiusMeters",
  "heightAboveBaseMeters",
];
const BASES = ["geoidSea", "flat"];
const WATER_MASKS = [false, "water", "water-except-plateaus"];
const DEFAULT_HEIGHTMAP_SIZE = 65;

const isFiniteNumber = (value) =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Whether a rig dial value is a synthetic-terrain object (the detector the
 * stage's hook uses to pull it out of the globe dials; the validator is
 * {@link syntheticTerrainViolations}).
 *
 * @param {*} value The dial value.
 * @returns {boolean} True for a non-null object whose `kind` is "synthetic".
 */
export function isSyntheticTerrainSpec(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.kind === "synthetic"
  );
}

/**
 * Every way a synthetic-terrain spec is malformed.
 *
 * @param {*} spec The `terrain` dial object.
 * @returns {string[]} One sentence per violation; empty when the spec is valid.
 */
export function syntheticTerrainViolations(spec) {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    return ["terrain must be an object"];
  }
  const violations = [];
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.includes(key)) {
      violations.push(`terrain.${key} is not a synthetic-terrain key`);
    }
  }
  if (spec.kind !== "synthetic") {
    violations.push('terrain.kind must be "synthetic"');
  }
  if (!BASES.includes(spec.base)) {
    violations.push(`terrain.base must be one of ${BASES.join(", ")}`);
  }
  if (spec.heightMeters !== undefined) {
    if (spec.base !== "flat") {
      violations.push(
        'terrain.heightMeters is only meaningful for base "flat"',
      );
    } else if (!isFiniteNumber(spec.heightMeters)) {
      violations.push("terrain.heightMeters must be a finite number");
    }
  }
  if (spec.plateaus !== undefined) {
    if (!Array.isArray(spec.plateaus)) {
      violations.push("terrain.plateaus must be an array");
    } else {
      const ids = new Set();
      spec.plateaus.forEach((plateau, index) => {
        const at = `terrain.plateaus[${index}]`;
        if (
          plateau === null ||
          typeof plateau !== "object" ||
          Array.isArray(plateau)
        ) {
          violations.push(`${at} must be an object`);
          return;
        }
        for (const key of Object.keys(plateau)) {
          if (!PLATEAU_KEYS.includes(key)) {
            violations.push(`${at}.${key} is not a plateau key`);
          }
        }
        if (typeof plateau.id !== "string" || plateau.id === "") {
          violations.push(`${at}.id must be a non-empty string`);
        } else if (ids.has(plateau.id)) {
          violations.push(`${at}.id "${plateau.id}" is used twice`);
        } else {
          ids.add(plateau.id);
        }
        if (!isFiniteNumber(plateau.lon) || Math.abs(plateau.lon) > 180) {
          violations.push(`${at}.lon must be a number in [-180, 180]`);
        }
        if (!isFiniteNumber(plateau.lat) || Math.abs(plateau.lat) > 90) {
          violations.push(`${at}.lat must be a number in [-90, 90]`);
        }
        if (
          !isFiniteNumber(plateau.radiusMeters) ||
          plateau.radiusMeters <= 0
        ) {
          violations.push(`${at}.radiusMeters must be a number > 0`);
        }
        if (!isFiniteNumber(plateau.heightAboveBaseMeters)) {
          violations.push(
            `${at}.heightAboveBaseMeters must be a finite number`,
          );
        }
      });
    }
  }
  if (spec.maxLevel !== undefined && spec.maxLevel !== null) {
    if (
      !Number.isInteger(spec.maxLevel) ||
      spec.maxLevel < 0 ||
      spec.maxLevel > 30
    ) {
      violations.push("terrain.maxLevel must be an integer in [0, 30]");
    }
  }
  if (
    spec.ownWaterMask !== undefined &&
    !WATER_MASKS.includes(spec.ownWaterMask)
  ) {
    violations.push(
      'terrain.ownWaterMask must be false, "water" or "water-except-plateaus"',
    );
  }
  if (
    spec.ownWaterMask === "water-except-plateaus" &&
    !(Array.isArray(spec.plateaus) && spec.plateaus.length > 0)
  ) {
    violations.push(
      'terrain.ownWaterMask "water-except-plateaus" needs at least one plateau',
    );
  }
  if (spec.heightmapSize !== undefined) {
    if (
      !Number.isInteger(spec.heightmapSize) ||
      spec.heightmapSize < 2 ||
      spec.heightmapSize > 1025
    ) {
      violations.push("terrain.heightmapSize must be an integer in [2, 1025]");
    }
  }
  return violations;
}

/**
 * Parse the bundled geoid grid exactly as `Core/GeoidUndulationGrid.js:52-100`
 * does, refusing a bad magic, version, size or degenerate header.
 *
 * @param {ArrayBuffer|ArrayBufferView} buffer The raw asset bytes (a Node
 *   Buffer is accepted and copied out of its pool).
 * @returns {{nx: number, ny: number, west: number, north: number, step: number,
 *   unitsPerMetre: number, values: Int16Array}} The grid.
 * @throws {Error} On a malformed buffer.
 */
export function readGeoidGrid(buffer) {
  let bytes;
  if (buffer instanceof ArrayBuffer) {
    bytes = buffer;
  } else if (ArrayBuffer.isView(buffer)) {
    bytes = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    );
  } else {
    throw new Error("geoid grid buffer must be an ArrayBuffer or a view");
  }
  const view = new DataView(bytes);
  if (view.byteLength < 32) {
    throw new Error("geoid grid buffer is truncated");
  }
  const magic = view.getUint32(0, true);
  if (magic !== GEOID_MAGIC) {
    throw new Error(`geoid grid magic 0x${magic.toString(16)} is not "EGM1"`);
  }
  const version = view.getUint16(4, true);
  if (version !== 1) {
    throw new Error(`unsupported geoid grid version ${version}`);
  }
  const unitsPerMetre = view.getUint16(6, true);
  const nx = view.getUint32(8, true);
  const ny = view.getUint32(12, true);
  const west = view.getInt32(16, true) * 1.0e-6;
  const north = view.getInt32(20, true) * 1.0e-6;
  const step = view.getUint32(24, true) * 1.0e-6;
  const expected = 32 + nx * ny * 2;
  if (view.byteLength < expected) {
    throw new Error(
      `geoid grid buffer is ${view.byteLength} bytes; ${expected} required for ${nx}x${ny}`,
    );
  }
  if (!(unitsPerMetre > 0) || !(step > 0) || !(nx >= 2) || !(ny >= 2)) {
    throw new Error(
      `geoid grid header is malformed: ${nx}x${ny} nodes, step ${step} deg, ${unitsPerMetre} units/m`,
    );
  }
  return {
    nx,
    ny,
    west,
    north,
    step,
    unitsPerMetre,
    values: new Int16Array(bytes, 32, nx * ny),
  };
}

let cachedGrid = null;

/**
 * The bundled grid, read from disk once per process.
 *
 * @returns {ReturnType<typeof readGeoidGrid>} The grid.
 */
export function loadGeoidGrid() {
  if (cachedGrid === null) {
    cachedGrid = readGeoidGrid(fs.readFileSync(GEOID_ASSET));
  }
  return cachedGrid;
}

/**
 * Geoid undulation in metres at a position, bilinear exactly as
 * `GeoidUndulationGrid.prototype.sampleDegrees` (`Core/GeoidUndulationGrid.js:143-189`).
 *
 * @param {ReturnType<typeof readGeoidGrid>} grid The grid.
 * @param {number} lon Longitude in degrees (wrapped into [-180, 180]).
 * @param {number} lat Latitude in degrees (clamped to [-90, 90]).
 * @returns {number} Undulation in metres above the WGS84 ellipsoid.
 */
export function sampleGeoidDegrees(grid, lon, lat) {
  let lonDeg = lon;
  if (!(lonDeg >= -180.0 && lonDeg <= 180.0)) {
    lonDeg = ((((lonDeg + 180.0) % 360.0) + 360.0) % 360.0) - 180.0;
    if (!(lonDeg >= -180.0 && lonDeg <= 180.0)) {
      lonDeg = -180.0;
    }
  }
  let latDeg = lat;
  if (!(latDeg >= -90.0)) {
    latDeg = -90.0;
  } else if (latDeg > 90.0) {
    latDeg = 90.0;
  }
  const inverseStep = 1.0 / grid.step;
  const x = (lonDeg - grid.west) * inverseStep;
  const y = (grid.north - latDeg) * inverseStep;
  let x0 = Math.floor(x);
  let y0 = Math.floor(y);
  const nx = grid.nx;
  if (x0 < 0) {
    x0 = 0;
  } else if (x0 > nx - 2) {
    x0 = nx - 2;
  }
  if (y0 < 0) {
    y0 = 0;
  } else if (y0 > grid.ny - 2) {
    y0 = grid.ny - 2;
  }
  const fx = x - x0;
  const fy = y - y0;
  const v = grid.values;
  const r0 = y0 * nx + x0;
  const r1 = r0 + nx;
  const h =
    v[r0] * (1.0 - fx) * (1.0 - fy) +
    v[r0 + 1] * fx * (1.0 - fy) +
    v[r1] * (1.0 - fx) * fy +
    v[r1 + 1] * fx * fy;
  return h * (1.0 / grid.unitsPerMetre);
}

/**
 * The grid nodes covering `[lon +- halfSpanDeg] x [lat +- halfSpanDeg]`
 * (clamped to the grid), in metres, row-major from the north row, so that a
 * bilinear sample of the patch anywhere inside the box equals
 * {@link sampleGeoidDegrees} on the whole grid.
 *
 * @param {ReturnType<typeof readGeoidGrid>} grid The grid.
 * @param {{lon: number, lat: number, halfSpanDeg?: number}} box Centre and half span.
 * @returns {{west: number, north: number, step: number, nx: number, ny: number, metres: number[]}}
 *   The patch; `west` / `north` are the longitude / latitude of node (0, 0).
 */
export function bakeGeoidPatch(grid, { lon, lat, halfSpanDeg = 1 }) {
  const clampIndex = (value, count) => Math.min(Math.max(value, 0), count - 1);
  let i0 = clampIndex(
    Math.floor((lon - halfSpanDeg - grid.west) / grid.step),
    grid.nx,
  );
  let i1 = clampIndex(
    Math.ceil((lon + halfSpanDeg - grid.west) / grid.step),
    grid.nx,
  );
  let j0 = clampIndex(
    Math.floor((grid.north - (lat + halfSpanDeg)) / grid.step),
    grid.ny,
  );
  let j1 = clampIndex(
    Math.ceil((grid.north - (lat - halfSpanDeg)) / grid.step),
    grid.ny,
  );
  if (i1 <= i0) {
    if (i0 + 1 < grid.nx) {
      i1 = i0 + 1;
    } else {
      i0 = i1 - 1;
    }
  }
  if (j1 <= j0) {
    if (j0 + 1 < grid.ny) {
      j1 = j0 + 1;
    } else {
      j0 = j1 - 1;
    }
  }
  const nx = i1 - i0 + 1;
  const ny = j1 - j0 + 1;
  const inverseUnits = 1.0 / grid.unitsPerMetre;
  const metres = new Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      metres[j * nx + i] =
        grid.values[(j0 + j) * grid.nx + i0 + i] * inverseUnits;
    }
  }
  return {
    west: grid.west + i0 * grid.step,
    north: grid.north - j0 * grid.step,
    step: grid.step,
    nx,
    ny,
    metres,
  };
}

/**
 * Bilinear undulation over a baked patch; a position outside the patch box
 * takes the value at the nearest box point.
 *
 * @param {ReturnType<typeof bakeGeoidPatch>} patch The patch.
 * @param {number} lon Longitude in degrees.
 * @param {number} lat Latitude in degrees.
 * @returns {number} Undulation in metres.
 */
export function sampleGeoidPatch(patch, lon, lat) {
  const east = patch.west + (patch.nx - 1) * patch.step;
  const south = patch.north - (patch.ny - 1) * patch.step;
  const lonIn = Math.min(Math.max(lon, patch.west), east);
  const latIn = Math.min(Math.max(lat, south), patch.north);
  const x = (lonIn - patch.west) / patch.step;
  const y = (patch.north - latIn) / patch.step;
  const x0 = Math.min(Math.max(Math.floor(x), 0), patch.nx - 2);
  const y0 = Math.min(Math.max(Math.floor(y), 0), patch.ny - 2);
  const fx = x - x0;
  const fy = y - y0;
  const m = patch.metres;
  const r0 = y0 * patch.nx + x0;
  const r1 = r0 + patch.nx;
  return (
    m[r0] * (1.0 - fx) * (1.0 - fy) +
    m[r0 + 1] * fx * (1.0 - fy) +
    m[r1] * (1.0 - fx) * fy +
    m[r1 + 1] * fx * fy
  );
}

/**
 * The JSON-safe payload the page builds the provider from.
 *
 * @param {object} spec A valid synthetic-terrain spec.
 * @param {{camera?: {lon: number, lat: number}, halfSpanDeg?: number}} [options]
 *   `camera` is required for base "geoidSea" (the patch is baked around it).
 * @returns {{kind: string, base: string, heightMeters: number|null,
 *   plateaus: object[], maxLevel: number|null, ownWaterMask: false|string,
 *   heightmapSize: number, geoidPatch: object|null,
 *   bakedAt: {lon: number, lat: number, geoidMeters: number}|null}} The payload.
 * @throws {Error} On an invalid spec, or a geoid sea without a camera position.
 */
export function syntheticTerrainPayload(
  spec,
  { camera, halfSpanDeg = 1 } = {},
) {
  const violations = syntheticTerrainViolations(spec);
  if (violations.length > 0) {
    throw new Error(`invalid synthetic terrain: ${violations.join("; ")}`);
  }
  let geoidPatch = null;
  let bakedAt = null;
  if (spec.base === "geoidSea") {
    if (
      !camera ||
      !isFiniteNumber(camera.lon) ||
      !isFiniteNumber(camera.lat) ||
      Math.abs(camera.lon) > 180 ||
      Math.abs(camera.lat) > 90
    ) {
      throw new Error(
        'a synthetic terrain with base "geoidSea" needs camera {lon, lat} in range',
      );
    }
    const grid = loadGeoidGrid();
    geoidPatch = bakeGeoidPatch(grid, {
      lon: camera.lon,
      lat: camera.lat,
      halfSpanDeg,
    });
    bakedAt = {
      lon: camera.lon,
      lat: camera.lat,
      geoidMeters: sampleGeoidDegrees(grid, camera.lon, camera.lat),
    };
  }
  return {
    kind: "synthetic",
    base: spec.base,
    heightMeters: spec.base === "flat" ? (spec.heightMeters ?? 0) : null,
    plateaus: (spec.plateaus ?? []).map((plateau) => ({ ...plateau })),
    maxLevel: spec.maxLevel ?? null,
    ownWaterMask: spec.ownWaterMask ?? false,
    heightmapSize: spec.heightmapSize ?? DEFAULT_HEIGHTMAP_SIZE,
    geoidPatch,
    bakedAt,
  };
}

/**
 * PAGE FUNCTION (self-contained). Build the synthetic provider from the engine
 * module's classes and install it as `viewer.scene.globe.terrainProvider`.
 * Never throws: a failure reads `applied: false` with a `reason`.
 *
 * @param {{moduleUrl?: string, terrain: object}} args `terrain` is a
 *   {@link syntheticTerrainPayload}.
 * @returns {Promise<{requested: object, observed: {constructor: string|null,
 *   base: string|null, hasWaterMask: boolean|null, maxLevel: number|null},
 *   applied: boolean, reason?: string, provider: {hasWaterMask: boolean,
 *   maxLevel: number|null, autoDatum: string|null}|null}>} The record.
 */
export async function pageInstallSyntheticTerrain({
  moduleUrl = "/Build/CesiumUnminified/index.js",
  terrain,
} = {}) {
  const spec = terrain !== null && typeof terrain === "object" ? terrain : {};
  const requested = {
    kind: spec.kind ?? null,
    base: spec.base ?? null,
    heightMeters: spec.heightMeters ?? null,
    plateaus: Array.isArray(spec.plateaus)
      ? spec.plateaus.map((plateau) => ({ ...plateau }))
      : [],
    maxLevel: spec.maxLevel ?? null,
    ownWaterMask: spec.ownWaterMask ?? false,
    heightmapSize: spec.heightmapSize ?? 65,
  };
  const failure = (reason) => ({
    requested,
    observed: {
      constructor: null,
      base: null,
      hasWaterMask: null,
      maxLevel: null,
    },
    applied: false,
    reason,
    provider: null,
  });

  try {
    const globe = globalThis.viewer?.scene?.globe;
    if (globe === undefined || globe === null) {
      return failure("viewer.scene.globe is not available");
    }
    const Cesium = await import(moduleUrl);
    const missing = [
      "HeightmapTerrainData",
      "GeographicTilingScheme",
      "Event",
      "TerrainProvider",
      "Ellipsoid",
      "Math",
    ].filter((name) => Cesium[name] === undefined);
    if (missing.length > 0) {
      return failure(`the engine module lacks ${missing.join(", ")}`);
    }
    if (
      spec.kind !== "synthetic" ||
      !["geoidSea", "flat"].includes(spec.base)
    ) {
      return failure("terrain is not a synthetic-terrain payload");
    }
    const patch = spec.geoidPatch;
    if (
      spec.base === "geoidSea" &&
      !(
        patch &&
        Array.isArray(patch.metres) &&
        patch.metres.length === patch.nx * patch.ny &&
        patch.nx >= 2 &&
        patch.ny >= 2
      )
    ) {
      return failure('base "geoidSea" needs a baked geoidPatch');
    }

    const CesiumMath = Cesium.Math;
    const ellipsoid =
      globe.ellipsoid ?? Cesium.Ellipsoid.default ?? Cesium.Ellipsoid.WGS84;
    const heightmapSize = spec.heightmapSize ?? 65;
    const hasLimit = Number.isInteger(spec.maxLevel);
    const maxLevel = hasLimit ? spec.maxLevel : null;
    const ownWaterMask = spec.ownWaterMask ?? false;
    const flatHeight = spec.heightMeters ?? 0;
    const maskSize = 256;
    // The sphere the plateau distances are measured on.
    const meanRadius =
      (2 * ellipsoid.maximumRadius + ellipsoid.minimumRadius) / 3;
    const plateaus = (spec.plateaus ?? []).map((plateau) => {
      const lat = CesiumMath.toRadians(plateau.lat);
      return {
        lon: CesiumMath.toRadians(plateau.lon),
        lat,
        cosLat: Math.cos(lat),
        angular: plateau.radiusMeters / meanRadius,
        radiusMeters: plateau.radiusMeters,
        heightAboveBaseMeters: plateau.heightAboveBaseMeters,
      };
    });

    // The first plateau whose great-circle distance to (lon, lat) is within
    // its radius, or undefined (haversine on `meanRadius`).
    function plateauAt(lonRad, latRad) {
      const cosLat = Math.cos(latRad);
      for (let index = 0; index < plateaus.length; index++) {
        const p = plateaus[index];
        const sinHalfLat = Math.sin((latRad - p.lat) / 2);
        const sinHalfLon = Math.sin((lonRad - p.lon) / 2);
        const h =
          sinHalfLat * sinHalfLat + cosLat * p.cosLat * sinHalfLon * sinHalfLon;
        const distanceMeters =
          2 * meanRadius * Math.asin(Math.min(1, Math.sqrt(h)));
        if (distanceMeters <= p.radiusMeters) {
          return p;
        }
      }
      return undefined;
    }

    // Whether any plateau can reach the tile's latitude band (an exact
    // reject: a point within `angular` of a centre is within it in latitude).
    function plateauMayTouch(rectangle) {
      for (let index = 0; index < plateaus.length; index++) {
        const p = plateaus[index];
        if (
          rectangle.south <= p.lat + p.angular &&
          rectangle.north >= p.lat - p.angular
        ) {
          return true;
        }
      }
      return false;
    }

    // Undulation over the baked patch; a point outside the patch box takes the
    // value at the nearest box point.
    function patchMeters(lonDeg, latDeg) {
      const east = patch.west + (patch.nx - 1) * patch.step;
      const south = patch.north - (patch.ny - 1) * patch.step;
      const lonIn = Math.min(Math.max(lonDeg, patch.west), east);
      const latIn = Math.min(Math.max(latDeg, south), patch.north);
      const x = (lonIn - patch.west) / patch.step;
      const y = (patch.north - latIn) / patch.step;
      const x0 = Math.min(Math.max(Math.floor(x), 0), patch.nx - 2);
      const y0 = Math.min(Math.max(Math.floor(y), 0), patch.ny - 2);
      const fx = x - x0;
      const fy = y - y0;
      const m = patch.metres;
      const r0 = y0 * patch.nx + x0;
      const r1 = r0 + patch.nx;
      return (
        m[r0] * (1.0 - fx) * (1.0 - fy) +
        m[r0 + 1] * fx * (1.0 - fy) +
        m[r1] * (1.0 - fx) * fy +
        m[r1 + 1] * fx * fy
      );
    }

    class SyntheticTerrainProvider {
      constructor() {
        this._tilingScheme = new Cesium.GeographicTilingScheme({ ellipsoid });
        // Core/EllipsoidTerrainProvider.js:38-43, with this provider's
        // heightmap width in place of the ellipsoid's 64.
        this._levelZeroMaximumGeometricError =
          Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
            this._tilingScheme.ellipsoid,
            heightmapSize,
            this._tilingScheme.getNumberOfXTilesAtLevel(0),
          );
        this._errorEvent = new Cesium.Event();
      }

      requestTileGeometry(x, y, level) {
        if (hasLimit && level > maxLevel) {
          return Promise.reject(
            new Error(
              `synthetic terrain has no data at level ${level} (maxLevel ${maxLevel})`,
            ),
          );
        }
        const rectangle = this._tilingScheme.tileXYToRectangle(x, y, level);
        const width = heightmapSize;
        const span = width - 1;
        const touches = plateaus.length > 0 && plateauMayTouch(rectangle);
        const buffer = new Float32Array(width * width);
        for (let row = 0; row < width; row++) {
          const latRad =
            rectangle.north -
            (row / span) * (rectangle.north - rectangle.south);
          const latDeg = CesiumMath.toDegrees(latRad);
          for (let col = 0; col < width; col++) {
            const lonRad =
              rectangle.west + (col / span) * (rectangle.east - rectangle.west);
            let height =
              spec.base === "geoidSea"
                ? patchMeters(CesiumMath.toDegrees(lonRad), latDeg)
                : flatHeight;
            if (touches) {
              const plateau = plateauAt(lonRad, latRad);
              if (plateau !== undefined) {
                height += plateau.heightAboveBaseMeters;
              }
            }
            buffer[row * width + col] = height;
          }
        }

        let waterMask;
        if (ownWaterMask === "water") {
          // The one-byte form real providers send for an all-water tile.
          waterMask = new Uint8Array([255]);
        } else if (ownWaterMask === "water-except-plateaus") {
          // Row 0 is north; a texel is land when its centre is on a plateau.
          waterMask = new Uint8Array(maskSize * maskSize).fill(255);
          if (touches) {
            for (let row = 0; row < maskSize; row++) {
              const latRad =
                rectangle.north -
                ((row + 0.5) / maskSize) * (rectangle.north - rectangle.south);
              for (let col = 0; col < maskSize; col++) {
                const lonRad =
                  rectangle.west +
                  ((col + 0.5) / maskSize) * (rectangle.east - rectangle.west);
                if (plateauAt(lonRad, latRad) !== undefined) {
                  waterMask[row * maskSize + col] = 0;
                }
              }
            }
          }
        }

        return Promise.resolve(
          new Cesium.HeightmapTerrainData({
            buffer,
            width,
            height: width,
            // Children exist below the data limit and not at it, so the
            // engine upsamples every deeper tile.
            childTileMask: hasLimit ? (level < maxLevel ? 15 : 0) : 15,
            waterMask,
          }),
        );
      }

      getLevelMaximumGeometricError(level) {
        return this._levelZeroMaximumGeometricError / (1 << level);
      }

      getTileDataAvailable(x, y, level) {
        return hasLimit ? level <= maxLevel : true;
      }

      loadTileDataAvailability() {
        return undefined;
      }

      get errorEvent() {
        return this._errorEvent;
      }

      get credit() {
        return undefined;
      }

      get tilingScheme() {
        return this._tilingScheme;
      }

      get hasWaterMask() {
        return ownWaterMask !== false;
      }

      get hasVertexNormals() {
        return false;
      }

      get availability() {
        return undefined;
      }
    }

    const provider = new SyntheticTerrainProvider();
    globe.terrainProvider = provider;
    const applied = globe.terrainProvider === provider;
    const autoDatum =
      typeof Cesium.VerticalDatum?.fromTerrainProvider === "function"
        ? Cesium.VerticalDatum.fromTerrainProvider(provider)
        : null;
    const record = {
      requested,
      observed: {
        constructor: provider.constructor.name,
        base: spec.base,
        hasWaterMask: provider.hasWaterMask,
        maxLevel,
      },
      applied,
      provider: {
        hasWaterMask: provider.hasWaterMask,
        maxLevel,
        autoDatum,
      },
    };
    if (!applied) {
      record.reason =
        "globe.terrainProvider did not hold the installed provider";
    }
    return record;
  } catch (error) {
    return failure(
      `installing the synthetic terrain threw: ${error?.message ?? error}`,
    );
  }
}

/**
 * PAGE FUNCTION (self-contained). Load the engine's geoid grid (bounded), sample
 * it at the camera, read the ocean facade's applied undulation when the ocean
 * primitive exists, and compare both with the metres baked into the terrain.
 * Never throws.
 *
 * @param {{moduleUrl?: string, lon: number, lat: number, bakedMeters: number,
 *   toleranceM?: number, timeoutMs?: number}} args The camera position (degrees)
 *   and the undulation the terrain delivers there.
 * @returns {Promise<{available: boolean, gridLoaded: boolean,
 *   gridMeters: number|null, facadeMeters: number|null,
 *   deltaGridM: number|null, deltaFacadeM: number|null,
 *   withinTolerance: boolean, reason?: string}>} The receipt.
 */
export async function pageGeoidReceipt({
  moduleUrl = "/Build/CesiumUnminified/index.js",
  lon,
  lat,
  bakedMeters,
  toleranceM = 0.5,
  timeoutMs = 20000,
} = {}) {
  const receipt = (extra) => ({
    available: false,
    gridLoaded: false,
    gridMeters: null,
    facadeMeters: null,
    deltaGridM: null,
    deltaFacadeM: null,
    withinTolerance: false,
    ...extra,
  });
  let timer;
  try {
    if (
      ![lon, lat, bakedMeters, toleranceM, timeoutMs].every(
        (value) => typeof value === "number" && Number.isFinite(value),
      )
    ) {
      return receipt({
        reason:
          "lon, lat, bakedMeters, toleranceM and timeoutMs must be finite numbers",
      });
    }
    const Cesium = await import(moduleUrl);
    const Grid = Cesium.GeoidUndulationGrid;
    if (typeof Grid?.loadEgm2008Async !== "function") {
      return receipt({
        reason: "GeoidUndulationGrid.loadEgm2008Async is not a property here",
      });
    }
    const timedOut = Symbol("timed out");
    const grid = await Promise.race([
      Promise.resolve(Grid.loadEgm2008Async(true)).catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
      }),
    ]);
    if (grid === timedOut) {
      return receipt({
        available: true,
        reason: `the geoid grid did not load within ${timeoutMs} ms`,
      });
    }
    if (grid === undefined || grid === null) {
      return receipt({
        available: true,
        reason: "the geoid grid failed to load",
      });
    }
    const gridMeters = grid.sampleDegrees(lon, lat);
    const deltaGridM = Math.abs(gridMeters - bakedMeters);

    // The ocean facade's applied undulation exists only once its primitive
    // does; the lazy public accessors are not read so no facade is created.
    const ocean = globalThis.viewer?.scene?.globe?._water?._ocean;
    const applied = ocean?.geoidUndulationMeters;
    const facadeMeters =
      typeof applied === "number" && Number.isFinite(applied) ? applied : null;
    const deltaFacadeM =
      facadeMeters === null ? null : Math.abs(facadeMeters - bakedMeters);

    const withinTolerance =
      deltaGridM <= toleranceM &&
      (deltaFacadeM === null || deltaFacadeM <= toleranceM);
    const out = receipt({
      available: true,
      gridLoaded: true,
      gridMeters,
      facadeMeters,
      deltaGridM,
      deltaFacadeM,
      withinTolerance,
    });
    if (!withinTolerance) {
      out.reason =
        `baked ${bakedMeters} m differs from the engine's undulation: ` +
        `grid ${gridMeters} m (delta ${deltaGridM} m)` +
        (facadeMeters === null
          ? ""
          : `, facade ${facadeMeters} m (delta ${deltaFacadeM} m)`) +
        `, tolerance ${toleranceM} m`;
    }
    return out;
  } catch (error) {
    return receipt({
      reason: `reading the geoid receipt threw: ${error?.message ?? error}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Judge a {@link pageGeoidReceipt}: pass only when the engine's grid loaded and
 * every delta read is within tolerance; anything else is NOT RUN (never judged).
 *
 * @param {string} id The verdict id.
 * @param {object|null|undefined} receipt The receipt.
 * @returns {{id: string, pass: boolean, notRun?: true, reason?: string,
 *   deltaGridM?: number, deltaFacadeM?: number|null}} The verdict.
 */
export function geoidReceiptVerdict(id, receipt) {
  if (receipt === null || typeof receipt !== "object") {
    return { id, pass: false, notRun: true, reason: "no geoid receipt" };
  }
  if (receipt.available !== true || receipt.gridLoaded !== true) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: receipt.reason ?? "the engine's geoid grid is not available",
    };
  }
  if (receipt.withinTolerance !== true) {
    return {
      id,
      pass: false,
      notRun: true,
      reason:
        receipt.reason ?? "the baked undulation disagrees with the engine's",
      deltaGridM: receipt.deltaGridM,
      deltaFacadeM: receipt.deltaFacadeM,
    };
  }
  return {
    id,
    pass: true,
    deltaGridM: receipt.deltaGridM,
    deltaFacadeM: receipt.deltaFacadeM,
  };
}
