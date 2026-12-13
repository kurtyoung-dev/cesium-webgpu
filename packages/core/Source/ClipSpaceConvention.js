import DeveloperError from "./DeveloperError.js";

/**
 * Immutable description of the clip-space depth convention used to construct
 * projection matrices.
 *
 * WebGL maps the near and far planes to -1 and 1 in normalized device
 * coordinates. WebGPU maps them to 0 and 1. Keeping this value explicit avoids
 * renderer construction order changing process-global math behavior.
 *
 * @typedef {object} ClipSpaceConventionRecord
 * @property {number} id Stable integer used by projection caches.
 * @property {string} name Human-readable backend convention name.
 * @property {number} nearDepth Normalized-device-coordinate depth at the near plane.
 * @property {number} farDepth Normalized-device-coordinate depth at the far plane.
 * @property {boolean} depthRangeZeroToOne Whether depth is in the 0-to-1 range.
 * @property {boolean} reverseZ Whether near maps to 1 and far maps to 0.
 */

const webgl = Object.freeze({
  id: 0,
  name: "webgl",
  nearDepth: -1.0,
  farDepth: 1.0,
  depthRangeZeroToOne: false,
  reverseZ: false,
});

const webgpu = Object.freeze({
  id: 1,
  name: "webgpu",
  nearDepth: 0.0,
  farDepth: 1.0,
  depthRangeZeroToOne: true,
  reverseZ: false,
});

const webgpuReverseZ = Object.freeze({
  id: 2,
  name: "webgpu-reverse-z",
  nearDepth: 1.0,
  farDepth: 0.0,
  depthRangeZeroToOne: true,
  reverseZ: true,
});

/**
 * Canonical clip-space conventions. The records are frozen singletons so they
 * are safe to retain on a graphics context and cheap to use as cache identity.
 *
 * @namespace ClipSpaceConvention
 */
const ClipSpaceConvention = Object.freeze({
  WEBGL: webgl,
  WEBGPU: webgpu,
  WEBGPU_REVERSE_Z: webgpuReverseZ,

  /**
   * Returns the canonical convention for a depth-range capability.
   *
   * @param {boolean} depthRangeZeroToOne Whether the context uses 0-to-1 depth.
   * @param {boolean} [reverseZ=false] Whether near maps to 1 and far maps to 0.
   * @returns {ClipSpaceConventionRecord} The canonical immutable record.
   */
  fromDepthRangeZeroToOne: function (depthRangeZeroToOne, reverseZ) {
    if (!depthRangeZeroToOne) {
      return webgl;
    }
    return reverseZ ? webgpuReverseZ : webgpu;
  },

  /**
   * Validates and canonicalizes a convention supplied to a projection builder.
   * Undefined deliberately means WebGL for public API compatibility.
   *
   * @param {ClipSpaceConventionRecord} [convention] The convention to normalize.
   * @returns {ClipSpaceConventionRecord} A canonical immutable record.
   * @private
   */
  normalize: function (convention) {
    if (convention === undefined || convention === webgl) {
      return webgl;
    }
    if (convention === webgpu) {
      return webgpu;
    }
    if (convention === webgpuReverseZ) {
      return webgpuReverseZ;
    }

    throw new DeveloperError(
      "clipSpaceConvention must be ClipSpaceConvention.WEBGL, ClipSpaceConvention.WEBGPU, or ClipSpaceConvention.WEBGPU_REVERSE_Z.",
    );
  },
});

export default ClipSpaceConvention;
