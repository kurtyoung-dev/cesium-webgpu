/// <reference types="@webgpu/types" />
import { Cartesian3, defined, Matrix4 } from "@cesium/core";
import { MaterialFlags } from "../../Scene/Model/ModelMaterialInfo.js";
import SunLight from "../../Scene/SunLight.js";
import MoonLight from "../../Scene/MoonLight.js";
import { getLunarEclipseMoonlightFactor } from "../../Scene/EclipseState.js";
import { resolveModelIBLSource } from "./WebGPUModelIBLAndInstanceBindGroups.js";
import {
  packIBLReferenceFrame,
  packModelClipVectorOutlineTail,
  packPunctualLights,
  packReflectionProxy,
} from "./WebGPUModelLightUniformPack.js";
import {
  FLAG_HAS_SKINNING,
  type ColorLike,
  type MaterialInfo,
  type ModelLike,
  type PackedMaterialUploadState,
  type SceneLightsLike,
} from "./WebGPUModelTypes.js";

export { packPunctualLights };

// Material uniform packing.

/**
 * Creates the byte-comparison state for one concrete material uniform buffer.
 * Both views are allocated once with the primitive; steady-state comparisons
 * do not allocate temporary typed-array views.
 */
export function createPackedMaterialUploadState(
  data: Float32Array,
): PackedMaterialUploadState {
  return {
    currentWords: new Uint32Array(
      data.buffer,
      data.byteOffset,
      data.byteLength / Uint32Array.BYTES_PER_ELEMENT,
    ),
    uploadedWords: new Uint32Array(
      data.byteLength / Uint32Array.BYTES_PER_ELEMENT,
    ),
    uploaded: false,
  };
}

/**
 * Uploads a packed material block only when its exact bytes differ from the
 * bytes last submitted to this GPU buffer. The first upload is unconditional,
 * including for an all-zero block.
 *
 * A byte-level comparison is intentionally used instead of material-descriptor
 * identity: the cached descriptor covers authored material semantics, while
 * this block also carries model transforms, pick state, splitter state, motion
 * history, and feature flags that can change independently. Uint32 comparison
 * preserves NaN payloads and signed zero exactly.
 */
export function uploadPackedMaterialUniformsIfChanged(
  device: GPUDevice,
  buffer: GPUBuffer,
  data: Float32Array,
  state: PackedMaterialUploadState,
): boolean {
  const currentWords = state.currentWords;
  const uploadedWords = state.uploadedWords;
  let changed = !state.uploaded;

  if (!changed) {
    for (let i = 0; i < currentWords.length; i++) {
      if (currentWords[i] !== uploadedWords[i]) {
        changed = true;
        break;
      }
    }
  }

  if (!changed) {
    return false;
  }

  device.queue.writeBuffer(
    buffer,
    0,
    data.buffer,
    data.byteOffset,
    data.byteLength,
  );
  uploadedWords.set(currentWords);
  state.uploaded = true;
  return true;
}

