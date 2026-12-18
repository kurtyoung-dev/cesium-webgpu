/**
 * The ledger behind `CesiumDebug.vramBudgetReport()`: the GPU memory each pool
 * of the scene holds, one line per pool, in MB.
 *
 * A line is counted (bytes a subsystem already keeps), estimated (bytes derived
 * from dimensions the renderer reports) or not counted. A pool with no byte
 * source reads `"not counted"` and is named in `notCounted`; it is never shown
 * as 0, because 0 would claim the pool is empty. Estimated lines are named in
 * `estimated`. `totalEstimatedBytes` sums the counted and estimated lines only,
 * so it is a lower bound whenever `notCounted` is not empty.
 *
 * Reads the scene, its context's `getRendererStatistics()` and the counter sink
 * the WebGPU globe renderer publishes, without importing renderer modules into
 * `Scene/`.
 *
 * @private
 */

const NOT_COUNTED = "not counted";
const BYTES_PER_MB = 1024 * 1024;
// A tileset nested deeper than this in primitive collections is not summed.
const MAXIMUM_COLLECTION_DEPTH = 8;
// The cascaded shadow map is one depth32float array texture.
const SHADOW_BYTES_PER_TEXEL = 4;

function toMB(bytes) {
  return Number((bytes / BYTES_PER_MB).toFixed(2));
}

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Sums `totalMemoryUsageInBytes` over every 3D Tileset in a primitive
 * collection, descending into nested collections. A tileset is a primitive that
 * carries both `totalMemoryUsageInBytes` and `cacheBytes`.
 *
 * @private
 */
function sumTilesetBytes(collection, depth, result) {
  if (
    !collection ||
    depth > MAXIMUM_COLLECTION_DEPTH ||
    typeof collection.get !== "function" ||
    typeof collection.length !== "number"
  ) {
    return result;
  }
  for (let i = 0; i < collection.length; i++) {
    const primitive = collection.get(i);
    if (!primitive) {
      continue;
    }
    const bytes = nonNegativeNumber(primitive.totalMemoryUsageInBytes);
    if (bytes !== undefined && typeof primitive.cacheBytes === "number") {
      result.count++;
      result.bytes += bytes;
    } else {
      sumTilesetBytes(primitive, depth + 1, result);
    }
  }
  return result;
}

/**
 * Collects the ledger for `scene` without logging it.
 *
 * @param {Scene} scene The active Cesium scene instance.
 * @returns {object} One field per line, `notCounted`, `estimated` and the
 *   totals.
 * @private
 */
