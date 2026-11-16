/**
 * The water dive gate's inputs at one read: what `evaluateDiveAtSurfaceHeight`
 * sees when the controller asks it, collected in the page without calling the
 * gate, and the branch of the gate those inputs select (Node-side, pure).
 * @purpose Dive-gate input reader for the landing probe's dive-gate pages: a page function (`pageReadDiveGateInputs`) that records the camera, `scene.globeHeight`, the facade's collision flag and dive depth, the rendered tile the gate samples and the engine's own tile sample (`GlobeWaterDiveGate.sampleRenderedTileWaterAtCamera`, absent on main), the vertical datum (raw and resolved against the terrain provider), the EGM2008 grid state and its sample at the camera, the tide offset the gate would add, and the ocean facade's enabled flag; and a pure function (`diveGateBranchOf`) that names the gate's deciding branch and band from that record.
 * @status ACTIVE
 *
 * WHY THIS EXISTS. The dive-gate receipt (`globe-dive-gate-steps.mjs`) says
 * what the gate answered (allow / refuse) and the surface height, not which
 * of the gate's branches answered. The water engine's gate has six: collision
 * on, a dry texel, no evaluated mask (the 110 m fallback, or the sea-level band
 * when the FFT ocean is on), inland evidence (hydro code, inland-only provider,
 * a terrain-supplied mask inside 110 m), the sea-level band (15 m enter or 25 m
 * exit, picked by a dive in progress), and the 110 m fallback while the geoid
 * grid is still loading. Two of them give main's answer on a bluff 34 m above
 * the sea. This reader tells them apart from the page.
 *
 * WHAT IT DOES NOT DO. It never calls `canDiveAtSurfaceHeight` or
 * `evaluateDiveAtSurfaceHeight`: the gate starts the geoid load on its
 * fallback path, and a read must not change what it reads. Every value is a
 * property read or a pure engine function (`sampleRenderedTileWaterAtCamera`,
 * `VerticalDatum.resolve`, `GeoidUndulationGrid.getEgm2008`, `TideModel.equilibriumHeight`).
 *
 * ENGINE FIELDS READ (water engine): `GlobeWaterDiveGate.js` `sampleRenderedTileWaterAtCamera`
 * :92-257, `isDiveInProgress` :314-320, `isWithinLocalSeaLevelBand` :334-380,
 * `evaluateDiveAtSurfaceHeight` :418-454, the bands :16-37; `evaluateTideOffsetAtCamera`
 * :270-298; `Globe.js` `_getHeightTile` (the tile `Globe#getHeight` reads, drawn or
 * culled, which the gate samples first) and `_renderedSurfaceTiles` (the drawn list the
 * gate falls back to); `GlobeWater.js` `_disableWaterCollision`,
 * `_diveDepthMeters`, `_ocean`, `_geoidLoadRequested`; `GeoidUndulationGrid.js:270-282`.
 * Main has no `GlobeWaterDiveGate`: there the record says so and the branch is main's 110 m band.
 *
 * IN THE KIT. `lib/globe-dive-gate-steps.mjs` reads it before the wheel, at the
 * last notch and before each lateral step's gate read, and each lateral step of
 * the receipt names the branch its inputs select (`gateBranch`). Taken from
 * the water Edge job's third sitting (it met a browser there on the
 * diagnostician's tree) by the lead of water-kit round 3, Ostinedhil.
 *
 * @module Tools/visual-regression/lib/dive-gate-inputs
 */

/**
 * PAGE FUNCTION (self-contained). Collect the gate's inputs. Never throws.
 *
 * @param {{moduleUrl?: string}} [args]
 * @returns {Promise<object>} The input record (`ok: false` with `reason` when unreadable).
 */
