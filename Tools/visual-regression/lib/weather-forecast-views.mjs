/**
 * @purpose Captures two regional weather forecasts through the same world columns and compares an observed regional EDR field with its all-missing fill control.
 * @status ACTIVE
 * The browser-facing step is installed by the regional probe. The assessments
 * consume its same-frame PNGs and publication receipts on the Node side.
 */
import {
  buildCloudContribution,
  compareCloudImages,
  decodeCloudPng,
} from "./cloud-image-analysis.mjs";
import {
  collectPinStructural,
  FORBIDDEN_QUALITY_BITS,
} from "./weather-probe-pinning.mjs";

/** The shared pin harness renders and snapshots each pose at one fixed instant. */
export async function runAltitudeSweep({
  sweep,
  edrBase,
  quality,
  fillControl,
}) {
  const C = window.Cesium || (await import("/Build/CesiumUnminified/index.js"));
  const { scene } = window.viewer;
  const pin = globalThis.__weatherPin;
  const pins = pin.pinScene(C, {
    darkGlobe: true,
    groundAtmosphere: false,
    fog: false,
    sky: false,
  });
  const provider = new C.WeatherProvider(
    new C.EdrWeatherSource({
      baseUrl: edrBase,
      collection: "altitudes",
      parameterName: "TCDC",
      coverageUnits: "percent",
    }),
  );
  const setup = globalThis.__cloudProbe.configure({
    requireWebGPU: true,
    volumetric: {
      cloudCoverage: 0.5,
      cloudDensity: 0.9,
      cloudLayerBottom: 1500,
      cloudLayerTop: 4000,
      cloudWindSpeed: 0,
      cloudQuality: quality,
      cloudWeatherMap: true,
      cloudCastShadows: false,
      cloudContributesIBL: false,
    },
  });
  const collection = scene.globe.defaultCloudCollection;
  collection.volumetric.weatherProvider = provider;
  const rows = [],
    pngs = {},
    globeReadiness = {};
  const aim = (site, pose) =>
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(site.lon, site.lat, pose.height),
      orientation: { heading: 0, pitch: C.Math.toRadians(pose.pitch), roll: 0 },
    });
  for (const [epoch, iso] of sweep.times.entries()) {
    const instant = C.JulianDate.fromIso8601(iso);
    provider.setTime(new Date(iso));
    for (const enabled of [false, true]) {
      collection.enableVolumetric = enabled;
      for (const site of sweep.sites) {
        for (const pose of sweep.poses) {
          const label = [epoch, site.id, pose.id, enabled ? "on" : "off"].join(
            "-",
          );
          aim(site, pose);
          if (pose.pitch < 0) {
            globeReadiness[label] = await pin.awaitGlobeReady(
              C,
              instant,
              150,
              30_000,
            );
          }
          await pin.settle(instant, 250);
          let ready = false;
          if (enabled) {
            const deadline = performance.now() + 12000;
            while (performance.now() < deadline) {
              pin.renderAt(instant);
              const cache = scene.context._cloudCache;
              const publication = provider._publication;
              if (
                publication?.current.timeMs === Date.parse(iso) &&
                publication.current.bytes === cache?.weatherProviderBytes &&
                publication.current.contentVersion ===
                  cache.weatherContentVersion &&
                cache.uniformData?.[64] === 1 &&
                cache.executeSerial > 0
              ) {
                ready = true;
                break;
              }
              await new Promise((resolve) => requestAnimationFrame(resolve));
            }
          }
          const previous = scene.context._cloudCache?.executeSerial ?? 0;
          const pending = pin.capture(instant, true);
          const cache = scene.context._cloudCache;
          const snapshot = provider._publication?.current;
          const samePublication =
            enabled &&
            snapshot?.timeMs === Date.parse(iso) &&
            snapshot.bytes === cache?.weatherProviderBytes &&
            snapshot.contentVersion === cache?.weatherContentVersion;
          // Read the covering texel from the renderer's resident provider bytes.
          const texelX =
            snapshot && Math.floor(((site.lon + 180) / 360) * snapshot.width);
          const texelY =
            snapshot && Math.floor(((90 - site.lat) / 180) * snapshot.height);
          const packedCoverage = samePublication
            ? cache.weatherProviderBytes[4 * (texelY * snapshot.width + texelX)]
            : null;
          const composite = (cache?.executeSerial ?? 0) > previous;
          const cameraHeight = scene.camera.positionCartographic.height;
          const target = C.Cartesian3.fromDegrees(
            site.lon,
            site.lat,
            sweep.targetHeight,
          );
          const xy = C.SceneTransforms.worldToWindowCoordinates(scene, target);
          const frame = await pending;
          const projection = xy && {
            x: (xy.x * frame.width) / scene.canvas.clientWidth,
            y: (xy.y * frame.height) / scene.canvas.clientHeight,
          };
          rows.push({
            label,
            epoch,
            iso,
            site: site.id,
            pose: pose.id,
            enabled,
            ready,
            samePublication,
            contentVersion: snapshot?.contentVersion,
            composite,
            packedCoverage,
            ...(fillControl && samePublication
              ? {
                  pack: {
                    width: snapshot.width,
                    height: snapshot.height,
                    observedTexels: snapshot.packStats.observedTexels,
                    filledTexels: snapshot.packStats.filledTexels,
                    global: snapshot.packStats.global,
                  },
                }
              : {}),
            cameraHeight,
            projection,
            slots: frame.slots,
            width: frame.width,
            height: frame.height,
          });
          pngs[label] = frame.png;
        }
      }
    }
  }
  return {
    rows,
    pngs,
    pins,
    dials: pin.readDials(),
    globeReadiness,
    setup: setup.ok,
  };
}