export function packMaterialUniforms(
  data: Float32Array,
  dataWords: Uint32Array,
  modelMatrix: Matrix4,
  matInfo: MaterialInfo,
  hasSkinning: boolean,
  hasMorphTargets: boolean,
  pickColor: ColorLike | null | undefined,
  previousModelMatrix: Matrix4 | null | undefined,
  motionEnabled: boolean,
  passClass: number,
) {
  Matrix4.pack(modelMatrix, data, 0); // [0-15]

  // baseColorFactor (vec4)
  const bc = matInfo.baseColorFactor;
  data[16] = bc[0];
  data[17] = bc[1];
  data[18] = bc[2];
  data[19] = bc[3];

  // emissiveFactor (vec3) + metallicFactor (f32)
  const ef = matInfo.emissiveFactor;
  data[20] = ef[0];
  data[21] = ef[1];
  data[22] = ef[2];
  data[23] = matInfo.metallicFactor;

  // roughness, alphaCutoff, normalScale, occlusionStrength
  data[24] = matInfo.roughnessFactor;
  data[25] = matInfo.alphaCutoff;
  data[26] = matInfo.normalScale;
  data[27] = matInfo.occlusionStrength;

  // materialFlags (u32 stored as float bits) — add skinning/morph flags
  let flags = matInfo.materialFlags;
  if (hasSkinning) {
    flags |= FLAG_HAS_SKINNING;
  }
  if (hasMorphTargets) {
    flags |= MaterialFlags.HAS_MORPH_TARGETS;
  }
  dataWords[28] = flags;

  // specularFactor (vec3) for SpecGloss path
  const sf = matInfo.specularFactor;
  data[29] = sf[0];
  data[30] = sf[1];
  data[31] = sf[2];

  // glossinessFactor
  data[32] = matInfo.glossinessFactor;

  // diffuseFactor (vec4) for SpecGloss path
  const df = matInfo.diffuseFactor;
  data[33] = df[0];
  data[34] = df[1];
  data[35] = df[2];
  data[36] = df[3];

  // Per-texture UV-set bitmask (slot 37, u32). glTF textureInfos carry a
  // per-texture `texCoord: 0|1` flag that selects which vertex UV set
  // (TEXCOORD_0 or TEXCOORD_1) a given sampler reads. Occlusion maps
  // commonly use TEXCOORD_1 while the base color stays on TEXCOORD_0;
  // without honoring the flag, occlusion blotches land in the wrong place
  // relative to the diffuse image. The shader reads this bitmask via
  // `material.texCoordFlags` and branches the UV input per sampling site.
  let tcFlags = 0;
  const baseReader =
    matInfo.baseColorTextureReader || matInfo.diffuseTextureReader;
  const normalReader = matInfo.normalTextureReader;
  const mrReader =
    matInfo.metallicRoughnessTextureReader || matInfo.specGlossTextureReader;
  const emissiveReader = matInfo.emissiveTextureReader;
  const occlusionReader = matInfo.occlusionTextureReader;
  if (baseReader && baseReader.texCoord === 1) {
    tcFlags |= 0x01;
  }
  if (normalReader && normalReader.texCoord === 1) {
    tcFlags |= 0x02;
  }
  if (mrReader && mrReader.texCoord === 1) {
    tcFlags |= 0x04;
  }
  if (emissiveReader && emissiveReader.texCoord === 1) {
    tcFlags |= 0x08;
  }
  if (occlusionReader && occlusionReader.texCoord === 1) {
    tcFlags |= 0x10;
  }
  dataWords[37] = tcFlags;

  // Padding to maintain vec4 alignment for the next field (pickColor).
  // texCoordFlags lives at slot 37; slots 38-39 pad up to the 16-byte
  // boundary at slot 40 where pickColor (vec4) starts.
  data[38] = 0;
  data[39] = 0;

  // pickColor slot (floats 40-43). Zero when no pick ID has been
  // registered yet (e.g. a non-pick render pass before the model first
  // enters a pick pass). The pick command itself is only attached to
  // derivedCommands.picking when a pick color is available, so the
  // zeros never reach the pick FBO.
  if (pickColor) {
    data[40] = pickColor.red;
    data[41] = pickColor.green;
    data[42] = pickColor.blue;
    data[43] = pickColor.alpha;
  } else {
    data[40] = 0;
    data[41] = 0;
    data[42] = 0;
    data[43] = 0;
  }

  // KHR_texture_transform per-texture 3x3.
  // GltfLoaderUtil.createModelTextureReader extracts the
  // `KHR_texture_transform` extension into a Matrix3 stored on the
  // reader's `.transform` slot when the asset uses the extension.
  // Pack each (or identity) into 3 padded vec4 columns. Bits in
  // textureTransformFlags indicate which slots have non-identity
  // transforms so the FS can skip the matrix multiply for the common
  // no-extension case.
  let ttFlags = 0;
  ttFlags |= writeTextureTransform(data, 44, baseReader?.transform) ? 0x01 : 0;
  ttFlags |= writeTextureTransform(data, 56, normalReader?.transform)
    ? 0x02
    : 0;
  ttFlags |= writeTextureTransform(data, 68, mrReader?.transform) ? 0x04 : 0;
  ttFlags |= writeTextureTransform(data, 80, emissiveReader?.transform)
    ? 0x08
    : 0;
  ttFlags |= writeTextureTransform(data, 92, occlusionReader?.transform)
    ? 0x10
    : 0;
  dataWords[104] = ttFlags;
  // Padding to 16-byte boundary.
  data[105] = 0;
  data[106] = 0;
  data[107] = 0;

  // KHR material extension factors.
  // Each block is 8 floats (32 B); identity values for the inactive
  // case are written so a stale buffer never stamps garbage into a
  // newly-promoted "extension active" frame.

  // Clearcoat (slot 108-115).
  data[108] = matInfo.hasClearcoat ? matInfo.clearcoatFactor : 0.0;
  data[109] = matInfo.hasClearcoat ? matInfo.clearcoatRoughnessFactor : 0.0;
  data[110] = matInfo.hasClearcoat ? matInfo.clearcoatNormalScale : 1.0;
  data[111] = 0;
  data[112] = 0;
  data[113] = 0;
  data[114] = 0;
  data[115] = 0;

  // Specular ext (slot 116-123).
  data[116] = matInfo.hasSpecularExt ? matInfo.specularExtFactor : 1.0;
  if (matInfo.hasSpecularExt) {
    const sec = matInfo.specularExtColorFactor;
    data[117] = sec[0];
    data[118] = sec[1];
    data[119] = sec[2];
  } else {
    data[117] = 1;
    data[118] = 1;
    data[119] = 1;
  }
  data[120] = 0;
  data[121] = 0;
  data[122] = 0;
  data[123] = 0;

  // Anisotropy (slot 124-131): z carries hasAnisotropyTexture (1.0 vs 0.0)
  // so untextured materials skip sampling the white placeholder rotation.
  data[124] = matInfo.hasAnisotropy ? matInfo.anisotropyStrength : 0.0;
  data[125] = matInfo.hasAnisotropy ? matInfo.anisotropyRotation : 0.0;
  data[126] =
    matInfo.hasAnisotropy && defined(matInfo.anisotropyTextureReader)
      ? 1.0
      : 0.0;
  data[127] = 0;
  data[128] = 0;
  data[129] = 0;
  data[130] = 0;
  data[131] = 0;

  // Iridescence (slot 132-139).
  data[132] = matInfo.hasIridescence ? matInfo.iridescenceFactor : 0.0;
  data[133] = matInfo.hasIridescence ? matInfo.iridescenceIor : 1.3;
  data[134] = matInfo.hasIridescence
    ? matInfo.iridescenceThicknessMinimum
    : 100;
  data[135] = matInfo.hasIridescence
    ? matInfo.iridescenceThicknessMaximum
    : 400;
  data[136] = 0;
  data[137] = 0;
  data[138] = 0;
  data[139] = 0;

  // Sheen (slot 140-147).
  if (matInfo.hasSheen) {
    const sc = matInfo.sheenColorFactor;
    data[140] = sc[0];
    data[141] = sc[1];
    data[142] = sc[2];
    data[143] = matInfo.sheenRoughnessFactor;
  } else {
    data[140] = 0;
    data[141] = 0;
    data[142] = 0;
    data[143] = 0;
  }
  data[144] = 0;
  data[145] = 0;
  data[146] = 0;
  data[147] = 0;

  // Volume (slot 148-155). attenuationDistance defaults to +Infinity in
  // glTF spec; encode as 0 in the shader's "no attenuation" sentinel
  // since dividing by it would NaN the FS — the FS reads `volumeFlags`
  // (HAS_VOLUME bit) before applying Beer-Lambert anyway.
  data[148] = matInfo.hasVolume ? matInfo.thicknessFactor : 0.0;
  if (matInfo.hasVolume) {
    const ad = matInfo.attenuationDistance;
    data[149] = isFinite(ad) ? ad : 0.0;
    const ac = matInfo.attenuationColor;
    data[150] = ac[0];
    data[151] = ac[1];
    data[152] = ac[2];
  } else {
    data[149] = 0;
    data[150] = 1;
    data[151] = 1;
    data[152] = 1;
  }
  data[153] = 0;
  data[154] = 0;
  data[155] = 0;

  // previousModelMatrix (slots 156-171). Pack
  // the prev-frame matrix when one is provided; otherwise mirror the
  // current matrix so a model in its first rendered frame produces
  // zero velocity (no spurious motion blur on initial display). The
  // velocity stage no longer reads it — the previous model transform
  // reaches the shader folded into the camera block's previous
  // relative-to-eye pair — but the lane stays packed so a stage that
  // wants the previous model transform alone has it.
  if (previousModelMatrix) {
    Matrix4.pack(previousModelMatrix, data, 156);
  } else {
    Matrix4.pack(modelMatrix, data, 156);
  }

  // motionFlags (slot 172-175):
  //   x: motion-vector output enabled (0 / 1) — the WGSL FS
  //      `computeMotionVectorScreenSpace` early-outs to zero when 0.
  //   y: motion-vector scale (default 1.0)
  //   z, w: reserved (sky reprojection / disocclusion params)
  data[172] = motionEnabled ? 1.0 : 0.0;
  data[173] = 1.0;
  // motionFlags.z doubles as the metadata-debug toggle. When the test hook
  // `globalThis.CesiumWebGPUMetadataDebug` is set, flip it to 1.0 so the
  // `MODEL_HAS_METADATA` fragment branch paints the scalar metadata value to
  // the fragment color, which shows that the property-attribute value reached
  // the shader. The WGSL branch is stripped for non-metadata models, so
  // setting this globally is safe — only metadata models react. Reusing the
  // reserved slot avoids growing the material UBO, which would break
  // non-metadata byte-identity.
  data[174] =
    (globalThis as { CesiumWebGPUMetadataDebug?: boolean })
      .CesiumWebGPUMetadataDebug === true
      ? 1.0
      : 0.0;
  data[175] = 0;

  // tileBatchFlags (slot 176-179):
  //   x: passClass (0 = opaque pass, 1 = translucent pass) — only
  //      consumed when the FLAG_HAS_BATCH_TABLE bit is set; otherwise
  //      the FS branch is short-circuited.
  //   y: opaque-alpha threshold (default 0.998) used by the FS branch
  //      to decide which pass a given feature lands in.
  //   z, w: reserved.
  data[176] = passClass ? 1.0 : 0.0;
  data[177] = 0.998;
  data[178] = 0;
  data[179] = 0;

  // transmissionFactors (slot 180-183):
  //   x: transmissionFactor [0, 1]
  //   y: ior (default 1.5 — common dielectric / glass refractive index)
  //   z, w: reserved
  data[180] = matInfo.hasTransmission ? matInfo.transmissionFactor : 0.0;
  data[181] = 1.5;
  data[182] = 0;
  data[183] = 0;

  // Reserved (slot 184-191). Zero-fill for std140 stability.
  for (let i = 184; i < 192; i++) {
    data[i] = 0;
  }
}

