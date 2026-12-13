/// <reference types="@webgpu/types" />
/**
 * Async GLSL -> WGSL transpilation cache and lowering adapter for Cesium
 * `CustomShader` fragment snippets on WebGPU (`naga-wasm`).
 *
 * Isolation invariant: lives strictly under `Source/Renderer/WebGPU/` (never
 * imported from `Scene/`, `Core/`, or `DataSources/`) so WebGL-only bundles
 * strip `naga-wasm` completely.
 *
 * @module WebGPUModelCustomShaderTranspiler
 * @private
 */

import CustomShaderMode from "../../Scene/Model/CustomShaderMode.js";
import {
  CUSTOM_SHADER_SAMPLER_BINDING,
  CUSTOM_SHADER_TEXTURE_BINDING_BASE,
  CUSTOM_SHADER_UBO_BINDING,
  MAX_CUSTOM_TEXTURES,
} from "../../Scene/Model/CustomShaderWGSLPipelineStage.js";
import UniformType from "../../Scene/Model/UniformType.js";
import { NagaShaderTranslator, transpileGLSL } from "./WebGPUNagaTranspiler.js";

export interface CustomShaderTranspileEntry {
  status: "pending" | "ready" | "failed";
  wgslFragment?: string;
  wgslVertex?: string;
  error?: string;
  promise?: Promise<void>;
}

const MAX_TRANSPILER_CACHE = 128;
const _cache = new Map<string, CustomShaderTranspileEntry>();
const _wgslValidator = new NagaShaderTranslator();

const GLSL_UNIFORM_TYPE: Record<
  string,
  { glsl: string; wgsl: string; padAfter: boolean }
> = {
  [UniformType.FLOAT]: { glsl: "float", wgsl: "f32", padAfter: true },
  [UniformType.VEC2]: { glsl: "vec2", wgsl: "vec2<f32>", padAfter: true },
  [UniformType.VEC3]: { glsl: "vec3", wgsl: "vec3<f32>", padAfter: true },
  [UniformType.VEC4]: { glsl: "vec4", wgsl: "vec4<f32>", padAfter: false },
  [UniformType.INT]: { glsl: "int", wgsl: "i32", padAfter: true },
  [UniformType.INT_VEC2]: { glsl: "ivec2", wgsl: "vec2<i32>", padAfter: true },
  [UniformType.INT_VEC3]: { glsl: "ivec3", wgsl: "vec3<i32>", padAfter: true },
  [UniformType.INT_VEC4]: { glsl: "ivec4", wgsl: "vec4<i32>", padAfter: false },
  [UniformType.BOOL]: { glsl: "int", wgsl: "i32", padAfter: true },
  [UniformType.BOOL_VEC2]: { glsl: "ivec2", wgsl: "vec2<i32>", padAfter: true },
  [UniformType.BOOL_VEC3]: { glsl: "ivec3", wgsl: "vec3<i32>", padAfter: true },
  [UniformType.BOOL_VEC4]: {
    glsl: "ivec4",
    wgsl: "vec4<i32>",
    padAfter: false,
  },
  [UniformType.MAT2]: { glsl: "mat2", wgsl: "mat2x2<f32>", padAfter: false },
  [UniformType.MAT3]: { glsl: "mat3", wgsl: "mat3x3<f32>", padAfter: false },
  [UniformType.MAT4]: { glsl: "mat4", wgsl: "mat4x4<f32>", padAfter: false },
};

