/// <reference types="@webgpu/types" />
/**
 * Unified `PRIMITIVE_LIT_SHADING` (`ShaderDefineExt.PRIMITIVE_LIT_SHADING`)
 * template specialization and material-shader lookup table for
 * `WebGPUPrimitiveShaders`.
 *
 * Parameterizes flat (`definesExt = 0`) versus Blinn-Phong + CSM/point-shadow +
 * clustered-lighting (`definesExt = ShaderDefineExt.PRIMITIVE_LIT_SHADING`)
 * shading from a single unified WGSL source, while preserving all named
 * `mat*Flat` / `mat*Lit` registry keys for existing callers and OIT reach.
 *
 * @module WebGPUPrimitiveShaderTemplates
 */

import { defined } from "@cesium/core";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";

export interface MaterialShaderRegistryEntry {
  readonly flatKey: string;
  readonly litKey: string;
  readonly needsTexture: boolean;
}

export const PRIMITIVE_MATERIAL_SHADER_TABLE: Readonly<
  Record<string, MaterialShaderRegistryEntry>
> = Object.freeze({
  Color: {
    flatKey: "matColorFlat",
    litKey: "matColorLit",
    needsTexture: false,
  },
  Image: { flatKey: "matImageFlat", litKey: "matImageLit", needsTexture: true },
  DiffuseMap: {
    flatKey: "matDiffuseMapFlat",
    litKey: "matDiffuseMapLit",
    needsTexture: true,
  },
  Checkerboard: {
    flatKey: "matCheckerFlat",
    litKey: "matCheckerLit",
    needsTexture: false,
  },
  Grid: { flatKey: "matGridFlat", litKey: "matGridLit", needsTexture: false },
  Stripe: {
    flatKey: "matStripeFlat",
    litKey: "matStripeLit",
    needsTexture: false,
  },
  Dot: { flatKey: "matDotFlat", litKey: "matDotLit", needsTexture: false },
  Fade: { flatKey: "matFadeFlat", litKey: "matFadeLit", needsTexture: false },
  RimLighting: {
    flatKey: "matRimLightingFlat",
    litKey: "matRimLightingLit",
    needsTexture: false,
  },
  AlphaMap: {
    flatKey: "matAlphaMapFlat",
    litKey: "matAlphaMapLit",
    needsTexture: true,
  },
  EmissionMap: {
    flatKey: "matEmissionMapFlat",
    litKey: "matEmissionMapLit",
    needsTexture: true,
  },
  SpecularMap: {
    flatKey: "matSpecularMapFlat",
    litKey: "matSpecularMapLit",
    needsTexture: true,
  },
  BumpMap: {
    flatKey: "matBumpMapFlat",
    litKey: "matBumpMapLit",
    needsTexture: true,
  },
  NormalMap: {
    flatKey: "matNormalMapFlat",
    litKey: "matNormalMapLit",
    needsTexture: true,
  },
  Water: {
    flatKey: "matWaterFlat",
    litKey: "matWaterLit",
    needsTexture: true,
  },
  ElevationContour: {
    flatKey: "matElevContourFlat",
    litKey: "matElevContourLit",
    needsTexture: false,
  },
  ElevationRamp: {
    flatKey: "matElevRampFlat",
    litKey: "matElevRampLit",
    needsTexture: true,
  },
  SlopeRamp: {
    flatKey: "matSlopeRampFlat",
    litKey: "matSlopeRampLit",
    needsTexture: true,
  },
  AspectRamp: {
    flatKey: "matAspectRampFlat",
    litKey: "matAspectRampLit",
    needsTexture: true,
  },
  ElevationBand: {
    flatKey: "matElevBandFlat",
    litKey: "matElevBandLit",
    needsTexture: true,
  },
});

const TEXTURED_MATERIAL_SHADER_KEYS: ReadonlySet<string> = new Set(
  Object.values(PRIMITIVE_MATERIAL_SHADER_TABLE)
    .filter((entry) => entry.needsTexture)
    .flatMap((entry) => [entry.flatKey, entry.litKey]),
);

const UNSUPPORTED_POLYLINE_ON_PRIMITIVE: ReadonlySet<string> = new Set([
  "PolylineArrow",
  "PolylineDash",
  "PolylineGlow",
  "PolylineOutline",
]);

export function resolveUnifiedPrimitiveMaterialWgsl(
  unifiedTemplateWgsl: string,
  litShading: boolean,
  definesLo: number = 0,
): string {
  const extMask = litShading
    ? (ShaderDefineExt.PRIMITIVE_LIT_SHADING as unknown as number)
    : 0;
  return preprocess(
    unifiedTemplateWgsl,
    definesLo as ShaderDefineLoMask,
    0,
    extMask,
  );
}

export function selectMaterialShaderFromTable(
  material: { type?: string } | null | undefined,
  isFlat: boolean,
  hasNormals: boolean,
  hasST: boolean,
  getShaderSourceFn: (key: string) => string,
  warnMissingMaterialFn: (materialType: string) => void,
): { type: string; code: string; needsTexture: boolean } {
  const materialType =
    defined(material) && typeof material.type === "string"
      ? material.type
      : "Color";
  const useLighting = Boolean(hasNormals && !isFlat && hasST);

  if (UNSUPPORTED_POLYLINE_ON_PRIMITIVE.has(materialType)) {
    warnMissingMaterialFn(materialType);
  }

  const entry =
    PRIMITIVE_MATERIAL_SHADER_TABLE[materialType] ??
    PRIMITIVE_MATERIAL_SHADER_TABLE.Color;
  const chosenKey = useLighting ? entry.litKey : entry.flatKey;
  return {
    type: chosenKey,
    code: getShaderSourceFn(chosenKey),
    needsTexture: entry.needsTexture,
  };
}

export function isMaterialTexturedShaderFromTable(shaderType: string): boolean {
  return TEXTURED_MATERIAL_SHADER_KEYS.has(shaderType);
}

export default selectMaterialShaderFromTable;
