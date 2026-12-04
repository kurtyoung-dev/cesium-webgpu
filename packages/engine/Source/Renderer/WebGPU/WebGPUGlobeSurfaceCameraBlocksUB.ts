/// <reference types="@webgpu/types" />
/**
 * Camera-uniform-buffer blocks of `WebGPUGlobeSurfaceCameraUB`, each packing
 * one run of the `CameraUniforms` struct from the per-tile packer's cursor:
 *
 *   - the rendered globe ellipsoid and its inverse radii
 *     (`resolveGlobeEllipsoid`);
 *   - the debug-only tile center3D log (`logDebugTileCenter3D`) and the f64
 *     center3D high/low split (`splitCenter3DFloat64`);
 *   - scaleAndBias (`packMeshScaleAndBias`), the tile rectangle, latitude,
 *     Mercator and scene-mode lanes (`packTileRectangleAndPlanarMode`);
 *   - the ground-atmosphere and Lambert lighting lanes
 *     (`packGroundAtmosphereAndLighting`) and the globe pick color
 *     (`packGlobePickColor`);
 *   - the underground tint, translucent-globe alpha and HDR control tails
 *     (`packUndergroundTranslucencyAndHdr`);
 *   - the log-depth encode stash on the shared uniform state
 *     (`stashGlobeLogDepthEncode`);
 *   - `writeUniformSlice` and `computeModifiedModelView`, which
 *     `WebGPUGlobeSurfaceCameraUB` re-exports.
 *
 * The packers take the cursor and return it advanced past what they wrote.
 *
 * @module WebGPUGlobeSurfaceCameraBlocksUB
 */

import WebMercatorProjection from "../../Core/WebMercatorProjection.js";
// Reuse the exact WebGL underground-visibility predicate (cameraUnderground /
// globe translucency / backFaceCulling off / clipping planes / clipping
// polygons / cartographic limit) rather than replicating the condition here,
// which would drift. Backend-neutral pure function.
import { isUndergroundVisible } from "../../Scene/GlobeSurfaceTileProviderRendering.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { WaterCameraControls } from "./WebGPUGlobeSurfaceWaterUB.js";

/**
 * The rendered globe's ellipsoid, read from the tile provider, and its
 * inverse radii (WGS84 when the provider carries none).
 *
 * @private
 */
