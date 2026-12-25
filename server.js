import fs from "fs";
import path from "path";
import { performance } from "perf_hooks";
import { fileURLToPath, URL } from "url";

import chokidar from "chokidar";
import compression from "compression";
import express from "express";
import yargs from "yargs";

import ContextCache from "./scripts/ContextCache.js";
import createRoute from "./scripts/createRoute.js";

import { getWorkspaces } from "./scripts/build-utilities.js";
import {
  createCombinedSpecList,
  buildCesium,
  glslToJavaScript,
  wgslToJavaScript,
} from "./scripts/build.js";

/** @import {BuildContext} from "esbuild"; */
/** @import {CesiumBundles, Workspace} from "./scripts/build-utilities.js"; */

const outputDirectory = path.join("Build", "CesiumDev");
const builtOutputDirectory = path.join("Build", "CesiumUnminified");

// Keep this decision free of server startup so its provenance contract can be
// tested without building bundles or binding a port.
export function resolveCesiumArtifact({
  serveBuilt = false,
  production = false,
  developmentDirectory = outputDirectory,
  builtDirectory = builtOutputDirectory,
  existsSync = fs.existsSync,
} = {}) {
  if (serveBuilt) {
    if (!existsSync(builtDirectory)) {
      throw new Error(
        `Cannot serve the built artifact: directory "${builtDirectory}" does not exist. Run "npx gulp build" first.`,
      );
    }

    const bundlePath = path.join(builtDirectory, "Cesium.js");
    if (!existsSync(bundlePath)) {
      throw new Error(
        `Cannot serve the built artifact: "${bundlePath}" is missing from directory "${builtDirectory}". Run "npx gulp build" first.`,
      );
    }

    return {
      directory: builtDirectory,
      generateDevelopmentBuild: false,
      label: "built artifact",
    };
  }

  if (production) {
    return {
      directory: builtDirectory,
      generateDevelopmentBuild: false,
      label: "built artifact",
    };
  }

  return {
    directory: developmentDirectory,
    generateDevelopmentBuild: true,
    label: "development build artifact",
  };
}

/**
 * The package bundles the development server builds when a page asks for them:
 * one per generated or hand-maintained barrel. A page that loads
 * Source/Cesium.js through an import map requests each module that file names,
 * the engine's `index-wgsl.js` beside its `index.js`.
 *
 * @param {Record<string, CesiumBundles>} packages The bundles of each published workspace, keyed by workspace name.
 * @returns {{workspace: string, file: string, context: BuildContext}[]}
 */
