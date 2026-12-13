/// <reference types="@webgpu/types" />
/**
 * Opt-in `naga-wasm` GLSL -> WGSL adapter for user `PostProcessStage` and
 * `CustomShader` GLSL snippets.
 *
 * Isolation invariant: NEVER import this module from `Source/Scene/`,
 * `Source/Core/`, or `Source/DataSources/`, and NEVER add it to
 * `WEBGPU_COMPAT_EXEMPTIONS`. Keeping all imports inside `Source/Renderer/WebGPU/`
 * ensures `Build/CesiumWebGL` strips `naga-wasm` cleanly.
 *
 * @private
 * @module WebGPUGlslTranspileAdapter
 */

import { NagaShaderTranslator, transpileGLSL } from "./WebGPUNagaTranspiler.js";
import type { UniformSchema } from "./WebGPUUserPostProcessStage.js";

export type GlslUniformType = "float" | "vec2" | "vec3" | "vec4";

export interface GlslNormalizeResult {
  ok: boolean;
  vulkanGlsl?: string;
  reason?: string;
  uniformNames: string[];
  uniformSchema: UniformSchema;
}

export interface GlslTranspileEntry {
  status: "pending" | "ready" | "failed";
  wgsl?: string;
  error?: string;
  uniformNames: string[];
  uniformSchema: UniformSchema;
  promise?: Promise<void>;
}

const PASS_INDEX_BYTE_LIMIT = 60;
const STD140_LAYOUT: Record<GlslUniformType, { align: number; size: number }> =
  {
    float: { align: 4, size: 4 },
    vec2: { align: 8, size: 8 },
    vec3: { align: 16, size: 12 },
    vec4: { align: 16, size: 16 },
  };
const _wgslValidator = new NagaShaderTranslator();

const MAX_ADAPTER_CACHE = 128;
const _adapterCache = new Map<string, GlslTranspileEntry>();

function fnvHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}_${s.length}`;
}

function setBoundedCache(key: string, entry: GlslTranspileEntry): void {
  if (_adapterCache.has(key)) {
    _adapterCache.delete(key);
  } else if (_adapterCache.size >= MAX_ADAPTER_CACHE) {
    const oldest = _adapterCache.keys().next().value;
    if (oldest !== undefined) {
      _adapterCache.delete(oldest);
    }
  }
  _adapterCache.set(key, entry);
}

/**
 * Normalize a simple Cesium `PostProcessStage` GLSL fragment shader into
 * self-contained Vulkan GLSL 450 suitable for `naga.glsl_to_wgsl`.
 * Fails closed with `{ ok: false, reason }` when unsupported `czm_*` builtins
 * or unsupported samplers are detected.
 */
export function normalizePostProcessGlslToVulkan450(
  source: string,
  scalarUniformNames: readonly string[] = [],
): GlslNormalizeResult {
  if (typeof source !== "string" || source.trim().length === 0) {
    return {
      ok: false,
      reason: "empty GLSL source",
      uniformNames: [],
      uniformSchema: {},
    };
  }
  if (/\bdepthTexture\b/.test(source)) {
    return {
      ok: false,
      reason: "depthTexture is not supported in GLSL auto-transpile",
      uniformNames: [],
      uniformSchema: {},
    };
  }
  if (/\bczm_/.test(source)) {
    return {
      ok: false,
      reason:
        "czm_* built-in uniforms/functions require native WGSL or library stage",
      uniformNames: [],
      uniformSchema: {},
    };
  }

  let body = source
    .replace(/^[ \t]*#version[^\r\n]*\r?\n?/gm, "")
    .replace(
      /^[ \t]*precision[ \t]+(?:lowp|mediump|highp)[ \t]+\w+[ \t]*;[ \t]*\r?\n?/gm,
      "",
    )
    .replace(
      /^[ \t]*(?:in|varying)[ \t]+vec2[ \t]+v_textureCoordinates[ \t]*;[ \t]*\r?\n?/gm,
      "",
    )
    .replace(/^[ \t]*out[ \t]+vec4[ \t]+out_FragColor[ \t]*;[ \t]*\r?\n?/gm, "")
    .replace(
      /^[ \t]*uniform[ \t]+sampler2D[ \t]+colorTexture[ \t]*;[ \t]*\r?\n?/gm,
      "",
    );

  // Reject extra sampler uniforms beyond colorTexture.
  if (/\buniform\s+sampler\w*\b/.test(body)) {
    return {
      ok: false,
      reason: "extra texture samplers beyond colorTexture are not supported",
      uniformNames: [],
      uniformSchema: {},
    };
  }

  const detectedUniforms: Array<{ type: GlslUniformType; name: string }> = [];
  body = body.replace(
    /^[ \t]*uniform[ \t]+(float|vec2|vec3|vec4)[ \t]+([A-Za-z_]\w*)[ \t]*;[ \t]*\r?\n?/gm,
    (_m, type: GlslUniformType, name: string) => {
      detectedUniforms.push({ type, name });
      return "";
    },
  );

  // Fail closed on any remaining uniform declaration (e.g. int, mat4, arrays).
  if (/\buniform\s+[A-Za-z_]\w*\s+[A-Za-z_]\w*/.test(body)) {
    return {
      ok: false,
      reason:
        "unsupported uniform type in GLSL auto-transpile (supported: float, vec2, vec3, vec4)",
      uniformNames: [],
      uniformSchema: {},
    };
  }

  // Include explicit uniformNames if not already declared in GLSL header.
  const declaredSet = new Set(detectedUniforms.map((u) => u.name));
  for (const name of scalarUniformNames) {
    if (!declaredSet.has(name) && new RegExp(`\\b${name}\\b`).test(body)) {
      detectedUniforms.push({ type: "float", name });
      declaredSet.add(name);
    }
  }

  const uniformSchema: UniformSchema = {};
  let byteCursor = 0;
  for (const u of detectedUniforms) {
    const layout = STD140_LAYOUT[u.type];
    const offset = Math.ceil(byteCursor / layout.align) * layout.align;
    if (offset + layout.size > PASS_INDEX_BYTE_LIMIT) {
      return {
        ok: false,
        reason: `uniforms exceed ${PASS_INDEX_BYTE_LIMIT}-byte UBO budget before PASS_INDEX_OFFSET`,
        uniformNames: [],
        uniformSchema: {},
      };
    }
    uniformSchema[u.name] = { type: u.type, offset };
    byteCursor = offset + layout.size;
  }

  // Rewrite GLSL ES texture calls and output variables.
  body = body
    .replace(
      /\b(?:texture2D|texture)\s*\(\s*colorTexture\s*,/g,
      "texture(sampler2D(colorTexture, colorSampler),",
    )
    .replace(/\bgl_FragColor\b/g, "out_FragColor");

  for (const u of detectedUniforms) {
    body = body.replace(
      new RegExp(`(?<![.\\w])${u.name}\\b`, "g"),
      `_u.${u.name}`,
    );
  }

  const uboFields =
    detectedUniforms.length > 0
      ? detectedUniforms.map((u) => `  ${u.type} ${u.name};`).join("\n")
      : "  float _unused0;\n  float _unused1;\n  float _unused2;\n  float _unused3;";

  const vulkanGlsl = `#version 450
