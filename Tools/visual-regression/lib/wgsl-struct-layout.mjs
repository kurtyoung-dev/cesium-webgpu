// wgsl-struct-layout.mjs — WebGPU uniform-address-space WGSL struct layout parser & Float32 unpacker.
// @purpose Parses WGSL struct declarations with WebGPU std140-compatible uniform alignment (including vec3 16-byte alignment / 12-byte size, mat3x3 column padding, nested struct arrays, and 16-byte tail round-up) and unpacks Float32Array uniform buffers into named WGSL values for Node shader execution.
// @status ACTIVE

import assert from "node:assert/strict";

import { mat4, stripComments, vec, vec2 } from "./wgsl-mini-eval.mjs";

function alignUp(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

function splitTopLevelMembers(bodyText) {
  const parts = [];
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < bodyText.length; i += 1) {
    const ch = bodyText[i];
    if (ch === "<") {
      angleDepth += 1;
    } else if (ch === ">") {
      angleDepth = Math.max(0, angleDepth - 1);
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (
      (ch === "," || ch === ";") &&
      angleDepth === 0 &&
      parenDepth === 0
    ) {
      parts.push(bodyText.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(bodyText.slice(start));
  return parts;
}

function swizzleVec2(x, y) {
  return Object.defineProperties(vec2(x, y), {
    r: { get: () => x },
    g: { get: () => y },
    yx: { get: () => swizzleVec2(y, x) },
  });
}

function swizzleVec3(x, y, z) {
  return Object.defineProperties(vec(x, y, z), {
    xy: { get: () => swizzleVec2(x, y) },
    yx: { get: () => swizzleVec2(y, x) },
    r: { get: () => x },
    g: { get: () => y },
    b: { get: () => z },
  });
}

function swizzleVec4(x, y, z, w) {
  return Object.defineProperties(
    { x, y, z, w },
    {
      xy: { get: () => swizzleVec2(x, y) },
      yx: { get: () => swizzleVec2(y, x) },
      zw: { get: () => swizzleVec2(z, w) },
      xyz: { get: () => swizzleVec3(x, y, z) },
      r: { get: () => x },
      g: { get: () => y },
      b: { get: () => z },
      a: { get: () => w },
    },
  );
}

/** Parse `struct <structName> { ... }` using WebGPU std140 uniform alignment (32-bit word offsets). */
export function parseWgslStructLayout(wgslSource, structName) {
  const clean = stripComments(wgslSource);
  const match = new RegExp(
    `\\bstruct\\s+${structName}\\s*\\{([\\s\\S]*?)\\}`,
  ).exec(clean);
  assert.ok(match, `struct ${structName} must exist in WGSL source`);
  const fields = [];
  const fieldOffsets = {};
  let floatOffset = 0;

  for (const rawMember of splitTopLevelMembers(match[1])) {
    const trimmed = rawMember
      .replace(/@[A-Za-z_]\w*(?:\([^)]*\))?\s*/g, "")
      .trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    assert.ok(colon > 0, `expected field: type in "${trimmed}"`);
    const name = trimmed.slice(0, colon).trim();
    const type = trimmed
      .slice(colon + 1)
      .trim()
      .replace(/\s+/g, " ");
    let align = 1;
    let size = 1;
    let kind = "scalar";
    let scalarType = "f32";
    let count = 1;
    let stride;
    let elementLayout;

    if (type === "f32" || type === "u32" || type === "i32") {
      scalarType = type;
    } else if (/^vec2(?:<\s*(f32|u32|i32)\s*>|([fui]))$/.test(type)) {
      align = 2;
      size = 2;
      kind = "vec2";
    } else if (/^vec3(?:<\s*(f32|u32|i32)\s*>|([fui]))$/.test(type)) {
      align = 4;
      size = 3;
      kind = "vec3";
    } else if (/^vec4(?:<\s*(f32|u32|i32)\s*>|([fui]))$/.test(type)) {
      align = 4;
      size = 4;
      kind = "vec4";
    } else if (/^mat3x3(?:<\s*f32\s*>|f)$/.test(type)) {
      align = 4;
      size = 12;
      kind = "mat3";
    } else if (/^mat4x4(?:<\s*f32\s*>|f)$/.test(type)) {
      align = 4;
      size = 16;
      kind = "mat4";
    } else if (/^array<\s*vec4(?:<\s*f32\s*>|f)\s*,\s*(\d+)\s*>$/.test(type)) {
      count = Number(
        /^array<\s*vec4(?:<\s*f32\s*>|f)\s*,\s*(\d+)\s*>$/.exec(type)[1],
      );
      align = 4;
      stride = 4;
      size = count * 4;
      kind = "vec4Array";
    } else {
      const structArr = /^array<\s*([A-Za-z_]\w*)\s*,\s*(\d+)\s*>$/.exec(type);
      assert.ok(structArr, `unsupported WGSL struct field type "${type}"`);
      const elemName = structArr[1];
      count = Number(structArr[2]);
      if (new RegExp(`\\bstruct\\s+${elemName}\\s*\\{`).test(clean)) {
        elementLayout = parseWgslStructLayout(clean, elemName);
        stride = elementLayout.totalFloats;
      } else if (elemName === "ImageryLayer") {
        stride = 24;
      } else {
        assert.fail(`unknown nested WGSL struct element type "${elemName}"`);
      }
      align = 4;
      size = count * stride;
      kind = "structArray";
    }

    floatOffset = alignUp(floatOffset, align);
    fieldOffsets[name] = floatOffset;
    fields.push({
      name,
      type,
      kind,
      scalarType,
      offset: floatOffset,
      size,
      align,
      count,
      ...(stride !== undefined ? { stride } : {}),
      ...(elementLayout !== undefined ? { elementLayout } : {}),
    });
    floatOffset += size;
  }

  const totalFloats = alignUp(floatOffset, 4);
  return {
    structName,
    fields,
    fieldOffsets,
    totalFloats,
    totalBytes: totalFloats * 4,
  };
}

/** Unpack a `Float32Array` (or numeric array) using a layout from `parseWgslStructLayout`. */
export function unpackWgslStruct(layout, f32Data) {
  const view =
    f32Data instanceof Float32Array
      ? new DataView(f32Data.buffer, f32Data.byteOffset, f32Data.byteLength)
      : null;
  const r = (idx, scalarType = "f32") => {
    if (view && scalarType !== "f32" && idx * 4 + 4 <= view.byteLength) {
      return scalarType === "u32"
        ? view.getUint32(idx * 4, true)
        : view.getInt32(idx * 4, true);
    }
    const raw = f32Data[idx] ?? 0;
    return scalarType === "u32"
      ? raw >>> 0
      : scalarType === "i32"
        ? Math.trunc(raw)
        : raw;
  };
  const out = {};
  for (const f of layout.fields) {
    const o = f.offset;
    if (f.kind === "scalar") out[f.name] = r(o, f.scalarType);
    else if (f.kind === "vec2") out[f.name] = swizzleVec2(r(o), r(o + 1));
    else if (f.kind === "vec3")
      out[f.name] = swizzleVec3(r(o), r(o + 1), r(o + 2));
    else if (f.kind === "vec4")
      out[f.name] = swizzleVec4(r(o), r(o + 1), r(o + 2), r(o + 3));
    else if (f.kind === "mat3") {
      const col0 = swizzleVec3(r(o), r(o + 1), r(o + 2));
      const col1 = swizzleVec3(r(o + 4), r(o + 5), r(o + 6));
      const col2 = swizzleVec3(r(o + 8), r(o + 9), r(o + 10));
      out[f.name] = { 0: col0, 1: col1, 2: col2, col0, col1, col2 };
    } else if (f.kind === "mat4") {
      out[f.name] = mat4(Array.from({ length: 16 }, (_, i) => r(o + i)));
    } else if (f.kind === "vec4Array") {
      out[f.name] = Array.from({ length: f.count }, (_, i) =>
        swizzleVec4(
          r(o + i * 4),
          r(o + i * 4 + 1),
          r(o + i * 4 + 2),
          r(o + i * 4 + 3),
        ),
      );
    } else if (f.kind === "structArray") {
      const s = f.stride ?? 24;
      out[f.name] = Array.from({ length: f.count }, (_, i) => {
        const sub = f32Data.slice(o + i * s, o + (i + 1) * s);
        return f.elementLayout ? unpackWgslStruct(f.elementLayout, sub) : sub;
      });
    }
  }
  return out;
}