export function collectVramLedger(scene) {
  const ctx = scene?._context;
  const stats =
    typeof ctx?.getRendererStatistics === "function"
      ? ctx.getRendererStatistics()
      : null;
  const backend = ctx?.isWebGPU === true ? "webgpu" : "webgl2";
  const pp =
    scene?._alternateSceneRenderer?._postProcess ?? scene?._postProcess;
  const fgStats =
    typeof pp?.getFrameGraphStats === "function"
      ? pp.getFrameGraphStats()
      : typeof pp?.getFrameGraphStatistics === "function"
        ? pp.getFrameGraphStatistics()
        : (stats?.frameGraph ?? null);

  const w = ctx?.drawingBufferWidth ?? 1280;
  const h = ctx?.drawingBufferHeight ?? 720;
  const msaa = ctx?._msaaSamples ?? scene?.msaaSamples ?? 1;
  const renderer = scene?._alternateSceneRenderer;

  const lines = {};
  const notCounted = [];
  const estimated = [];
  const counted = (name, bytes) => {
    lines[name] = bytes;
  };
  const estimate = (name, bytes) => {
    lines[name] = bytes;
    estimated.push(name);
  };
  const missing = (name) => {
    lines[name] = undefined;
    notCounted.push(name);
  };

  let sceneFbBytes = w * h * Math.max(1, msaa) * 16;
  let gBufferBytes = 0;
  let globeDepthBytes = 0;
  let infraAuxBytes = 0;
  if (renderer) {
    const sfb = renderer._sceneFramebuffer;
    const sfColorBpp = renderer._lastHDR ? 8 : 4;
    const sfW = sfb?._width ?? w;
    const sfH = sfb?._height ?? h;
    const sfSamples = sfb?._numSamples ?? msaa;
    sceneFbBytes = sfb?._colorTarget
      ? sfW *
        sfH *
        (sfColorBpp * Math.max(1, sfSamples) +
          (sfSamples > 1 ? sfColorBpp : 0) +
          4 * Math.max(1, sfSamples))
      : 0;
    if (sfb?._idTarget) {
      infraAuxBytes += sfW * sfH * 8;
    }
    if (sfb?._velocityTexture) {
      infraAuxBytes += sfW * sfH * 4;
    }
    if (sfb?._refractionTexture) {
      infraAuxBytes += sfW * sfH * sfColorBpp;
    }
    const gbf = scene?._view?.gBufferFramebuffer;
    if (gbf && gbf.framebuffer && gbf._width > 0 && gbf._height > 0) {
      const gSamples = gbf._sampleCount ?? 1;
      gBufferBytes =
        gbf._width * gbf._height * 8 * (1 + (gSamples > 1 ? gSamples : 0));
    }
    const gd = renderer._globeDepth;
    if (gd) {
      const gdW = gd._width ?? w;
      const gdH = gd._height ?? h;
      const gdSamples = gd._numSamples ?? 1;
      if (gd._depthCopyTarget) {
        globeDepthBytes += gdW * gdH * 4;
      }
      if (gd._outputTarget) {
        globeDepthBytes +=
          gdW * gdH * ((gd._useHdr ? 8 : 4) + 4) * Math.max(1, gdSamples);
      }
      if (gd._pickTarget) {
        globeDepthBytes += gdW * gdH * 8;
      }
    }
    if (ctx?._depthTexture) {
      infraAuxBytes += w * h * 4;
    }
    if (ctx?._postProcessSnapshotTexture) {
      infraAuxBytes +=
        (ctx._postProcessSnapshotWidth ?? w) *
        (ctx._postProcessSnapshotHeight ?? h) *
        4;
    }
    if (renderer._translucentTileClassification?._depthTexture) {
      infraAuxBytes += w * h * 12;
    }
    if (pp?._pingTexture) {
      infraAuxBytes += w * h * (pp._hdr ? 8 : 4) * 2;
    }
  }

  // Render targets. Without the WebGPU scene renderer only the scene
  // framebuffer has an estimate; the others have no source.
  estimate("sceneFb", sceneFbBytes);
  if (renderer) {
    estimate("gBuffer", gBufferBytes);
    estimate("globeDepth", globeDepthBytes);
    estimate("infraAux", infraAuxBytes);
  } else {
    missing("gBuffer");
    missing("globeDepth");
    missing("infraAux");
  }
  const ringBytes = nonNegativeNumber(
    ctx?._uniformAllocator?.getStats?.()?.totalCapacity,
  );
  if (renderer && ringBytes !== undefined) {
    counted("ringAllocator", ringBytes);
  } else {
    missing("ringAllocator");
  }
  // The frame graph sums each pooled texture's width, height, format and
  // sample count. Without that sum, each pooled texture is taken as one
  // drawing-buffer-sized target of 8 bytes per pixel.
  const poolTextures = nonNegativeNumber(fgStats?.poolAllocatedTextures);
  const poolBytes = nonNegativeNumber(fgStats?.poolAllocatedBytesApprox);
  if (poolBytes !== undefined) {
    estimate("frameGraphPool", poolBytes);
  } else if (poolTextures !== undefined) {
    estimate("frameGraphPool", poolTextures * w * h * 8);
  } else {
    missing("frameGraphPool");
  }

  // Clouds: the weather texture and the reconstruction attachments carry live
  // byte counters; the noise volumes, density caches and march targets do not.
  const clouds = stats?.volumetricClouds;
  const cloudWeatherBytes = nonNegativeNumber(clouds?.weather?.liveBytes);
  if (cloudWeatherBytes !== undefined) {
    counted("cloudWeather", cloudWeatherBytes);
  } else {
    missing("cloudWeather");
  }
  const cloudAttachmentBytes = nonNegativeNumber(
    clouds?.reconstruction?.attachments?.liveBytes,
  );
  if (cloudAttachmentBytes !== undefined) {
    counted("cloudAttachments", cloudAttachmentBytes);
  } else {
    missing("cloudAttachments");
  }
  missing("cloudVolumesAndCaches");

  // Volumetric fog: three volumes of 8 bytes per froxel when allocated.
  const fog = stats?.volumetricFog;
  if (fog && !fog.error) {
    const fogDims = fog.dimensions;
    estimate(
      "volumetricFog",
      fogDims ? fogDims.width * fogDims.height * fogDims.depth * 8 * 3 : 0,
    );
  } else {
    missing("volumetricFog");
  }

  // The ocean renderers keep no byte counter.
  missing("ocean");

  const csm = stats?.csmShadows;
  const cascadeCount = nonNegativeNumber(csm?.cascadeCount);
  const resolution = nonNegativeNumber(csm?.resolution);
  if (cascadeCount !== undefined && resolution !== undefined) {
    estimate(
      "shadow",
      cascadeCount * resolution * resolution * SHADOW_BYTES_PER_TEXEL,
    );
  } else {
    missing("shadow");
  }

  // Terrain tile buffers are counted only when a counter sink was installed
  // on `globalThis.__webgpuGlobeLogicalCounters` before the globe renderer was
  // created. The sink is shared by every globe renderer on the page, so with
  // two WebGPU scenes this line is their page total.
  const terrainBytes = nonNegativeNumber(
    globalThis.__webgpuGlobeLogicalCounters?.tileBufferLiveBytes,
  );
  if (backend === "webgpu" && terrainBytes !== undefined) {
    counted("terrainTileBuffers", terrainBytes);
  } else {
    missing("terrainTileBuffers");
  }

  // The imagery realization table keeps its bytes, but nothing exposes it
  // to `Scene/`.
  missing("imagery");

  const tilesets = sumTilesetBytes(scene?.primitives, 0, {
    count: 0,
    bytes: 0,
  });
  counted("tilesets", tilesets.bytes);

  // The sky box derives its bytes from the face size, before the faces load.
  const skyBoxBytes = nonNegativeNumber(scene?.skyBox?.estimatedVramBytes);
  if (skyBoxBytes !== undefined) {
    estimate("skyBox", skyBoxBytes);
  } else {
    missing("skyBox");
  }

  let totalEstimatedBytes = 0;
  const report = {
    backend,
    drawingBuffer: `${w}x${h} (msaa=${msaa})`,
  };
  for (const name of Object.keys(lines)) {
    const bytes = lines[name];
    if (bytes === undefined) {
      report[`${name}MB`] = NOT_COUNTED;
    } else {
      report[`${name}MB`] = toMB(bytes);
      totalEstimatedBytes += bytes;
    }
  }
  report.frameGraphPoolTextures = poolTextures ?? NOT_COUNTED;
  report.frameGraphAliasedSaved =
    nonNegativeNumber(fgStats?.aliasedSavedTextures) ?? NOT_COUNTED;
  report.tilesetCount = tilesets.count;
  report.totalEstimatedMB = toMB(totalEstimatedBytes);
  report.totalEstimatedBytes = totalEstimatedBytes;
  report.notCounted = notCounted.map((name) => `${name}MB`);
  report.estimated = estimated.map((name) => `${name}MB`);
  return report;
}

/**
 * Logs the ledger as a table and returns it.
 *
 * @param {Scene} scene The active Cesium scene instance.
 * @returns {object} The ledger {@link collectVramLedger} builds.
 * @private
 */
export function vramBudgetReport(scene) {
  const report = collectVramLedger(scene);
  console.table(report);
  return report;
}

export default vramBudgetReport;