layout(location = 0) in vec2 v_textureCoordinates;
layout(location = 0) out vec4 out_FragColor;
layout(set = 0, binding = 0) uniform texture2D colorTexture;
layout(set = 0, binding = 1) uniform sampler colorSampler;
layout(set = 0, binding = 2) uniform UserUniforms {
${uboFields}
} _u;
${body}
`;
  return {
    ok: true,
    vulkanGlsl,
    uniformNames: detectedUniforms.map((u) => u.name),
    uniformSchema,
  };
}

/**
 * Adapt Naga's generated `@fragment fn main(...)` to WebGPUUserPostProcessStage's
 * `@fragment fn fragmentMain(...)` entry point.
 */
export function adaptTranspiledPostProcessWgsl(nagaWgsl: string): string {
  return nagaWgsl.replace(/\bfn\s+main\s*\(/g, "fn fragmentMain(");
}

/**
 * Synchronously request (or retrieve from cache) transpiled WGSL for an opt-in
 * user `PostProcessStage`. Triggers at most one background transpile per unique
 * `(source, uniformNames)` pair and invokes `onReady()` when compilation finishes.
 */
export function requestCachedPostProcessGlslTranspile(
  source: string,
  scalarUniformNames: readonly string[],
  onReady?: () => void,
): GlslTranspileEntry {
  const key = `pp:${fnvHash(source)}:${scalarUniformNames.join(",")}`;
  const cached = _adapterCache.get(key);
  if (cached) {
    return cached;
  }

  const normalized = normalizePostProcessGlslToVulkan450(
    source,
    scalarUniformNames,
  );
  if (!normalized.ok || !normalized.vulkanGlsl) {
    const failed: GlslTranspileEntry = {
      status: "failed",
      error: normalized.reason ?? "normalization failed",
      uniformNames: [],
      uniformSchema: {},
    };
    setBoundedCache(key, failed);
    return failed;
  }

  const entry: GlslTranspileEntry = {
    status: "pending",
    uniformNames: normalized.uniformNames,
    uniformSchema: normalized.uniformSchema,
  };
  setBoundedCache(key, entry);

  entry.promise = (async () => {
    const res = await transpileGLSL(normalized.vulkanGlsl!, "fragment");
    if (!res.wgsl) {
      entry.status = "failed";
      entry.error = res.error ?? "naga transpile returned null";
      return;
    }
    const adapted = adaptTranspiledPostProcessWgsl(res.wgsl);
    await _wgslValidator.translate(adapted, "fragment", "wgsl");
    entry.wgsl = adapted;
    entry.status = "ready";
    onReady?.();
  })().catch((err: unknown) => {
    entry.status = "failed";
    entry.error = err instanceof Error ? err.message : String(err);
  });

  return entry;
}

/**
 * Wrap a simple Cesium `CustomShader` GLSL fragment snippet into Vulkan GLSL 450
 * and transpile via `naga-wasm`.
 */
export async function transpileCustomShaderGlslAsync(
  fragmentText: string,
): Promise<{ ok: boolean; wgsl?: string; reason?: string }> {
  if (
    typeof fragmentText !== "string" ||
    !/\bfragmentMain\b/.test(fragmentText)
  ) {
    return {
      ok: false,
      reason: "CustomShader snippet missing fragmentMain",
    };
  }
  if (
    /\bczm_(?!modelMaterial\b)/.test(fragmentText) ||
    /\buniform\s+sampler/.test(fragmentText)
  ) {
    return {
      ok: false,
      reason:
        "unsupported czm_* or custom sampler requires native WGSL customShader",
    };
  }

  const cleanSnippet = fragmentText
    .replace(/^[ \t]*#version[^\r\n]*\r?\n?/gm, "")
    .replace(
      /^[ \t]*precision[ \t]+(?:lowp|mediump|highp)[ \t]+\w+[ \t]*;[ \t]*\r?\n?/gm,
      "",
    );

  const vulkanGlsl = `#version 450
struct FragmentInput {
  vec3 positionEC;
  vec3 positionMC;
  vec3 normalEC;
  vec2 uv;
};
struct czm_modelMaterial {
  vec3 diffuse;
  float alpha;
  vec3 emissive;
  float roughness;
  float metalness;
  float occlusion;
  vec3 normalEC;
};
layout(location = 0) in vec2 v_uv;
layout(location = 0) out vec4 out_color;
${cleanSnippet}
void main() {
  FragmentInput fsInput;
  fsInput.positionEC = vec3(0.0);
  fsInput.positionMC = vec3(0.0);
  fsInput.normalEC = vec3(0.0, 0.0, 1.0);
  fsInput.uv = v_uv;
  czm_modelMaterial material;
  material.diffuse = vec3(1.0);
  material.alpha = 1.0;
  material.emissive = vec3(0.0);
  material.roughness = 1.0;
  material.metalness = 0.0;
  material.occlusion = 1.0;
  material.normalEC = fsInput.normalEC;
  fragmentMain(fsInput, material);
  out_color = vec4(material.diffuse, material.alpha);
}
`;
  const res = await transpileGLSL(vulkanGlsl, "fragment");
  if (!res.wgsl) {
    return { ok: false, reason: res.error ?? "naga transpile failed" };
  }
  try {
    await _wgslValidator.translate(res.wgsl, "fragment", "wgsl");
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, wgsl: res.wgsl };
}

export function clearGlslTranspileAdapterCache(): void {
  _adapterCache.clear();
}