interface CompiledWgslStyleOwner {
  _content?: {
    _tileset?: {
      _styleEngine?: {
        getActiveCompiledWgslStyle?: (schemaKey?: string) => {
          compilable: boolean;
          uniformData: Float32Array;
          uniformSlots?: ReadonlyMap<string, number>;
          usesNonTableMetadata?: boolean;
        } | null;
      };
    };
  };
  _styleEngine?: {
    getActiveCompiledWgslStyle?: (schemaKey?: string) => {
      compilable: boolean;
      uniformData: Float32Array;
      uniformSlots?: ReadonlyMap<string, number>;
      usesNonTableMetadata?: boolean;
    } | null;
  };
}

/**
 * Pack active compiled declarative WGSL tile-style `$param` uniforms into the
 * four reserved `vec4<f32>` pad lanes (`_pad_se0`, `_pad_an0`, `_pad_ir0`,
 * `_pad_sh0`) of `MaterialUniforms` and set `tileBatchFlags.z` (`1.0` for
 * static compiled WGSL styles, `2.0` when `$param` uniform overrides or
 * attribute/texture metadata expressions own style evaluation in WGSL).
 */
export function packActiveWgslTileStyleUniforms(
  model: unknown,
  data: Float32Array,
  schemaKey?: string | null,
): boolean {
  const owner = model as CompiledWgslStyleOwner | null | undefined;
  const styleEngine =
    owner?._content?._tileset?._styleEngine ?? owner?._styleEngine;
  const compiled = styleEngine?.getActiveCompiledWgslStyle?.(
    typeof schemaKey === "string" ? schemaKey : undefined,
  );
  if (!compiled || compiled.compilable !== true) {
    return false;
  }
  const u = compiled.uniformData;
  if (!u || u.length < 16) {
    return false;
  }
  data[120] = u[0];
  data[121] = u[1];
  data[122] = u[2];
  data[123] = u[3];
  data[128] = u[4];
  data[129] = u[5];
  data[130] = u[6];
  data[131] = u[7];
  data[136] = u[8];
  data[137] = u[9];
  data[138] = u[10];
  data[139] = u[11];
  data[144] = u[12];
  data[145] = u[13];
  data[146] = u[14];
  data[147] = u[15];
  data[178] =
    (compiled.uniformSlots?.size ?? 0) > 0 ||
    compiled.usesNonTableMetadata === true
      ? 2.0
      : 1.0;
  return true;
}

