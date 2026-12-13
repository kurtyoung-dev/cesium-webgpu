import {
  Cartesian3,
  Check,
  Color,
  defined,
  DeveloperError,
  Frozen,
  JulianDate,
} from "@cesium/core";

/**
 * Keyframed position kernel family for {@link ComputeInstanceCollection}.
 * Where the orbital kernel DERIVES each object's position from a
 * closed-form analytic model (six mean elements + secular rates), this kernel
 * handles the complementary, non-derivable regime: a dense catalog of
 * time-dynamic objects whose positions are given as KEYFRAMES — discrete
 * <code>(time, position)</code> samples that the GPU interpolates at the
 * current clock time. This is the GPU-resident analogue of Cesium's
 * {@link SampledPositionProperty}: a CZML / entity catalog of keyframed
 * objects becomes one storage buffer the kernel walks each frame, instead of
 * N JavaScript <code>getValue</code> calls per frame on the CPU.
 *
 * <h4>Why a kernel FAMILY, not a one-off kernel</h4>
 *
 * The keyframe COUNT per instance (hence the param-lane stride) is fixed at
 * pipeline-build time — a WGSL <code>array&lt;f32&gt;</code> kernel can't take
 * a per-instance variable-length list without a separate offset table. So this
 * is a <em>factory</em>: {@link SampledPositionKernel.create} bakes a concrete
 * <code>maxKeyframes</code> into a matched WGSL kernel + JS cpuKernel +
 * param-packer, all sharing ONE lane layout. Two catalogs with different
 * keyframe budgets are two <code>create</code> calls (two kernels, two
 * collections). Instances with FEWER keyframes than the budget store their
 * real count in lane 0 and leave the trailing slots unused.
 *
 * <h4>Param-lane layout (per instance, stride = 1 + 4 * maxKeyframes)</h4>
 *
 * <pre>
 *   lane 0                      : keyframeCount (as f32; 1..maxKeyframes)
 *   lanes 1 + 4*k .. 4 + 4*k    : keyframe k = (timeSeconds, x, y, z)
 * </pre>
 *
 * <code>timeSeconds</code> is seconds since the collection epoch (the same
 * clock the kernel's <code>time</code> argument carries); <code>x/y/z</code>
 * are absolute ECEF meters. Keyframes MUST be sorted ascending by time (the
 * packer asserts this) — the interpolation search relies on it.
 *
 * <h4>Interpolation</h4>
 *
 * Supports <code>"linear"</code> (default), cubic Catmull-Rom <code>"hermite"</code>,
 * and 4-point <code>"lagrange"</code> interpolation over an <code>O(log K)</code>
 * binary-searched keyframe bracket, with HOLD extrapolation outside the sample
 * span.
 *
 * Both backends share ONE element layout by this factory's contract: the WGSL
 * kernel runs on WebGPU (compute), the JS <code>cpuKernel</code> runs on the
 * WebGL2 fallback, and {@link SampledPositionKernel.sample} is the pure-JS
 * reference both must match (used by the probe to validate parity against an
 * independent CPU interpolation).
 *
 * @namespace SampledPositionKernel
 *
 * @example
 * // A catalog of 5000 keyframed objects, up to 8 samples each.
 * const family = Cesium.SampledPositionKernel.create({ maxKeyframes: 8 });
 * const collection = scene.primitives.add(
 *   new Cesium.ComputeInstanceCollection({
 *     kernel: family.kernel,
 *     cpuKernel: family.cpuKernel,        // WebGL2 fallback
 *     floatsPerInstance: family.floatsPerInstance,
 *   }),
 * );
 * const epoch = Cesium.JulianDate.now();
 * collection.epoch = epoch;
 * for (const track of catalog) {
 *   // track.keyframes = [{ time: JulianDate, position: Cartesian3 }, ...]
 *   collection.addInstance(family.packInstance(track.keyframes, epoch));
 * }
 */
const SampledPositionKernel = {};

