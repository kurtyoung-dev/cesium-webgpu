import {
  Cartesian3,
  Cartographic,
  defined,
  DeveloperError,
  Math as CesiumMath,
  RuntimeError,
  VerticalExaggeration,
} from "@cesium/core";
import Credit from "../Core/Credit.js";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import HarmonicTideModel from "../Core/HarmonicTideModel.js";
import Resource from "../Core/Resource.js";
import TideConstituentGrid from "../Core/TideConstituentGrid.js";
import TideModel from "../Core/TideModel.js";
import VerticalDatum from "../Core/VerticalDatum.js";

/**
 * Shared option normalization and harmonic tide atlas helpers for
 * {@link GlobeWaterOcean} and {@link OceanSurfacePrimitive}.
 *
 * @module OceanTideAtlasHelper
 * @private
 */

/**
 * Default three-cascade spectral domain lengths in metres (`[250, 42, 7]`).
 * Spaced by a near-uniform ~5.95x geometric ratio so large swell, intermediate
 * wind-chop, and capillary-gravity ripples partition wavenumber space without
 * spectral gaps.
 *
 * @type {ReadonlyArray<number>}
 * @private
 */
export const DEFAULT_OCEAN_CASCADE_LENGTHS = Object.freeze([379.0, 67.0, 11.0]);

/**
 * Required CC-BY 4.0 attribution text for an active EOT20 harmonic tide atlas.
 *
 * @type {string}
 * @private
 */
export const EOT20_TIDE_CREDIT_HTML =
  "EOT20 Global Ocean Tide Model (Hart-Davis et al., 2021, DGFI-TUM, CC-BY 4.0)";

const scratchCartographic = new Cartographic();
const scratchCartesian3 = new Cartesian3();
const scratchHarmonicResult = {
  heightM: 0.0,
  semidiurnalM: 0.0,
  diurnalM: 0.0,
  longPeriodM: 0.0,
  overtideM: 0.0,
  valid: false,
};
const cachedAtlasPhasors = new WeakMap();
let sharedEot20Credit;

const EOT2_MAGIC = 0x32544f45; // "EOT2" little-endian
const EOT2_VERSION = 1;
const EOT2_HEADER_BYTES = 24;
const cachedCustomCredits = new Map();

function getEot20Credit(creditHtml) {
  const html =
    typeof creditHtml === "string" && creditHtml.trim().length > 0
      ? creditHtml.trim()
      : EOT20_TIDE_CREDIT_HTML;
  if (html === EOT20_TIDE_CREDIT_HTML) {
    if (!defined(sharedEot20Credit)) {
      sharedEot20Credit = new Credit(EOT20_TIDE_CREDIT_HTML, false);
    }
    return sharedEot20Credit;
  }
  let credit = cachedCustomCredits.get(html);
  if (!defined(credit)) {
    credit = new Credit(html, false);
    cachedCustomCredits.set(html, credit);
  }
  return credit;
}

/**
 * Unwraps an EOT2 harmonic archive envelope (24-byte header + UTF-8 JSON
 * metadata + 8-byte-aligned TCG1 payload) or passes through a raw TCG1 buffer.
 *
 * @param {ArrayBuffer|ArrayBufferView} buffer Raw EOT2 or TCG1 bytes.
 * @returns {{tcg1Buffer: ArrayBuffer, creditHtml: string|undefined, metadata: object|undefined}}
 * @private
 */
