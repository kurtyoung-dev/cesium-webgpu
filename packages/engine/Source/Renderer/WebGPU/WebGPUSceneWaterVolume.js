import {
  Cartesian3,
  Cartographic,
  defined,
  Ellipsoid,
  Matrix4,
} from "@cesium/core";
import Transforms from "../../Core/Transforms.js";
import {
  createOceanVesselWakeBuffer,
  FLOATS_PER_OCEAN_VESSEL_EMITTER,
  packOceanVesselWakes,
} from "../../Scene/OceanVesselWakePacker.js";
import SceneMode from "../../Scene/SceneMode.js";
import TideModel from "../../Core/TideModel.js";
import { evaluateUnifiedSeaLevelMeters } from "../../Scene/OceanTideAtlasHelper.js";

export const SCENE_WATER_OPTICS_OFFSET = 120;
export const SCENE_WATER_SURFACE_OFFSET = 124;
export const GLOBE_WATER_STYLE2_OFFSET = 128;
export const GLOBE_VESSEL_WAKE_HEADER_OFFSET = 132;
export const GLOBE_VESSEL_WAKE_EMITTERS_OFFSET = 136;
export const MAX_GLOBE_VESSEL_WAKE_EMITTERS = 8;

const scratchCarto = new Cartographic();
const scratchAnchorWC = new Cartesian3();
const scratchSurfacePosWC = new Cartesian3();
const scratchEnu = new Matrix4();
const scratchEastWC = new Cartesian3(1, 0, 0);
const scratchNorthWC = new Cartesian3(0, 1, 0);
const scratchUpWC = new Cartesian3(0, 0, 1);
const scratchCameraGeo = {
  lonRad: 0.0,
  latRad: 0.0,
  camHeightM: 0.0,
  hasGeo: false,
};
const scratchWakeBuf = createOceanVesselWakeBuffer();
const JERLOV = {
  TYPE_I: 0,
  TYPE_IA: 1,
  TYPE_IB: 2,
  TYPE_II: 3,
  TYPE_III: 4,
  COASTAL_1C: 4.5,
};

function resolveJerlov(raw, turb) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(5, raw));
  }
  if (typeof raw === "string") {
    if (raw in JERLOV) {
      return JERLOV[raw];
    }
    if (raw.startsWith("COASTAL_")) {
      return 5;
    }
  }
  return Number.isFinite(turb) ? Math.max(0, Math.min(5, turb * 0.45)) : 1.5;
}

/** Euler's local mean normal curvature `0.5 * (1 / M + 1 / N)` (`0.0` in 2D/Columbus). */
export function computeLocalMeanInverseCurvature(
  ellip,
  lat = 0,
  mode = SceneMode.SCENE3D,
) {
  if (mode === SceneMode.SCENE2D || mode === SceneMode.COLUMBUS_VIEW) {
    return 0;
  }
  const a = ellip?.maximumRadius ?? 6378137.0;
  const b = ellip?.minimumRadius ?? ellip?.maximumRadius ?? 6378137.0;
  if (!(a > 0) || !(b > 0)) {
    return 0;
  }
  const e2 = Math.max(0, Math.min(0.999999, (a * a - b * b) / (a * a)));
  const s = Math.sin(Number.isFinite(lat) ? lat : 0);
  const w2 = Math.max(1e-12, 1 - e2 * s * s);
  const w = Math.sqrt(w2);
  return 0.5 * ((w2 * w) / Math.max(1e-6, a * (1 - e2)) + w / a);
}

function isLiveOceanPrimitive(prim) {
  return defined(prim) && prim.isDestroyed?.() !== true && prim.show === true;
}

function resolveSources(fs, opt) {
  const fn = fs?.frameNumber;
  const tp =
    opt?.globeTileProvider ??
    (defined(fn) && fs?._globeSceneWaterFrame === fn
      ? fs._globeSceneWaterTileProvider
      : undefined);
  const co = fs?._oceanSceneWaterPrimitive;
  const validOp =
    isLiveOceanPrimitive(co) &&
    (!defined(fn) ||
      !defined(fs?._oceanSceneWaterFrame) ||
      fn - fs._oceanSceneWaterFrame <= 1);
  const fallbackOp =
    fs?.oceanSurfacePrimitive ??
    (fs?.globe?.show !== false
      ? fs?.globe?._water?._ocean?._primitive
      : undefined);
  return {
    ov: opt?.sceneWaterVolume ?? fs?.sceneWaterVolume,
    tp,
    op:
      opt?.oceanPrimitive ??
      (validOp
        ? co
        : isLiveOceanPrimitive(fallbackOp)
          ? fallbackOp
          : undefined),
  };
}

