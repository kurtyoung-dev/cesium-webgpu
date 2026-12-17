import { defined } from "@cesium/core";
/**
 * Converts glTF vertex attribute data to the Float32Array form
 * {@link ModelPrimitiveGeometry} hands to both renderers: normalized
 * integers, KHR_mesh_quantization offsets and steps, and oct-encoded
 * normals.
 *
 * @private
 * @module ModelAttributeConversion
 */

/**
 * Converts vertex color data to Float32Array [0..1] range.
 * Handles UNSIGNED_BYTE (0-255), UNSIGNED_SHORT (0-65535), and FLOAT formats.
 *
 * @param {TypedArray} data - Raw color data
 * @param {string} componentType - "FLOAT", "UNSIGNED_BYTE", or "UNSIGNED_SHORT"
 * @param {boolean} normalized
 * @returns {Float32Array}
 */
function normalizeColorData(data, componentType, normalized) {
  if (data instanceof Float32Array) {
    return data;
  }
  if (!normalized) {
    return new Float32Array(data);
  }
  const result = new Float32Array(data.length);
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
    const scale = 1.0 / 255.0;
    for (let i = 0; i < data.length; i++) {
      result[i] = data[i] * scale;
    }
  } else if (data instanceof Uint16Array) {
    const scale = 1.0 / 65535.0;
    for (let i = 0; i < data.length; i++) {
      result[i] = data[i] * scale;
    }
  } else {
    for (let i = 0; i < data.length; i++) {
      result[i] = data[i];
    }
  }
  return result;
}

/**
 * Divisor for converting normalized integer attribute values back to float.
 * Keyed on the typed-array constructor. glTF's `accessor.normalized = true`
 * means the integer value should be scaled by 1/max so e.g. `UNSIGNED_BYTE
 * 255 → 1.0`. Signed types use 1/(2^N−1) per the glTF spec (so `BYTE -128`
 * clamps to `-1.0` rather than overflowing to `-128/127`).
 * @private
 */
function normalizedDivisor(data) {
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
    return 255.0;
  }
  if (data instanceof Int8Array) {
    return 127.0;
  }
  if (data instanceof Uint16Array) {
    return 65535.0;
  }
  if (data instanceof Int16Array) {
    return 32767.0;
  }
  return 1.0;
}

/**
 * Convert a glTF vertex attribute to Float32Array, honoring:
 *
 *   0. `attribute.quantization.octEncoded` (a normal stored by Draco's
 *      octahedron transform, or a point cloud's oct-encoded normal) — decodes
 *      two values a vertex to a unit vector, three floats a vertex, as
 *      `czm_octDecode` does in the WebGL vertex shader.
 *   1. `attribute.quantization` (KHR_mesh_quantization) — applies
 *      per-component `quantizedVolumeOffset + raw * quantizedVolumeStepSize`
 *      to bring positions/normals/tangents back to their authored range.
 *   2. `attribute.normalized` — applies `raw / typeMax` for integer
 *      attributes (bytes/shorts) so the value lands in [-1, 1] or [0, 1]
 *      as the accessor type requires.
 *   3. Raw float data passthrough — returns the Float32Array directly.
 *
 * Without this, casts like `new Float32Array(int16Data)` reinterpret raw
 * integer values as f32, which makes KHR_mesh_quantization assets
 * (near-universal in production tilesets — Google Photorealistic, most
 * commercial pipelines) render fundamentally wrong: positions collapse to
 * the origin, normals light black, texcoords repeat thousands of times.
 *
 * @param {TypedArray} data Raw attribute data
 * @param {object} [attr] The source attribute (optional; carries
 *   `normalized` and `quantization` metadata when available)
 * @param {number} [componentsPerAttribute=1] Element count per vertex
 *   (3 for POSITION/NORMAL, 4 for TANGENT, 2 for TEXCOORD, etc.).
 *   Only used when quantization offsets are per-component vectors.
 * @returns {Float32Array}
 * @private
 */