export function unwrapEot2ArchiveBuffer(buffer) {
  const u8 =
    buffer instanceof Uint8Array
      ? buffer
      : ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(buffer);
  if (u8.byteLength >= EOT2_HEADER_BYTES) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (view.getUint32(0, true) === EOT2_MAGIC) {
      const version = view.getUint32(4, true);
      if (version !== EOT2_VERSION) {
        throw new DeveloperError(
          `Unsupported EOT2 archive version ${version}.`,
        );
      }
      const jsonBytes = view.getUint32(8, true);
      const tcg1Offset = view.getUint32(12, true);
      const tcg1Bytes = view.getUint32(16, true);
      if (
        tcg1Offset < EOT2_HEADER_BYTES + jsonBytes ||
        tcg1Offset % 8 !== 0 ||
        tcg1Offset + tcg1Bytes > u8.byteLength
      ) {
        throw new DeveloperError(
          "EOT2 archive envelope offsets or alignment are invalid.",
        );
      }
      const jsonSlice = u8.subarray(
        EOT2_HEADER_BYTES,
        EOT2_HEADER_BYTES + jsonBytes,
      );
      const metadata = JSON.parse(new TextDecoder().decode(jsonSlice));
      const creditHtml =
        typeof metadata?.creditHtml === "string" &&
        metadata.creditHtml.trim().length > 0
          ? metadata.creditHtml.trim()
          : undefined;
      if (!defined(creditHtml)) {
        throw new DeveloperError(
          "EOT2 archive metadata is missing required creditHtml.",
        );
      }
      const tcg1Buffer = u8.buffer.slice(
        u8.byteOffset + tcg1Offset,
        u8.byteOffset + tcg1Offset + tcg1Bytes,
      );
      return { tcg1Buffer, creditHtml, metadata };
    }
  }
  const tcg1Buffer =
    buffer instanceof ArrayBuffer
      ? buffer
      : u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  return { tcg1Buffer, creditHtml: undefined, metadata: undefined };
}

function buildGridFromAtlasBuffer(buffer) {
  const { tcg1Buffer, creditHtml, metadata } = unwrapEot2ArchiveBuffer(buffer);
  const grid = new TideConstituentGrid(tcg1Buffer);
  if (defined(creditHtml)) {
    grid._creditHtml = creditHtml;
  }
  if (defined(metadata)) {
    grid._archiveMetadata = metadata;
  }
  return grid;
}

export function normalizeOceanSpectrumModel(value) {
  return value === "jonswap" || value === "phillips" || value === "hasselmann"
    ? value
    : undefined;
}

export function normalizeOceanCascadeLengths(value) {
  if (
    (!Array.isArray(value) && !ArrayBuffer.isView(value)) ||
    value.length < 3
  ) {
    return undefined;
  }
  const l0 = Number(value[0]);
  const l1 = Number(value[1]);
  const l2 = Number(value[2]);
  if (
    !Number.isFinite(l0) ||
    !Number.isFinite(l1) ||
    !Number.isFinite(l2) ||
    !(l0 > 0.0) ||
    !(l1 > 0.0) ||
    !(l2 > 0.0)
  ) {
    return undefined;
  }
  return Object.freeze([l0, l1, l2]);
}

export function coerceOceanTideAtlas(atlasOrBuffer) {
  if (!defined(atlasOrBuffer)) {
    return undefined;
  }
  if (atlasOrBuffer instanceof TideConstituentGrid) {
    return atlasOrBuffer;
  }
  if (atlasOrBuffer instanceof ArrayBuffer) {
    return buildGridFromAtlasBuffer(atlasOrBuffer);
  }
  if (ArrayBuffer.isView(atlasOrBuffer)) {
    return buildGridFromAtlasBuffer(atlasOrBuffer);
  }
  if (
    typeof atlasOrBuffer.sampleInto === "function" &&
    typeof atlasOrBuffer.createStation === "function"
  ) {
    return atlasOrBuffer;
  }
  throw new DeveloperError(
    "tideAtlas must be a TideConstituentGrid or a TCG1/EOT2 ArrayBuffer.",
  );
}

function bytesToLowerHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function verifyArrayBufferSha256(buffer, expectedSha256) {
  const expected = String(expectedSha256).trim().toLowerCase();
  if (expected.length === 0) {
    return Promise.resolve(buffer);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!defined(subtle) || typeof subtle.digest !== "function") {
    return Promise.reject(
      new RuntimeError(
        "WebCrypto subtle.digest is unavailable to verify tide atlas SHA-256.",
      ),
    );
  }
  return subtle.digest("SHA-256", buffer).then(function (digestBuffer) {
    const actual = bytesToLowerHex(new Uint8Array(digestBuffer));
    if (actual !== expected) {
      throw new RuntimeError(
        `Tide atlas SHA-256 mismatch: expected ${expected}, got ${actual}.`,
      );
    }
    return buffer;
  });
}

