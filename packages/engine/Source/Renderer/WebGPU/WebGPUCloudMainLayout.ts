/// <reference types="@webgpu/types" />
import {
  Stage,
  texture,
  sampler,
  uniformBuffer,
  storageBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";

/** The detailed cloud pass layout, shared with optional-pass admission counts. */
export function cloudMainBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
  return [
    texture(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    sampler(2, Stage.FRAGMENT),
    uniformBuffer(3, Stage.FRAGMENT),
    // Weather map, a depth-1 2d-array, and its sampler.
    texture(4, Stage.FRAGMENT, { viewDimension: "2d-array" }),
    sampler(5, Stage.FRAGMENT),
    // Baked 3D shape and detail noise, and their sampler.
    texture(6, Stage.FRAGMENT, { viewDimension: "3d" }),
    texture(7, Stage.FRAGMENT, { viewDimension: "3d" }),
    sampler(8, Stage.FRAGMENT),
    // Atmosphere LUTs — sky-view, multiple-scattering, transmittance — and a
    // linear sampler. Declared unconditionally, with 1×1 black placeholders when
    // off or unbaked, so the layout never forks; the shader gates the samples on
    // the mode bits.
    texture(9, Stage.FRAGMENT),
    texture(10, Stage.FRAGMENT),
    texture(11, Stage.FRAGMENT),
    sampler(12, Stage.FRAGMENT),
    texture(14, Stage.FRAGMENT, { viewDimension: "3d" }),
    storageBuffer(15, Stage.FRAGMENT, { readOnly: true }),
    texture(17, Stage.FRAGMENT, { viewDimension: "3d" }),
    uniformBuffer(18, Stage.FRAGMENT),
    storageBuffer(19, Stage.FRAGMENT, { readOnly: true }),
    texture(20, Stage.FRAGMENT, { viewDimension: "3d" }),
    uniformBuffer(21, Stage.FRAGMENT),
    texture(22, Stage.FRAGMENT, { viewDimension: "3d" }),
    uniformBuffer(23, Stage.FRAGMENT),
    uniformBuffer(26, Stage.FRAGMENT),
    texture(29, Stage.FRAGMENT, { viewDimension: "2d-array" }),
    storageBuffer(30, Stage.FRAGMENT, { readOnly: true }),
    {
      binding: 31,
      visibility: Stage.FRAGMENT,
      buffer: { type: "read-only-storage", minBindingSize: 160 },
    },
  ];
}
