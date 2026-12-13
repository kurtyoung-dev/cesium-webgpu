// probe-default-parity-matrix.mjs — Wave 5 dual-backend (WebGL vs WebGPU) parity matrix.
//
// @purpose Default parity matrix verifying WebGL vs WebGPU visual/pixel parity and 0 GPU validation errors across Wave 5 scenarios (globe, OIT, globe water material, stage.selected, clippingPolygon+wireframe, pnts style+pick).
// @status ACTIVE
// @runtime lib/probe-runtime.mjs

import { inflateSync } from "node:zlib";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";

const HARNESS_PATH = "/__wave5_parity.html";
const VIEWPORT = { width: 640, height: 360 };
const SETTLE_FRAMES = 6;

const SCENARIO_IDS = [
  "default-globe",
  "oit-transparency",
  "globe-water-material",
  "stage-selected-silhouette",
  "vector-clip-and-wireframe",
  "pnts-style-and-pick",
];

function buildHarnessHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Wave 5 Default Parity Matrix</title>
  <link rel="stylesheet" href="/Build/CesiumUnminified/Widgets/widgets.css" />
  <style>
    html, body, #cesiumContainer {
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      background: #000;
    }
  </style>
  <script>
    window.CESIUM_BASE_URL = "/Build/CesiumUnminified/";
  </script>
</head>
<body>
  <div id="cesiumContainer"></div>
  <script type="module">
    import * as Cesium from "/Build/CesiumUnminified/index.js";
    window.Cesium = Cesium;
  </script>