// Hard ceiling on the per-instance keyframe budget. Each keyframe is 4 lanes,
// and ComputeInstanceCollection caps floatsPerInstance at 1024, so
// 1 + 4 * maxKeyframes <= 1024 => maxKeyframes <= 255. Keep a round, lower
// cap (a 255-keyframe-per-instance catalog is well outside the dense-regime
// this family targets and would balloon the params buffer).
const MAX_KEYFRAMES_LIMIT = 64;

/**
 * Compose the WGSL <code>csm_computeInstance</code> kernel for a baked
 * <code>maxKeyframes</code>. The lane layout (count @0, then time/x/y/z
 * quadruples) MUST match {@link SampledPositionKernel#packInstance} and the
 * JS cpuKernel below. The interpolation is linear with HOLD extrapolation.
 *
 * @param {number} maxKeyframes
 * @param {Color} color
 * @param {number} pixelSize
 * @returns {string}
 * @private
 */
function buildWgslKernel(maxKeyframes, color, pixelSize, mode = "linear") {
  const r = color.red.toFixed(6);
  const g = color.green.toFixed(6);
  const b = color.blue.toFixed(6);
  const a = color.alpha.toFixed(6);
  const ps = pixelSize.toFixed(6);
  const modeId = mode === "hermite" ? 1 : mode === "lagrange" ? 2 : 0;
  return `
const SPK_MAX_KEYFRAMES: u32 = ${maxKeyframes >>> 0}u;
const SPK_MODE: u32 = ${modeId}u;

fn spkReadPos(kf0: u32, idx: u32) -> vec3<f32> {
  let off = kf0 + idx * 4u;
  return vec3<f32>(params[off + 1u], params[off + 2u], params[off + 3u]);
}

fn csm_computeInstance(index: u32, time: f32) -> ComputeInstanceOut {
  let base = index * FLOATS_PER_INSTANCE;
  var count: u32 = u32(max(params[base + 0u], 1.0));
  if (count > SPK_MAX_KEYFRAMES) {
    count = SPK_MAX_KEYFRAMES;
  }

  let kf0 = base + 1u;
  let t0 = params[kf0 + 0u];
  if (time <= t0 || count == 1u) {
    var outHead: ComputeInstanceOut;
    outHead.position = spkReadPos(kf0, 0u);
    outHead.color = vec4<f32>(${r}, ${g}, ${b}, ${a});
    outHead.pixelSize = ${ps};
    return outHead;
  }

  let lastIdx = count - 1u;
  let tLast = params[kf0 + lastIdx * 4u];
  if (time >= tLast) {
    var outTail: ComputeInstanceOut;
    outTail.position = spkReadPos(kf0, lastIdx);
    outTail.color = vec4<f32>(${r}, ${g}, ${b}, ${a});
    outTail.pixelSize = ${ps};
    return outTail;
  }

  // O(log K) binary search for bracket [lo, lo + 1] with t[lo] <= time <= t[lo + 1].
  var lo: u32 = 0u;
  var hi: u32 = lastIdx;
  for (var step: u32 = 0u; step < 8u; step = step + 1u) {
    if (lo + 1u >= hi) {
      break;
    }
    let mid = (lo + hi) >> 1u;
    let tm = params[kf0 + mid * 4u];
    if (tm <= time) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  let i1 = lo;
  let i2 = min(lo + 1u, lastIdx);
  let t1 = params[kf0 + i1 * 4u];
  let t2 = params[kf0 + i2 * 4u];
  let span = t2 - t1;
  let s = select(0.0, clamp((time - t1) / span, 0.0, 1.0), span > 0.0);
  let p1 = spkReadPos(kf0, i1);
  let p2 = spkReadPos(kf0, i2);
  var pos = mix(p1, p2, s);

  if (SPK_MODE == 1u && count >= 2u && span > 0.0) {
    let i0 = select(0u, i1 - 1u, i1 > 0u);
    let i3 = min(i2 + 1u, lastIdx);
    let p0 = spkReadPos(kf0, i0);
    let p3 = spkReadPos(kf0, i3);
    let s2 = s * s;
    let s3 = s2 * s;
    let m1 = 0.5 * (p2 - p0);
    let m2 = 0.5 * (p3 - p1);
    pos =
      (2.0 * s3 - 3.0 * s2 + 1.0) * p1 +
      (s3 - 2.0 * s2 + s) * m1 +
      (-2.0 * s3 + 3.0 * s2) * p2 +
      (s3 - s2) * m2;
  } else if (SPK_MODE == 2u && count >= 3u) {
    var wStart = select(0u, i1 - 1u, (i1 > 0u));
    if (count >= 4u && wStart > lastIdx - 3u) {
      wStart = lastIdx - 3u;
    }
    let wEnd = min(wStart + 3u, lastIdx);
    var acc = vec3<f32>(0.0);
    for (var i: u32 = wStart; i <= wEnd; i = i + 1u) {
      let ti = params[kf0 + i * 4u];
      var basis: f32 = 1.0;
      for (var j: u32 = wStart; j <= wEnd; j = j + 1u) {
        if (i != j) {
          let tj = params[kf0 + j * 4u];
          let denom = ti - tj;
          if (abs(denom) > 1e-6) {
            basis = basis * ((time - tj) / denom);
          }
        }
      }
      acc = acc + spkReadPos(kf0, i) * basis;
    }
    pos = acc;
  }

  var out: ComputeInstanceOut;
  out.position = pos;
  out.color = vec4<f32>(${r}, ${g}, ${b}, ${a});
  out.pixelSize = ${ps};
  return out;
}`;
}