export function packageBundleRoutes(packages) {
  return Object.entries(packages).flatMap(([workspace, { esm, wgsl }]) =>
    [
      { workspace, file: "index.js", context: esm },
      { workspace, file: "index-wgsl.js", context: wgsl },
    ].filter(({ context }) => context !== undefined),
  );
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

async function parseArguments() {
  return yargs(process.argv)
    .options({
      port: {
        default: 8080,
        description: "Port to listen on.",
      },
      sandcastlePort: {
        default: 8081,
        description:
          "Port for the Sandcastle mirror server (main port + 1 by convention).",
      },
      public: {
        type: "boolean",
        description: "Run a public server that listens on all interfaces.",
      },
      devUi: {
        type: "boolean",
        description:
          "Print the CesiumViewer URL that enables the renderer switcher and FPS toggle.",
      },
      production: {
        type: "boolean",
        description: "If true, skip build step and serve existing built files.",
      },
      "serve-built": {
        type: "boolean",
        description:
          "Serve Build/CesiumUnminified from a prior npx gulp build. Can also be set via CESIUM_SERVE_BUILT=1.",
      },
      embeddings: {
        type: "boolean",
        default: true,
        description:
          "Generate Sandcastle semantic search embeddings. Pass --no-embeddings to skip. Can also be set via SANDCASTLE_NO_EMBEDDINGS=1.",
      },
    })
    .help().argv;
}

const argv = isMainModule ? await parseArguments() : {};
const serveBuilt =
  isMainModule && (argv.serveBuilt || Boolean(process.env.CESIUM_SERVE_BUILT));
const artifactConfiguration = isMainModule
  ? resolveCesiumArtifact({
      serveBuilt,
      production: argv.production,
    })
  : undefined;

// These functions will not exist in the production zip file but they also won't be run
const { getSandcastleConfig, buildSandcastleGallery, buildSandcastleApp } =
  artifactConfiguration?.generateDevelopmentBuild
    ? await import("./scripts/buildSandcastle.js")
    : {};

// The CesiumViewer builds its renderer switcher and FPS toggle only when this
// parameter is present; a bare viewer URL carries the upstream chrome.
const DEV_UI_VIEWER_PATH = "/Apps/CesiumViewer/index.html?devUi=true";

/**
 * Formats the time elapsed since the given start time in seconds.
 * @private
 * @param {number} start The start time in milliseconds.
 * @returns {number} The time since the start in seconds, rounded to the nearest tenth.
 */
function formatTimeSinceInSeconds(start) {
  return Math.ceil((performance.now() - start) / 100) / 10;
}

/**
 * Bundles for the CesiumJS development build. Fields are narrowed to BuildContext since
 * incremental:true guarantees live contexts here rather than one-off BuildResults.
 * @typedef {object} DevelopmentBuildContexts
 * @property {BuildContext} esm
 * @property {BuildContext} iife
 * @property {BuildContext} [iifeWorkers]
 * @property {BuildContext} workers
 * @property {BuildContext} specs
 * @property {BuildContext} testWorkers
 * @property {Record<string, CesiumBundles>} packages Bundles for each published workspace package, keyed by workspace name.
 * @property {Record<string, (() => Promise<string>) | undefined>} packageIndexWriters What writes the index.js of each published workspace whose index.js is generated, keyed by workspace name.
 */

/**
 * Returns CesiumJS bundles configured for development.
 *
 * @returns {Promise<DevelopmentBuildContexts>} The bundles.
 */
async function generateDevelopmentBuild() {
  const startTime = performance.now();

  const workspaces = getWorkspaces(true);

  /** @type {Record<string, CesiumBundles>} */
  const packageContexts = {};
  /** @type {Record<string, (() => Promise<string>) | undefined>} */
  const packageIndexWriters = {};
  for (let i = 0; i < workspaces.length; i++) {
    const workspace = workspaces[i];
    console.log(
      `[${i + 1}/${workspaces.length + 1}] Building @cesium/${workspace}...`,
    );
    const buildName = `build${workspace.charAt(0).toUpperCase()}${workspace.slice(1)}`;
    const packageModule = await import(
      `./packages/${workspace}/scripts/build.js`
    );
    packageIndexWriters[workspace] = packageModule.writeIndexJs;
    packageContexts[workspace] = await packageModule[buildName]({
      incremental: true,
      minify: false,
      write: false,
    });
  }

  // Build CesiumJS and save returned contexts for rebuilding upon request
  console.log(
    `[${workspaces.length + 1}/${workspaces.length + 1}] Building CesiumJS...`,
  );
  const contexts = await buildCesium({
    iife: true,
    incremental: true,
    minify: false,
    node: false,
    outputDirectory: outputDirectory,
    removePragmas: false,
    sourcemap: true,
    write: false,
  });

  console.log(
    `Cesium built in ${formatTimeSinceInSeconds(startTime)} seconds.`,
  );

  // Cast needed because the upstream build functions type their bundles loosely,
  // but passing incremental:true above guarantees BuildContext instances here.
  return /** @type {DevelopmentBuildContexts} */ ({
    ...contexts,
    packages: packageContexts,
    packageIndexWriters: packageIndexWriters,
  });
}

// Delay execution of the callback until a short time has elapsed since it was last invoked, preventing
// calls to the same function in quick succession from triggering multiple builds.
const throttleDelay = 500;
/** @param {() => Promise<void>} callback */
const throttle = (callback) => {
  /** @type {NodeJS.Timeout|undefined} */
  let timeout;
  return () =>
    new Promise((resolve) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      timeout = setTimeout(() => {
        resolve(callback());
      }, throttleDelay);
    });
};

