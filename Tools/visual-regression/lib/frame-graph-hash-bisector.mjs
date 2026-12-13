// frame-graph-hash-bisector.mjs — Pure FIPS 180-4 SHA-256 + RGBA subrect hashing + O(log N) frame-graph pass bisector.
// @purpose Computes deterministic SHA-256 digests of RGBA subrects and binary-searches ordered FrameGraph pass traces to pinpoint the exact first diverging GPU pass.
// @status ACTIVE

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Computes a pure-JS FIPS 180-4 SHA-256 hex digest over arbitrary bytes
 * (usable in both Node specs and Playwright page contexts without `node:crypto`).
 * @param {Uint8Array} bytes Input bytes.
 * @returns {string} 64-character lowercase SHA-256 hex digest.
 */
export function sha256Hex(bytes) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const len = src.length;
  const bitLen = len * 8;
  const totalLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(src, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const words = [h0, h1, h2, h3, h4, h5, h6, h7];
  return words.map((n) => n.toString(16).padStart(8, "0")).join("");
}

/**
 * Extracts a clamped subrect `[x, y, w, h]` from an RGBA buffer and returns
 * its byte count and SHA-256 hex digest.
 */
export function hashRgbaSubrect(rgba, width, height, rect = null) {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect?.x ?? 0)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect?.y ?? 0)));
  const rw = Math.max(
    1,
    Math.min(width - x0, Math.floor(rect?.width ?? width)),
  );
  const rh = Math.max(
    1,
    Math.min(height - y0, Math.floor(rect?.height ?? height)),
  );
  const cropped = new Uint8Array(rw * rh * 4);
  for (let row = 0; row < rh; row++) {
    const srcStart = ((y0 + row) * width + x0) * 4;
    const dstStart = row * rw * 4;
    cropped.set(rgba.subarray(srcStart, srcStart + rw * 4), dstStart);
  }
  return {
    x: x0,
    y: y0,
    width: rw,
    height: rh,
    byteLength: cropped.byteLength,
    sha256: sha256Hex(cropped),
  };
}

/**
 * Binary-searches two ordered FrameGraph pass-hash traces in `O(log N)`
 * comparisons to isolate the earliest diverging pass ID / resource.
 */
export function bisectFrameGraphHashes(baselineTrace, candidateTrace) {
  const n = Math.min(baselineTrace.length, candidateTrace.length);
  if (n === 0 && baselineTrace.length === candidateTrace.length) {
    return {
      identical: true,
      firstDivergentIndex: -1,
      firstDivergentPassId: null,
      reason: "empty-traces",
      stepsInspected: 0,
    };
  }
  if (n === 0) {
    return {
      identical: false,
      firstDivergentIndex: 0,
      firstDivergentPassId:
        (candidateTrace[0] ?? baselineTrace[0])?.passId ?? null,
      reason: "trace-length-mismatch",
      stepsInspected: 1,
    };
  }

  let stepsInspected = 0;
  const sameAt = (idx) => {
    stepsInspected++;
    const a = baselineTrace[idx];
    const b = candidateTrace[idx];
    return a.passId === b.passId && a.sha256 === b.sha256;
  };

  if (sameAt(n - 1)) {
    if (baselineTrace.length === candidateTrace.length) {
      return {
        identical: true,
        firstDivergentIndex: -1,
        firstDivergentPassId: null,
        reason: "all-passes-match",
        stepsInspected,
      };
    }
    const extra = candidateTrace[n] ?? baselineTrace[n];
    return {
      identical: false,
      firstDivergentIndex: n,
      firstDivergentPassId: extra?.passId ?? null,
      reason: "trailing-pass-mismatch",
      stepsInspected,
    };
  }

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sameAt(mid)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const baseEntry = baselineTrace[lo];
  const candEntry = candidateTrace[lo];
  return {
    identical: false,
    firstDivergentIndex: lo,
    firstDivergentPassId: candEntry?.passId ?? baseEntry?.passId ?? null,
    baselinePassId: baseEntry?.passId ?? null,
    baselineSha256: baseEntry?.sha256 ?? null,
    candidateSha256: candEntry?.sha256 ?? null,
    reason:
      baseEntry?.passId !== candEntry?.passId
        ? "pass-topology-diverged"
        : "pixel-hash-diverged",
    stepsInspected,
  };
}