/** Compare both forecast columns at all three camera heights against their clear controls. */
export async function assessAltitudes(record, sweep) {
  const structural = collectPinStructural({
    pins: record.pins,
    dials: record.dials,
    globeReadiness: record.globeReadiness,
    captures: record.rows.filter((r) => r.enabled),
  });
  if (!record.setup || record.errors.length)
    structural.push("Cloud setup or device/console check failed.");
  const diagnostics = [];
  for (const [epoch, iso] of sweep.times.entries()) {
    for (const site of sweep.sites) {
      for (const pose of sweep.poses) {
        const id = [epoch, site.id, pose.id].join("-");
        const [on, off] = ["on", "off"].map((arm) =>
          record.rows.find((r) => r.label === id + "-" + arm),
        );
        if (
          !on?.ready ||
          !on.samePublication ||
          !on.composite ||
          !off ||
          off.composite ||
          on.iso !== iso ||
          off.iso !== iso ||
          ![on, off].every(
            (r) =>
              r.projection &&
              Math.abs(r.cameraHeight - pose.height) < 2 &&
              Math.abs(r.projection.x - r.width / 2) < 2 &&
              Math.abs(r.projection.y - r.height / 2) < 2,
          )
        ) {
          structural.push(
            id +
              " missing matched capture, projection, or encoded publication.",
          );
          continue;
        }
        const decode = (r) =>
          decodeCloudPng(
            Buffer.from(record.pngs[r.label].split(",")[1], "base64"),
          );
        const [onImage, offImage] = await Promise.all([
          decode(on),
          decode(off),
        ]);
        const field = buildCloudContribution(onImage, offImage);
        const cx = Math.round(on.projection.x),
          cy = Math.round(on.projection.y);
        const half = sweep.regionHalfWidthPixels;
        let visible = 0;
        for (let y = cy - half; y < cy + half; y++) {
          for (let x = cx - half; x < cx + half; x++)
            visible += field.rawMask[y * field.width + x];
        }
        const fraction = visible / (4 * half * half);
        const expectCloud = site.id === (epoch === 0 ? "east" : "west");
        const coverageMatches = on.packedCoverage === (expectCloud ? 255 : 0);
        diagnostics.push({
          id,
          contentVersion: on.contentVersion,
          packedCoverage: on.packedCoverage,
          fraction,
          expectCloud,
          pass:
            coverageMatches &&
            (expectCloud ? fraction >= 0.02 : fraction <= 0.002),
        });
      }
    }
  }
  const versions = sweep.times.map(
    (_, epoch) =>
      new Set(
        record.rows
          .filter((r) => r.enabled && r.epoch === epoch)
          .map((r) => r.contentVersion),
      ),
  );
  const sharedForecasts =
    versions.every((v) => v.size === 1 && Number.isSafeInteger([...v][0])) &&
    [...versions[0]][0] !== [...versions[1]][0];
  return {
    structural,
    diagnostics,
    sharedForecasts,
    ok:
      structural.length === 0 &&
      sharedForecasts &&
      diagnostics.length === 12 &&
      diagnostics.every((r) => r.pass),
  };
}