(async function () {
  if (!isMainModule) {
    return;
  }

  const gzipHeader = Buffer.from("1F8B08", "hex");
  const production = argv.production;

  console.log(
    `Serving ${artifactConfiguration.label} from ${artifactConfiguration.directory}.`,
  );

  /** @type {DevelopmentBuildContexts|undefined} */
  let contexts;
  if (artifactConfiguration.generateDevelopmentBuild) {
    contexts = await generateDevelopmentBuild();
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    if (
      buildSandcastleApp &&
      !fs.existsSync(path.join(__dirname, "/Apps/Sandcastle2/index.html"))
    ) {
      // Sandcastle takes a bit of time to build and is unlikely to change often
      // Only build it when we detect it doesn't exist to save on dev time
      console.log("Building Sandcastle...");
      const startTime = performance.now();
      const noEmbeddings =
        !argv.embeddings || !!process.env.SANDCASTLE_NO_EMBEDDINGS;
      await buildSandcastleApp({
        outputToBuildDir: false,
        includeDevelopment: true,
        outerOrigin: `http://localhost:${argv.port}`,
        innerOrigin: `http://localhost:${argv.sandcastlePort}`,
        generateEmbeddings: noEmbeddings ? false : undefined,
      });
      console.log(
        `Sandcastle built in ${formatTimeSinceInSeconds(startTime)} seconds.`,
      );
    }
  }

  const app = express();

  app.use(function (req, res, next) {
    // *NOTE* Any changes you make here must be mirrored in web.config.
    /** @type {Record<string, string>} */
    const extensionToMimeType = {
      ".czml": "application/json",
      ".json": "application/json",
      ".geojson": "application/json",
      ".topojson": "application/json",
      ".wasm": "application/wasm",
      ".ktx2": "image/ktx2",
      ".gltf": "model/gltf+json",
      ".bgltf": "model/gltf-binary",
      ".glb": "model/gltf-binary",
      ".b3dm": "application/octet-stream",
      ".pnts": "application/octet-stream",
      ".i3dm": "application/octet-stream",
      ".cmpt": "application/octet-stream",
      ".geom": "application/octet-stream",
      ".vctr": "application/octet-stream",
      ".glsl": "text/plain",
    };
    const extension = path.extname(req.url);
    if (extensionToMimeType[extension]) {
      res.contentType(extensionToMimeType[extension]);
    }
    next();
  });

  app.use(compression());
  //eslint-disable-next-line no-unused-vars
  app.use(function (req, res, next) {
    res.header("Access-Control-Allow-Origin", "*");
    res.header(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept",
    );
    next();
  });

  /**
   * Checks whether the requested file is gzip-compressed and sets the Content-Encoding header accordingly.
   * @param {express.Request} req The incoming request.
   * @param {express.Response} res The outgoing response.
   * @param {express.NextFunction} next Callback to pass control to the next handler.
   */
  function checkGzipAndNext(req, res, next) {
    const baseURL = `${req.protocol}://${req.headers.host}/`;
    const reqUrl = new URL(req.url, baseURL);
    const filePath = reqUrl.pathname.substring(1);

    const readStream = fs.createReadStream(filePath, { start: 0, end: 2 });
    //eslint-disable-next-line no-unused-vars
    readStream.on("error", function (err) {
      next();
    });

    readStream.on("data", function (/** @type {Buffer} */ chunk) {
      if (chunk.equals(gzipHeader)) {
        res.header("Content-Encoding", "gzip");
      }
      next();
    });
  }

  const knownTilesetFormats = [
    /\.b3dm/,
    /\.pnts/,
    /\.i3dm/,
    /\.cmpt/,
    /\.glb/,
    /\.geom/,
    /\.vctr/,
    /\.subtree/,
    /tileset.*\.json$/,
  ];
  app.get(knownTilesetFormats, checkGzipAndNext);

  if (artifactConfiguration.generateDevelopmentBuild) {
    if (!contexts) {
      throw new Error("Development build contexts were not initialized.");
    }
    // iife:true was passed to buildCesium above, so iifeWorkers is always built.
    if (!contexts.iifeWorkers) {
      throw new Error("Development build did not produce iifeWorkers.");
    }
    const iifeWorkersCache = new ContextCache(contexts.iifeWorkers);
    const iifeCache = createRoute(
      app,
      "Build/CesiumUnminified/Cesium.js",
      "/Build/CesiumUnminified/Cesium.js{.map}",
      contexts.iife,
      [iifeWorkersCache],
    );
    const esmCache = createRoute(
      app,
      "Build/CesiumUnminified/index.js",
      "/Build/CesiumUnminified/index.js{.map}",
      contexts.esm,
    );
    const workersCache = createRoute(
      app,
      "Build/CesiumUnminified/Workers/*",
      "/Build/CesiumUnminified/Workers/*file.js",
      contexts.workers,
    );
    const testWorkersCache = createRoute(
      app,
      "TestWorkers/*",
      "/Build/Specs/TestWorkers/*file",
      contexts.testWorkers,
    );
    const specsCache = createRoute(
      app,
      "Specs/*",
      "/Build/Specs/*file",
      contexts.specs,
    );
    const glslAndWgslWatcher = chokidar.watch(
      "packages/engine/Source/Shaders",
      {
        ignored: (filePath, stats) => {
          if (!stats?.isFile()) {
            return false;
          }
          return !filePath.endsWith(".glsl") && !filePath.endsWith(".wgsl");
        },
        ignoreInitial: true,
      },
    );
    /** @type {Record<string, ContextCache[]>} */
    const packageBundleCaches = {};
    glslAndWgslWatcher.on("all", async function (event, filePath) {
      if (filePath?.endsWith(".wgsl")) {
        await wgslToJavaScript(false, "Build/minifyShaders.state", "engine");
      } else {
        await glslToJavaScript(false, "Build/minifyShaders.state", "engine");
      }
      await shadersRewritten(event, "engine");
    });
    /** @param {string} workspace */
    function clearPackageCaches(workspace) {
      packageBundleCaches[workspace]?.forEach((cache) => cache.clear());
    }
    /** @param {string} workspace */
    function clearCachesOf(workspace) {
      clearTopLevelCaches();
      clearPackageCaches(workspace);
      specsCache.clear();
    }
    /**
     * A shader that came or went changes the modules the barrel lists.
     * @param {string} event The watcher's event name.
     * @param {string} workspace
     */
    async function shadersRewritten(event, workspace) {
      if (event !== "change") {
        await contexts.packageIndexWriters[workspace]?.();
      }
      clearCachesOf(workspace);
    }
    function clearTopLevelCaches() {
      esmCache.clear();
      iifeCache.clear();
      workersCache.clear();
      iifeWorkersCache.clear();
    }

    const workspaces = getWorkspaces(true);

    for (const { workspace, file, context } of packageBundleRoutes(
      contexts.packages,
    )) {
      const cache = createRoute(
        app,
        `packages/${workspace}/Build/Unminified/${file}`,
        `/packages/${workspace}/Build/Unminified/${file}{.map}`,
        context,
      );
      (packageBundleCaches[workspace] ??= []).push(cache);
    }

    for (const workspace of workspaces) {
      if (
        workspace !== "engine" &&
        fs.existsSync(`packages/${workspace}/Source/Shaders`)
      ) {
        const glslWatcher = chokidar.watch(
          `packages/${workspace}/Source/Shaders`,
          {
            ignored: (filePath, stats) => {
              return !!stats?.isFile() && !filePath.endsWith(".glsl");
            },
            ignoreInitial: true,
          },
        );
        glslWatcher.on("all", async (event) => {
          await glslToJavaScript(
            false,
            "Build/minifyShaders.state",
            /** @type {Workspace} */ (workspace),
          );
          await shadersRewritten(event, workspace);
        });
      }

      const writeIndexJs = contexts.packageIndexWriters[workspace];
      /** @type {string[]} */
      const watchedPaths = [`packages/${workspace}/Source`];
      // A hand-maintained index.js isn't regenerated from Source, so watch it directly.
      if (!writeIndexJs) {
        watchedPaths.push(`packages/${workspace}/index.js`);
      }
      const sourceWatcher = chokidar.watch(watchedPaths, {
        ignored: [
          `packages/${workspace}/Source/Shaders`,
          `packages/${workspace}/Source/ThirdParty`,
          (filePath, stats) => {
            return (
              !!stats?.isFile() &&
              !filePath.endsWith(".js") &&
              !filePath.endsWith(".ts")
            );
          },
        ],
        ignoreInitial: true,
      });
      sourceWatcher.on("all", async () => {
        clearCachesOf(workspace);
        if (writeIndexJs) {
          await writeIndexJs();
          // A bundle built in the meantime took the old barrel.
          clearCachesOf(workspace);
        }
      });
    }

    chokidar
      .watch(["Specs/TestWorkers/*.js"], { ignoreInitial: true })
      .on("all", () => testWorkersCache.clear());

    const specWatcher = chokidar.watch(
      [
        ...workspaces.map((workspace) => `packages/${workspace}/Specs`),
        "Specs",
      ],
      {
        ignored: [
          ...workspaces.map(
            (workspace) => `packages/${workspace}/Specs/SpecList.js`,
          ),
          "Specs/SpecList.js",
          "Specs/e2e",
          (path, stats) => {
            return !!stats?.isFile() && !path.endsWith("Spec.js");
          },
        ],
        ignoreInitial: true,
      },
    );
    specWatcher.on("all", async (event) => {
      if (event === "add" || event === "unlink") {
        await createCombinedSpecList();
      }

      specsCache.clear();
    });

    if (!production && getSandcastleConfig && buildSandcastleGallery) {
      const { configPath, root, gallery } = await getSandcastleConfig();
      const baseDirectory = path.relative(root, path.dirname(configPath));
      const galleryFiles = gallery.files.map((/** @type {string} */ pattern) =>
        path.join(baseDirectory, pattern),
      );
      const galleryWatcher = chokidar.watch(galleryFiles, {
        ignoreInitial: true,
      });

      galleryWatcher.on(
        "all",
        throttle(async () => {
          const startTime = performance.now();
          const noEmbeddings =
            !argv.embeddings || !!process.env.SANDCASTLE_NO_EMBEDDINGS;
          try {
            await buildSandcastleGallery({
              includeDevelopment: true,
              generateEmbeddings: noEmbeddings ? false : undefined,
            });
            console.log(
              `Gallery built in ${formatTimeSinceInSeconds(startTime)} seconds.`,
            );
          } catch (e) {
            console.error(e);
          }
        }),
      );
    }

    // Serve any static files starting with "Build/CesiumUnminified" from the
    // development build instead. That way, previous build output is preserved
    // while the latest is being served
    app.use(
      "/Build/CesiumUnminified",
      express.static(artifactConfiguration.directory),
    );
  } else if (serveBuilt) {
    app.use(
      "/Build/CesiumUnminified",
      express.static(artifactConfiguration.directory),
    );
  }

  // Dev-only same-origin proxy for the weather-data ingest (live OGC API-EDR and
  // friends). The browser fetches an external open-weather feed via
  // `/proxy?url=<encoded>` from the app's own origin, so CORS on the upstream
  // can't block it. ALLOWLISTED to a few known public weather hosts — this is
  // NOT an open proxy, and it only exists on the dev server (never shipped).
  // See migration_doc/WEATHER_DATA_INGEST_ROADMAP.md + Scene/Weather/EdrWeatherSource.
  const WEATHER_PROXY_ALLOW = [
    "data-api.mdl.nws.noaa.gov",
    "edr-api-c.mdl.nws.noaa.gov",
    "api.weather.gc.ca",
    "geo.weather.gc.ca",
    "aviationweather.gov",
  ];
  app.get("/proxy", async function (req, res) {
    const target = req.query.url;
    if (typeof target !== "string" || !/^https?:\/\//i.test(target)) {
      res
        .status(400)
        .json({ error: "proxy: ?url= must be an absolute http(s) URL" });
      return;
    }
    let host;
    try {
      host = new URL(target).host;
    } catch {
      res.status(400).json({ error: "proxy: malformed url" });
      return;
    }
    const allowed = WEATHER_PROXY_ALLOW.some(
      (h) => host === h || host.endsWith(`.${h}`),
    );
    if (!allowed) {
      res.status(403).json({ error: `proxy: host not allowlisted: ${host}` });
      return;
    }
    try {
      const upstream = await fetch(target, {
        signal: AbortSignal.timeout(25000),
        headers: { Accept: req.headers.accept || "application/json" },
      });
      res.status(upstream.status);
      const ct = upstream.headers.get("content-type");
      if (ct) {
        res.set("content-type", ct);
      }
      res.set("access-control-allow-origin", "*");
      res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      res
        .status(502)
        .json({ error: `proxy upstream failed: ${String(e?.message ?? e)}` });
    }
  });

  // Dev-only mock OGC API-EDR endpoint (Weather Phase 3 — offline pipeline test).
  // Serves the committed CoverageJSON fixture for ANY `/mock-edr/...` path, so a
  // probe can point `new EdrWeatherSource({ baseUrl: "<origin>/mock-edr", ... })`
  // at it — `buildUrl` appends `/collections/<id>/cube?...`, all of which this
  // route ignores and answers with the fixture. This proves the EDR fetch ->
  // CoverageJSON parse -> packer -> weatherTex -> clouds chain WITHOUT the live
  // (CORS-uncertain, dev-lab) network, which retroactively completes Phase 1's
  // end-to-end verification. Never shipped (dev server only).
  //eslint-disable-next-line no-unused-vars
  app.get(/^\/mock-edr(\/.*)?$/, function (req, res) {
    const fixturePath = path.resolve(
      "Tools/visual-regression/fixtures/edr-cube-tcc.json",
    );
    res.set("access-control-allow-origin", "*");
    res.set("content-type", "application/prs.coverage+json");
    res.sendFile(fixturePath, function (err) {
      if (err) {
        res
          .status(500)
          .json({ error: `mock-edr: fixture read failed: ${String(err)}` });
      }
    });
  });

  // Dev-only mock METAR endpoint (Weather Phase 3 — Batch 425). Serves the
  // committed station-obs fixture for ANY `/mock-metar/...` path so a probe can
  // point `new MetarWeatherSource({ url: "<origin>/mock-metar" })` at it and
  // exercise the parse + IDW rasterize + full-RGBA pack chain WITHOUT the live
  // (CORS-uncertain) aviationweather.gov feed. Never shipped (dev server only).
  //eslint-disable-next-line no-unused-vars
  app.get(/^\/mock-metar(\/.*)?$/, function (req, res) {
    const fixturePath = path.resolve(
      "Tools/visual-regression/fixtures/metar-stations.json",
    );
    res.set("access-control-allow-origin", "*");
    res.set("content-type", "application/json");
    res.sendFile(fixturePath, function (err) {
      if (err) {
        res
          .status(500)
          .json({ error: `mock-metar: fixture read failed: ${String(err)}` });
      }
    });
  });

  // Dev-only mock OGC API-Coverages (MSC GeoMet / "WCS") endpoint (Weather Phase
  // 3 — Batch 425). Serves the committed CoverageJSON coverage fixture for ANY
  // `/mock-wcs/...` path so a probe can point a `WcsCoveragesWeatherSource` at it
  // — `buildUrl` appends `/collections/<id>/coverage?...`, which this route
  // ignores and answers with the fixture. Proves the OGC Coverages fetch ->
  // CoverageJSON parse (shared with EDR) -> packer -> clouds chain WITHOUT the
  // live (CORS-uncertain) network. Never shipped (dev server only).
  //eslint-disable-next-line no-unused-vars
  app.get(/^\/mock-wcs(\/.*)?$/, function (req, res) {
    const fixturePath = path.resolve(
      "Tools/visual-regression/fixtures/wcs-coverage.json",
    );
    res.set("access-control-allow-origin", "*");
    res.set("content-type", "application/prs.coverage+json");
    res.sendFile(fixturePath, function (err) {
      if (err) {
        res
          .status(500)
          .json({ error: `mock-wcs: fixture read failed: ${String(err)}` });
      }
    });
  });

  app.use(express.static(path.resolve(".")));

  const server = app.listen(
    argv.port,
    argv.public ? undefined : "localhost",
    function () {
      const address = server.address();
      const port = typeof address === "string" ? undefined : address?.port;
      if (argv.public) {
        console.log(
          `Cesium development server running publicly.  Connect to http://localhost:${port}/`,
        );
      } else {
        console.log(
          `Cesium development server running locally.  Connect to http://localhost:${port}/`,
        );
      }
      if (argv.devUi) {
        // Printed from the listen callback so the URL follows the build
        // output rather than racing ahead of it.
        console.log(
          `CesiumViewer with the development UI: http://localhost:${port}${DEV_UI_VIEWER_PATH}`,
        );
      }
    },
  );

  server.on("error", function (/** @type {NodeJS.ErrnoException} */ e) {
    if (e.code === "EADDRINUSE") {
      console.log(
        `Error: Port ${argv.port} is already in use, select a different port.`,
      );
      console.log(`Example: node server.js --port ${argv.port + 1}`);
    } else if (e.code === "EACCES") {
      console.log(
        `Error: This process does not have permission to listen on port ${argv.port}.`,
      );
      if (argv.port < 1024) {
        console.log("Try a port number higher than 1024.");
      }
    }

    throw e;
  });

  server.on("close", function () {
    console.log("Cesium development server stopped.");
  });

  const sandcastleServer = app.listen(
    argv.sandcastlePort,
    "localhost",
    function () {
      // This "mirror" server runs on a separate port to create origin separation between
      // the main Sandcastle app and the viewer page for security
      // We use the same express `app` to reuse the auto re-building of assets when the source changes
      console.log(
        `Sandcastle mirror server running on port ${argv.sandcastlePort}`,
      );
    },
  );

  sandcastleServer.on(
    "error",
    function (/** @type {NodeJS.ErrnoException} */ e) {
      if (e.code === "EADDRINUSE") {
        console.log(
          `Error: Port ${argv.sandcastlePort} is already in use, please free it and try again`,
        );
      } else if (e.code === "EACCES") {
        console.log(
          `Error: This process does not have permission to listen on port ${argv.sandcastlePort}.`,
        );
      }

      throw e;
    },
  );

  sandcastleServer.on("close", function () {
    console.log("Sandcastle mirror server stopped.");
  });

  let isFirstSig = true;
  process.on("SIGINT", function () {
    if (isFirstSig) {
      console.log("\nCesium development servers shutting down.");

      if (artifactConfiguration.generateDevelopmentBuild) {
        if (!contexts) {
          throw new Error("Development build contexts were not initialized.");
        }
        contexts.esm.dispose();
        contexts.iife.dispose();
        contexts.workers.dispose();
        contexts.specs.dispose();
        contexts.testWorkers.dispose();
      }

      server.close(() => {
        sandcastleServer.close(() => process.exit(0));
      });

      isFirstSig = false;
    } else {
      throw new Error("Cesium development server force kill.");
    }
  });
})();