function ensureFloat32(data, attr, componentsPerAttribute) {
  if (data instanceof Float32Array) {
    return data;
  }

  const quant = attr && attr.quantization;
  const nc = componentsPerAttribute || 1;

  // Oct-encoded vectors carry two values a vertex and no volume offset or
  // step, so the branches below would cast them as they are.
  if (
    quant &&
    quant.octEncoded === true &&
    typeof quant.normalizationRange === "number" &&
    quant.normalizationRange > 0
  ) {
    return octDecodeToFloat32(
      data,
      quant.normalizationRange,
      quant.octEncodedZXY === true,
    );
  }

  // KHR_mesh_quantization — dequantize with per-component offset + step.
  if (quant) {
    // Quantization fields come through as Cartesian2/3/4 (x/y/z/w) on the
    // Cesium loader path; flatten to a flat Float64 array so the
    // per-component index works uniformly.
    const offset = _flattenVector(quant.quantizedVolumeOffset, nc);
    const step = _flattenVector(quant.quantizedVolumeStepSize, nc);
    if (offset && step) {
      const len = data.length;
      const out = new Float32Array(len);
      if (nc === 3 && len % 3 === 0) {
        const o0 = offset[0];
        const o1 = offset[1];
        const o2 = offset[2];
        const s0 = step[0];
        const s1 = step[1];
        const s2 = step[2];
        for (let i = 0; i + 2 < len; i += 3) {
          out[i] = o0 + data[i] * s0;
          out[i + 1] = o1 + data[i + 1] * s1;
          out[i + 2] = o2 + data[i + 2] * s2;
        }
      } else if (nc === 2 && len % 2 === 0) {
        const o0 = offset[0];
        const o1 = offset[1];
        const s0 = step[0];
        const s1 = step[1];
        for (let i = 0; i + 1 < len; i += 2) {
          out[i] = o0 + data[i] * s0;
          out[i + 1] = o1 + data[i + 1] * s1;
        }
      } else if (nc === 4 && len % 4 === 0) {
        const o0 = offset[0];
        const o1 = offset[1];
        const o2 = offset[2];
        const o3 = offset[3];
        const s0 = step[0];
        const s1 = step[1];
        const s2 = step[2];
        const s3 = step[3];
        for (let i = 0; i + 3 < len; i += 4) {
          out[i] = o0 + data[i] * s0;
          out[i + 1] = o1 + data[i + 1] * s1;
          out[i + 2] = o2 + data[i + 2] * s2;
          out[i + 3] = o3 + data[i + 3] * s3;
        }
      } else if (nc === 1) {
        const o0 = offset[0];
        const s0 = step[0];
        for (let i = 0; i < len; i++) {
          out[i] = o0 + data[i] * s0;
        }
      } else {
        for (let i = 0; i < len; i++) {
          const comp = i % nc;
          out[i] = offset[comp] + data[i] * step[comp];
        }
      }
      return out;
    }
    // Quantization object without the expected fields — fall through to
    // the normalized / cast path.
  }

  // Normalized integer — spec-correct scale to [-1, 1] or [0, 1].
  if (attr && attr.normalized === true) {
    const divisor = normalizedDivisor(data);
    if (divisor !== 1.0) {
      const out = new Float32Array(data.length);
      const invDiv = 1.0 / divisor;
      // Signed normalized types clamp -N to -1 (i.e., the negative extreme
      // equal to the divisor should become -1, not -divisor/divisor = -1
      // — still correct because divisor for signed types is 2^N−1).
      for (let i = 0; i < data.length; i++) {
        out[i] = data[i] * invDiv;
      }
      return out;
    }
  }

  // Raw cast — last resort. Correct for non-normalized integer attributes
  // that the shader is expected to treat as integer-valued floats (rare
  // for POSITION/NORMAL/TEXCOORD but legitimate for some custom semantics).
  return new Float32Array(data);
}

/**
 * Decodes oct-encoded unit vectors, two values a vertex in
 * [0, `range`], to three floats a vertex: the CPU form of
 * `czm_octDecode(encoded, range)`, with (0, 0) decoded to the zero vector, and
 * of its `.zxy` swizzle when `zxy` is set.
 *
 * @param {TypedArray} data Two encoded values a vertex.
 * @param {number} range The largest encoded value.
 * @param {boolean} zxy True when the decoded vector is stored as (y, z, x),
 *   so the result is the decoded vector's (z, x, y).
 * @returns {Float32Array}
 * @private
 */
function octDecodeToFloat32(data, range, zxy) {
  const count = Math.floor(data.length / 2);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const encodedX = data[2 * i];
    const encodedY = data[2 * i + 1];
    if (encodedX === 0 && encodedY === 0) {
      continue;
    }
    let x = (encodedX / range) * 2.0 - 1.0;
    let y = (encodedY / range) * 2.0 - 1.0;
    const z = 1.0 - Math.abs(x) - Math.abs(y);
    if (z < 0.0) {
      const foldedX = (1.0 - Math.abs(y)) * (x >= 0.0 ? 1.0 : -1.0);
      y = (1.0 - Math.abs(x)) * (y >= 0.0 ? 1.0 : -1.0);
      x = foldedX;
    }
    const inverseLength = 1.0 / Math.sqrt(x * x + y * y + z * z);
    const o = 3 * i;
    if (zxy) {
      out[o] = z * inverseLength;
      out[o + 1] = x * inverseLength;
      out[o + 2] = y * inverseLength;
    } else {
      out[o] = x * inverseLength;
      out[o + 1] = y * inverseLength;
      out[o + 2] = z * inverseLength;
    }
  }
  return out;
}

/**
 * Flatten a number, a Cartesian2/3/4 (or plain array) into a length-nc flat
 * array. Returns null if the input is falsy.
 * @private
 */
function _flattenVector(v, nc) {
  if (!defined(v)) {
    return null;
  }
  // A SCALAR attribute's offset and step are plain numbers
  // (WEB3D_quantized_attributes, or a quantized Draco scalar).
  if (typeof v === "number") {
    const out = new Float64Array(nc);
    out[0] = v;
    return out;
  }
  if (
    Array.isArray(v) ||
    v instanceof Float32Array ||
    v instanceof Float64Array
  ) {
    return v;
  }
  // Cartesian2 / Cartesian3 / Cartesian4 — read x, y, z, w as available
  if (typeof v === "object" && typeof v.x === "number") {
    const out = new Float64Array(nc);
    out[0] = v.x;
    if (nc >= 2) {
      out[1] = v.y ?? 0;
    }
    if (nc >= 3) {
      out[2] = v.z ?? 0;
    }
    if (nc >= 4) {
      out[3] = v.w ?? 0;
    }
    return out;
  }
  return null;
}

/**
 * Gets component type name from typed array.
 * @private
 */
function getComponentTypeName(data) {
  if (data instanceof Float32Array) {
    return "FLOAT";
  }
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
    return "UNSIGNED_BYTE";
  }
  if (data instanceof Uint16Array) {
    return "UNSIGNED_SHORT";
  }
  if (data instanceof Int16Array) {
    return "SHORT";
  }
  return "FLOAT";
}

export { ensureFloat32, getComponentTypeName, normalizeColorData };
export default Object.freeze({
  ensureFloat32,
  getComponentTypeName,
  normalizeColorData,
});
