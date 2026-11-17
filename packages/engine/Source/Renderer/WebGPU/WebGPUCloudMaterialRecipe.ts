import { ShaderDefineExt } from "./WebGPUShaderDefines.js";

export function cloudWeatherMaterialDefines(materials: boolean): number {
  return materials ? ShaderDefineExt.CLOUD_WEATHER_MATERIAL : 0;
}