export async function pageReadDiveGateInputs({
  moduleUrl = "/Build/CesiumUnminified/index.js",
} = {}) {
  const fin = (value) => (Number.isFinite(value) ? value : null);
  try {
    const viewer = /** @type {any} */ (globalThis).viewer;
    const scene = viewer?.scene;
    const globe = scene?.globe;
    if (!globe) {
      return { ok: false, reason: "the page has no viewer.scene.globe" };
    }
    const Cesium = await import(moduleUrl);
    const water = globe._water;
    const Gate = Cesium.GlobeWaterDiveGate;
    const carto = scene.camera?.positionCartographic;
    const toDeg = 180 / Math.PI;
    const out = {
      ok: true,
      engineHasGateModule:
        typeof Gate?.evaluateDiveAtSurfaceHeight === "function",
      bands:
        Gate === undefined
          ? null
          : {
              fallback: fin(Gate.SEA_LEVEL_SURFACE_TOLERANCE_METERS),
              enter: fin(Gate.DIVE_SURFACE_ENTER_BAND_METERS),
              exit: fin(Gate.DIVE_SURFACE_EXIT_BAND_METERS),
            },
      camera:
        carto === undefined
          ? null
          : {
              lonDeg: fin(carto.longitude * toDeg),
              latDeg: fin(carto.latitude * toDeg),
              height: fin(carto.height),
            },
      globeHeight: fin(scene.globeHeight),
      waterFacade: Boolean(water),
      disableWaterCollision: water
        ? water._disableWaterCollision === true
        : null,
      diveDepthMeters: water ? fin(water._diveDepthMeters) : null,
      geoidLoadRequested:
        water && "_geoidLoadRequested" in water
          ? water._geoidLoadRequested === true
          : null,
    };

    // The tile the gate samples: the height tile (`globe._getHeightTile`, the
    // tile `Globe#getHeight` reads, drawn this frame or culled) wherever the
    // globe has one, else the finest drawn tile covering the camera. A globe
    // without the members (main) is read through its drawn list.
    const heightTile =
      carto !== undefined && typeof globe._getHeightTile === "function"
        ? (globe._getHeightTile(carto) ?? null)
        : null;
    const tiles = globe._renderedSurfaceTiles ?? globe._surface?._tilesToRender;
    out.tileList = {
      source:
        heightTile !== null
          ? "globe._getHeightTile"
          : "_renderedSurfaceTiles" in globe
            ? "globe._renderedSurfaceTiles"
            : "globe._surface._tilesToRender",
      length: Array.isArray(tiles) ? tiles.length : null,
    };
    let best = heightTile;
    let bestLevel = -1;
    if (best === null && Array.isArray(tiles) && carto !== undefined) {
      for (const tile of tiles) {
        const rect = tile?.rectangle;
        if (!rect) {
          continue;
        }
        const lon = carto.longitude;
        const lat = carto.latitude;
        const lonInside =
          rect.west <= rect.east
            ? lon >= rect.west && lon <= rect.east
            : lon >= rect.west || lon <= rect.east;
        if (lonInside && lat >= rect.south && lat <= rect.north) {
          const level = tile.level ?? 0;
          if (level >= bestLevel) {
            bestLevel = level;
            best = tile;
          }
        }
      }
    }
    if (best === null) {
      out.tile = null;
    } else {
      const st = best.data;
      const tex = st?.waterMaskTexture;
      const src = tex?._webgpuSource;
      const own = st?.terrainData?.waterMask;
      const gen = st?._generatedWaterMask;
      const lengthOf = (m) =>
        m instanceof Uint8Array || m instanceof Uint8ClampedArray
          ? m.length
          : null;
      out.tile = {
        level: best.level ?? null,
        x: best.x ?? null,
        y: best.y ?? null,
        hasData: Boolean(st),
        upsampled: st?.terrainData?._createdByUpsampling === true,
        waterMaskTexture: Boolean(tex),
        textureSourceKind:
          src === undefined
            ? null
            : typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap
              ? "ImageBitmap"
              : "object",
        textureSourceProviderMask:
          src && typeof src === "object" && "waterProviderMask" in src
            ? src.waterProviderMask === true
            : null,
        ownMaskLength: lengthOf(own),
        generatedMaskLength: lengthOf(gen),
        generatedHasOceanWater:
          gen && "_hasOceanWater" in gen ? gen._hasOceanWater : null,
        generatedHasRgba: Boolean(gen?._rgbaHydroData),
        waterMaskFromProvider:
          st && "_waterMaskFromProvider" in st
            ? st._waterMaskFromProvider
            : null,
        waterMaskEvaluated: st ? st._waterMaskEvaluated === true : null,
      };
    }
    out.tileSample =
      typeof Gate?.sampleRenderedTileWaterAtCamera === "function"
        ? (Gate.sampleRenderedTileWaterAtCamera(globe, carto) ?? {
            undefinedSample: true,
          })
        : null;

    // The datum and the geoid, as the gate's band reads them.
    const ocean = water?._ocean;
    const VerticalDatum = Cesium.VerticalDatum;
    const rawDatum = ocean ? ocean.verticalDatum : VerticalDatum?.AUTO;
    const resolvedDatum =
      typeof VerticalDatum?.resolve === "function"
        ? VerticalDatum.resolve(rawDatum, globe.terrainProvider)
        : null;
    const Grid = Cesium.GeoidUndulationGrid;
    const grid =
      typeof Grid?.getEgm2008 === "function" ? Grid.getEgm2008() : undefined;
    out.datum = {
      raw: rawDatum ?? null,
      resolved: resolvedDatum ?? null,
      terrainProvider: globe.terrainProvider?.constructor?.name ?? null,
    };
    out.ocean = {
      facade: Boolean(ocean),
      enabled: ocean ? ocean._enabled === true : null,
      tideEnabled: ocean ? ocean.tideEnabled === true : null,
    };
    out.geoid = {
      gridLoaded: grid !== undefined && grid !== null,
      loadFailedLatched:
        typeof Grid?.hasEgm2008LoadFailed === "function"
          ? Grid.hasEgm2008LoadFailed()
          : null,
      sampleMeters:
        grid && carto !== undefined
          ? fin(grid.sample(carto.longitude, carto.latitude))
          : null,
    };

    // The tide the gate adds (`evaluateTideOffsetAtCamera`), without the facade.
    let tide = 0;
    let tideSource = "none";
    const tideOn = ocean ? ocean.tideEnabled : true;
    if (tideOn && carto !== undefined) {
      const time =
        ocean?.simulationEpoch ??
        scene.frameState?.time ??
        scene.clock?.currentTime;
      const ellipsoid = globe.ellipsoid;
      if (time && ellipsoid) {
        const posWC = ellipsoid.cartographicToCartesian(carto);
        const callback = ocean?.tideCallback;
        const raw =
          typeof callback === "function"
            ? Number(callback(posWC, time))
            : typeof Cesium.TideModel?.equilibriumHeight === "function"
              ? Cesium.TideModel.equilibriumHeight(time, posWC)
              : NaN;
        if (Number.isFinite(raw)) {
          const exag = ocean ? ocean.tideExaggeration : 1;
          tide = raw * (Number.isFinite(exag) ? exag : 1);
          tideSource =
            typeof callback === "function" ? "callback" : "equilibrium";
        }
        out.tideTime =
          typeof Cesium.JulianDate?.toIso8601 === "function"
            ? Cesium.JulianDate.toIso8601(time, 0)
            : null;
      }
    }
    out.tide = { meters: fin(tide), source: tideSource };

    // The controller's zoom inertia: a wheel notch sets the wheel's press and
    // release time to the same instant, and every later frame re-applies the
    // last wheel movement scaled by exp(-25 (1 - inertiaZoom) t) until it is
    // under half a pixel (`ScreenSpaceCameraController.js` `decay`, `maintainInertia`).
    const sscc = scene.screenSpaceCameraController;
    const wheel = Cesium.CameraEventType?.WHEEL;
    const released =
      wheel !== undefined &&
      typeof sscc?._aggregator?.getButtonReleaseTime === "function"
        ? sscc._aggregator.getButtonReleaseTime(wheel)
        : undefined;
    out.inertia = {
      inertiaZoom: fin(sscc?.inertiaZoom),
      msSinceWheelRelease:
        released instanceof Date ? Date.now() - released.getTime() : null,
      zoomMovementEnabled:
        sscc?._lastInertiaZoomMovement === undefined
          ? null
          : sscc._lastInertiaZoomMovement.inertiaEnabled === true,
    };
    return out;
  } catch (error) {
    return {
      ok: false,
      reason: `reading the dive-gate inputs threw: ${error?.message ?? error}`,
    };
  }
}