export function isSceneWaterVolumeActive(fs, opt) {
  const { ov, tp, op } = resolveSources(fs, opt);
  return defined(ov)
    ? ov.enabled === true
    : Boolean(
        op?.show === true ||
        tp?.enableEnhancedOcean === true ||
        tp?.oceanPrimitiveEnabled === true,
      );
}

function hasActiveWakes(ws, tp) {
  const list = ws?.vesselWakeEmitters;
  return (
    tp?.waterVesselWakeEmittersWired === true ||
    Boolean(
      ws?.vesselWakeEnabled === true &&
      ws.vesselWakeIntensity > 0 &&
      Array.isArray(list) &&
      list.length > 0,
    )
  );
}

export function hasActiveWaterOrVesselWakeEffects(fs, opt) {
  const { ov, tp, op } = resolveSources(fs, opt);
  const wake = hasActiveWakes(
    opt?.globeWater ?? tp?.waterWakeSource ?? op?._globeWater,
    tp,
  );
  return (
    (opt?.consumer === "globe"
      ? ov?.enabled === true
      : isSceneWaterVolumeActive(fs, opt)) || wake
  );
}

function extractNormalizedColumn(m, offset, dst) {
  return Cartesian3.normalize(
    Cartesian3.fromElements(m[offset], m[offset + 1], m[offset + 2], dst),
    dst,
  );
}

function dotWake3(buf, offset, vec) {
  return (
    buf[offset] * vec.x + buf[offset + 1] * vec.y + buf[offset + 2] * vec.z
  );
}

function isEarthWgs84Ellipsoid(ellip) {
  const r = ellip?.radii;
  return (
    defined(r) && Cartesian3.equalsEpsilon(r, Ellipsoid.WGS84.radii, 0.0, 1.0)
  );
}

function computeCameraEnu(camWC, ellip, overrideUp) {
  Cartesian3.clone(Cartesian3.UNIT_X, scratchEastWC);
  Cartesian3.clone(Cartesian3.UNIT_Y, scratchNorthWC);
  Cartesian3.clone(Cartesian3.UNIT_Z, scratchUpWC);
  scratchCameraGeo.lonRad = 0.0;
  scratchCameraGeo.latRad = 0.0;
  scratchCameraGeo.camHeightM = 0.0;
  scratchCameraGeo.hasGeo = false;
  if (
    defined(camWC) &&
    Number.isFinite(camWC.x) &&
    defined(ellip) &&
    Cartesian3.magnitudeSquared(camWC) > 1
  ) {
    const c = ellip.cartesianToCartographic(camWC, scratchCarto);
    if (defined(c)) {
      scratchCameraGeo.lonRad = c.longitude;
      scratchCameraGeo.latRad = c.latitude;
      scratchCameraGeo.camHeightM = c.height;
      scratchCameraGeo.hasGeo = true;
    }
    const m = Transforms.eastNorthUpToFixedFrame(camWC, ellip, scratchEnu);
    extractNormalizedColumn(m, 0, scratchEastWC);
    extractNormalizedColumn(m, 4, scratchNorthWC);
    extractNormalizedColumn(m, 8, scratchUpWC);
  }
  if (defined(overrideUp) && Number.isFinite(overrideUp.x)) {
    Cartesian3.normalize(overrideUp, scratchUpWC);
  }
  return scratchCameraGeo;
}