function interpolateFromLanes(
  params,
  base,
  maxKeyframes,
  timeSeconds,
  result,
  mode = "linear",
) {
  let count = Math.floor(Math.max(params[base + 0], 1));
  if (count > maxKeyframes) {
    count = maxKeyframes;
  }
  const kf0 = base + 1;

  const t0 = params[kf0 + 0];
  if (timeSeconds <= t0 || count === 1) {
    result.x = params[kf0 + 1];
    result.y = params[kf0 + 2];
    result.z = params[kf0 + 3];
    return;
  }

  const lastIdx = count - 1;
  const tLast = params[kf0 + lastIdx * 4];
  if (timeSeconds >= tLast) {
    const last = kf0 + lastIdx * 4;
    result.x = params[last + 1];
    result.y = params[last + 2];
    result.z = params[last + 3];
    return;
  }

  // O(log K) binary search for [lo, lo + 1].
  let lo = 0;
  let hi = lastIdx;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (params[kf0 + mid * 4] <= timeSeconds) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const i1 = lo;
  const i2 = Math.min(lo + 1, lastIdx);
  const a1 = kf0 + i1 * 4;
  const a2 = kf0 + i2 * 4;
  const t1 = params[a1];
  const t2 = params[a2];
  const span = t2 - t1;
  const s = span > 0 ? Math.min(Math.max((timeSeconds - t1) / span, 0), 1) : 0;

  if (mode === "hermite" && count >= 2 && span > 0) {
    const i0 = i1 > 0 ? i1 - 1 : 0;
    const i3 = Math.min(i2 + 1, lastIdx);
    const a0 = kf0 + i0 * 4;
    const a3 = kf0 + i3 * 4;
    const s2 = s * s;
    const s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1;
    const h10 = s3 - 2 * s2 + s;
    const h01 = -2 * s3 + 3 * s2;
    const h11 = s3 - s2;
    for (let c = 1; c <= 3; c++) {
      const p0 = params[a0 + c];
      const p1 = params[a1 + c];
      const p2 = params[a2 + c];
      const p3 = params[a3 + c];
      const m1 = 0.5 * (p2 - p0);
      const m2 = 0.5 * (p3 - p1);
      const val = h00 * p1 + h10 * m1 + h01 * p2 + h11 * m2;
      if (c === 1) {
        result.x = val;
      } else if (c === 2) {
        result.y = val;
      } else {
        result.z = val;
      }
    }
    return;
  }

  if (mode === "lagrange" && count >= 3) {
    let wStart = i1 > 0 ? i1 - 1 : 0;
    if (count >= 4 && wStart > lastIdx - 3) {
      wStart = lastIdx - 3;
    }
    const wEnd = Math.min(wStart + 3, lastIdx);
    let rx = 0;
    let ry = 0;
    let rz = 0;
    for (let i = wStart; i <= wEnd; i++) {
      const ti = params[kf0 + i * 4];
      let basis = 1;
      for (let j = wStart; j <= wEnd; j++) {
        if (i !== j) {
          const tj = params[kf0 + j * 4];
          const denom = ti - tj;
          if (Math.abs(denom) > 1e-6) {
            basis *= (timeSeconds - tj) / denom;
          }
        }
      }
      const off = kf0 + i * 4;
      rx += params[off + 1] * basis;
      ry += params[off + 2] * basis;
      rz += params[off + 3] * basis;
    }
    result.x = rx;
    result.y = ry;
    result.z = rz;
    return;
  }

  result.x = params[a1 + 1] + (params[a2 + 1] - params[a1 + 1]) * s;
  result.y = params[a1 + 2] + (params[a2 + 2] - params[a1 + 2]) * s;
  result.z = params[a1 + 3] + (params[a2 + 3] - params[a1 + 3]) * s;
}