</body>
</html>`;
}

function buildSyntheticPntsPair() {
  const count = 64;
  const posBytes = count * 12;
  const rgbBytes = count * 3;
  const featureJsonRaw = JSON.stringify({
    POINTS_LENGTH: count,
    POSITION: { byteOffset: 0 },
    RGB: { byteOffset: posBytes },
  });
  const padJson =
    featureJsonRaw + " ".repeat((8 - (featureJsonRaw.length % 8)) % 8);
  const featureJsonBytes = Buffer.from(padJson, "utf8");
  const headerBytes = 28;
  const totalBytes =
    headerBytes + featureJsonBytes.length + posBytes + rgbBytes;
  const pnts = Buffer.alloc(totalBytes);
  pnts.write("pnts", 0, 4, "ascii");
  pnts.writeUInt32LE(1, 4);
  pnts.writeUInt32LE(totalBytes, 8);
  pnts.writeUInt32LE(featureJsonBytes.length, 12);
  pnts.writeUInt32LE(posBytes + rgbBytes, 16);
  pnts.writeUInt32LE(0, 20);
  pnts.writeUInt32LE(0, 24);
  featureJsonBytes.copy(pnts, headerBytes);

  const binStart = headerBytes + featureJsonBytes.length;
  let idx = 0;
  const coords = [-4.0, 0.0, 4.0, 8.0];
  for (let ix = 0; ix < 4; ix++) {
    for (let iy = 0; iy < 4; iy++) {
      for (let iz = 0; iz < 4; iz++) {
        const po = binStart + idx * 12;
        pnts.writeFloatLE(coords[ix], po);
        pnts.writeFloatLE(coords[iy], po + 4);
        pnts.writeFloatLE(coords[iz], po + 8);
        const ro = binStart + posBytes + idx * 3;
        pnts[ro] = 240;
        pnts[ro + 1] = 120;
        pnts[ro + 2] = 40;
        idx++;
      }
    }
  }

  // Place tile root at WGS84 surface (lon -75, lat 40, h 100) matching East-North-Up.
  // Transform computed analytically for (-75 deg, 40 deg, 100 m) sphere/WGS84 approx or use Cesium at runtime?
  // Note: tile local coords are centered around (0,0,0), we place tileset.modelMatrix in Cesium runtime!
  const tileset = {
    asset: { version: "1.0" },
    geometricError: 100,
    root: {
      boundingVolume: { sphere: [0, 0, 0, 25] },
      geometricError: 0,
      refine: "ADD",
      content: { uri: "tile.pnts" },
    },
  };
  return {
    tilesetJson: JSON.stringify(tileset),
    pntsBuffer: pnts,
  };
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Minimal 8-bit PNG decoder (IHDR + IDAT via node:zlib) so pixel stats & parity
 * run purely on captureElement() PNG bytes without touching live canvas APIs.
 */
export function decodePngRgba(pngBuffer) {
  let offset = 8; // Skip PNG signature.
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatChunks = [];
  while (offset + 8 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      colorType = pngBuffer[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const rowBytes = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y++) {
    const srcRow = y * (rowBytes + 1);
    const filter = raw[srcRow];
    for (let x = 0; x < rowBytes; x++) {
      const val = raw[srcRow + 1 + x];
      const a = x >= channels ? curRow[x - channels] : 0;
      const b = prevRow[x];
      const c = x >= channels ? prevRow[x - channels] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(a, b, c)) & 0xff;
      curRow[x] = recon;
    }
    for (let x = 0; x < width; x++) {
      const si = x * channels;
      const di = (y * width + x) * 4;
      rgba[di] = curRow[si];
      rgba[di + 1] = curRow[si + 1];
      rgba[di + 2] = curRow[si + 2];
      rgba[di + 3] = channels === 4 ? curRow[si + 3] : 255;
    }
    prevRow.set(curRow);
  }
  return { width, height, rgba };
}

function summarizeRgba(rgba) {
  const pixels = rgba.length / 4;
  let nonBlack = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    rSum += r;
    gSum += g;
    bSum += b;
    if (r > 6 || g > 6 || b > 6) {
      nonBlack++;
    }
  }
  return {
    pixels,
    nonBlackFraction: pixels > 0 ? nonBlack / pixels : 0,
    meanRgb:
      pixels > 0 ? [rSum / pixels, gSum / pixels, bSum / pixels] : [0, 0, 0],
  };
}

function compareRgba(aRgba, bRgba) {
  const n = Math.min(aRgba.length, bRgba.length);
  const pixels = n / 4;
  let absSum = 0;
  for (let i = 0; i < n; i += 4) {
    absSum +=
      Math.abs(aRgba[i] - bRgba[i]) +
      Math.abs(aRgba[i + 1] - bRgba[i + 1]) +
      Math.abs(aRgba[i + 2] - bRgba[i + 2]);
  }
  return pixels > 0 ? absSum / (pixels * 3 * 255) : 1;
}

async function runScenarioCell({
  browser,
  origin,
  renderer,
  scenarioId,
  outputDirectory,
  captures,
  pntsAssets,
}) {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const gpuValidationErrors = [];
  const consoleErrors = [];

  page.on("pageerror", (e) => pageErrors.push(String(e.message ?? e)));
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error") {
      consoleErrors.push(text);
    }
    if (
      !/No GPU validation errors/i.test(text) &&
      /GPU VALIDATION ERROR|WebGPU validation error|GPUPipelineError|unhandled validation|Shader .* compilation ERROR/i.test(
        text,
      )
    ) {
      gpuValidationErrors.push(text);
    }
  });

  await page.route(`${origin}${HARNESS_PATH}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: buildHarnessHtml(),
    }),
  );
  if (scenarioId === "pnts-style-and-pick") {
    await page.route(`${origin}/__wave5_tileset/tileset.json`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: pntsAssets.tilesetJson,
      }),
    );
    await page.route(`${origin}/__wave5_tileset/tile.pnts`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        body: pntsAssets.pntsBuffer,
      }),
    );
  }

  await page.goto(`${origin}${HARNESS_PATH}`, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await page.waitForFunction(() => window.Cesium !== undefined, null, {
    timeout: 60000,
  });

  const setupInfo = await page
    .evaluate(
      async ({ scenario, backend, settleFrames }) => {
        const Cesium = window.Cesium;
        const imageryProvider =
          await Cesium.TileMapServiceImageryProvider.fromUrl(
            "/Build/CesiumUnminified/Assets/Textures/NaturalEarthII",
          );
        const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
          contextOptions: { renderer: backend },
          baseLayer: new Cesium.ImageryLayer(imageryProvider),
          baseLayerPicker: false,
          geocoder: false,
          homeButton: false,
          sceneModePicker: false,
          selectionIndicator: false,
          timeline: false,
          animation: false,
          fullscreenButton: false,
          navigationHelpButton: false,
          infoBox: false,
          skyBox: false,
          requestRenderMode: true,
          creditContainer: document.createElement("div"),
        });
        const scene = viewer.scene;
        viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
          "2026-09-01T17:00:00Z",
        );
        viewer.clock.shouldAnimate = false;

        let pickDefined = null;
        const stepFrame = () => {
          scene.requestRender();
          scene.forceRender(viewer.clock.currentTime);
        };
        const waitReady = async (obj) => {
          if (!obj) return;
          for (let i = 0; i < 80 && !obj.ready; i++) {
            stepFrame();
            await new Promise((r) => setTimeout(r, 20));
          }
        };
        const settleScene = async (extraCheck) => {
          const deadline = performance.now() + 20000;
          let readyCount = 0;
          let frames = 0;
          while (performance.now() < deadline) {
            stepFrame();
            frames++;
            const commands = scene.frameState?.commandList?.length ?? 0;
            const deferred = scene.frameState?.commandsDeferred ?? 0;
            const globeOk = !scene.globe.show || scene.globe.tilesLoaded;
            const extraOk = extraCheck ? extraCheck() : true;
            const readyOk =
              globeOk &&
              commands > 0 &&
              deferred === 0 &&
              scene.renderReady !== false &&
              extraOk;
            if (readyOk) {
              readyCount++;
              if (readyCount >= 8 && frames >= settleFrames) {
                break;
              }
            } else {
              readyCount = 0;
            }
            await new Promise((r) => setTimeout(r, 8));
          }
        };

        if (scenario === "default-globe") {
          viewer.camera.setView({
            destination: Cesium.Cartesian3.fromDegrees(-115.0, 35.0, 6500000.0),
          });
          await settleScene();
        } else if (scenario === "oit-transparency") {
          scene.globe.show = false;
          scene.skyAtmosphere.show = false;
          scene.backgroundColor = Cesium.Color.BLACK.clone();
          scene.orderIndependentTranslucency = true;
          const originPt = Cesium.Cartesian3.fromDegrees(-75.0, 40.0, 0.0);
          const enu = Cesium.Transforms.eastNorthUpToFixedFrame(originPt);
          const makeBox = (offsetX, rgba) =>
            new Cesium.Primitive({
              geometryInstances: new Cesium.GeometryInstance({
                geometry: Cesium.BoxGeometry.fromDimensions({
                  dimensions: new Cesium.Cartesian3(8.0, 8.0, 8.0),
                  vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
                }),
                modelMatrix: Cesium.Matrix4.multiplyByTranslation(
                  enu,
                  new Cesium.Cartesian3(offsetX, 0.0, 0.0),
                  new Cesium.Matrix4(),
                ),
                attributes: {
                  color: Cesium.ColorGeometryInstanceAttribute.fromColor(rgba),
                },
              }),
              appearance: new Cesium.PerInstanceColorAppearance({
                translucent: true,
                closed: true,
              }),
              asynchronous: false,
            });
          scene.primitives.add(
            makeBox(-2.0, new Cesium.Color(0.1, 0.9, 0.2, 0.45)),
          );
          scene.primitives.add(
            makeBox(2.0, new Cesium.Color(0.95, 0.15, 0.1, 0.55)),
          );
          viewer.camera.lookAt(
            originPt,
            new Cesium.HeadingPitchRange(
              0.0,
              Cesium.Math.toRadians(-15.0),
              28.0,
            ),
          );
          await settleScene();
        } else if (scenario === "globe-water-material") {
          scene.globe.material = Cesium.Material.fromType("Water", {
            baseWaterColor: new Cesium.Color(0.05, 0.25, 0.55, 1.0),
            specularMap: undefined,
            normalMap:
              "/Build/CesiumUnminified/Assets/Textures/waterNormalsSmall.jpg",
            frequency: 120.0,
            animationSpeed: 0.0,
            amplitude: 6.0,
            specularIntensity: 0.7,
          });
          viewer.camera.setView({
            destination: Cesium.Cartesian3.fromDegrees(-140.0, 20.0, 4000000.0),
          });
          await settleScene();
        } else if (scenario === "stage-selected-silhouette") {
          scene.globe.show = false;
          scene.skyAtmosphere.show = false;
          scene.backgroundColor = Cesium.Color.BLACK.clone();
          const posA = Cesium.Cartesian3.fromDegrees(-75.0, 40.0, 0.0);
          const posB = Cesium.Cartesian3.fromDegrees(-75.00015, 40.0, 0.0);
          const modelA = scene.primitives.add(
            await Cesium.Model.fromGltfAsync({
              url: "/Apps/SampleData/models/CesiumMilkTruck/CesiumMilkTruck.glb",
              modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(posA),
              scale: 2.5,
            }),
          );
          const modelB = scene.primitives.add(
            await Cesium.Model.fromGltfAsync({
              url: "/Apps/SampleData/models/CesiumMilkTruck/CesiumMilkTruck.glb",
              modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(posB),
              scale: 2.5,
            }),
          );
          await waitReady(modelA);
          await waitReady(modelB);
          const silhouette =
            Cesium.PostProcessStageLibrary.createSilhouetteStage();
          silhouette.uniforms.color = Cesium.Color.LIME.clone();
          silhouette.uniforms.length = 0.5;
          silhouette.selected = [modelA];
          scene.postProcessStages.add(silhouette);
          viewer.camera.lookAt(
            posA,
            new Cesium.HeadingPitchRange(
              Cesium.Math.toRadians(20.0),
              Cesium.Math.toRadians(-15.0),
              32.0,
            ),
          );
          await settleScene();
        } else if (scenario === "vector-clip-and-wireframe") {
          scene.globe.show = true;
          scene.verticalExaggeration = 2.0;
          const pos = Cesium.Cartesian3.fromDegrees(-75.0, 40.0, 5.0);
          scene.globe.clippingPolygons = new Cesium.ClippingPolygonCollection({
            polygons: [
              new Cesium.ClippingPolygon({
                positions: Cesium.Cartesian3.fromDegreesArray([
                  -75.01, 39.99, -74.99, 39.99, -74.99, 40.01, -75.01, 40.01,
                ]),
              }),
            ],
            inverse: false,
          });
          const model = scene.primitives.add(
            await Cesium.Model.fromGltfAsync({
              url: "/Apps/SampleData/models/CesiumMilkTruck/CesiumMilkTruck.glb",
              modelMatrix: Cesium.Transforms.eastNorthUpToFixedFrame(pos),
              scale: 3.0,
              debugWireframe: true,
            }),
          );
          await waitReady(model);
          viewer.camera.lookAt(
            pos,
            new Cesium.HeadingPitchRange(
              Cesium.Math.toRadians(35.0),
              Cesium.Math.toRadians(-25.0),
              35.0,
            ),
          );
          await settleScene();
        } else if (scenario === "pnts-style-and-pick") {
          scene.globe.show = false;
          scene.skyAtmosphere.show = false;
          scene.backgroundColor = Cesium.Color.BLACK.clone();
          const originPt = Cesium.Cartesian3.fromDegrees(-75.0, 40.0, 100.0);
          const tileset = scene.primitives.add(
            await Cesium.Cesium3DTileset.fromUrl(
              "/__wave5_tileset/tileset.json",
              {
                modelMatrix:
                  Cesium.Transforms.eastNorthUpToFixedFrame(originPt),
              },
            ),
          );
          tileset.style = new Cesium.Cesium3DTileStyle({
            color: "color('#ffaa22')",
            pointSize: 18,
          });
          viewer.camera.lookAt(
            originPt,
            new Cesium.HeadingPitchRange(
              0.0,
              Cesium.Math.toRadians(-10.0),
              30.0,
            ),
          );
          await settleScene(() => tileset.tilesLoaded);
          const w = scene.canvas.clientWidth || 640;
          const h = scene.canvas.clientHeight || 360;
          const picked =
            typeof scene.pickAsync === "function"
              ? await scene.pickAsync(new Cesium.Cartesian2(w * 0.5, h * 0.5))
              : scene.pick(new Cesium.Cartesian2(w * 0.5, h * 0.5));
          pickDefined = picked !== undefined;
          await settleScene(() => tileset.tilesLoaded);
        }

        const activeBackend = scene.context?.rendererType ?? "unknown";
        window.__wave5Viewer = viewer;
        return {
          ok: true,
          activeBackend,
          pickDefined,
        };
      },
      { scenario: scenarioId, backend: renderer, settleFrames: SETTLE_FRAMES },
    )
    .catch((err) => ({ ok: false, error: String(err?.message ?? err) }));

  if (!setupInfo.ok) {
    await context.close();
    throw new ProbeRefusal(
      "scenario-setup-failed",
      `Scenario ${scenarioId} (${renderer}) failed: ${setupInfo.error}`,
      { scenarioId, renderer, error: setupInfo.error },
    );
  }

  const capture = await captureElement({
    page,
    selector: "canvas",
    index: 0,
    name: `${scenarioId}-${renderer}`,
    outputDirectory,
    captures,
  });
  await page
    .evaluate(() => {
      window.__wave5Viewer?.destroy();
      window.__wave5Viewer = null;
    })
    .catch(() => {});

  const decoded = decodePngRgba(capture.buffer);
  const stats = summarizeRgba(decoded.rgba);
  await context.close();
  return {
    scenarioId,
    renderer,
    activeBackend: setupInfo.activeBackend,
    pickDefined: setupInfo.pickDefined,
    stats,
    rgba: decoded.rgba,
    pageErrors,
    consoleErrors,
    gpuValidationErrors,
    pngFile: `${scenarioId}-${renderer}.png`,
  };
}