export function loadOceanTideAtlas(urlOrResource, options) {
  const resource = Resource.createIfNeeded(urlOrResource);
  const expectedSha256 = options?.sha256;
  return resource
    .fetchArrayBuffer()
    .then(function (buffer) {
      if (!defined(buffer)) {
        throw new RuntimeError("Failed to fetch tide atlas ArrayBuffer.");
      }
      if (defined(expectedSha256)) {
        return verifyArrayBufferSha256(buffer, expectedSha256);
      }
      return buffer;
    })
    .then(function (verifiedBuffer) {
      return buildGridFromAtlasBuffer(verifiedBuffer);
    });
}

function ensureAtlasPhasorEntry(atlas, time) {
  const constituents = atlas._constituents ?? atlas.constituents;
  if (!Array.isArray(constituents) || constituents.length === 0) {
    return undefined;
  }
  let entry = cachedAtlasPhasors.get(atlas);
  if (!defined(entry) || entry.cosPhasors.length !== constituents.length) {
    entry = {
      dayNumber: NaN,
      secondsOfDay: NaN,
      constituents,
      cosPhasors: new Float64Array(constituents.length),
      sinPhasors: new Float64Array(constituents.length),
      phasorResult: {
        valid: false,
        cosPhasors: undefined,
        sinPhasors: undefined,
        m2NodalFactor: 1.0,
        meanSubLunarLongitude: 0.0,
      },
      sampleResult: {
        valid: false,
        coverage: 0.0,
        heightM: 0.0,
      },
      station:
        typeof atlas.createStation === "function"
          ? atlas.createStation()
          : undefined,
    };
    cachedAtlasPhasors.set(atlas, entry);
  }
  const dayNumber = time.dayNumber;
  const secondsOfDay = time.secondsOfDay;
  if (
    entry.dayNumber !== dayNumber ||
    entry.secondsOfDay !== secondsOfDay ||
    entry.phasorResult.valid !== true
  ) {
    HarmonicTideModel.computePhasors(
      time,
      entry.constituents,
      entry.cosPhasors,
      entry.sinPhasors,
      undefined,
      entry.phasorResult,
    );
    entry.dayNumber = dayNumber;
    entry.secondsOfDay = secondsOfDay;
  }
  return entry;
}

export function sampleTideAtlasWithCachedPhasors(
  atlas,
  time,
  lonRad,
  latRad,
  creditDisplay,
) {
  if (
    !defined(atlas) ||
    !defined(time) ||
    !Number.isFinite(lonRad) ||
    !Number.isFinite(latRad)
  ) {
    return undefined;
  }
  const lonDegrees = CesiumMath.toDegrees(lonRad);
  const latDegrees = CesiumMath.toDegrees(latRad);
  if (typeof atlas.sampleHeightWithPhasors === "function") {
    const entry = ensureAtlasPhasorEntry(atlas, time);
    if (defined(entry) && entry.phasorResult.valid === true) {
      const sampled = atlas.sampleHeightWithPhasors(
        lonDegrees,
        latDegrees,
        entry.cosPhasors,
        entry.sinPhasors,
        entry.sampleResult,
      );
      if (sampled.valid === true && Number.isFinite(sampled.heightM)) {
        if (
          defined(creditDisplay) &&
          typeof creditDisplay.addCreditToNextFrame === "function"
        ) {
          creditDisplay.addCreditToNextFrame(getEot20Credit(atlas._creditHtml));
        }
        return sampled.heightM;
      }
      return undefined;
    }
  }
  if (typeof atlas.sampleInto === "function") {
    let entry = cachedAtlasPhasors.get(atlas);
    if (!defined(entry)) {
      entry = {
        dayNumber: NaN,
        secondsOfDay: NaN,
        constituents: undefined,
        cosPhasors: new Float64Array(0),
        sinPhasors: new Float64Array(0),
        phasorResult: { valid: false },
        sampleResult: { valid: false, coverage: 0.0, heightM: 0.0 },
        station:
          typeof atlas.createStation === "function"
            ? atlas.createStation()
            : undefined,
      };
      cachedAtlasPhasors.set(atlas, entry);
    }
    const station = entry.station;
    if (defined(station)) {
      atlas.sampleInto(lonDegrees, latDegrees, station);
      if (station.valid === true) {
        const predicted = HarmonicTideModel.predict(
          time,
          station,
          scratchHarmonicResult,
        );
        if (predicted.valid === true && Number.isFinite(predicted.heightM)) {
          if (
            defined(creditDisplay) &&
            typeof creditDisplay.addCreditToNextFrame === "function"
          ) {
            creditDisplay.addCreditToNextFrame(
              getEot20Credit(atlas._creditHtml),
            );
          }
          return predicted.heightM;
        }
      }
    }
  }
  return undefined;
}