/**
 * Pack a Matrix3 into 3 padded vec4 columns starting at `offsetFloats`
 * (12 floats consumed). Returns true when a non-identity matrix was
 * written (signal the caller to set the corresponding "has transform"
 * bit). When `m` is undefined or null, writes an identity matrix and
 * returns false.
 *
 * The caller's UBO layout reserves 12 floats per slot for std140-
 * compatible 3-padded-vec4 storage; the WGSL side reconstructs the
 * mat3x3 with `mat3x3<f32>(col0.xyz, col1.xyz, col2.xyz)`.
 *
 * @param {Float32Array} data
 * @param {number} offsetFloats
 * @param {Matrix3|undefined|null} m  Cesium Matrix3 (column-major: m[0..2]=col0, m[3..5]=col1, m[6..8]=col2)
 * @returns {boolean} true iff `m` was a defined matrix.
 * @private
 */
export function writeTextureTransform(
  data: Float32Array,
  offsetFloats: number,
  m: ArrayLike<number> | null | undefined,
) {
  if (defined(m)) {
    // Column 0
    data[offsetFloats + 0] = m[0];
    data[offsetFloats + 1] = m[1];
    data[offsetFloats + 2] = m[2];
    data[offsetFloats + 3] = 0;
    // Column 1
    data[offsetFloats + 4] = m[3];
    data[offsetFloats + 5] = m[4];
    data[offsetFloats + 6] = m[5];
    data[offsetFloats + 7] = 0;
    // Column 2
    data[offsetFloats + 8] = m[6];
    data[offsetFloats + 9] = m[7];
    data[offsetFloats + 10] = m[8];
    data[offsetFloats + 11] = 0;
    return true;
  }
  // Identity (no transform). The FS guard skips the multiply when the
  // slot's "has transform" bit is unset, so these slots are never read,
  // but writing the identity keeps the buffer self-consistent and makes
  // the dump readable in PIX/RenderDoc.
  data[offsetFloats + 0] = 1;
  data[offsetFloats + 1] = 0;
  data[offsetFloats + 2] = 0;
  data[offsetFloats + 3] = 0;
  data[offsetFloats + 4] = 0;
  data[offsetFloats + 5] = 1;
  data[offsetFloats + 6] = 0;
  data[offsetFloats + 7] = 0;
  data[offsetFloats + 8] = 0;
  data[offsetFloats + 9] = 0;
  data[offsetFloats + 10] = 1;
  data[offsetFloats + 11] = 0;
  return false;
}