const INLAND_CODES = Object.freeze([1, 2, 3, 4, 6, 7, 9]);

/**
 * The branch of the water engine's gate that an input record selects, and the
 * answer that branch gives. Pure. On main (no gate module) the branch is main's
 * 110 m band. The answer is a re-derivation for the reader, never a verdict.
 *
 * @param {object|null|undefined} inputs A {@link pageReadDiveGateInputs} record.
 * @returns {{branch: string, band: (number|null), reference: (number|null),
 *   delta: (number|null), allows: (boolean|null), detail?: string}}
 */
export function diveGateBranchOf(inputs) {
  if (!inputs || inputs.ok !== true) {
    return {
      branch: "unread",
      band: null,
      reference: null,
      delta: null,
      allows: null,
    };
  }
  const h = inputs.globeHeight;
  const fallback = inputs.bands?.fallback ?? 110;
  const within = (reference, band) => ({
    reference,
    delta: Number.isFinite(h) ? Math.abs(h - reference) : null,
    band,
    allows: Number.isFinite(h) ? Math.abs(h - reference) <= band : null,
  });
  if (inputs.disableWaterCollision !== true || !Number.isFinite(h)) {
    return {
      branch: "collision-on-or-no-height",
      band: null,
      reference: null,
      delta: null,
      allows: false,
    };
  }
  if (inputs.engineHasGateModule !== true) {
    return { branch: "main-110", ...within(0, 110) };
  }
  const s = inputs.tileSample;
  const evaluated = s && s.undefinedSample !== true && s.evaluated === true;
  if (evaluated && s.hasWater !== true) {
    return {
      branch: "dry-texel",
      band: null,
      reference: null,
      delta: null,
      allows: false,
    };
  }
  const seaLevelBand = (label) => {
    const datum = inputs.datum?.resolved;
    let geoid = null;
    if (
      datum === "GEOID" &&
      inputs.geoid?.gridLoaded === true &&
      Number.isFinite(inputs.geoid.sampleMeters)
    ) {
      geoid = inputs.geoid.sampleMeters;
    } else if (datum === "ELLIPSOID") {
      geoid = 0;
    }
    if (geoid === null) {
      return {
        branch: `${label}:geoid-not-loaded-110`,
        ...within(0, fallback),
        detail: `datum ${datum}, grid loaded ${inputs.geoid?.gridLoaded}`,
      };
    }
    const sea = geoid + (inputs.tide?.meters ?? 0);
    const camH = inputs.camera?.height;
    const diving =
      (inputs.diveDepthMeters ?? 0) > 0 ||
      (Number.isFinite(camH) && camH < sea);
    const band = diving
      ? (inputs.bands?.exit ?? 25)
      : (inputs.bands?.enter ?? 15);
    return {
      branch: `${label}:${diving ? "exit" : "enter"}`,
      ...within(sea, band),
      detail: `datum ${datum}, sea ${sea.toFixed(3)} m, dive depth ${inputs.diveDepthMeters}, camera ${Number.isFinite(camH) ? camH.toFixed(2) : camH} m`,
    };
  };
  if (!evaluated) {
    return inputs.ocean?.enabled === true
      ? seaLevelBand("no-mask-ocean-band")
      : {
          branch: "no-mask-110",
          ...within(0, fallback),
          detail: s
            ? s.undefinedSample
              ? "no tile list or camera"
              : "mask not evaluated"
            : "no sample",
        };
  }
  if (s.hasHydroRgba === true && INLAND_CODES.includes(s.hydroTypeCode)) {
    return {
      branch: "inland-hydro-code",
      band: null,
      reference: null,
      delta: null,
      allows: true,
      detail: `code ${s.hydroTypeCode}`,
    };
  }
  if (s.hasOceanWater === false) {
    return {
      branch: "inland-only-provider",
      band: null,
      reference: null,
      delta: null,
      allows: true,
    };
  }
  if (s.fromProvider === false && Math.abs(h) <= fallback) {
    return { branch: "terrain-mask-110", ...within(0, fallback), allows: true };
  }
  return seaLevelBand("sea-level-band");
}