export function sampleOceanTideAtlasHeight(
  primitive,
  anchor,
  time,
  ellipsoid,
  frameState,
) {
  const atlas = primitive._tideAtlas;
  if (!defined(atlas) || !defined(time)) {
    return undefined;
  }
  if (
    defined(frameState?.creditDisplay) &&
    typeof frameState.creditDisplay.addCreditToNextFrame === "function"
  ) {
    frameState.creditDisplay.addCreditToNextFrame(getEot20Credit());
  }
  const carto = ellipsoid.cartesianToCartographic(anchor, scratchCartographic);
  if (!defined(carto)) {
    return undefined;
  }
  return sampleTideAtlasWithCachedPhasors(
    atlas,
    time,
    carto.longitude,
    carto.latitude,
    undefined,
  );
}

export function evaluateUnifiedTideMeters(options) {
  if (!defined(options) || options.tideEnabled === false) {
    return 0.0;
  }
  const time = options.time;
  if (!defined(time)) {
    return 0.0;
  }
  const ellipsoid = options.ellipsoid;
  let lonRad = options.lonRad;
  let latRad = options.latRad;
  let posWC = options.posWC;
  if (
    (!Number.isFinite(lonRad) || !Number.isFinite(latRad)) &&
    defined(posWC) &&
    defined(ellipsoid) &&
    typeof ellipsoid.cartesianToCartographic === "function"
  ) {
    const carto = ellipsoid.cartesianToCartographic(posWC, scratchCartographic);
    if (defined(carto)) {
      lonRad = carto.longitude;
      latRad = carto.latitude;
    }
  }
  if (
    !defined(posWC) &&
    Number.isFinite(lonRad) &&
    Number.isFinite(latRad) &&
    defined(ellipsoid) &&
    typeof ellipsoid.cartographicToCartesian === "function"
  ) {
    scratchCartographic.longitude = lonRad;
    scratchCartographic.latitude = latRad;
    scratchCartographic.height = 0.0;
    posWC = ellipsoid.cartographicToCartesian(
      scratchCartographic,
      scratchCartesian3,
    );
  }

  let raw;
  const tideCallback = options.tideCallback;
  const harmonicTideModel = options.harmonicTideModel;
  const tideAtlas = options.tideAtlas;
  if (typeof tideCallback === "function") {
    raw = defined(posWC) ? tideCallback(posWC, time) : 0.0;
  } else if (
    typeof harmonicTideModel?.evaluateHeight === "function" &&
    Number.isFinite(lonRad) &&
    Number.isFinite(latRad)
  ) {
    raw = harmonicTideModel.evaluateHeight(time, lonRad, latRad);
  } else if (
    typeof harmonicTideModel?.equilibriumHeight === "function" &&
    Number.isFinite(lonRad) &&
    Number.isFinite(latRad)
  ) {
    const gcLat = Math.atan(0.9933056200098587 * Math.tan(latRad));
    raw = harmonicTideModel.equilibriumHeight(time, lonRad, gcLat);
  } else {
    let atlasHeight;
    if (
      defined(tideAtlas) &&
      Number.isFinite(lonRad) &&
      Number.isFinite(latRad)
    ) {
      atlasHeight = sampleTideAtlasWithCachedPhasors(
        tideAtlas,
        time,
        lonRad,
        latRad,
        options.creditDisplay,
      );
    }
    raw =
      typeof atlasHeight === "number" && Number.isFinite(atlasHeight)
        ? atlasHeight
        : defined(posWC)
          ? TideModel.equilibriumHeight(time, posWC)
          : 0.0;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    raw = 0.0;
  }
  const exag = options.tideExaggeration;
  const scale = typeof exag === "number" && Number.isFinite(exag) ? exag : 1.0;
  const scaled = raw * scale;
  return scaled === 0 ? 0.0 : scaled;
}