export function packSceneWaterAndVesselWakeUniforms(ud, fs, opt) {
  ud.fill(0, SCENE_WATER_OPTICS_OFFSET, SCENE_WATER_OPTICS_OFFSET + 80);
  const { ov, tp, op } = resolveSources(fs, opt);
  const camWC =
    opt?.cameraPositionWC ??
    fs?.context?.uniformState?.cameraPosition ??
    fs?.camera?.positionWC;
  const ellip =
    ov?.ellipsoid ??
    op?.ellipsoid ??
    tp?.tilingScheme?.ellipsoid ??
    fs?.mapProjection?.ellipsoid ??
    Ellipsoid.WGS84;
  const mode = ov?.sceneMode ?? fs?.mode ?? SceneMode.SCENE3D;
  const camGeo = computeCameraEnu(camWC, ellip, ov?.localUpWC);
  const lonRad = camGeo.lonRad;
  const latRad = camGeo.latRad;
  const camHeightM = camGeo.camHeightM;
  const hasGeo = camGeo.hasGeo;
  const timeSec =
    ov?.timeSeconds ??
    op?._simulationSeconds ??
    tp?.oceanWaveSeconds ??
    tp?.oceanWaveClockSeconds ??
    (fs?.frameNumber ?? 0) / 60;

  let seaM = ov?.seaLevelPlusTideM;
  if (!Number.isFinite(seaM)) {
    if (
      Number.isFinite(op?._anchorHeightM) &&
      (!("_a0" in op) || defined(op._a0))
    ) {
      seaM = op._anchorHeightM;
    } else {
      const explicitOffset =
        typeof op?.seaLevelOffset === "number" &&
        Number.isFinite(op.seaLevelOffset)
          ? op.seaLevelOffset
          : typeof tp?.oceanSeaLevelOffset === "number" &&
              Number.isFinite(tp.oceanSeaLevelOffset)
            ? tp.oceanSeaLevelOffset
            : undefined;
      const tm =
        op?.harmonicTideModel ??
        op?._harmonicTideModel ??
        tp?.oceanHarmonicTideModel ??
        tp?.oceanTideModel;
      const ta = op?.tideAtlas ?? op?._tideAtlas ?? tp?.oceanTideAtlas;
      const tc = op?.tideCallback ?? op?._tideCallback ?? tp?.oceanTideCallback;
      const sc = Number.isFinite(tp?.oceanTideExaggeration)
        ? tp.oceanTideExaggeration
        : (op?.tideExaggeration ?? op?._tideExaggeration ?? 1);
      const tExplicitDisabled =
        op?.tideEnabled === false ||
        op?._tideEnabled === false ||
        tp?.oceanTideEnabled === false;
      const tOn =
        !tExplicitDisabled &&
        (defined(tm) ||
          defined(ta) ||
          typeof tc === "function" ||
          (isEarthWgs84Ellipsoid(ellip) &&
            (op?.enableAstronomicalTide === true ||
              op?._tideEnabled === true ||
              op?.tideEnabled === true ||
              tp?.oceanTideEnabled === true)));
      let surfacePosWC = camWC;
      if (
        hasGeo &&
        defined(ellip) &&
        typeof ellip.cartographicToCartesian === "function"
      ) {
        scratchCarto.longitude = lonRad;
        scratchCarto.latitude = latRad;
        scratchCarto.height = 0.0;
        surfacePosWC =
          ellip.cartographicToCartesian(scratchCarto, scratchSurfacePosWC) ??
          camWC;
      }
      const unifiedSeaM = evaluateUnifiedSeaLevelMeters({
        rawDatum:
          op?.verticalDatum ?? op?._verticalDatum ?? tp?.oceanVerticalDatum,
        terrainProvider:
          op?._globe?.terrainProvider ??
          tp?.terrainProvider ??
          fs?.globe?.terrainProvider,
        seaLevelOffset: explicitOffset,
        lonRad: hasGeo ? lonRad : undefined,
        latRad: hasGeo ? latRad : undefined,
        posWC: surfacePosWC,
        ellipsoid: ellip,
        time: fs?.time,
        tideEnabled: tOn,
        tideExaggeration: sc,
        tideCallback: tc,
        harmonicTideModel: tm,
        tideAtlas: ta,
        meanSeaLevelPressure:
          op?.meanSeaLevelPressure ??
          op?._meanSeaLevelPressure ??
          tp?.oceanMeanSeaLevelPressure,
        verticalExaggeration: fs?.verticalExaggeration,
        verticalExaggerationRelativeHeight:
          fs?.verticalExaggerationRelativeHeight,
        creditDisplay: fs?.creditDisplay,
      });
      if (typeof unifiedSeaM === "number" && Number.isFinite(unifiedSeaM)) {
        seaM = unifiedSeaM;
      } else {
        const baseM = explicitOffset ?? 0;
        const mslp =
          op?.meanSeaLevelPressure ??
          op?._meanSeaLevelPressure ??
          tp?.oceanMeanSeaLevelPressure;
        const surgeM =
          typeof mslp === "number" && Number.isFinite(mslp)
            ? (1013.25 - mslp) * 0.01
            : 0;
        let tideM = 0;
        if (tOn && defined(fs?.time)) {
          if (typeof tc === "function" && defined(surfacePosWC)) {
            const rawTc = Number(tc(surfacePosWC, fs.time));
            tideM = Number.isFinite(rawTc) ? rawTc * sc : 0;
          } else if (typeof tm?.evaluateHeight === "function") {
            const rawHm = Number(tm.evaluateHeight(fs.time, lonRad, latRad));
            tideM = Number.isFinite(rawHm) ? rawHm * sc : 0;
          } else if (defined(surfacePosWC)) {
            const rawEq = TideModel.equilibriumHeight(fs.time, surfacePosWC);
            tideM = Number.isFinite(rawEq) ? rawEq * sc : 0;
          }
        }
        seaM = baseM + tideM + surgeM;
      }
    }
  }

  if (isSceneWaterVolumeActive(fs, opt)) {
    const opA = op?.anchor ?? op?._anchor;
    let relM = ov?.seaLevelRelCameraM;
    if (!Number.isFinite(relM)) {
      if (hasGeo) {
        relM = seaM - camHeightM;
      } else if (defined(opA) && defined(camWC)) {
        relM =
          (opA.x - camWC.x) * scratchUpWC.x +
          (opA.y - camWC.y) * scratchUpWC.y +
          (opA.z - camWC.z) * scratchUpWC.z +
          seaM;
      } else {
        relM = seaM;
      }
    }
    const rawT = op?.turbidityNTU ?? tp?.waterTurbidity;
    const opW = op?.windSpeed ?? op?._windSpeed;
    const defAmp = Number.isFinite(opW)
      ? opW * 0.045
      : (tp?.oceanWindSpeed ?? 7) * 0.035;
    const sweOn =
      op?.coastalSweEnabled === true || op?._coastalSweEnabled === true;
    const sweRunup = sweOn
      ? Math.max(
          0,
          (op?._coastalSweSwashRunupM ??
            op?.coastalSweSolver?.maxSwashRunupMeters ??
            0) +
            0.6 *
              (op?._coastalSweRollerFoam ??
                op?.coastalSweSolver?.activeRollerFoamMean ??
                0),
        )
      : 0;
    const baseWaveAmp = Math.max(0, ov?.waveAmplitudeM ?? defAmp);
    const waveAmp = baseWaveAmp + sweRunup;
    const defC =
      op?.causticsEnabled === false ? 0 : (op?.causticsIntensity ?? 0.75);
    const tScale = Math.max(
      0.05,
      ov?.turbidityScale ?? (Number.isFinite(rawT) ? 0.65 + rawT * 0.25 : 1),
    );
    const wetB = Math.max(
      0.05,
      (ov?.wetnessBandM ?? Math.max(0.35, 0.35 + 0.65 * baseWaveAmp)) +
        1.15 * sweRunup,
    );
    const invC =
      ov?.invCurvatureRadius ??
      computeLocalMeanInverseCurvature(ellip, latRad, mode);
    const jRaw =
      ov?.jerlovType ??
      op?.jerlovWaterType ??
      op?._bathymetryJerlovType ??
      tp?.oceanJerlovWaterType;
    ud[SCENE_WATER_OPTICS_OFFSET] = 1;
    ud[SCENE_WATER_OPTICS_OFFSET + 1] = relM;
    ud[SCENE_WATER_OPTICS_OFFSET + 2] = tScale;
    ud[SCENE_WATER_OPTICS_OFFSET + 3] = timeSec;
    ud[SCENE_WATER_SURFACE_OFFSET] = scratchUpWC.x;
    ud[SCENE_WATER_SURFACE_OFFSET + 1] = scratchUpWC.y;
    ud[SCENE_WATER_SURFACE_OFFSET + 2] = scratchUpWC.z;
    ud[SCENE_WATER_SURFACE_OFFSET + 3] = waveAmp;
    ud[GLOBE_WATER_STYLE2_OFFSET] = Math.max(0, ov?.causticStrength ?? defC);
    ud[GLOBE_WATER_STYLE2_OFFSET + 1] = wetB;
    ud[GLOBE_WATER_STYLE2_OFFSET + 2] = invC;
    ud[GLOBE_WATER_STYLE2_OFFSET + 3] = resolveJerlov(jRaw, rawT);
  }

  const ws = opt?.globeWater ?? tp?.waterWakeSource ?? op?._globeWater;
  if (!hasActiveWakes(ws, tp)) {
    return;
  }
  const safeCam = defined(camWC) ? camWC : Cartesian3.ZERO;
  if (hasGeo && defined(ellip)) {
    Cartographic.fromRadians(lonRad, latRad, seaM, scratchCarto);
    ellip.cartographicToCartesian(scratchCarto, scratchAnchorWC);
  } else {
    Cartesian3.clone(safeCam, scratchAnchorWC);
  }

  const rawN = packOceanVesselWakes(
    {
      globeWater: ws,
      anchor: scratchAnchorWC,
      east: scratchEastWC,
      north: scratchNorthWC,
      up: scratchUpWC,
      seaLevelOffsetM: seaM,
      cameraWC: safeCam,
      ellipsoid: ellip,
      simulationSeconds: timeSec,
    },
    scratchWakeBuf,
  );
  const n = Math.min(rawN, MAX_GLOBE_VESSEL_WAKE_EMITTERS);
  ud[GLOBE_VESSEL_WAKE_HEADER_OFFSET] = n;
  ud[GLOBE_VESSEL_WAKE_HEADER_OFFSET + 1] = timeSec;
  for (let i = 0; i < n; i++) {
    const s = i * FLOATS_PER_OCEAN_VESSEL_EMITTER;
    const rawE = dotWake3(scratchWakeBuf, s + 4, scratchEastWC);
    const rawNo = dotWake3(scratchWakeBuf, s + 4, scratchNorthWC);
    const dL = Math.hypot(rawE, rawNo);
    const dx = dL > 1e-6 ? rawE / dL : 1;
    const dy = dL > 1e-6 ? rawNo / dL : 0;
    const dstBase = GLOBE_VESSEL_WAKE_EMITTERS_OFFSET + i * 8;
    ud[dstBase] = dotWake3(scratchWakeBuf, s, scratchEastWC);
    ud[dstBase + 1] = dotWake3(scratchWakeBuf, s, scratchNorthWC);
    ud[dstBase + 2] = dx;
    ud[dstBase + 3] = dy;
    ud[dstBase + 4] = scratchWakeBuf[s + 3];
    ud[dstBase + 5] = scratchWakeBuf[s + 7];
    ud[dstBase + 6] = scratchWakeBuf[s + 9];
    ud[dstBase + 7] = scratchWakeBuf[s + 8];
  }
}

