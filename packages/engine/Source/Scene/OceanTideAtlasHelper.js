import Cartographic from "../Core/Cartographic.js";
import Credit from "../Core/Credit.js";
import defined from "../Core/defined.js";
import DeveloperError from "../Core/DeveloperError.js";
import HarmonicTideModel from "../Core/HarmonicTideModel.js";
import CesiumMath from "../Core/Math.js";
import Resource from "../Core/Resource.js";
import RuntimeError from "../Core/RuntimeError.js";
import TideConstituentGrid from "../Core/TideConstituentGrid.js";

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
export const DEFAULT_OCEAN_CASCADE_LENGTHS = Object.freeze([250.0, 42.0, 7.0]);

/**
 * Required CC-BY 4.0 attribution text for an active EOT20 harmonic tide atlas.
 *
 * @type {string}
 * @private
 */
export const EOT20_TIDE_CREDIT_HTML =
  "EOT20 Global Ocean Tide Model (Hart-Davis et al., 2021, DGFI-TUM, CC-BY 4.0)";

const scratchCartographic = new Cartographic();
const scratchHarmonicResult = {
  heightM: 0.0,
  semidiurnalM: 0.0,
  diurnalM: 0.0,
  longPeriodM: 0.0,
  overtideM: 0.0,
  valid: false,
};
let sharedEot20Credit;

function getEot20Credit() {
  if (!defined(sharedEot20Credit)) {
    sharedEot20Credit = new Credit(EOT20_TIDE_CREDIT_HTML, false);
  }
  return sharedEot20Credit;
}

export function normalizeOceanSpectrumModel(value) {
  return value === "jonswap" || value === "phillips" ? value : undefined;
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
    return new TideConstituentGrid(atlasOrBuffer);
  }
  if (ArrayBuffer.isView(atlasOrBuffer)) {
    const slice = atlasOrBuffer.buffer.slice(
      atlasOrBuffer.byteOffset,
      atlasOrBuffer.byteOffset + atlasOrBuffer.byteLength,
    );
    return new TideConstituentGrid(slice);
  }
  if (
    typeof atlasOrBuffer.sampleInto === "function" &&
    typeof atlasOrBuffer.createStation === "function"
  ) {
    return atlasOrBuffer;
  }
  throw new DeveloperError(
    "tideAtlas must be a TideConstituentGrid or a TCG1 ArrayBuffer.",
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
      return new TideConstituentGrid(verifiedBuffer);
    });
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
  if (
    !defined(primitive._tideStation) ||
    primitive._tideStationAtlas !== atlas
  ) {
    primitive._tideStation = atlas.createStation();
    primitive._tideStationAtlas = atlas;
  }
  const carto = ellipsoid.cartesianToCartographic(anchor, scratchCartographic);
  if (!defined(carto)) {
    return undefined;
  }
  const lonDegrees = CesiumMath.toDegrees(carto.longitude);
  const latDegrees = CesiumMath.toDegrees(carto.latitude);
  atlas.sampleInto(lonDegrees, latDegrees, primitive._tideStation);
  if (primitive._tideStation.valid !== true) {
    return undefined;
  }
  const predicted = HarmonicTideModel.predict(
    time,
    primitive._tideStation,
    scratchHarmonicResult,
  );
  if (predicted.valid !== true || !Number.isFinite(predicted.heightM)) {
    return undefined;
  }
  return predicted.heightM;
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
  sampleOceanTideAtlasHeight,
});

export default OceanTideAtlasHelper;