/** Compare whole frames at the far pose after both fields have reached the renderer. */
export async function assessRegionalFill(records, sweep, quality) {
  const images = {},
    structural = [];
  for (const arm of ["observed", "missing"]) {
    const record = records[arm];
    const on = record.rows.find((r) => r.enabled),
      off = record.rows.find((r) => !r.enabled);
    structural.push(
      ...collectPinStructural({
        pins: record.pins,
        globeReadiness: record.globeReadiness,
        captures: [],
      }).map((message) => arm + " " + message),
    );
    // The legacy far rig uses 96 steps. The shared pin gate specifies 32 for
    // its weather family. Check these two legacy draws' live dials and shader
    // uniforms directly while retaining the shared camera/terrain/clock pins.
    if (
      record.dials?.cloudQuality !== quality ||
      on?.slots?.maxSteps !== quality ||
      !Number.isSafeInteger(on?.slots?.qualityFlags) ||
      (on.slots.qualityFlags & FORBIDDEN_QUALITY_BITS) !== 0 ||
      on.slots.weatherMapEnabled !== 1 ||
      record.dials.cloudWindSpeed !== 0 ||
      record.dials.cloudCastShadows !== false ||
      record.dials.cloudContributesIBL !== false
    )
      structural.push(
        arm + " legacy quality or weather uniform did not match.",
      );
    const matched = [on, off].every(
      (r) =>
        r?.projection &&
        r.iso === sweep.times[0] &&
        Math.abs(r.cameraHeight - sweep.poses[0].height) < 2 &&
        Math.abs(r.projection.x - r.width / 2) < 2 &&
        Math.abs(r.projection.y - r.height / 2) < 2,
    );
    if (
      !matched ||
      !on?.ready ||
      !on.samePublication ||
      !on.composite ||
      off?.composite ||
      !record.setup ||
      record.errors.length ||
      record.routeRequests < 1 ||
      !on.pack
    )
      structural.push(arm + " missing fixed far frame or uploaded forecast.");

    for (const row of record.rows) {
      const dataUrl = record.pngs[row.label];
      images[arm + "-" + (row.enabled ? "on" : "off")] = await decodeCloudPng(
        Buffer.from(dataUrl.split(",")[1], "base64"),
      );
    }
  }
  const onRows = ["observed", "missing"]
    .map((arm) => records[arm])
    .map((r) => r.rows.find((row) => row.enabled));
  const [observed, missing] = onRows.map((row) => row?.pack);
  const matchingGrid =
    observed?.width > 0 &&
    observed.height > 0 &&
    observed.width === missing?.width &&
    observed.height === missing?.height;
  const packControl =
    matchingGrid &&
    observed.global === false &&
    missing.global === false &&
    observed.observedTexels > 0 &&
    observed.filledTexels > 0 &&
    observed.observedTexels + observed.filledTexels ===
      observed.width * observed.height &&
    missing.observedTexels === 0 &&
    missing.filledTexels === missing.width * missing.height;
  const on = compareCloudImages(images["observed-on"], images["missing-on"]);
  const off = compareCloudImages(images["observed-off"], images["missing-off"]);
  const cloudEffect = Object.fromEntries(
    ["observed", "missing"].map((arm) => [
      arm,
      compareCloudImages(images[arm + "-on"], images[arm + "-off"]),
    ]),
  );
  const centerCoverageMatches =
    onRows[0]?.packedCoverage != null &&
    onRows[0].packedCoverage === onRows[1]?.packedCoverage;
  const ok =
    structural.length === 0 &&
    packControl &&
    centerCoverageMatches &&
    off.differentPixels === 0 &&
    on.differentPixels === 0;
  const assessment = {
    structural,
    packControl,
    centerCoverageMatches,
    on,
    off,
    cloudEffect,
    ok,
  };
  return assessment;
}