function mixFnv1a32(h, v) {
  return (
    Math.imul(
      h ^ ((Math.round((Number.isFinite(v) ? v : 0) * 1024) | 0) >>> 0),
      16777619,
    ) >>> 0
  );
}

export function computeGlobeWaterEffectsDigest(fs, tp) {
  const ws = tp?.waterWakeSource;
  const list = ws?.vesselWakeEmitters;
  if (
    tp?.waterVesselWakeEmittersWired !== true ||
    !Array.isArray(list) ||
    !list.length
  ) {
    return 0;
  }
  let h = 2166136261 >>> 0;
  h = mixFnv1a32(h, tp.oceanWaveSeconds ?? tp.oceanWaveClockSeconds ?? 0);
  h = mixFnv1a32(h, ws.vesselWakeIntensity ?? 0);
  const cam =
    fs?.context?.uniformState?.cameraPosition ?? fs?.camera?.positionWC;
  if (defined(cam)) {
    h = mixFnv1a32(h, cam.x);
    h = mixFnv1a32(h, cam.y);
    h = mixFnv1a32(h, cam.z);
  }
  for (
    let i = 0, c = Math.min(list.length, MAX_GLOBE_VESSEL_WAKE_EMITTERS);
    i < c;
    i++
  ) {
    const e = list[i];
    if (e) {
      h = mixFnv1a32(h, e.x ?? 0);
      h = mixFnv1a32(h, e.y ?? 0);
      h = mixFnv1a32(h, e.vx ?? 0);
      h = mixFnv1a32(h, e.vy ?? 0);
      h = mixFnv1a32(h, (e.longitudeRadians ?? 0) * 1e5);
      h = mixFnv1a32(h, (e.latitudeRadians ?? 0) * 1e5);
    }
  }
  return h === 0 ? 1 : h;
}

export default Object.freeze({
  SCENE_WATER_OPTICS_OFFSET,
  SCENE_WATER_SURFACE_OFFSET,
  GLOBE_WATER_STYLE2_OFFSET,
  GLOBE_VESSEL_WAKE_HEADER_OFFSET,
  GLOBE_VESSEL_WAKE_EMITTERS_OFFSET,
  MAX_GLOBE_VESSEL_WAKE_EMITTERS,
  computeLocalMeanInverseCurvature,
  isSceneWaterVolumeActive,
  hasActiveWaterOrVesselWakeEffects,
  packSceneWaterAndVesselWakeUniforms,
  computeGlobeWaterEffectsDigest,
});