/**
 * Create a keyframe-interpolation kernel family for a fixed per-instance
 * keyframe budget. Returns the matched WGSL kernel, JS cpuKernel,
 * <code>floatsPerInstance</code>, and a per-instance param packer — feed these
 * straight to {@link ComputeInstanceCollection}.
 *
 * @param {object} [options]
 * @param {number} [options.maxKeyframes=8] Per-instance keyframe budget
 *        (1..64). Determines the param-lane stride
 *        (<code>1 + 4 * maxKeyframes</code>). Instances may carry fewer
 *        keyframes than this.
 * @param {Color} [options.color=Color.WHITE] Constant per-instance dot color.
 * @param {number} [options.pixelSize=6.0] Constant per-instance dot diameter
 *        in pixels.
 * @returns {SampledPositionKernel.Family}
 */
SampledPositionKernel.create = function (options) {
  options = options ?? Frozen.EMPTY_OBJECT;
  const maxKeyframes = options.maxKeyframes ?? 8;
  //>>includeStart('debug', pragmas.debug);
  if (!Number.isInteger(maxKeyframes) || maxKeyframes < 1) {
    throw new DeveloperError(
      "options.maxKeyframes must be a positive integer.",
    );
  }
  //>>includeEnd('debug');
  if (maxKeyframes > MAX_KEYFRAMES_LIMIT) {
    throw new DeveloperError(
      `options.maxKeyframes (${maxKeyframes}) exceeds the ${MAX_KEYFRAMES_LIMIT}-keyframe-per-instance limit.`,
    );
  }
  const color = defined(options.color)
    ? Color.clone(options.color)
    : Color.clone(Color.WHITE);
  const pixelSize = options.pixelSize ?? 6.0;
  const interpolation = options.interpolation ?? "linear";

  const floatsPerInstance = 1 + 4 * maxKeyframes;
  const kernel = buildWgslKernel(maxKeyframes, color, pixelSize, interpolation);

  // Scratch reused across the per-frame cpuKernel sweep (no per-instance
  // allocation). The WebGL renderer calls cpuKernel once per instance per
  // frame, so this must not allocate.
  const scratchPos = { x: 0, y: 0, z: 0 };

  /**
   * @type {ComputeInstanceCollection.CpuKernel}
   */
  const cpuKernel = function (out, index, timeSeconds, params) {
    const base = index * floatsPerInstance;
    interpolateFromLanes(
      params,
      base,
      maxKeyframes,
      timeSeconds,
      scratchPos,
      interpolation,
    );
    out.position.x = scratchPos.x;
    out.position.y = scratchPos.y;
    out.position.z = scratchPos.z;
    out.color.red = color.red;
    out.color.green = color.green;
    out.color.blue = color.blue;
    out.color.alpha = color.alpha;
    out.pixelSize = pixelSize;
  };

  /**
   * Flatten one instance's keyframes into the family's lane layout.
   *
   * @param {Array.<{time: (JulianDate|number), position: Cartesian3}>} keyframes
   *        Keyframes sorted ASCENDING by time. <code>time</code> is either a
   *        {@link JulianDate} (converted to seconds since <code>epoch</code>)
   *        or a number already in seconds since epoch. At least one keyframe;
   *        at most <code>maxKeyframes</code>.
   * @param {JulianDate} [epoch] The collection epoch. REQUIRED when any
   *        keyframe time is a {@link JulianDate}; ignored when all times are
   *        numbers.
   * @returns {Float32Array} A <code>floatsPerInstance</code>-length lane array
   *          ready for {@link ComputeInstanceCollection#addInstance}.
   */
  const packInstance = function (keyframes, epoch) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("keyframes", keyframes);
    if (keyframes.length < 1) {
      throw new DeveloperError("keyframes must have at least one entry.");
    }
    if (keyframes.length > maxKeyframes) {
      throw new DeveloperError(
        `keyframes.length (${keyframes.length}) exceeds maxKeyframes (${maxKeyframes}).`,
      );
    }
    //>>includeEnd('debug');

    const lanes = new Float32Array(floatsPerInstance);
    const count = keyframes.length;
    lanes[0] = count;
    let prevT = -Infinity;
    for (let k = 0; k < count; k++) {
      const kf = keyframes[k];
      let t = kf.time;
      if (typeof t !== "number") {
        //>>includeStart('debug', pragmas.debug);
        if (!defined(epoch)) {
          throw new DeveloperError(
            "epoch is required when keyframe times are JulianDates.",
          );
        }
        //>>includeEnd('debug');
        t = JulianDate.secondsDifference(t, epoch);
      }
      //>>includeStart('debug', pragmas.debug);
      if (t < prevT) {
        throw new DeveloperError(
          `keyframes must be sorted ascending by time (keyframe ${k} t=${t} < previous ${prevT}).`,
        );
      }
      //>>includeEnd('debug');
      prevT = t;
      const pos = kf.position;
      const o = 1 + k * 4;
      lanes[o + 0] = t;
      lanes[o + 1] = pos.x;
      lanes[o + 2] = pos.y;
      lanes[o + 3] = pos.z;
    }
    return lanes;
  };

  /**
   * Pure-JS reference: the interpolated world position of one packed instance
   * at a query time. Independent of the cpuKernel's per-frame sweep — the
   * probe uses this to validate BOTH backends against a CPU interpolation.
   *
   * @param {Float32Array|number[]} lanes The instance's packed lanes (as
   *        returned by {@link SampledPositionKernel#packInstance}).
   * @param {number} timeSeconds Seconds since epoch.
   * @param {Cartesian3} [result]
   * @returns {Cartesian3} The interpolated position.
   */
  const sample = function (lanes, timeSeconds, result) {
    if (!defined(result)) {
      result = new Cartesian3();
    }
    interpolateFromLanes(
      lanes,
      0,
      maxKeyframes,
      timeSeconds,
      result,
      interpolation,
    );
    return result;
  };

  return {
    kernel,
    cpuKernel,
    floatsPerInstance,
    maxKeyframes,
    interpolation,
    packInstance,
    sample,
  };
};

/**
 * @typedef {object} SampledPositionKernel.Family
 * @property {string} kernel The WGSL <code>csm_computeInstance</code> snippet
 *           (pass as <code>ComputeInstanceCollection.kernel</code>).
 * @property {ComputeInstanceCollection.CpuKernel} cpuKernel The matching JS
 *           kernel for the WebGL2 fallback (pass as
 *           <code>ComputeInstanceCollection.cpuKernel</code>).
 * @property {number} floatsPerInstance The param-lane stride
 *           (<code>1 + 4 * maxKeyframes</code>).
 * @property {number} maxKeyframes The baked per-instance keyframe budget.
 * @property {function(Array.<{time:(JulianDate|number),position:Cartesian3}>, JulianDate=):Float32Array} packInstance
 *           Flattens one instance's keyframes into the lane layout.
 * @property {function((Float32Array|number[]), number, Cartesian3=):Cartesian3} sample
 *           Pure-JS interpolation reference (probe parity check).
 */

export default SampledPositionKernel;