function fnv1aKey(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}_${s.length}`;
}

function setBounded(key: string, entry: CustomShaderTranspileEntry): void {
  if (_cache.has(key)) {
    _cache.delete(key);
  } else if (_cache.size >= MAX_TRANSPILER_CACHE) {
    const oldest = _cache.keys().next().value;
    if (oldest !== undefined) {
      _cache.delete(oldest);
    }
  }
  _cache.set(key, entry);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripBraceBlock(source: string, headerRegex: RegExp): string {
  const m = headerRegex.exec(source);
  if (!m) {
    return source;
  }
  const openIdx = source.indexOf("{", m.index);
  if (openIdx < 0) {
    return source;
  }
  let depth = 0;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        let endIdx = i + 1;
        while (
          endIdx < source.length &&
          (source[endIdx] === ";" ||
            source[endIdx] === "\r" ||
            source[endIdx] === "\n")
        ) {
          endIdx++;
        }
        return `${source.slice(0, m.index)}${source.slice(endIdx)}`;
      }
    }
  }
  return source;
}

function rewriteGlslTextureCallsToLod(source: string, texName: string): string {
  const callStartRe = new RegExp(
    `\\btexture(?:2D)?\\s*\\(\\s*${escapeRegExp(texName)}\\s*,`,
    "g",
  );
  let result = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = callStartRe.exec(source)) !== null) {
    const afterCommaIdx = match.index + match[0].length;
    let depth = 1;
    let i = afterCommaIdx;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      }
      i++;
    }
    if (depth !== 0) {
      continue;
    }
    const closeParenIdx = i - 1;
    const uvArgExpr = source.slice(afterCommaIdx, closeParenIdx).trim();
    result += source.slice(cursor, match.index);
    result += `textureLod(sampler2D(${texName}, czm_customSampler), ${uvArgExpr}, 0.0)`;
    cursor = i;
    callStartRe.lastIndex = i;
  }
  result += source.slice(cursor);
  return result;
}

export interface CustomShaderLikeForTranspile {
  mode?: string;
  fragmentShaderText?: string;
  vertexShaderText?: string;
  uniforms?: Record<string, { type?: string; value?: unknown }>;
  wgslFragmentShaderText?: string;
  wgslVertexShaderText?: string;
}

export function clearModelCustomShaderTranspileCache(): void {
  _cache.clear();
}

function buildCacheKey(cs: CustomShaderLikeForTranspile): string {
  const uniformEntries = Object.entries(cs.uniforms ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v?.type ?? ""}`)
    .join(",");
  return fnv1aKey(
    `${cs.mode ?? CustomShaderMode.MODIFY_MATERIAL}|${uniformEntries}|${cs.fragmentShaderText ?? ""}|${cs.vertexShaderText ?? ""}`,
  );
}