export const descriptor = {
  name: "default-parity-matrix",
  title: "Wave 5 Default Dual-Backend Parity Matrix (WebGL vs WebGPU)",
  outputSubdirectory: "default-parity-matrix",
  receiptEnvelope: "runtime",
  args: {
    extraOptions: [
      {
        flag: "--scenario",
        key: "scenario",
        kind: "string",
        default: "all",
      },
    ],
  },
  async cells({ browser, options, origin, outputDirectory, captures }) {
    const selected =
      options.scenario && options.scenario !== "all"
        ? options.scenario
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : SCENARIO_IDS;
    for (const s of selected) {
      if (!SCENARIO_IDS.includes(s)) {
        throw new ProbeRefusal(
          "unknown-scenario",
          `Unknown scenario "${s}". Valid scenarios: ${SCENARIO_IDS.join(", ")}`,
          { scenario: s },
        );
      }
    }

    const pntsAssets = buildSyntheticPntsPair();
    const cells = [];
    for (const scenarioId of selected) {
      for (const renderer of options.renderers) {
        const res = await runScenarioCell({
          browser,
          origin,
          renderer,
          scenarioId,
          outputDirectory,
          captures,
          pntsAssets,
        });
        cells.push(res);
      }
    }
    return cells;
  },
  verdicts(cells) {
    const byScenario = new Map();
    for (const cell of cells) {
      let group = byScenario.get(cell.scenarioId);
      if (!group) {
        group = {};
        byScenario.set(cell.scenarioId, group);
      }
      group[cell.renderer] = cell;
    }

    const verdicts = [];
    for (const [scenarioId, group] of byScenario.entries()) {
      for (const [renderer, cell] of Object.entries(group)) {
        const nonBlank = cell.stats.nonBlackFraction > 0.005;
        const backendMatched = cell.activeBackend === cell.renderer;
        const noGpuErrors = cell.gpuValidationErrors.length === 0;
        const noPageErrors = cell.pageErrors.length === 0;
        const pickOk =
          scenarioId !== "pnts-style-and-pick" || cell.pickDefined === true;
        verdicts.push({
          id: `${scenarioId}/${renderer}`,
          claim: `${scenarioId} renders cleanly on ${renderer} (no silent fallback, 0 GPU validation errors)`,
          activeBackend: cell.activeBackend,
          nonBlankFraction: Number(cell.stats.nonBlackFraction.toFixed(4)),
          gpuValidationErrors: cell.gpuValidationErrors.length,
          pageErrors: cell.pageErrors.length,
          pickDefined: cell.pickDefined,
          pass:
            nonBlank && backendMatched && noGpuErrors && noPageErrors && pickOk,
        });
      }
      if (group.webgl && group.webgpu) {
        const mae = compareRgba(group.webgl.rgba, group.webgpu.rgba);
        verdicts.push({
          id: `${scenarioId}/parity`,
          claim: `${scenarioId} WebGL vs WebGPU visual parity (MAE <= 0.25)`,
          meanAbsDiff: Number(mae.toFixed(4)),
          pass: mae <= 0.25,
        });
      }
    }
    return verdicts;
  },
  receipt(cells, context) {
    const cleanCells = cells.map(({ rgba: _rgba, ...rest }) => rest);
    const passed = (context.verdicts ?? []).filter((v) => v.pass).length;
    const total = (context.verdicts ?? []).length;
    console.log(
      `[default-parity-matrix] ${passed}/${total} verdicts passed across ${cleanCells.length} cells.`,
    );
    for (const v of context.verdicts ?? []) {
      console.log(
        `  [${v.pass ? "PASS" : "FAIL"}] ${v.id}${v.meanAbsDiff !== undefined ? ` mae=${v.meanAbsDiff}` : ` nonBlank=${v.nonBlankFraction} gpuErr=${v.gpuValidationErrors}`}`,
      );
    }
    return {
      schemaVersion: 1,
      generatedAt: context.generatedAt,
      cells: cleanCells,
      verdicts: context.verdicts ?? [],
    };
  },
  summary(receipt) {
    const passed = (receipt.verdicts ?? []).filter((v) => v.pass).length;
    const total = (receipt.verdicts ?? []).length;
    return [
      "# Wave 5 Default Parity Matrix",
      "",
      `Generated: ${receipt.generatedAt}`,
      "",
      `Verdicts: ${passed}/${total} passed`,
      "",
    ].join("\n");
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
