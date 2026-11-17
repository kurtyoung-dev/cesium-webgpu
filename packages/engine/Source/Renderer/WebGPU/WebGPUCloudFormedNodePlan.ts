import { cloudFormedMipDomainIsRepresentable } from "./WebGPUCloudFormedNodePrecision.js";
import { captureCloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyRequest.js";
import { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";
import {
  cloudSpatialFormedWeights,
  validCloudFormedDomain,
} from "./WebGPUCloudFormedNodeWeights.js";
import type {
  CloudSpatialProxyRequest,
  CloudSpatialProxySourceSnapshot,
} from "./WebGPUCloudSpatialProxyTypes.js";

export interface CloudFormedNodeOptions {
  domain: readonly [number, number, number, number];
  formations?: boolean;
  profiles?: boolean;
  residency?: boolean;
  levels?: boolean;
  pages?: boolean;
  globalCoverage?: boolean;
}
export interface CloudFormedNodePlan {
  readonly request: CloudSpatialProxyRequest;
  readonly source: CloudSpatialProxySourceSnapshot;
  readonly domain: readonly number[];
  readonly weights: Float32Array;
  readonly tileColumns: number;
  readonly maximumNodeTaps: number;
  readonly maximumDetailedCalls: number;
  readonly buildBytes: 48;
  readonly mipDomain: Float32Array;
  current(): boolean;
  matches(next: CloudFormedNodePlan): boolean;
}

/**
 * True when the request and options describe a frame the formed-moments plan
 * can serve: typed materials with populations and vertical weather, a
 * whole-globe frame, a valid regional domain and no unsupported spatial route.
 * It reads only the request and the options, so a caller can refuse before it
 * acquires any input resources.
 * @private
 */
export function cloudFormedNodeRequestSupported(
  request: CloudSpatialProxyRequest,
  options: CloudFormedNodeOptions,
): boolean {
  const inputs = request.inputs;
  const required =
    ShaderDefineHi.CLOUD_WEATHER_VERTICAL |
    ShaderDefineHi.CLOUD_WEATHER_POPULATIONS;
  const allowed =
    required |
    ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND |
    ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
    ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;
  return !(
    !inputs.typedMaterials ||
    !inputs.populations ||
    !inputs.vertical ||
    inputs.transition ||
    inputs.previousWeather ||
    inputs.previousPublication ||
    options.formations ||
    options.profiles ||
    options.residency ||
    options.levels ||
    options.pages ||
    options.globalCoverage ||
    (inputs.definesHi & required) !== required ||
    (inputs.definesHi & ~allowed) !== 0 ||
    inputs.definesExt !== ShaderDefineExt.CLOUD_WEATHER_MATERIAL ||
    request.data[175] !== 0 ||
    request.data[64] !== 1 ||
    request.data[68] !== Math.fround(-Math.PI) ||
    request.data[69] !== Math.fround(-Math.PI / 2) ||
    request.data[70] !== Math.fround(2 * Math.PI) ||
    request.data[71] !== Math.fround(Math.PI) ||
    !validCloudFormedDomain(options.domain) ||
    (options.domain[2] === 1 && options.domain[3] === 1)
  );
}

export function captureCloudFormedNodePlan(
  request: CloudSpatialProxyRequest,
  options: CloudFormedNodeOptions,
): CloudFormedNodePlan | null {
  if (!cloudFormedNodeRequestSupported(request, options)) {
    return null;
  }
  const inputs = request.inputs;
  const source = captureCloudSpatialProxyRequest(request);
  if (!source) {
    return null;
  }
  const originalDomain = options.domain;
  const requestedDomain = [...originalDomain];
  const domain = Object.freeze(Array.from(new Float32Array(originalDomain)));
  if (domain[2] === 1 && domain[3] === 1) {
    return null;
  }
  const weights = cloudSpatialFormedWeights(
    source.width,
    inputs.publication.width,
    inputs.publication.height,
    source.material[42],
    source.material[62],
    domain,
  );
  if (
    !weights ||
    !cloudFormedMipDomainIsRepresentable(source.width / 2, domain)
  ) {
    return null;
  }
  const guard = weights.slice();
  const axisTaps = (offset: number, count: number): number => {
    let maximum = 0;
    for (let cell = 0; cell < count; cell++) {
      let used = 0;
      for (let tap = 1; tap <= 8; tap++) {
        if (weights[offset + cell * 9 + tap] > 0) {
          used++;
        }
      }
      maximum = Math.max(maximum, used);
    }
    return maximum;
  };
  const maximumNodeTaps =
    axisTaps(4, source.width) *
    axisTaps(4 + source.width * 9, source.width / 2);
  // Match the logical call count of one minimum-width ordinary proxy population row.
  const maximumReferenceCalls = 128 * 4 * 16 * 3;
  const callCost = maximumNodeTaps * source.heightSamples * 3;
  const tileColumns = Math.min(
    source.width,
    Math.floor(maximumReferenceCalls / callCost / 8) * 8,
  );
  if (tileColumns < 8) {
    return null;
  }
  const mipDomain = new Float32Array([...domain, 0, 0, 0, 0]);
  const domainGuard = mipDomain.slice();
  const current = (): boolean =>
    source.current() &&
    options.domain === originalDomain &&
    !options.formations &&
    !options.profiles &&
    !options.residency &&
    !options.levels &&
    !options.pages &&
    !options.globalCoverage &&
    originalDomain.length === domain.length &&
    originalDomain.every((value, index) => value === requestedDomain[index]) &&
    weights.every((value, index) => value === guard[index]) &&
    mipDomain.every((value, index) => value === domainGuard[index]);
  const result: CloudFormedNodePlan = {
    request,
    source,
    domain,
    weights,
    tileColumns,
    maximumNodeTaps,
    maximumDetailedCalls: tileColumns * callCost,
    buildBytes: 48,
    mipDomain,
    current,
    matches: (next) =>
      current() &&
      next.current() &&
      source.matches(next.request) &&
      domain.every((value, index) => value === next.domain[index]),
  };
  return Object.freeze(result);
}

export function cloudFormedNodeBuildWords(
  plan: CloudFormedNodePlan,
  row: number,
  column: number,
): Uint32Array | null {
  const width = plan.source.width;
  if (
    !plan.current() ||
    !Number.isSafeInteger(row) ||
    row < 0 ||
    row >= width / 2 ||
    !Number.isSafeInteger(column) ||
    column < 0 ||
    column >= width ||
    column % plan.tileColumns !== 0
  ) {
    return null;
  }
  return new Uint32Array([
    row,
    1,
    width,
    width / 2,
    0,
    plan.source.heightSamples,
    0,
    0,
    column,
    Math.min(plan.tileColumns, width - column),
    0,
    0,
  ]);
}