async function runTranspile(
  cs: CustomShaderLikeForTranspile,
): Promise<{ wgslFragment: string }> {
  const frag = cs.fragmentShaderText ?? "";
  if (!/\bfragmentMain\b/.test(frag)) {
    throw new Error(
      "GLSL CustomShader fragmentShaderText missing fragmentMain",
    );
  }
  if (
    typeof cs.vertexShaderText === "string" &&
    cs.vertexShaderText.trim().length > 0
  ) {
    throw new Error("GLSL vertexShaderText requires native WGSL customShader");
  }
  if (/\bfsInput\.featureIds\b/.test(frag)) {
    throw new Error(
      "fsInput.featureIds requires native WGSL or Metadata stage",
    );
  }
  if (
    /\bczm_(?!modelMaterial\b)/.test(frag) ||
    /\buniform\s+sampler/.test(frag)
  ) {
    throw new Error(
      "Unsupported czm_* builtin or custom sampler in GLSL CustomShader",
    );
  }

  const uniforms = cs.uniforms ?? {};
  // Preserve insertion order for SAMPLER_2D uniforms to match
  // CustomShaderWGSLPipelineStage.resolveUniformFields binding slots (51 + k).
  const allUniformNames = Object.keys(uniforms);
  const textureUniformNames: string[] = [];
  const uboUniformNames: string[] = [];
  for (const name of allUniformNames) {
    if (uniforms[name]?.type === UniformType.SAMPLER_2D) {
      textureUniformNames.push(name);
    } else {
      uboUniformNames.push(name);
    }
  }
  uboUniformNames.sort();
  if (textureUniformNames.length > MAX_CUSTOM_TEXTURES) {
    throw new Error(
      `GLSL CustomShader exceeds MAX_CUSTOM_TEXTURES (${MAX_CUSTOM_TEXTURES})`,
    );
  }

  const glslFields: string[] = [];
  const wgslStubFields: string[] = [];
  let padIdx = 0;
  for (const name of uboUniformNames) {
    const info = GLSL_UNIFORM_TYPE[uniforms[name]?.type ?? ""];
    if (!info) {
      throw new Error(`Unsupported CustomShader uniform type for "${name}"`);
    }
    glslFields.push(`  ${info.glsl} ${name};`);
    wgslStubFields.push(`  ${name}: ${info.wgsl},`);
    if (info.padAfter) {
      glslFields.push(`  vec4 _czm_pad${padIdx};`);
      wgslStubFields.push(`  _czm_pad${padIdx}: vec4<f32>,`);
      padIdx++;
    }
  }
  if (glslFields.length === 0) {
    glslFields.push("  vec4 _czm_customPad;");
    wgslStubFields.push("  _czm_customPad: vec4<f32>,");
  }

  const glslTextureDecls: string[] = [];
  const wgslTextureStubDecls: string[] = [];
  for (let k = 0; k < textureUniformNames.length; k++) {
    const texName = textureUniformNames[k];
    const binding = CUSTOM_SHADER_TEXTURE_BINDING_BASE + k;
    glslTextureDecls.push(
      `layout(set = 1, binding = ${binding}) uniform texture2D ${texName};`,
    );
    wgslTextureStubDecls.push(
      `@group(1) @binding(${binding}) var ${texName}: texture_2d<f32>;`,
    );
  }
  if (textureUniformNames.length > 0) {
    glslTextureDecls.push(
      `layout(set = 1, binding = ${CUSTOM_SHADER_SAMPLER_BINDING}) uniform sampler czm_customSampler;`,
    );
    wgslTextureStubDecls.push(
      `@group(1) @binding(${CUSTOM_SHADER_SAMPLER_BINDING}) var czm_customSampler: sampler;`,
    );
  }

  let lowered = frag
    .replace(/^[ \t]*#version[^\r\n]*\r?\n?/gm, "")
    .replace(
      /^[ \t]*precision[ \t]+(?:lowp|mediump|highp)[ \t]+\w+[ \t]*;[ \t]*\r?\n?/gm,
      "",
    )
    .replace(/^[ \t]*uniform\s+[^;]+;\r?\n?/gm, "")
    .replace(
      /\bfsInput\.attributes\.(positionMC|positionEC|normalEC)\b/g,
      "fsInput.$1",
    )
    .replace(/\bfsInput\.attributes\.texCoord_0\b/g, "fsInput.texCoordZero")
    .replace(/\bfsInput\.attributes\.color_0\b/g, "fsInput.colorZero");

  for (const name of uboUniformNames) {
    const re = new RegExp(`(?<!\\.)\\b${escapeRegExp(name)}\\b`, "g");
    lowered = lowered.replace(re, `czm_customUniforms.${name}`);
  }
  for (const texName of textureUniformNames) {
    lowered = rewriteGlslTextureCallsToLod(lowered, texName);
  }

  const vulkanGlsl = `#version 450
struct FragmentInput {
  vec3 positionMC;
  vec3 positionEC;
  vec3 normalEC;
  vec2 texCoordZero;
  vec4 colorZero;
};
struct czm_modelMaterial {
  vec3 diffuse;
  vec3 specular;
  float roughness;
  vec3 emissive;
  float alpha;
  float metalness;
  float occlusion;
  vec3 normalEC;
};
layout(set = 1, binding = ${CUSTOM_SHADER_UBO_BINDING}) uniform CustomShaderUniforms {
${glslFields.join("\n")}
} czm_customUniforms;
${glslTextureDecls.join("\n")}
layout(location = 0) out vec4 czm_outColor;
${lowered}
void main() {
  FragmentInput fsInput;
  fsInput.positionMC = vec3(0.0);
  fsInput.positionEC = vec3(0.0);
  fsInput.normalEC = vec3(0.0, 0.0, 1.0);
  fsInput.texCoordZero = vec2(0.0);
  fsInput.colorZero = vec4(1.0);
  czm_modelMaterial material;
  material.diffuse = vec3(1.0);
  material.specular = vec3(0.04);
  material.roughness = 1.0;
  material.emissive = vec3(0.0);
  material.alpha = 1.0;
  material.metalness = 0.0;
  material.occlusion = 1.0;
  material.normalEC = fsInput.normalEC;
  fragmentMain(fsInput, material);
  czm_outColor = vec4(material.diffuse, material.alpha);
}
`;

  const res = await transpileGLSL(vulkanGlsl, "fragment");
  if (!res.wgsl) {
    throw new Error(res.error ?? "naga glsl_to_wgsl failed");
  }

  let body = res.wgsl;
  body = stripBraceBlock(body, /struct\s+FragmentInput\s*\{/);
  body = stripBraceBlock(body, /struct\s+czm_modelMaterial\s*\{/);
  body = stripBraceBlock(body, /struct\s+CustomShaderUniforms\s*\{/);
  body = stripBraceBlock(body, /struct\s+FragmentOutput\s*\{/);
  body = stripBraceBlock(body, /fn\s+main_1\s*\(\s*\)\s*\{/);
  body = stripBraceBlock(body, /(?:@fragment\s*)?fn\s+main\s*\(\s*\)[^{]*\{/);
  body = body
    .replace(
      /@group\(1\)\s*@binding\(50\)\s*var<uniform>\s*czm_customUniforms\s*:\s*CustomShaderUniforms\s*;\r?\n?/g,
      "",
    )
    .replace(
      new RegExp(
        `@group\\(1\\)\\s*@binding\\(${CUSTOM_SHADER_SAMPLER_BINDING}\\)\\s*var\\s+czm_customSampler\\s*:\\s*sampler\\s*;\\r?\\n?`,
        "g",
      ),
      "",
    )
    .replace(/var<private>\s*czm_outColor\s*:\s*vec4<f32>\s*;\r?\n?/g, "")
    .replace(/\bFragmentInput\b/g, "czm_customAttributes")
    .replace(/\bczm_modelMaterial\b/g, "czm_customModelMaterial")
    .replace(/\btexCoordZero\b/g, "texCoord_0")
    .replace(/\bcolorZero\b/g, "color_0")
    .replace(/\bfn\s+fragmentMain\s*\(/g, "fn czm_transpiledFragmentMain(");

  for (const texName of textureUniformNames) {
    body = body.replace(
      new RegExp(
        `@group\\(1\\)\\s*@binding\\(\\d+\\)\\s*var\\s+${escapeRegExp(texName)}\\s*:\\s*texture_2d<[^>]+>\\s*;\\r?\\n?`,
        "g",
      ),
      "",
    );
  }

  const wgslFragment = `${body.trim()}

fn czm_customFragmentMain(
  fsInput: czm_customFragmentInput,
  material: ptr<function, czm_customModelMaterial>,
) {
  czm_transpiledFragmentMain(fsInput.attributes, material);
}
`;

  const validationHarness = `
struct CustomShaderUniforms {
${wgslStubFields.join("\n")}
};
@group(1) @binding(${CUSTOM_SHADER_UBO_BINDING}) var<uniform> czm_customUniforms: CustomShaderUniforms;
${wgslTextureStubDecls.join("\n")}
struct czm_customAttributes {
  positionMC: vec3<f32>,
  positionEC: vec3<f32>,
  normalEC: vec3<f32>,
  texCoord_0: vec2<f32>,
  color_0: vec4<f32>,
};
struct czm_customFragmentInput {
  attributes: czm_customAttributes,
};
struct czm_customModelMaterial {
  diffuse: vec3<f32>,
  specular: vec3<f32>,
  roughness: f32,
  emissive: vec3<f32>,
  alpha: f32,
  metalness: f32,
  occlusion: f32,
  normalEC: vec3<f32>,
};
${wgslFragment}
@fragment
fn validateEntry() -> @location(0) vec4<f32> {
  var inp: czm_customFragmentInput;
  var mat: czm_customModelMaterial;
  czm_customFragmentMain(inp, &mat);
  return vec4<f32>(mat.diffuse, mat.alpha);
}
`;
  await _wgslValidator.translate(validationHarness, "fragment", "wgsl");
  return { wgslFragment };
}

export function requestModelCustomShaderTranspile(
  customShader: CustomShaderLikeForTranspile | null | undefined,
  onReady?: () => void,
): CustomShaderTranspileEntry {
  if (!customShader || typeof customShader.fragmentShaderText !== "string") {
    return { status: "failed", error: "No GLSL fragmentShaderText" };
  }
  const key = buildCacheKey(customShader);
  const existing = _cache.get(key);
  if (existing) {
    return existing;
  }
  const entry: CustomShaderTranspileEntry = { status: "pending" };
  setBounded(key, entry);
  entry.promise = runTranspile(customShader)
    .then(({ wgslFragment }) => {
      entry.wgslFragment = wgslFragment;
      entry.status = "ready";
      onReady?.();
    })
    .catch((err: unknown) => {
      entry.status = "failed";
      entry.error = err instanceof Error ? err.message : String(err);
    });
  return entry;
}