export function evaluateUnifiedSeaLevelMeters(options) {
  if (!defined(options)) {
    return 0.0;
  }
  const ellipsoid = options.ellipsoid;
  let lonRad = options.lonRad;
  let latRad = options.latRad;
  const posWC = options.posWC;
  if (
    (!Number.isFinite(lonRad) || !Number.isFinite(latRad)) &&
    defined(posWC) &&
    defined(ellipsoid) &&
    typeof ellipsoid.cartesianToCartographic === "function"
  ) {
    const carto = ellipsoid.cartesianToCartographic(posWC, scratchCartographic);
    if (defined(carto)) {
      lonRad = carto.longitude;
      latRad = carto.latitude;
    }
  }

  let datumM = 0.0;
  if (
    typeof options.seaLevelOffset === "number" &&
    Number.isFinite(options.seaLevelOffset)
  ) {
    datumM = options.seaLevelOffset;
  } else {
    const datum =
      options.resolvedDatum ??
      VerticalDatum.resolve(
        options.rawDatum ?? VerticalDatum.AUTO,
        options.terrainProvider,
      );
    if (datum === VerticalDatum.GEOID) {
      const grid =
        GeoidUndulationGrid.getEgm2008?.() ??
        GeoidUndulationGrid.getLoadedEgm2008?.();
      if (defined(grid) && Number.isFinite(lonRad) && Number.isFinite(latRad)) {
        const sampled =
          typeof grid.sample === "function"
            ? grid.sample(lonRad, latRad)
            : grid.sampleRadians?.(lonRad, latRad);
        if (typeof sampled === "number" && Number.isFinite(sampled)) {
          datumM = sampled;
        }
      } else if (
        options.requestGeoidLoad === true &&
        typeof GeoidUndulationGrid.loadEgm2008Async === "function"
      ) {
        GeoidUndulationGrid.loadEgm2008Async();
      }
    }
  }

  const tideM = evaluateUnifiedTideMeters({
    time: options.time,
    posWC,
    lonRad,
    latRad,
    ellipsoid,
    tideEnabled: options.tideEnabled,
    tideExaggeration: options.tideExaggeration,
    tideCallback: options.tideCallback,
    harmonicTideModel: options.harmonicTideModel,
    tideAtlas: options.tideAtlas,
    creditDisplay: options.creditDisplay,
  });

  const pressure = options.meanSeaLevelPressure;
  const surgeM =
    typeof pressure === "number" && Number.isFinite(pressure)
      ? (1013.25 - pressure) * 0.01
      : 0.0;

  let height = datumM + tideM + surgeM;
  const scale =
    typeof options.verticalExaggeration === "number" &&
    Number.isFinite(options.verticalExaggeration)
      ? options.verticalExaggeration
      : 1.0;
  const relative =
    typeof options.verticalExaggerationRelativeHeight === "number" &&
    Number.isFinite(options.verticalExaggerationRelativeHeight)
      ? options.verticalExaggerationRelativeHeight
      : 0.0;
  if (scale !== 1.0) {
    height = VerticalExaggeration.getHeight(height, scale, relative);
  }
  return Number.isFinite(height) ? height : 0.0;
}

/**
 * Namespace default export for engine barrel compatibility (`createIndexJs`).
 * @private
 */
const OceanTideAtlasHelper = Object.freeze({
  DEFAULT_OCEAN_CASCADE_LENGTHS,
  EOT20_TIDE_CREDIT_HTML,
  normalizeOceanSpectrumModel,
  normalizeOceanCascadeLengths,
  coerceOceanTideAtlas,
  verifyArrayBufferSha256,
  loadOceanTideAtlas,
  sampleTideAtlasWithCachedPhasors,
  sampleOceanTideAtlasHeight,
  evaluateUnifiedTideMeters,
  evaluateUnifiedSeaLevelMeters,
});

export default OceanTideAtlasHelper;