// Light uniform packing.

export function resolveActiveModelCameraPosition(
  frameState: CesiumFrameState,
): Cartesian3 {
  return (
    frameState.context?.uniformState?.cameraPosition ??
    frameState.camera?.positionWC ??
    Cartesian3.ZERO
  );
}

export function packLightUniforms(
  data: Float32Array,
  frameState: CesiumFrameState,
  model: ModelLike,
) {
  // Pack `lightDirectionEC` (the scene-light direction) rather than
  // `sunDirectionEC`. When the scene uses a `SunLight` the two are
  // identical, as `UniformState.update` shows. When the scene overrides
  // `scene.light` with a custom `DirectionalLight` (a hillshade
  // direction, or an artist-controlled key light), only
  // `lightDirectionEC` reflects the user-set value; packing the sun
  // direction would light custom-lit models from the sun regardless of
  // `scene.light`. This mirrors the upstream PBR shaders, which
  // reference `czm_lightDirectionEC` rather than `czm_sunDirectionEC`.
  // The local is still named `sunDir` to match the WGSL uniform field;
  // renaming both is a separate refactor.
  const sunDir =
    frameState.context?.uniformState?.lightDirectionEC ||
    new Cartesian3(0, 0, 1);
  data[0] = sunDir.x;
  data[1] = sunDir.y;
  data[2] = sunDir.z;
  data[3] = 0.0;

  // sunColor — honor scene.light.color (public API, defaults to white sunlight).
  const light = frameState.light;
  const lightColor = light?.color;

  // Eclipse dimming of WebGPU model direct lighting.
  //
  // The other eclipse dimming sites route through a shared JS uniform source,
  // so one multiply there serves both backends. This one cannot: WebGL models
  // read `czm_lightColorHdr` (`Model/LightingStageFS.glsl`), which
  // `UniformState` already dims, but `ModelPBRComplete.wgsl` never reads
  // `csm_lightColor*` — its direct term is `light.sunColor *
  // light.sunIntensity * NdotL`, fed raw from `frameState.light` right here.
  // Without this multiply a solar eclipse would dim the WebGL scene and the
  // WebGPU globe/sky while leaving WebGPU glTF and 3D-Tiles models at full
  // brightness on top of a darkened world, which is exactly the cross-backend
  // divergence a default-on multiplier must not introduce.
  //
  // The colour is scaled rather than the intensity: the shader's product is
  // `sunColor * sunIntensity`, so the two are algebraically identical, and
  // scaling the colour leaves `data[7]` carrying the user's own
  // `light.intensity` unmodified. One multiply here covers all four direct
  // terms in the WGSL (base, anisotropy, clearcoat, sheen).
  //
  // The gate matches the one `UniformState` applies: dim only when the frame's
  // light is the scene sun. A user-supplied `DirectionalLight` is never
  // touched. The aerial-perspective derived light takes the dimming too,
  // because `Scene._atmosphereDerivedLight` is itself a `SunLight`, which is
  // what keeps the WebGPU aerial-perspective sub-case in step with the plain
  // one.
  //
  // The `MoonLight` arm is the lunar half of the same contract, and it exists
  // here for exactly the reason the solar half does: `ModelPBRComplete.wgsl`
  // reads none of the `csm_lightColor*` uniforms, so without this multiply a
  // scene lit by an eclipsed Moon would show WebGPU models at full brightness
  // over a globe the shared uniform source had already dimmed. Mutually
  // exclusive with the solar arm by light type — the Moon in front of the Sun
  // dims a `SunLight`, Earth in front of the Sun as seen from the Moon dims a
  // `MoonLight`, and neither event touches the other's light.
  const eclipseFactorRaw = frameState.eclipseSceneLightFactor;
  let eclipseFactor =
    light instanceof SunLight && typeof eclipseFactorRaw === "number"
      ? eclipseFactorRaw
      : 1.0;
  if (light instanceof MoonLight) {
    eclipseFactor = getLunarEclipseMoonlightFactor(
      frameState.lunarEclipse,
      frameState.atmosphericConditions?.lighting,
    );
  }

  if (lightColor) {
    data[4] = lightColor.red * eclipseFactor;
    data[5] = lightColor.green * eclipseFactor;
    data[6] = lightColor.blue * eclipseFactor;
  } else {
    data[4] = eclipseFactor;
    data[5] = eclipseFactor;
    data[6] = eclipseFactor;
  }
  data[7] = light?.intensity ?? 2.0;

  // `Model#lightColor` replaces the scene light in this model's direct terms,
  // as `model_lightColorHdr` replaces `czm_lightColorHdr` in
  // `Model/LightingStageFS.glsl`. The shader lights with
  // `sunColor * sunIntensity`, so the colour is written as given with an
  // intensity of 1: the scene light's colour, its intensity and the eclipse
  // factor do not apply. The image-based term does not take the colour on
  // either renderer, and the ambient term keeps the scene's value.
  const modelLightColor = model?.lightColor;
  if (defined(modelLightColor)) {
    data[4] = modelLightColor.x;
    data[5] = modelLightColor.y;
    data[6] = modelLightColor.z;
    data[7] = 1.0;
  }

  // ambientColor — small floor so unlit faces aren't pitch black. When the
  // unified aerial-perspective atmosphere is active, Scene publishes a
  // sky-irradiance ambient (`frameState.atmosphereSkyIrradiance`) derived from
  // the same atmosphere that lights the sun (`frameState.light`) and produces
  // the post-process haze, so the model's ambient is a plausible
  // day/night-aware blue-tinted sky term consistent with its direct sun rather
  // than a flat grey. Falls back to the neutral 0.2 floor when aerial
  // perspective is off, and on WebGL.
  //
  // The sky-irradiance branch takes the eclipse factor too. It is a genuinely
  // sun-driven quantity — `Scene.updateFrameState` derives it from the same
  // atmosphere that produces `frameState.light`, and only publishes it when
  // the scene light is a `SunLight` — and it is computed before the eclipse
  // state is published, so this is its single dimming site. Leaving it undimmed
  // would keep a full-brightness blue sky bounce on models through totality.
  //
  // The 0.2 neutral fallback is deliberately left alone: it is a non-physical
  // "unlit faces aren't pitch black" floor, not a sun term, and dimming it
  // would drive models to black at totality, which is the one outcome the
  // twilight floor exists to prevent.
  const skyIrradiance = frameState.atmosphereSkyIrradiance;
  if (skyIrradiance) {
    data[8] = skyIrradiance.x * eclipseFactor;
    data[9] = skyIrradiance.y * eclipseFactor;
    data[10] = skyIrradiance.z * eclipseFactor;
  } else {
    data[8] = 0.2;
    data[9] = 0.2;
    data[10] = 0.2;
  }
  data[11] = 0.0;

  // IBL factors — consumed by ModelPBRComplete.wgsl for split-sum ambient.
  // When the model's ImageBasedLighting is disabled or absent a sensible
  // default is still written so the ambient term isn't silently zeroed: the
  // shader multiplies ambientColor * iblDiffuseFactor, and a zero factor drops
  // the term.
  const ibl = model?._imageBasedLighting;
  const iblFactor = ibl?._imageBasedLightingFactor; // Cartesian2 (x=diffuse, y=specular)
  data[12] = iblFactor?.x ?? 1.0;
  data[13] = iblFactor?.y ?? 1.0;
  // Max mip level of the prefiltered specular
  // cubemap. The WebGPU IBL pipeline (`WebGPUImageBasedLighting`)
  // exposes `_webgpuMaxMipLevel` after generation; falls back to the
  // upstream `_specularEnvironmentMapAtlas` mip count for compatibility
  // with assets that bypassed the prefilter, and finally to 5 (matches
  // the `RADIANCE_MIP_LEVELS - 1` default in `WebGPUIBLPipeline.ts`).
  data[14] =
    ibl?._webgpuMaxMipLevel ??
    ibl?._specularEnvironmentMapAtlas?._maximumMipmapLevel ??
    5.0;
  data[15] = resolveModelIBLSource(model).hasActiveSH ? 1.0 : 0.0;

  // Punctual lights.
  // Merges `frameState.lights` (scene-level, world-space) with
  // `model.lightsFromGltf` (KHR_lights_punctual asset lights, model
  // space transformed through `model.modelMatrix` here). Caps at 8
  // total -- scene lights win when the union exceeds the cap so
  // user-added lights aren't silently dropped by a noisy asset.
  const activeCameraPosition = resolveActiveModelCameraPosition(frameState);
  packPunctualLights(
    data,
    16,
    frameState.lights as unknown as SceneLightsLike | null | undefined,
    model,
    activeCameraPosition,
  );

  // Eye→IBL-frame rotation
  // (`model._iblReferenceFrameMatrix`, a column-major Cesium Matrix3 set
  // by `updateReferenceMatrices` every frame). Mirrors WebGL's
  // `model_iblReferenceFrameMatrix` mat3 uniform. Packed at the tail of
  // LightUniforms (byte 720 / float 180) as a WGSL mat3x3<f32>: three
  // vec4-padded columns (each column's xyz at floats 0/1/2, pad at 3).
  // Defaults to identity (Matrix3.IDENTITY clone) so a model without IBL
  // configured samples the placeholder cubemap unrotated.
  packIBLReferenceFrame(data, 180, model);

  // Reflection proxy block (floats 192-215).
  // Always writes mode (float 192); defaults to 0 (raw reflection vector) so
  // stale proxy data cannot leak when the proxy is cleared. The eye-to-world
  // rotation remains populated whenever punctual-light vectors consume it.
  packReflectionProxy(data, 192, frameState, model, activeCameraPosition);

  // Model tail (floats 216-231): clipping rect UV, vector-draping rect
  // UV, meters-per-UV + coverage radius + clip mode, and outline color.
  packModelClipVectorOutlineTail(data, 216, frameState, model);
}