export function resolveGlobeEllipsoid(tileProvider: CesiumGlobeTileProvider) {
  const ellipsoid =
    (
      tileProvider as CesiumGlobeTileProvider & {
        tilingScheme?: {
          ellipsoid?: {
            maximumRadius?: number;
            oneOverRadii?: { x: number; y: number; z: number };
          };
        };
        _ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
        ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    ).tilingScheme?.ellipsoid ??
    (
      tileProvider as CesiumGlobeTileProvider & {
        _ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    )._ellipsoid ??
    (
      tileProvider as CesiumGlobeTileProvider & {
        ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    ).ellipsoid;
  const ellipsoidInverseRadii = ellipsoid?.oneOverRadii ?? {
    x: 1.0 / 6378137.0,
    y: 1.0 / 6378137.0,
    z: 1.0 / 6356752.314245179,
  };
  return { ellipsoid, ellipsoidInverseRadii };
}

/**
 * Throttled debug log of a tile's center3D and the classes that produced its
 * mesh.
 *
 * @private
 */
export function logDebugTileCenter3D(
  host: { _diagShouldLog(): boolean },
  surfaceTile: CesiumGlobeSurfaceTile,
  mesh: CesiumTerrainMesh,
  center: { x: number; y: number; z: number },
  tile?: { level: number; x: number; y: number; rectangle: CesiumRectangle },
): void {
  //>>includeStart('debug', pragmas.debug);
  if (host._diagShouldLog()) {
    const mag = Math.sqrt(
      (center.x || 0) * (center.x || 0) +
        (center.y || 0) * (center.y || 0) +
        (center.z || 0) * (center.z || 0),
    );
    // isFill check: "fill" meshes are stored separately on
    // `surfaceTile.fill.mesh`, not on `surfaceTile.mesh`. Check both.
    const fillMesh = surfaceTile.fill?.mesh;
    const isFillByRef = mesh === fillMesh;
    const isCachedMesh = mesh === surfaceTile.mesh;
    // The constructor name reveals which TerrainData class produced this mesh
    // (QuantizedMeshTerrainData / HeightmapTerrainData /
    // Cesium3DTilesTerrainData / TerrainFillMesh), which is the fingerprint
    // for tracing a wrong centre back to the constructor that supplied it.
    const meshCtor = mesh?.constructor?.name ?? "?";
    const encCtor = mesh?.encoding?.constructor?.name ?? "?";
    const tdCtor =
      (surfaceTile.data as { constructor?: { name?: string } } | undefined)
        ?.constructor?.name ?? "?";
    console.log(
      `[WebGPU:GlobeTile] center3D tile=${tile?.level}_${tile?.x}_${tile?.y} ` +
        `meshCtor=${meshCtor} encCtor=${encCtor} terrainDataCtor=${tdCtor} ` +
        `isFillByRef=${isFillByRef} isCachedMesh=${isCachedMesh} ` +
        `magKm=${(mag / 1000).toFixed(3)} ` +
        `center.xyz=(${(center.x || 0).toFixed(1)},${(center.y || 0).toFixed(1)},${(center.z || 0).toFixed(1)}) ` +
        `quantized=${!!mesh.encoding?.quantization}`,
    );
  }
  //>>includeEnd('debug');
}

/**
 * Splits a tile's center3D into its f32 high/low pair.
 *
 * @private
 */
export function splitCenter3DFloat64(center: {
  x: number;
  y: number;
  z: number;
}) {
  // Split center3D into a high/low f32 pair so the SCENE3D RTE assembly in
  // GlobeTerrain.wgsl can compute `(centerH - camH) + (centerL + pos - camL)`
  // without losing sub-meter precision. The encoding matches
  // `EncodedCartesian3.fromCartesian`: for each component, high =
  // reinterpret(f32(value & ~((1<<24)-1))), low = value - high. With the
  // camera close to the tile both (centerH - camH) and (centerL - camL) are
  // small, so the RTE sum keeps sub-meter precision.
  //
  // The split runs on the full f64 value, matching `EncodedCartesian3.encode`
  // including its sign branch and the encodedCamera side this is subtracted
  // from in GlobeTerrain.wgsl. Rounding the centre to f32 before splitting
  // destroys the sub-meter residual `low` has to carry and leaves a per-tile
  // world-space offset of ~0.012 m near Earth radius — sub-pixel up close, but
  // at orbit distance it throws limb-tile vertices to garbage and tears the
  // globe mesh into radial wedge gaps. Splitting the f64 value keeps `low`
  // near sub-centimetre before it is stored as f32.
  const splitShift = 65536.0; // 2^16
  const cxHigh =
    center.x >= 0.0
      ? Math.floor(center.x / splitShift) * splitShift
      : -Math.floor(-center.x / splitShift) * splitShift;
  const cyHigh =
    center.y >= 0.0
      ? Math.floor(center.y / splitShift) * splitShift
      : -Math.floor(-center.y / splitShift) * splitShift;
  const czHigh =
    center.z >= 0.0
      ? Math.floor(center.z / splitShift) * splitShift
      : -Math.floor(-center.z / splitShift) * splitShift;
  const cxLow = center.x - cxHigh;
  const cyLow = center.y - cyHigh;
  const czLow = center.z - czHigh;
  return { cxHigh, cyHigh, czHigh, cxLow, cyLow, czLow };
}

/**
 * Packs scaleAndBias (mat4x4) at `offset` and returns the advanced cursor.
 *
 * @private
 */
export function packMeshScaleAndBias(
  data: Float32Array,
  offset: number,
  encoding: CesiumTerrainMesh["encoding"],
): number {
  if (encoding && encoding.matrix) {
    const sbm = m4Values(encoding.matrix);
    for (let i = 0; i < 16; i++) {
      data[offset++] = sbm[i];
    }
  } else {
    // Identity fallback (uncompressed terrain doesn't use this)
    for (let i = 0; i < 16; i++) {
      data[offset++] = i % 5 === 0 ? 1.0 : 0.0;
    }
  }
  return offset;
}

/**
 * Packs tileRectangle, southAndNorthLatitude, southMercatorYAndOneOverHeight,
 * sceneMode, morphTime and useWebMercator at `offset` and returns the
 * advanced cursor.
 *
 * @private
 */
export function packTileRectangleAndPlanarMode(
  data: Float32Array,
  offset: number,
  tile:
    | { level: number; x: number; y: number; rectangle: CesiumRectangle }
    | undefined,
  isPlanarMode: boolean,
  mapProjection: object | undefined,
  projectedTileRect: { x: number; y: number; z: number; w: number },
  frameState: CesiumFrameState | undefined,
): number {
  // tileRectangle (vec4): planar modes pack the projected rectangle in meters,
  // relative to rtc2D for SCENE2D / COLUMBUS_VIEW and absolute for MORPHING.
  // SCENE3D packs raw radians, since `computePlanarPosition` is not invoked in
  // the 3D vertex branch. See the projected-rectangle setup near the top of
  // `createCameraUniformBuffer`, which hands `projectedTileRect` in.
  const rectangle = tile?.rectangle;
  if (isPlanarMode && mapProjection && rectangle) {
    data[offset++] = projectedTileRect.x;
    data[offset++] = projectedTileRect.y;
    data[offset++] = projectedTileRect.z;
    data[offset++] = projectedTileRect.w;
  } else if (rectangle) {
    data[offset++] = rectangle.west;
    data[offset++] = rectangle.south;
    data[offset++] = rectangle.east;
    data[offset++] = rectangle.north;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // southAndNorthLatitude (vec2)
  if (rectangle) {
    data[offset++] = rectangle.south;
    data[offset++] = rectangle.north;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // southMercatorYAndOneOverHeight (vec2)
  // Computed from tile rectangle: southMercY = log((1+sin(south))/(1-sin(south))) * 0.5
  // mercatorHeight = northMercY - southMercY
  if (rectangle) {
    const south = Math.max(rectangle.south, -1.4844222297453324);
    const north = Math.min(rectangle.north, 1.4844222297453324);
    const sinS = Math.sin(south);
    const sinN = Math.sin(north);
    const southMercY = 0.5 * Math.log((1 + sinS) / (1 - sinS));
    const northMercY = 0.5 * Math.log((1 + sinN) / (1 - sinN));
    const height = northMercY - southMercY;
    data[offset++] = southMercY;
    data[offset++] = height > 1e-9 ? 1.0 / height : 0.0;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // sceneMode (f32): 0=MORPH, 1=COLUMBUS, 2=2D, 3=3D
  data[offset++] = frameState?.mode ?? 3;
  // morphTime (f32): 0..1, used for morphing transitions
  data[offset++] = frameState?.morphTime ?? 1.0;
  // useWebMercator (f32): 1 if Web Mercator projection, 0 if Geographic.
  // Tested with `instanceof` rather than
  // `constructor.name === "WebMercatorProjection"`: esbuild's
  // minifyIdentifiers renames the class in release builds, so the string
  // compare silently returns false and the globe reverts to
  // geographic-linear latitude spacing — vertical tile warping at mid and
  // high latitudes — in minified 2D, Columbus View and morph. Mirrors WebGL
  // GlobeSurfaceTileProviderRendering.js:1201 (`projection instanceof WebMercatorProjection`).
  const projection = frameState?.mapProjection;
  const isWebMercator = projection instanceof WebMercatorProjection;
  data[offset++] = isWebMercator ? 1.0 : 0.0;
  return offset;
}

/**
 * Packs the ground-atmosphere ray-march parameters, czm_lightColor and the
 * Lambert lighting lanes at `offset` and returns the advanced cursor.
 *
 * @private
 */
export function packGroundAtmosphereAndLighting(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  frameState: CesiumFrameState | undefined,
  sceneMode: number,
): number {
  // Ground-atmosphere parameters for the per-vertex ray-march. All values
  // default to the constants in `Source/Scene/Atmosphere.js` so the
  // first-frame render matches WebGL out of the box. Scene-level setters
  // (`scene.atmosphere.rayleighCoefficient = ...`) flow through to
  // `uniformState.atmosphere*` on update and are read here when present.
  //
  // atmosphereLightDirectionAndIntensity (vec4): xyz = light direction WC
  //   (sun by default — matches `DYNAMIC_ATMOSPHERE_LIGHTING_FROM_SUN`),
  //   w = light intensity (default 10.0).
  // Ground-atmosphere parameters live on the Globe, reached through
  // `tileProvider.*`, rather than on `scene.atmosphere.*`. The
  // Atmosphere.html demo sets
  // `globe.atmosphereLightIntensity = 20.0` which the Globe.update path
  // copies onto the tileProvider. WebGL reads these via
  // `tileProvider.atmosphereLightIntensity` etc. SkyAtmosphere uses a
  // separate `scene.atmosphere.*` config — kept distinct so demos like
  // Atmosphere.html can independently tune ground vs sky.
  const tp = tileProvider as unknown as {
    atmosphereLightIntensity?: number;
    atmosphereRayleighCoefficient?: { x: number; y: number; z: number };
    atmosphereMieCoefficient?: { x: number; y: number; z: number };
    atmosphereRayleighScaleHeight?: number;
    atmosphereMieScaleHeight?: number;
    atmosphereMieAnisotropy?: number;
    dynamicAtmosphereLighting?: boolean;
    dynamicAtmosphereLightingFromSun?: boolean;
    showGroundAtmosphere?: boolean;
    enableLighting?: boolean;
    hasWaterMask?: boolean;
    // Lambert coefficient uniforms. Defaults come from Globe.js (0.9 / 0.3)
    // and propagate to the tile provider via Globe.beginFrame.
    lambertDiffuseMultiplier?: number;
    vertexShadowDarkness?: number;
    // `u_zoomedOutOceanSpecularIntensity` mirror, driven per frame by
    // Globe.beginFrame: 0.4 with ground atmosphere, 0.5 without, 0.0 outside
    // SCENE3D.
    zoomedOutOceanSpecularIntensity?: number;
    // Surface terrain provider exposes `hasVertexNormals` — when true, the
    // WebGL pipeline cache enables ENABLE_VERTEX_LIGHTING; the WGSL Lambert
    // path mirrors that gate at runtime.
    terrainProvider?: { hasVertexNormals?: boolean };
  };
  const us = uniformState as unknown as {
    sunDirectionWC?: { x: number; y: number; z: number };
    lightDirectionWC?: { x: number; y: number; z: number };
    // `czm_lightColor` mirror. UniformState computes it as `lightColorHdr`
    // clipped so the brightest channel is at most 1.
    lightColor?: { x: number; y: number; z: number };
  };
  const fs = frameState as
    | (CesiumFrameState & {
        fog?: { enabled?: boolean };
      })
    | undefined;
  // Light direction WC mirrors WebGL's choice between `czm_sunDirectionWC`
  // (under `DYNAMIC_ATMOSPHERE_LIGHTING_FROM_SUN`) and
  // `czm_lightDirectionWC` otherwise. When dynamic lighting is off entirely,
  // WebGL substitutes `normalize(positionWC)` in the VS; a global direction is
  // always passed here and the VS handles the per-vertex fallback, which costs
  // nothing extra because the ray-march already uses positionWC as its inner
  // radius source.
  const lightWC = tp.dynamicAtmosphereLightingFromSun
    ? (us.sunDirectionWC ?? us.lightDirectionWC)
    : (us.lightDirectionWC ?? us.sunDirectionWC);
  data[offset++] = lightWC?.x ?? 0.0;
  data[offset++] = lightWC?.y ?? 0.0;
  data[offset++] = lightWC?.z ?? 1.0;
  data[offset++] = tp.atmosphereLightIntensity ?? 10.0;

  // Rayleigh coefficient + scale height. Defaults match Globe.js init
  // (rayleighCoefficient = (5.5e-6, 13e-6, 28.4e-6), scaleHeight =
  // 10000). Sourced from tileProvider, not scene.atmosphere.
  const rC = tp.atmosphereRayleighCoefficient;
  data[offset++] = rC?.x ?? 5.5e-6;
  data[offset++] = rC?.y ?? 13.0e-6;
  data[offset++] = rC?.z ?? 28.4e-6;
  data[offset++] = tp.atmosphereRayleighScaleHeight ?? 10000.0;

  // Mie coefficient + scale height. Defaults: mieCoefficient = (21e-6,
  // 21e-6, 21e-6) — grey, wavelength-independent. mieScaleHeight = 3200.
  const mC = tp.atmosphereMieCoefficient;
  data[offset++] = mC?.x ?? 21.0e-6;
  data[offset++] = mC?.y ?? 21.0e-6;
  data[offset++] = mC?.z ?? 21.0e-6;
  data[offset++] = tp.atmosphereMieScaleHeight ?? 3200.0;

  // Atmosphere params: anisotropy, inner radius, outer radius, enable.
  data[offset++] = tp.atmosphereMieAnisotropy ?? 0.9;
  // Inner radius = max ellipsoid radius (WGS84 = 6378137). Match the
  // value already passed via `ellipsoidRadius` so the VS ray-march and
  // FS lookups agree on the planet size.
  const innerRadius =
    (
      tileProvider as unknown as {
        ellipsoid?: { maximumRadius?: number };
        _ellipsoid?: { maximumRadius?: number };
      }
    )?.ellipsoid?.maximumRadius ??
    (
      tileProvider as unknown as {
        _ellipsoid?: { maximumRadius?: number };
      }
    )?._ellipsoid?.maximumRadius ??
    6378137.0;
  data[offset++] = innerRadius;
  // Outer radius: inner + atmosphere thickness. Atmosphere.js uses
  // ATMOSPHERE_THICKNESS = 111e3 m — kept in sync with AtmosphereCommon.glsl.
  data[offset++] = innerRadius + 111000.0;
  // Enable flag: fog enabled OR ground atmosphere enabled. Either
  // triggers the per-vertex ray-march. When both are off, the VS skips
  // the ray-march entirely (zero per-vertex cost). `showGroundAtmosphere`
  // is mirrored from Globe.js onto tileProvider; fog.enabled comes from
  // the per-frame Fog.update.
  // When the unified aerial-perspective post-process owns the atmosphere, the
  // in-globe ground-atmosphere and fog drape are gated off so the two do not
  // double-apply. The flag is the canonical per-frame one Scene publishes onto
  // frameState, the same pattern as `taaEnabled`. WebGL never sets it, so this
  // is a no-op there.
  const aerialPerspectiveActive =
    (frameState as { aerialPerspective?: boolean })?.aerialPerspective === true;
  const fogEnabled = !aerialPerspectiveActive && fs?.fog?.enabled !== false;
  // Ground atmosphere is SCENE3D only, as in WebGL
  // (`GlobeSurfaceTileProviderRendering.js`); fog already turns itself off
  // outside SCENE3D (`Fog.js`), so in 2D, Columbus view and mid-morph the
  // flag reads 0 and the fragment drape is skipped.
  const groundAtmoEnabled =
    sceneMode === 3 /* SCENE3D */ &&
    !aerialPerspectiveActive &&
    tp.showGroundAtmosphere !== false;
  // `atmosphereParams.w` encodes both the enable flag and the lighting mode:
  //
  //   0.0 → atmosphere off (skip per-vertex ray-march entirely)
  //   1.0 → atmosphere on, "static" lighting (the WebGL `dynamicLighting`
  //         bool evaluates to false). VS substitutes per-vertex
  //         `normalize(positionWC)` for the light direction, mirroring
  //         WebGL's `czm_branchFreeTernary(dynamicLighting, …,
  //         normalize(positionWC))` fallback at GlobeFS.glsl line 494.
  //         Every vertex sees a "straight up" light ray, so the
  //         integrated optical depth is uniform across the planet (the
  //         simplified flat-light model WebGL ships when lighting is off
  //         or atmosphere lighting is NONE).
  //   2.0 → atmosphere on, dynamic lighting active: real sun direction plus
  //         the FS darken/sunlitAtmosphereIntensity day-night mix.
  //
  // WebGL computes `dynamicLighting = DYNAMIC_ATMOSPHERE_LIGHTING &&
  // (ENABLE_VERTEX_LIGHTING || ENABLE_DAYNIGHT_SHADING)`. The first define
  // follows `tileProvider.dynamicAtmosphereLighting`; the latter two are gated
  // by `enableLighting` in GlobeSurfaceShaderSet. The default scene has
  // `enableLighting = false`, so WebGL's `dynamicLighting` evaluates to false
  // even though `dynamicAtmosphereLighting` defaults to true. The WGSL has to
  // reproduce that AND-gate, or the per-vertex march accumulates roughly 7-10x
  // more radiance than the WebGL flat-light reference.
  //
  // The WGSL `w > 0.5` enable check passes for both 1.0 and 2.0; a separate
  // `w > 1.5` check gates the dynamic-lighting branch.
  const atmoEnabled = fogEnabled || groundAtmoEnabled;
  const dynamicLightingActive =
    !!tp.dynamicAtmosphereLighting && !!tp.enableLighting;
  data[offset++] = atmoEnabled ? (dynamicLightingActive ? 2.0 : 1.0) : 0.0;

  // czm_lightColor (vec4, offset 132-135). Mirrors WebGL's `czm_lightColor`
  // automatic uniform. UniformState computes `_lightColor` as `lightColorHdr`
  // clipped so the brightest channel is at most 1 (see
  // UniformState.js:855-878). When the scene provides a custom light
  // (`scene.light.color = Color.ORANGE`), the WGSL globe Lambert path
  // multiplies the diffuse term by this color, matching WebGL's
  // ENABLE_VERTEX_LIGHTING / ENABLE_DAYNIGHT_SHADING paths. The default
  // uniform value is (1,1,1), so uncustomized scenes are visually unchanged.
  const lc = us.lightColor;
  if (lc) {
    data[offset++] = lc.x;
    data[offset++] = lc.y;
    data[offset++] = lc.z;
  } else {
    // UniformState has not been updated yet on an extremely early frame.
    // White multiplies by 1 and leaves the diffuse term untouched.
    data[offset++] = 1.0;
    data[offset++] = 1.0;
    data[offset++] = 1.0;
  }
  data[offset++] = 0.0; // .w reserved

  // lighting (vec4, offset 136-139): the tile-provider-driven Lambert
  // coefficients, mirroring WebGL's `u_lambertDiffuseMultiplier` +
  // `u_vertexShadowDarkness` fragment uniforms. The WGSL Lambert path gates on
  // `.z` (hasVertexNormals) to match WebGL's ENABLE_VERTEX_LIGHTING gating,
  // which is a compile-time #ifdef in WebGL and a runtime branch in WGSL.
  //
  // A tile provider that has not been populated yet, on an extremely early
  // frame, still gets the Globe.js defaults written so the WGSL branch is
  // well-defined.
  const lambertMult = tp.lambertDiffuseMultiplier;
  const shadowDark = tp.vertexShadowDarkness;
  data[offset++] = typeof lambertMult === "number" ? lambertMult : 0.9;
  data[offset++] = typeof shadowDark === "number" ? shadowDark : 0.3;
  const hasNormals = !!tp.terrainProvider?.hasVertexNormals;
  data[offset++] = hasNormals ? 1.0 : 0.0;
  // .w mirrors `u_zoomedOutOceanSpecularIntensity`. Globe.beginFrame drives it
  // per frame: 0.4 with the default showGroundAtmosphere, 0.5 without, 0.0
  // outside SCENE3D. Consumed by computeEnhancedOcean's specular
  // surfaceReflectance in GlobeTerrain.wgsl.
  const zoomedOutSpec = tp.zoomedOutOceanSpecularIntensity;
  data[offset++] = typeof zoomedOutSpec === "number" ? zoomedOutSpec : 0.5;
  return offset;
}

/**
 * Packs the globe pick color tail at `offset` and returns the advanced
 * cursor.
 *
 * @private
 */
export function packGlobePickColor(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
): number {
  // Globe pick color tail (vec4, offsets 144-147), read only by
  // GlobeTerrain.wgsl::fragmentPickMain, the pick-pass entry point.
  // `Globe.beginFrame` stashes the globe's registered pick-ID color on
  // `tileProvider._webgpuGlobePickColor` when `globe.pickable` is true and
  // clears it otherwise. With (0,0,0,0) the pick FBO still receives globe
  // depth, so `scene.pickPosition` works over terrain the way WebGL's
  // `updateForPick` re-push provides, but the zero pick color leaves
  // `scene.pick` undefined over the globe, matching WebGL. A non-zero color
  // makes `scene.pick` return the Globe.
  const pickColor = (
    tileProvider as unknown as {
      _webgpuGlobePickColor?: {
        red: number;
        green: number;
        blue: number;
        alpha: number;
      } | null;
    }
  )?._webgpuGlobePickColor;
  if (pickColor) {
    data[offset++] = pickColor.red;
    data[offset++] = pickColor.green;
    data[offset++] = pickColor.blue;
    data[offset++] = pickColor.alpha;
  } else {
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  }
  return offset;
}

/**
 * Packs the underground tint, translucent-globe alpha and HDR control tails
 * at `offset` and returns the advanced cursor.
 *
 * @private
 */
export function packUndergroundTranslucencyAndHdr(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  frameState: CesiumFrameState | undefined,
  sceneMode: number,
  waterControls: WaterCameraControls,
): number {
  // Underground tint tail (offsets 168-179): undergroundColor (vec4) +
  // undergroundColorAlphaByDistance (vec4) + undergroundControl (vec4).
  // Mirrors the WebGL uniforms `u_undergroundColor` /
  // `u_undergroundColorAlphaByDistance` plus the `showUndergroundColor`
  // compile-time gate from GlobeSurfaceTileProviderRendering.js:1212-1217; the
  // gate becomes `undergroundControl.x` because WGSL branches at runtime.
  // `Globe.render` mirrors `globe.undergroundColor` /
  // `globe.undergroundColorAlphaByDistance` onto the tile provider each frame
  // (Globe.js:1420-1422). `undergroundControl.y` carries
  // `max(czm_eyeHeight, 0)`, which the FS subtracts from `v_distance` before
  // the NearFarScalar ramp exactly as GlobeFS.glsl line 738 does. All-zero,
  // gate closed, when the condition fails, keeping the default render
  // byte-identical.
  const ugTp = tileProvider as unknown as {
    undergroundColor?: {
      red: number;
      green: number;
      blue: number;
      alpha: number;
    };
    undergroundColorAlphaByDistance?: {
      near: number;
      nearValue: number;
      far: number;
      farValue: number;
    };
  };
  const ugColor = ugTp.undergroundColor;
  const ugAlphaByDistance = ugTp.undergroundColorAlphaByDistance;
  const showUndergroundColor =
    frameState !== undefined &&
    sceneMode === 3 /* SCENE3D */ &&
    ugColor !== undefined &&
    ugColor.alpha > 0.0 &&
    ugAlphaByDistance !== undefined &&
    (ugAlphaByDistance.nearValue > 0.0 || ugAlphaByDistance.farValue > 0.0) &&
    isUndergroundVisible(tileProvider, frameState) === true;
  if (showUndergroundColor && ugColor && ugAlphaByDistance) {
    data[offset++] = ugColor.red;
    data[offset++] = ugColor.green;
    data[offset++] = ugColor.blue;
    data[offset++] = ugColor.alpha;
    data[offset++] = ugAlphaByDistance.near;
    data[offset++] = ugAlphaByDistance.nearValue;
    data[offset++] = ugAlphaByDistance.far;
    data[offset++] = ugAlphaByDistance.farValue;
    data[offset++] = 1.0; // x = show flag
    data[offset++] = Math.max(uniformState.eyeHeight ?? 0.0, 0.0);
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  } else {
    for (let i = 0; i < 12; i++) {
      data[offset++] = 0.0;
    }
  }

  // Translucent-globe alpha tail (180-191):
  // translucencyFrontAlphaByDistance (vec4) + translucencyBackAlphaByDistance
  // (vec4) + translucencyControl (vec4). Mirrors the WebGL uniforms
  // `u_frontFaceAlphaByDistance` / `u_backFaceAlphaByDistance`
  // (GlobeSurfaceTileProviderRendering.js:1487-1509): each NearFarScalar is
  // resolved by GlobeTranslucencyState.update (frontFaceAlpha ×
  // frontFaceAlphaByDistance etc.), and the camera-underground front/back
  // swap is applied CPU-side. `translucencyControl.x` mirrors the WebGL
  // TRANSLUCENT compile-time define — emitted exactly when
  // `globeTranslucencyState.translucent` (front faces translucent). All-zero
  // (gate closed) when translucency is off → byte-identical default render.
  const translucencyState = (
    frameState as
      | {
          globeTranslucencyState?: {
            translucent?: boolean;
            frontFaceAlphaByDistance?: {
              near: number;
              nearValue: number;
              far: number;
              farValue: number;
            };
            backFaceAlphaByDistance?: {
              near: number;
              nearValue: number;
              far: number;
              farValue: number;
            };
          };
        }
      | undefined
  )?.globeTranslucencyState;
  const translucencyFront = translucencyState?.frontFaceAlphaByDistance;
  const translucencyBack = translucencyState?.backFaceAlphaByDistance;
  if (
    translucencyState?.translucent === true &&
    translucencyFront &&
    translucencyBack
  ) {
    const translucencyCameraUnderground =
      (frameState as { cameraUnderground?: boolean } | undefined)
        ?.cameraUnderground === true;
    const frontFinal = translucencyCameraUnderground
      ? translucencyBack
      : translucencyFront;
    const backFinal = translucencyCameraUnderground
      ? translucencyFront
      : translucencyBack;
    data[offset++] = frontFinal.near;
    data[offset++] = frontFinal.nearValue;
    data[offset++] = frontFinal.far;
    data[offset++] = frontFinal.farValue;
    data[offset++] = backFinal.near;
    data[offset++] = backFinal.nearValue;
    data[offset++] = backFinal.far;
    data[offset++] = backFinal.farValue;
    data[offset++] = 1.0; // x = TRANSLUCENT gate
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  } else {
    for (let i = 0; i < 12; i++) {
      data[offset++] = 0.0;
    }
  }

  // czm_gammaCorrect HDR gate tail (192-195): hdrControl (vec4). Mirrors
  // WebGL's `#ifdef HDR` czm_gammaCorrect (gammaCorrect.glsl: sRGB to linear
  // decode). WebGL pushes the `HDR` define via
  // DerivedCommand.createHdrCommand whenever `scene._hdr`
  // (`scene.highDynamicRange`) is true, independently of whether the canvas is
  // an actual HDR/rgba16float output. The gate here is therefore
  // `frameState.useHDR` alone, which Scene mirrors from
  // `scene.highDynamicRange`, matching WebGL's single HDR define, this globe's
  // own atmosphere/fog inline-tonemap skip gate
  // (`groundAtmosphereControl.w` in WebGPUGlobeSurfaceTileUB.ts, also
  // `frameState.useHDR`), and the WebGPU post-process Tonemap stage
  // (`setStageEnabled("Tonemap", useHdr && !hdrOutputMode)`), which tonemaps
  // and gamma-encodes on `scene.highDynamicRange` regardless of canvas output.
  //
  // Adding `context.hdrCanvasOutput` to the gate would leave imagery undecoded
  // under a plain `scene.highDynamicRange = true` on an SDR canvas while the
  // post-process Tonemap still gamma-encodes it — a double gamma encode that
  // renders the globe double-bright against WebGL.
  //
  // y carries czm_gamma (uniformState.gamma, default 2.2). All-zero on the
  // default SDR path, where useHDR is false, so czm_gammaCorrect stays an
  // identity and the render is byte-identical.
  //
  // z carries the water detail bias (quality preset plus relief boost), read by
  // the enhanced ocean only; w is reserved and packed as 0.0 (`rovSpotlightGain`
  // and `emergenceWetness` occupy their own tail scalars at floats 262-263).
  const hdrEnabled =
    (frameState as { useHDR?: boolean } | undefined)?.useHDR === true;
  data[offset++] = hdrEnabled ? 1.0 : 0.0;
  data[offset++] = (uniformState as { gamma?: number }).gamma ?? 2.2;
  data[offset++] = waterControls.detailBias;
  data[offset++] = 0.0;
  return offset;
}

/**
 * Stashes the globe's log-depth encode near/far and factor on the shared
 * uniform state.
 *
 * @private
 */
export function stashGlobeLogDepthEncode(
  uniformState: CesiumUniformState,
  ldNear: number,
  ldFar: number,
  ldFactor: number,
): void {
  // Stash the exact near/far this globe command log-encodes the whole depth
  // texture against onto the shared uniformState, the one object that crosses
  // the GraphicsContext boundary to the depth-sample classifier's
  // `frameState.context.uniformState`. This runs at scene-update, on the full
  // frustum, before the per-slice loop slices currentFrustum and before the
  // classifier's command build, so depth-sample classifiers read the correct
  // encode frustum when reversing the log depth. Only a valid frustum is
  // stashed, so an early-frame zero cannot poison the decode.
  if (ldFar > ldNear) {
    const usStash = uniformState as unknown as {
      _logDepthEncodeNearFar: Float32Array | null;
      _logDepthEncodeFactor: number;
    };
    if (!usStash._logDepthEncodeNearFar) {
      usStash._logDepthEncodeNearFar = new Float32Array(2);
    }
    usStash._logDepthEncodeNearFar[0] = ldNear;
    usStash._logDepthEncodeNearFar[1] = ldFar;
    // Publish the already-derived factor with its frame-stable pair. General
    // primitive camera packs reuse it instead of recalculating Math.log2 once
    // per command on the render hot path.
    usStash._logDepthEncodeFactor = ldFactor;
  }
}

/**
 * Upload a CPU-staged Float32Array slice through the per-frame ring
 * allocator. Falls back to a fresh `createBuffer` when the allocator
 * isn't yet attached to the context (very first frame).
 *
 * Returns a `{ buffer, offset, size }` triple sized to the requested
 * `bufferSize`, not to the allocator's 256-aligned slot size, so the caller's
 * bind-group entry binds exactly the WGSL struct width.
 *
 * Pure free function — no host needed.
 */
export function writeUniformSlice(
  device: GPUDevice,
  frameState: CesiumFrameState | undefined,
  data: Float32Array,
  bufferSize: number,
  label: string,
): { buffer: GPUBuffer; offset: number; size: number } {
  const ctx = frameState?.context as
    | (CesiumGraphicsContext & {
        uniformAllocator?: {
          allocate(size: number): { buffer: GPUBuffer; offset: number };
          allocateAndWrite?(
            data: ArrayBuffer | ArrayBufferView,
            allocationSize?: number,
          ): { buffer: GPUBuffer; offset: number };
        };
      })
    | undefined;
  const allocator = ctx?.uniformAllocator;
  const writeBytes = Math.min(data.byteLength, bufferSize);

  if (allocator) {
    const uploadData =
      writeBytes === data.byteLength
        ? data
        : new Uint8Array(data.buffer, data.byteOffset, writeBytes);
    const alloc = allocator.allocateAndWrite
      ? allocator.allocateAndWrite(uploadData, bufferSize)
      : allocator.allocate(bufferSize);
    // Compatibility for lightweight allocator mocks and integrations that
    // expose only allocate(). Production WebGPUContext uses the staged path.
    if (!allocator.allocateAndWrite) {
      device.queue.writeBuffer(
        alloc.buffer,
        alloc.offset,
        data.buffer,
        data.byteOffset,
        writeBytes,
      );
    }
    // Bind exactly the requested struct size, not the allocator's
    // 256-aligned slice size. The shader struct is `bufferSize` bytes;
    // padding bytes [bufferSize, alloc.size) belong to the allocator's
    // alignment slack and may overlap into the next allocation's data
    // on the next frame. Reporting the exact struct size keeps the
    // binding view tight against the WGSL struct definition.
    return { buffer: alloc.buffer, offset: alloc.offset, size: bufferSize };
  }

  // Fallback path — only reached when the ring allocator hasn't been
  // initialized yet (e.g., very first frame on a fresh context).
  const buffer = device.createBuffer({
    label,
    size: bufferSize,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, writeBytes);
  return { buffer, offset: 0, size: bufferSize };
}

/**
 * Build the per-tile `modifiedModelView` matrix that the globe-terrain
 * vertex shader uses as
 *   `v_positionEC = modifiedModelView × position_tile_local`
 * — equivalent to `view × (position_tile_local + mesh.center)`, the
 * eye-space position for the world point the tile-local vertex represents.
 * Used by the 2D, Columbus View and Morphing scene modes; it
 * identity-translates the view matrix by the tile center.
 *
 * Mirrors WebGL `GlobeSurfaceTileProviderRendering.js#L1120,L406-L414`,
 * which reads `rtc = mesh.center` and feeds it to `u_modifiedModelView`.
 *
 * The second argument has to be something carrying a `center`. A
 * `GlobeSurfaceTile` does not: the `if (!center) return new
 * Float64Array(view);` fallback then returns a plain view matrix, leaving
 * every fragment with a `v_positionEC` magnitude above 100 km at
 * ground-altitude camera positions, which saturates the fog term to a flat
 * uniform color across the entire below-horizon area.
 *
 * Pure free function — no host needed.
 */
export function computeModifiedModelView(
  uniformState: CesiumUniformState,
  mesh: CesiumTerrainMesh | { center?: { x: number; y: number; z: number } },
): Float64Array {
  const view = uniformState.view;
  const center = mesh?.center;
  if (!center) {
    return new Float64Array(view);
  }

  const result = new Float64Array(16);
  for (let i = 0; i < 16; i++) {
    result[i] = view[i];
  }

  result[12] += view[0] * center.x + view[4] * center.y + view[8] * center.z;
  result[13] += view[1] * center.x + view[5] * center.y + view[9] * center.z;
  result[14] += view[2] * center.x + view[6] * center.y + view[10] * center.z;

  return result;
}
