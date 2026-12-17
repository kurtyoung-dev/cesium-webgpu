import {
  writeFileSync,
  copyFileSync,
  readFileSync,
  existsSync,
  globSync,
  mkdirSync,
} from "fs";
import { readFile, rm, writeFile } from "fs/promises";
import { join, basename, resolve, dirname } from "path";
import { exec, execSync } from "child_process";
import { createRequire } from "module";
import { finished } from "stream/promises";

import gulp from "gulp";
import open from "open";
import karma from "karma";
import yargs from "yargs";
import { build as esbuild } from "esbuild";
import { createInstrumenter } from "istanbul-lib-instrument";
import { Extractor, ExtractorConfig } from "@microsoft/api-extractor";
import { format as formatWithPrettier, resolveConfig } from "prettier";

import { buildCore } from "./packages/core/scripts/build.js";
import { buildGltf } from "./packages/gltf/scripts/build.js";
import {
  createCoverageFilter,
  defaultESBuildOptions,
  getWorkspaces,
} from "./scripts/build-utilities.js";
import {
  IncludeNameZeroMatchError,
  runKarmaTestServer,
  strictKarmaResultConfig,
} from "./scripts/karmaTestRun.js";
import { resolveDefaultBrowsers } from "./scripts/karmaDefaultBrowsers.js";

import {
  buildCesium,
  buildCombinedSpecBundle,
  buildEngine,
  buildWidgets,
  buildWorkspaceSpecBundle,
  buildTestWorkers,
  glslToJavaScript,
  wgslToJavaScript,
  copyVariantSharedAssets,
  startCesiumWatchBuild,
  getCesiumReexports,
} from "./scripts/build.js";
import { planSpecTestLane } from "./scripts/specTestLanePlan.js";
import { readNeedsShimList } from "./scripts/readNeedsShimList.js";

/** @import { Plugin } from "esbuild"; */
/** @import { FilePattern } from "karma"; */
/** @import { Workspace } from "./scripts/build-utilities.js"; */

// Determines the scope of the workspace packages. If the scope is set to cesium, the workspaces should be @cesium/engine.
// This should match the scope of the dependencies of the root level package.json.
const scope = "cesium";

const require = createRequire(import.meta.url);
const packageJson = require("./package.json");
let version = packageJson.version;
if (/\.0$/.test(version)) {
  version = version.substring(0, version.length - 2);
}
const karmaConfigFile = resolve("./Specs/karma.conf.cjs");

/**
 * Strips the "@cesium/" scope and/or "packages/" prefix from a user-supplied --workspace CLI argument.
 * @param {string} workspace e.g. "@cesium/engine", "packages/engine", or "engine".
 * @returns {string} The bare workspace directory name, e.g. "engine".
 */
function normalizeWorkspaceArg(workspace) {
  return workspace.replace(`@${scope}/`, "").replace(`packages/`, "");
}

/**
 * Loads the karma runtime-asset file patterns a workspace declares it needs at
 * test time (e.g. widgets needs engine's Workers/Assets/ThirdParty/CSS).
 * Workspaces that don't need any simply don't export this.
 * @param {string} workspace The workspace directory name, e.g. "engine" or "widgets".
 * @returns {Promise<FilePattern[]>}
 */
async function getRuntimeTestAssetFiles(workspace) {
  const { runtimeTestAssetFiles } = await import(
    `./packages/${workspace}/scripts/build.js`
  );
  return runtimeTestAssetFiles ?? [];
}

const devDeployUrl = process.env.DEPLOYED_URL;

// Command line arguments read by the gulp tasks in this file.
const argv = yargs(process.argv)
  .options({
    all: { type: "boolean" },
    browsers: { type: "string", description: "Comma-separated browser names" },
    buildVersion: { type: "string" },
    debug: { type: "boolean" },
    debugCanvasHeight: { type: "number" },
    debugCanvasWidth: { type: "number" },
    exclude: { type: "string" },
    failTaskOnError: { type: "boolean" },
    grep: { type: "string" },
    include: { type: "string" },
    includeName: { type: "string" },
    message: { type: "string" },
    minify: { type: "boolean" },
    node: { type: "boolean" },
    private: { type: "boolean" },
    production: { type: "boolean" },
    release: { type: "boolean" },
    removePragmas: { type: "boolean" },
    sourcemap: { type: "boolean" },
    status: { type: "string" },
    suppressPassed: { type: "boolean" },
    verbose: { type: "boolean" },
    webglStub: { type: "boolean" },
    webglValidation: { type: "boolean" },
    workspace: { type: "string" },
  })
  .parseSync();
const verbose = argv.verbose;

/**
 * TypeScript projects (directories containing tsconfig.json) that are NOT
 * already listed as workspaces. Included when running `npm run tsc`.
 */
const nonWorkspaceTsProjects = ["packages/sandcastle/gallery"];

export async function build() {
  // Configure build options from command line arguments.
  const minify = argv.minify ?? false;
  const removePragmas = argv.removePragmas ?? false;
  const sourcemap = argv.sourcemap ?? true;
  const node = argv.node ?? true;

  // Convert GLSL shaders to JS modules before bundling. The
  // generated `.js` siblings of every `.glsl` file are gitignored
  // (build outputs), so on a fresh checkout (CI, new clone) the
  // imports `../Shaders/BufferPointMaterialVS.js` etc. don't exist
  // until this runs. Skipping it makes `tsc` fail with TS2307 even
  // though the WebGPU-side WGSL conversion below is unrelated.
  console.log("Converting GLSL shaders to JavaScript modules...");
  await glslToJavaScript(minify, "Build/minifyShaders.state", "engine");

  // Convert WGSL shaders to JS modules before bundling
  console.log("Converting WGSL shaders to JavaScript modules...");
  await wgslToJavaScript(minify, "Build/minifyShaders.state", "engine");

  const buildOptions = {
    iife: true,
    minify: minify,
    removePragmas: removePragmas,
    sourcemap: sourcemap,
    node: node,
    externalWorkers: Boolean(argv["external-workers"] ?? argv.externalWorkers),
    // buildCesium regenerates the GLSL modules in the flavour converted above.
    glslMinify: minify,
  };
  const packageBuildOptions = { minify: minify };

  // Configure build target.
  const workspace = argv.workspace ? argv.workspace : undefined;

  if (workspace === `@${scope}/core`) {
    return buildCore(packageBuildOptions);
  } else if (workspace === `@${scope}/gltf`) {
    return buildGltf(packageBuildOptions);
  } else if (workspace === `@${scope}/engine`) {
    return buildEngine(packageBuildOptions);
  } else if (workspace === `@${scope}/widgets`) {
    return buildWidgets(packageBuildOptions);
  }

  await buildCore(packageBuildOptions);
  await buildGltf(packageBuildOptions);
  await buildEngine(packageBuildOptions);
  await buildWidgets(packageBuildOptions);
  await buildCesium(buildOptions);
}
export default build;

export const buildWatch = gulp.series(build, async function buildWatch() {
  const minify = argv.minify ? argv.minify : false;
  const removePragmas = argv.removePragmas ? argv.removePragmas : false;
  const sourcemap = argv.sourcemap ? argv.sourcemap : true;

  // An incremental build rewrites its output, the combined spec bundle and the
  // test workers on every change without stamping, so it removes their records
  // when it starts and again before every rewrite: the next `gulp test`
  // rebuilds instead of trusting them, even after a build that stamped them
  // while the watch was running.
  const watch = await startCesiumWatchBuild({
    minify: minify,
    removePragmas: removePragmas,
    sourcemap: sourcemap,
  });

  gulp.watch(["packages/engine/Source/Shaders/**/*.glsl"], watch.rebuildGlsl);

  // Watch WGSL shader files for WebGPU
  gulp.watch(
    ["packages/engine/Source/Shaders/WebGPU/**/*.wgsl"],
    watch.rebuildWgsl,
  );

  gulp.watch(
    [
      "packages/core/Source/**/*.js",
      "packages/gltf/Source/**/*.js",
      "packages/engine/Source/**/*.js",
      "packages/engine/Source/**/*.ts",
      "packages/widgets/Source/**/*.js",
      "!packages/engine/Source/Shaders/**",
    ],
    watch.rebuildSources,
  );

  gulp.watch(
    [
      "packages/core/Specs/**/*Spec.js",
      "packages/gltf/Specs/**/*Spec.js",
      "packages/engine/Specs/**/*Spec.js",
      "packages/widgets/Specs/**/*Spec.js",
    ],
    {
      events: ["add", "unlink"],
    },
    watch.rebuildSpecList,
  );

  gulp.watch(
    [
      "packages/core/Specs/**/*Spec.js",
      "packages/gltf/Specs/**/*Spec.js",
      "packages/engine/Specs/**/*Spec.js",
      "packages/widgets/Specs/**/*Spec.js",
    ],
    {
      events: ["change"],
    },
    watch.rebuildSpecs,
  );

  process.on("SIGINT", async () => {
    // Free up resources
    await watch.dispose();

    process.exit(0);
  });
});
export async function buildTs() {
  /** @type {string[]} */
  let workspaces;
  if (!argv.workspace) {
    workspaces = getWorkspaces(true);
  } else if (Array.isArray(argv.workspace)) {
    workspaces = argv.workspace.map(normalizeWorkspaceArg);
  } else {
    workspaces = [normalizeWorkspaceArg(argv.workspace)];
  }

  for (const workspace of workspaces) {
    execSync(`npm run build-ts --workspace @${scope}/${workspace}`, {
      stdio: "inherit",
    });
  }

  if (!argv.workspace) {
    await generateCesiumTypeScriptDefinitions();
  }
}

/**
 * Runs tsd-jsdoc to generate the type declarations for the workspace given by
 * `--workspace`. Earlier workspaces are imported using their existing declarations.
 */
export async function runTsdJsdoc() {
  if (!argv.workspace || Array.isArray(argv.workspace)) {
    throw new Error("runTsdJsdoc requires exactly one --workspace.");
  }
  const workspace = normalizeWorkspaceArg(argv.workspace);

  /** @type {Object<string, Set<string>>} */
  const dependencyExports = {};
  const allWorkspaces = getWorkspaces(true);
  for (const dependency of allWorkspaces.slice(
    0,
    allWorkspaces.indexOf(workspace),
  )) {
    dependencyExports[dependency] = readWorkspaceExports(dependency);
  }

  await generateWorkspaceTypeScriptDefinitions(
    workspace,
    `packages/${workspace}/index.d.ts`,
    `packages/${workspace}/tsd-conf.json`,
    // The engine package needs its own Viewer circular-dependency workaround.
    workspace === "engine" ? processEngineSource : undefined,
    dependencyExports,
  );
}

export async function tsc() {
  const tscBin = require.resolve("typescript/bin/tsc");
  /** @type {string[]} */
  let projects;
  if (argv.workspace && !Array.isArray(argv.workspace)) {
    projects = [argv.workspace];
  } else if (argv.workspace) {
    projects = argv.workspace;
  } else {
    execSync(`node "${tscBin}" --project tsconfig.json`, {
      stdio: "inherit",
    });

    projects = getWorkspaces(true);
    projects.push(...nonWorkspaceTsProjects);
  }

  for (const project of projects) {
    const directory = normalizeWorkspaceArg(project);

    const tsconfigPath = `packages/${directory}/tsconfig.json`;
    if (existsSync(tsconfigPath)) {
      execSync(`node "${tscBin}" --project ${tsconfigPath}`, {
        stdio: "inherit",
      });
    }
  }
}

const filesToClean = [
  "Source/Cesium.js",
  "Source/Shaders/**/*.js",
  "Source/ThirdParty/Shaders/*.js",
  "Source/**/*.d.ts",
  "Specs/SpecList.js",
  "Specs/jasmine/**",
  "Cesium-*.zip",
  "cesium-*.tgz",
  "packages/**/*.tgz",
  // Generated WGSL→JS wrappers (source is .wgsl, .js is build output)
  "packages/engine/Source/Shaders/WebGPU/**/*.js",
  // Package-level build outputs (bundled JS, workers, specs)
  "packages/engine/Build/**",
  "packages/widgets/Build/**",
];

export async function clean() {
  await rm("Build", { recursive: true, force: true });
  const files = globSync(filesToClean);
  return Promise.all(
    files.map((file) => rm(file, { recursive: true, force: true })),
  );
}

async function clocSource() {
  let cmdLine;

  //Run cloc on primary Source files only
  const source = new Promise(function (resolve, reject) {
    cmdLine =
      "npx cloc" +
      " --quiet --progress-rate=0" +
      " packages/engine/Source/ packages/widgets/Source packages/core/Source packages/gltf/Source --exclude-dir=Assets,ThirdParty,Workers";

    exec(cmdLine, function (error, stdout, stderr) {
      if (error) {
        console.log(stderr);
        return reject(error);
      }
      console.log("Source:");
      console.log(stdout);
      resolve(undefined);
    });
  });

  //If running cloc on source succeeded, also run it on the tests.
  await source;
  return new Promise(function (resolve, reject) {
    cmdLine =
      "npx cloc" +
      " --quiet --progress-rate=0" +
      " Specs/ packages/engine/Specs packages/widgets/Specs packages/core/Specs packages/gltf/Specs --exclude-dir=Data --not-match-f=SpecList.js --not-match-f=eslint.config.js";
    exec(cmdLine, function (error, stdout, stderr) {
      if (error) {
        console.log(stderr);
        return reject(error);
      }
      console.log("Specs:");
      console.log(stdout);
      resolve(undefined);
    });
  });
}

export async function prepare() {
  // Copy Draco3D files from node_modules into Source
  copyFileSync(
    "node_modules/draco3d/draco_decoder.wasm",
    "packages/engine/Source/ThirdParty/draco_decoder.wasm",
  );
  // Copy Gaussian Splatting utilities into Source
  copyFileSync(
    "node_modules/@cesium/wasm-splats/wasm_splats_bg.wasm",
    "packages/engine/Source/ThirdParty/wasm_splats_bg.wasm",
  );
  // Copy zip.js worker and wasm files to Source/ThirdParty
  copyFileSync(
    "node_modules/@zip.js/zip.js/dist/zip-web-worker.js",
    "packages/engine/Source/ThirdParty/Workers/zip-web-worker.js",
  );
  copyFileSync(
    "node_modules/@zip.js/zip.js/dist/zip-module.wasm",
    "packages/engine/Source/ThirdParty/zip-module.wasm",
  );

  // Copy prism.js and prism.css files into Tools
  copyFileSync(
    "node_modules/prismjs/prism.js",
    "Tools/jsdoc/cesium_template/static/javascript/prism.js",
  );
  copyFileSync(
    "node_modules/prismjs/themes/prism.min.css",
    "Tools/jsdoc/cesium_template/static/styles/prism.css",
  );

  // Copy jasmine runner files into Specs
  const files = globSync(["node_modules/jasmine-core/lib/jasmine-core/**"], {
    exclude: ["node_modules/jasmine-core/lib/jasmine-core/example/**"],
  });

  const stream = gulp.src(files).pipe(gulp.dest("Specs/jasmine"));
  await finished(stream);
  return stream;
}

export async function cloc() {
  await clean();
  await clocSource();
}

//Builds the documentation
export async function buildDocs() {
  const generatePrivateDocumentation = argv.private ? "--private" : "";

  const env = Object.assign({}, process.env, {
    CESIUM_VERSION: version,
    CESIUM_PACKAGES: getWorkspaces(true),
  });
  // --private already makes jsdoc reveal @private symbols; skip hiding
  // @internal ones too in that case, so --private shows everything.
  if (!argv.private) {
    env.CESIUM_HIDE_INTERNAL = "true";
  }

  execSync(
    `npx jsdoc --configure Tools/jsdoc/conf.json --pedantic ${generatePrivateDocumentation}`,
    {
      stdio: "inherit",
      env,
    },
  );

  const stream = gulp
    .src(["Documentation/Images/**"], { encoding: false })
    .pipe(gulp.dest("Build/Documentation/Images"));

  await finished(stream);
  return stream;
}

export async function websiteRelease() {
  await buildCore({});
  await buildGltf({});
  await buildEngine({});
  await buildWidgets({});
  // Generate Build/CesiumUnminified
  await buildCesium({
    minify: false,
    removePragmas: false,
    node: false,
  });
  // Generate Build/Cesium
  await buildCesium({
    minify: true,
    removePragmas: true,
    node: false,
  });
  // Generate Build/Sandcastle/CesiumUnminified
  await buildCesium({
    minify: false,
    removePragmas: false,
    node: false,
    outputDirectory: join("Build", "Sandcastle", "CesiumUnminified"),
  });
  await buildDocs();
}

export async function buildRelease() {
  await buildCore({});
  await buildGltf({});
  await buildEngine({});
  await buildWidgets({});
  // Generate Build/CesiumUnminified — DUAL variant (default: WebGPU first)
  await buildCesium({
    development: false,
    minify: false,
    removePragmas: false,
    node: true,
    sourcemap: false,
    variant: "dual",
  });
  // Generate Build/Cesium — DUAL variant minified
  await buildCesium({
    development: false,
    minify: true,
    removePragmas: true,
    node: true,
    sourcemap: false,
    variant: "dual",
  });
}

// ─── Build-variant tasks ────────────────────────────────────────────────

const buildCesiumVariant = (variant) =>
  gulp.series(
    function buildCesiumVariantUnminified() {
      return buildCesium({
        development: false,
        minify: false,
        removePragmas: false,
        node: true,
        sourcemap: false,
        variant,
      });
    },
    function buildCesiumVariantMinified() {
      return buildCesium({
        development: false,
        minify: true,
        removePragmas: true,
        node: true,
        sourcemap: false,
        variant,
      });
    },
  );

export const buildCesiumWebGLOnly = gulp.series(
  buildCore,
  buildGltf,
  buildEngine,
  buildWidgets,
  buildCesiumVariant("webgl-only"),
);
export const buildCesiumWebGPUOnly = gulp.series(
  buildCore,
  buildGltf,
  buildEngine,
  buildWidgets,
  buildCesiumVariant("webgpu-only"),
);
export const buildCesiumDual = gulp.series(
  buildCore,
  buildGltf,
  buildEngine,
  buildWidgets,
  buildCesiumVariant("dual"),
);

const buildCesiumVariantFast = (variant) =>
  gulp.series(
    function buildCesiumVariantUnminifiedFast() {
      return buildCesium({
        development: false,
        minify: false,
        removePragmas: false,
        node: true,
        sourcemap: false,
        variant,
        skipSharedAssets: true,
      });
    },
    function buildCesiumVariantMinifiedFast() {
      return buildCesium({
        development: false,
        minify: true,
        removePragmas: true,
        node: true,
        sourcemap: false,
        variant,
        skipSharedAssets: true,
      });
    },
    function copyVariantAssets() {
      return copyVariantSharedAssets("dual", variant);
    },
  );

export const buildAllVariants = gulp.series(
  buildCore,
  buildGltf,
  buildEngine,
  buildWidgets,
  buildCesiumVariant("dual"),
  buildCesiumVariantFast("webgl-only"),
  buildCesiumVariantFast("webgpu-only"),
);

export async function release() {
  await buildRelease();
  await Promise.all([buildTs(), buildDocs()]);
}

export const postversion = async function () {
  const workspace = argv.workspace;
  if (!workspace) {
    return;
  }
  const directory = normalizeWorkspaceArg(workspace);
  const workspacePackageJson = require(`./packages/${directory}/package.json`);
  const version = workspacePackageJson.version;

  // Iterate through all package JSONs that may depend on the updated package and
  // update the version of the updated workspace.
  const packageJsons = globSync([
    "./package.json",
    "./packages/*/package.json",
  ]);
  const promises = packageJsons.map(async (packageJsonPath) => {
    const fullPackageJsonPath = resolve(packageJsonPath);
    // Ensure that we don't check the updated workspace itself.
    if (basename(dirname(packageJsonPath)) === directory) {
      return;
    }
    // Ensure that we only update workspaces where the dependency to the updated workspace already exists.
    const packageJson = JSON.parse(readFileSync(fullPackageJsonPath, "utf-8"));
    if (!Object.hasOwn(packageJson.dependencies, workspace)) {
      console.log(
        `Skipping update for ${workspace} as it is not a dependency.`,
      );
      return;
    }
    // Update the version for the updated workspace.
    packageJson.dependencies[workspace] = `^${version}`;
    await writeFile(
      fullPackageJsonPath,
      `${JSON.stringify(packageJson, undefined, 2)}\n`,
    );
  });
  return Promise.all(promises);
};

export async function deploySetVersion() {
  const buildVersion = argv.buildVersion;
  if (buildVersion) {
    // NPM versions can only contain alphanumeric and hyphen characters
    packageJson.version += `-${buildVersion.replace(/[^[0-9A-Za-z-]/g, "")}`;
    return writeFile(
      "package.json",
      `${JSON.stringify(packageJson, undefined, 2)}\n`,
    );
  }
}

export async function deployStatus() {
  const status = argv.status;
  const message = argv.message;
  const deployUrl = `${devDeployUrl}`;
  const zipUrl = `${deployUrl}Cesium-${version}.zip`;
  const npmUrl = `${deployUrl}cesium-${version}.tgz`;
  const coverageUrl = `${deployUrl}Build/Coverage/index.html`;

  return Promise.all([
    setStatus(status, deployUrl, message, "deploy / artifact: deployment"),
    setStatus(status, zipUrl, message, "deploy / artifact: zip file"),
    setStatus(status, npmUrl, message, "deploy / artifact: npm package"),
    setStatus(
      status,
      coverageUrl,
      message,
      "deploy / artifact: coverage results",
    ),
  ]);
}

/**
 * Sets a commit status on GitHub for the current deployment.
 *
 * @param {string|undefined} state The status state, e.g. "success".
 * @param {string} targetUrl The URL linked from the status.
 * @param {string|undefined} description A short description of the status.
 * @param {string} context The label that identifies the status.
 * @returns {Promise<object|undefined>} The GitHub API response, or undefined if no GITHUB_TOKEN is set.
 */
async function setStatus(state, targetUrl, description, context) {
  // skip if the environment does not have the token
  if (!process.env.GITHUB_TOKEN) {
    return;
  }

  const body = {
    state: state,
    target_url: targetUrl,
    description: description,
    context: context,
  };

  const response = await fetch(
    `https://api.github.com/repos/${process.env.GITHUB_REPO}/statuses/${process.env.GITHUB_SHA}`,
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `token ${process.env.GITHUB_TOKEN}`,
        "User-Agent": "Cesium",
      },
    },
  );

  const result = await response.json();
  return result;
}

/**
 * Generates coverage report.
 *
 * @param {object} options An object with the following properties:
 * @param {string} options.outputDirectory The output directory for the generated build artifacts.
 * @param {string} options.coverageDirectory The path where the coverage reports should be saved to.
 * @param {string} options.specList The path to the spec list for the package.
 * @param {RegExp} options.filter The filter for finding which files should be instrumented.
 * @param {boolean} [options.webglStub=false] True if WebGL stub should be used when running tests.
 * @param {boolean} [options.suppressPassed=false] True if output should be suppressed for tests that pass.
 * @param {boolean} [options.failTaskOnError=false] True if the gulp task should fail on errors in the tests.
 * @param {string} [options.workspace] The name of the workspace, if any.
 */
export async function runCoverage(options) {
  const webglStub = options.webglStub ?? false;
  const suppressPassed = options.suppressPassed ?? false;
  const failTaskOnError = options.failTaskOnError ?? false;
  const workspace = options.workspace;

  /** @type {string[]} */
  const folders = [];
  const browsers = resolveDefaultBrowsers(
    process.env.CHROME_BIN,
    false,
    argv.browsers,
  );

  const instrumenter = createInstrumenter({
    esModules: true,
  });

  // Setup plugin to use instrumenter on source files.

  /** @type {Plugin} */
  const instrumentPlugin = {
    name: "instrument",
    setup: (build) => {
      build.onLoad(
        {
          filter: options.filter,
        },
        async (args) => {
          const source = await readFile(args.path, { encoding: "utf8" });
          try {
            const generatedCode = instrumenter.instrumentSync(
              source,
              args.path,
            );

            return { contents: generatedCode };
          } catch (e) {
            return {
              errors: [
                {
                  text: /** @type {Error} */ (e).message,
                },
              ],
            };
          }
        },
      );
    },
  };

  const karmaBundle = join(options.outputDirectory, "karma-main.js");
  await esbuild({
    ...defaultESBuildOptions(),
    entryPoints: ["Specs/karma-main.js"],
    sourcemap: true,
    format: "esm",
    outfile: karmaBundle,
    logLevel: "error", // print errors immediately, and collect warnings so we can filter out known ones
  });

  // Generate instrumented bundle for Specs.

  const specListBundle = join(options.outputDirectory, "SpecList.js");
  await esbuild({
    ...defaultESBuildOptions(),
    entryPoints: [options.specList],
    sourcemap: true,
    format: "esm",
    outfile: specListBundle,
    plugins: [instrumentPlugin],
    logLevel: "error", // print errors immediately, and collect warnings so we can filter out known ones
  });

  /** @type {FilePattern[]} */
  let files = [
    {
      pattern: karmaBundle,
      included: true,
      type: "module",
    },
    {
      pattern: specListBundle,
      included: true,
      type: "module",
    },
    // Static assets are always served from the shared/combined folders.
    { pattern: "Specs/Data/**", included: false },
    { pattern: "Specs/TestWorkers/**/*.wasm", included: false },
    { pattern: "Build/CesiumUnminified/**", included: false },
    { pattern: "Build/Specs/TestWorkers/**.js", included: false },
  ];

  if (workspace) {
    // Include the workspace's declared runtime assets, since some packages
    // (e.g. widgets) depend on another package's assets at runtime.
    const assetFiles = await getRuntimeTestAssetFiles(workspace);
    files = [
      {
        pattern: karmaBundle,
        included: true,
        type: "module",
      },
      {
        pattern: specListBundle,
        included: true,
        type: "module",
      },
      { pattern: "Specs/Data/**", included: false },
      { pattern: "Specs/TestWorkers/**/*.wasm", included: false },
      ...assetFiles,
      { pattern: "Build/Specs/TestWorkers/**.js", included: false },
    ];
  }

  // Setup Karma config.

  // @ts-expect-error karma's types declare client.args as string[], but karma passes any values through to the specs.
  const config = await karma.config.parseConfig(
    karmaConfigFile,
    {
      configFile: karmaConfigFile,
      browsers: browsers,
      specReporter: {
        suppressErrorSummary: false,
        suppressFailed: false,
        suppressPassed: suppressPassed,
        suppressSkipped: true,
      },
      files: files,
      reporters: ["spec", "coverage"],
      coverageReporter: {
        dir: options.coverageDirectory,
        subdir: function (/** @type {string} */ browserName) {
          folders.push(browserName);
          return browserName;
        },
        includeAllSources: true,
      },
      client: {
        captureConsole: false,
        args: [
          undefined,
          undefined,
          undefined,
          webglStub,
          undefined,
          undefined,
          undefined,
        ],
      },
    },
    { promiseConfig: true, throwErrors: true },
  );

  return new Promise((resolve, reject) => {
    const server = new karma.Server(config, function doneCallback(e) {
      let html = "<!doctype html><html><body><ul>";
      folders.forEach(function (folder) {
        html += `<li><a href="${encodeURIComponent(
          folder,
        )}/index.html">${folder}</a></li>`;
      });
      html += "</ul></body></html>";
      writeFileSync(join(options.coverageDirectory, "index.html"), html);

      if (!process.env.CI) {
        folders.forEach(function (dir) {
          open(join(options.coverageDirectory, `${dir}/index.html`));
        });
      }

      if (failTaskOnError && e) {
        reject(e);
        return;
      }

      resolve(undefined);
    });
    server.start();
  });
}

export async function coverage() {
  let workspace = argv.workspace;
  if (workspace) {
    workspace = normalizeWorkspaceArg(workspace);
  }

  if (workspace) {
    return runCoverage({
      outputDirectory: `packages/${workspace}/Build/Instrumented`,
      coverageDirectory: `packages/${workspace}/Build/Coverage`,
      specList: `packages/${workspace}/Specs/SpecList.js`,
      filter: createCoverageFilter(/** @type {Workspace} */ (workspace)),
      webglStub: argv.webglStub,
      suppressPassed: argv.suppressPassed,
      failTaskOnError: argv.failTaskOnError,
      workspace: workspace,
    });
  }

  const directories = getWorkspaces(true);
  return runCoverage({
    outputDirectory: "Build/Instrumented",
    coverageDirectory: "Build/Coverage",
    specList: "Specs/SpecList.js",
    filter: new RegExp(
      String.raw`packages(\\|\/)(${directories.join("|")})(\\|\/)Source((\\|\/)\w+)+\.js$`,
    ),
    webglStub: argv.webglStub,
    suppressPassed: argv.suppressPassed,
    failTaskOnError: argv.failTaskOnError,
  });
}

// Cache contexts for successive calls to test
//
// --includeName=<pattern> / --grep=<pattern> (aliases of the same value,
// `--includeName` preferred): a SUITE-NAME filter, not a file filter. The
// value is stripped of a trailing 'Spec' and/or '.js' (the effective
// pattern), then handed to karma-jasmine as `--grep`. A PLAIN pattern is
// matched as an ESCAPED-LITERAL SUBSTRING of each spec's FULL Jasmine name
// (the `describe(...)` path joined with the `it(...)` name) -- it is NOT a
// regular expression unless written as `/pattern/flags`, in which case that
// IS used as a live RegExp. Either way the match is against the Jasmine
// name, never the source file it lives in, a test "category", or the module
// under test.
// A supplied pattern under which zero specs EXECUTE (Karma's own
// success+failed===0 signal) is distinguished from a real suite failure --
// see Q-83 / `scripts/karmaTestRun.js`'s `IncludeNameZeroMatchError`, which
// makes this task exit 3, never the same exit code (1) a genuine test
// failure produces. That signal cannot tell "matched no spec name" apart
// from "matched only specs Karma reports as skipped" (xit()/xdescribe()/
// pending, or specs this fork's offline/WebGPU lanes truthfully skip when
// their prerequisite is absent) -- the error message says so and reports
// the skipped count when Karma provided one.
// --include=<category> / --exclude=<category>: a DIFFERENT, coarser filter —
// `Specs/customizeJasmine.js` wraps `describe(name, suite, category)` and
// compares that third `category` argument, unrelated to --includeName's
// name-substring/regex matching.
export async function test() {
  const enableAllBrowsers = argv.all ? true : false;
  const includeCategory = argv.include ? argv.include : "";
  const excludeCategory = argv.exclude ? argv.exclude : "";
  const webglValidation = argv.webglValidation ? argv.webglValidation : false;
  const webglStub = argv.webglStub ? argv.webglStub : false;
  const release = argv.release ? argv.release : false;
  // A unit-test command must be trustworthy by default. Karma reports browser
  // launch failures, empty suites, test failures, and Jasmine global-hook
  // errors with a non-zero exit code; propagate it unless a caller explicitly
  // requests the legacy diagnostic behavior with --no-failTaskOnError.
  const failTaskOnError = argv.failTaskOnError !== false;
  const suppressPassed = argv.suppressPassed ? argv.suppressPassed : false;
  // C11-134 — the offline lane is the DEFAULT: this sandbox has no reliable
  // outbound network, so a suite that reaches Ion / world terrain is
  // nondeterministic and cannot produce truthful executed/skipped counts. The
  // online lane is opt-in with `--no-offline`, which preserves the coverage
  // rather than deleting it.
  const offline = argv.offline !== false;
  // Scene-level WebGPU lane. It runs opportunistically by default — where an
  // adapter exists the suites execute, and where one does not they record a
  // truthful skip. `--webgpu` DEMANDS it: the run then fails if the lane was
  // skipped, which is the only way a dead lane can be told apart from a passing
  // one under `specReporter.suppressSkipped`. A demanded lane requires a
  // hardware adapter unless `--webgpu-tier=any` is passed, because
  // `--disable-gpu` still resolves an adapter — as SwiftShader — and a run that
  // silently certified software would be worse than no lane at all.
  const webgpuDemanded = argv.webgpu === true;
  const webgpuRequiredTier =
    typeof argv.webgpuTier === "string" ? argv.webgpuTier : undefined;
  const debug = argv.debug ? true : false;
  const debugCanvasWidth = argv.debugCanvasWidth;
  const debugCanvasHeight = argv.debugCanvasHeight;
  const isProduction = argv.production;
  let grep = argv.includeName ?? argv.grep ?? "";
  grep = grep.replaceAll(/(Spec)?(\.js)?$/g, "");

  const plan = planSpecTestLane(argv, {
    buildEngine,
    buildWidgets,
    buildCesium,
    buildTestWorkers,
    buildCombinedSpecBundle,
    buildWorkspaceSpecBundle,
  });

  // --release always tests the combined build; --workspace is not supported alongside it.
  if (!isProduction && !release) {
    console.log("Building specs...");
    if (argv.workspace) {
      const ws = normalizeWorkspaceArg(String(argv.workspace));
      if (ws === "core") {
        await buildCore({});
      } else if (ws === "gltf") {
        await buildGltf({});
      } else {
        await plan.full();
      }
    } else {
      await buildCore({});
      await buildGltf({});
      await plan.full();
    }
  }

  await plan.ensureFresh({
    log: (message) => console.log(message),
  });

  const browsers = resolveDefaultBrowsers(
    process.env.CHROME_BIN,
    debug,
    argv.browsers,
  );

  let files = plan.files;
  let proxies = plan.proxies;
  if (argv.workspace) {
    const ws = normalizeWorkspaceArg(String(argv.workspace));
    if (ws === "core" || ws === "gltf") {
      const assetFiles = await getRuntimeTestAssetFiles(ws);
      files = [
        {
          pattern: `packages/${ws}/Build/Specs/karma-main.js`,
          included: true,
          type: "module",
        },
        {
          pattern: `packages/${ws}/Build/Specs/SpecList.js`,
          included: true,
          type: "module",
        },
        { pattern: "Specs/Data/**", included: false },
        { pattern: "Specs/TestWorkers/**/*.wasm", included: false },
        ...assetFiles,
        { pattern: "Build/Specs/TestWorkers/**.js", included: false },
      ];
      proxies = undefined;
    }
  }

  // @ts-expect-error karma's types declare client.args as string[], but karma passes any values through to the specs.
  const config = await karma.config.parseConfig(
    karmaConfigFile,
    {
      port: 9876,
      singleRun: !debug,
      ...strictKarmaResultConfig,
      browsers: browsers,
      specReporter: {
        suppressErrorSummary: false,
        suppressFailed: false,
        suppressPassed: suppressPassed,
        suppressSkipped: true,
      },
      detectBrowsers: {
        enabled: enableAllBrowsers,
      },
      logLevel: verbose ? karma.constants.LOG_INFO : karma.constants.LOG_ERROR,
      proxies: proxies,
      files: files,
      client: {
        captureConsole: verbose,
        args: [
          includeCategory,
          excludeCategory,
          webglValidation,
          webglStub,
          release,
          debugCanvasWidth,
          debugCanvasHeight,
          "--grep",
          grep,
          // Token, not position — karma-main.js reads it by name so neither
          // side's arg list is pinned to the other's length.
          ...(offline ? ["--offline"] : []),
          ...(webgpuDemanded ? ["--webgpu"] : []),
          ...(webgpuRequiredTier
            ? [`--webgpu-tier=${webgpuRequiredTier}`]
            : []),
        ],
      },
    },
    { promiseConfig: true, throwErrors: true },
  );

  try {
    return await runKarmaTestServer(karma.Server, config, {
      failTaskOnError,
      nameFilter: grep,
    });
  } catch (error) {
    if (error instanceof IncludeNameZeroMatchError) {
      // Q-83: a `--includeName`/`--grep` pattern under which zero specs
      // EXECUTED used to reject exactly like a real test failure, so both
      // exited 1 and a typo'd filter was indistinguishable from a genuine
      // red suite in CI logs or calling scripts. `runKarmaTestServer`
      // already printed the unmistakable "includeName selected 0 runnable
      // specs" line; give this case its own exit code rather than gulp's
      // generic failure path. Real failures are unaffected — they still
      // throw below and take the exact exit-1 path they always have.
      //
      // This is the only assignment: the task returns immediately after it,
      // and gulp-cli forces an exit code only on failure (`exit(1)` in
      // `lib/versioned/^5.0.0/index.js`), letting a successful run exit with
      // whatever `process.exitCode` holds. Nothing here re-asserts the code
      // at process exit, because a later assignment would be a genuinely
      // worse failure and must not be masked by this one.
      process.exitCode = 3;
      return;
    }
    throw error;
  }
}

/**
 * Fix the typescript definitions output to match what we need.
 *
 * - Change declare => export so each declaration is exported
 * - Change CesiumMath => Math to help avoid conflicts with the native Math class
 * - Fix up the WebGLConstants aliasing by simply unquoting the strings.

 * @param {string} source
 * @param {string} workspaceName
 * @returns The modified source
 */
function fixTypeScriptDefinitionsSource(source, workspaceName) {
  let fixedSource = source
    .replace(/^declare /gm, "export ")
    .replace(/module "Math"/gm, "namespace Math")
    .replace(/CesiumMath/gm, "Math")
    .replace(
      /= "WebGLConstants\.(.+)"/gm,
      // eslint-disable-next-line no-unused-vars
      (match, p1) => `= WebGLConstants.${p1}`,
    )
    // Strip const enums which can cause errors - https://www.typescriptlang.org/docs/handbook/enums.html#const-enum-pitfalls
    .replace(/^(\s*)(export )?const enum (\S+) {(\s*)$/gm, "$1$2enum $3 {$4")
    // Quote enum keys that start with a digit, which tsd-jsdoc writes unquoted
    .replace(/^(\s+)(\d\w*) = /gm, '$1"$2" = ')
    // Replace JSDoc generation version of defined with an improved version using TS type predicates
    .replace(
      /\n?export function defined\(value: any\): boolean;/gm,
      `\n${readFileSync("./packages/core/Source/defined.d.ts")
        .toString()
        .replace(/\n*\/\*.*?\*\/\n*/gms, "")
        .replace("export default", "export")}`,
    )
    // Replace JSDoc generation version of Check with one that asserts the type of variables after called
    .replace(
      /\/\*\*[\*\s\w]*?\*\/\nexport const Check: any;/m,
      `\n${readFileSync("./packages/core/Source/Check.d.ts")
        .toString()
        .replace(/export default.*\n?/, "")
        .replace("const Check", "export const Check")}`,
    )
    // Fix https://github.com/CesiumGS/cesium/issues/10498 so we can use the rest parameter expand tuple
    .replace(
      "raiseEvent(...arguments: Parameters<Listener>[]): void;",
      "raiseEvent(...arguments: Parameters<Listener>): void;",
    );

  // Append the core workspace's utility types, which have no JSDoc equivalent.
  if (workspaceName === "core") {
    fixedSource += readFileSync("./packages/core/Source/utilityTypes.d.ts")
      .toString()
      .replace(/^\/\/.*\n/gm, "");

    // Merge fork .d.ts declarations for core types used by engine TS code
    // (ClipSpaceConvention value singleton, ComponentDatatype static helpers,
    // writable Matrix2/3/4 numeric indexing, and TypedArray-compatible pack/toArray).
    const clipSpaceDts = readFileSync(
      "./packages/core/Source/ClipSpaceConvention.d.ts",
    )
      .toString()
      .replace(
        /export interface ClipSpaceConventionRecord[\s\S]*?\n\}\r?\n/,
        "",
      )
      .replace(
        /declare const ClipSpaceConvention:/,
        "export const ClipSpaceConvention:",
      )
      .replace(/export default ClipSpaceConvention;\s*$/, "");
    fixedSource = fixedSource.replace(
      /export namespace ClipSpaceConvention \{\s*\}(?:[\s\S]*?export function fromDepthRangeZeroToOne\([^\n]+\n)?/,
      clipSpaceDts,
    );

    const componentDatatypeDts = readFileSync(
      "./packages/core/Source/ComponentDatatype.d.ts",
    )
      .toString()
      .replace(/\n*\/\*[\s\S]*?\*\/\r?\n/, "")
      .replace(/^declare /gm, "export ")
      .replace(/export default ComponentDatatype;\s*$/, "");
    fixedSource = fixedSource.replace(
      /export enum ComponentDatatype \{[\s\S]*?\n\}/,
      componentDatatypeDts,
    );

    fixedSource = fixedSource
      .replace(
        "export class Matrix2 implements ArrayLike<number> {",
        "export class Matrix2 implements ArrayLike<number> {\n    [index: number]: number;",
      )
      .replace(
        "export class Matrix3 implements ArrayLike<number> {",
        "export class Matrix3 implements ArrayLike<number> {\n    [index: number]: number;",
      )
      .replace(
        "export class Matrix4 implements ArrayLike<number> {",
        "export class Matrix4 implements ArrayLike<number> {\n" +
          "    0: number; 1: number; 2: number; 3: number;\n" +
          "    4: number; 5: number; 6: number; 7: number;\n" +
          "    8: number; 9: number; 10: number; 11: number;\n" +
          "    12: number; 13: number; 14: number; 15: number;\n" +
          "    [index: number]: number;",
      )
      .replace(
        "static inverseTranspose(matrix: Matrix4, result: Matrix4): Matrix4;\n    /**\n     * Gets the number of items in the collection.\n     */\n    length: number;",
        "static inverseTranspose(matrix: Matrix4, result: Matrix4): Matrix4;\n    /**\n     * Gets the number of items in the collection.\n     */\n    readonly length: 16;",
      )
      .replace(
        "static clone(rectangle: BoundingRectangle, result?: BoundingRectangle): BoundingRectangle;",
        "static clone(rectangle?: { x: number; y: number; width: number; height: number }, result?: { x: number; y: number; width: number; height: number }): BoundingRectangle;",
      )
      .replace(
        "static pack(value: Matrix4, array: number[], startingIndex?: number): number[];",
        "static pack<T extends number[] | TypedArray = number[]>(value: Matrix4, array: T, startingIndex?: number): T;",
      )
      .replace(
        "static toArray(matrix: Matrix4, result?: number[]): number[];",
        "static toArray<T extends number[] | TypedArray = number[]>(matrix: Matrix4, result?: T): T;",
      )
      .replace(
        "static equalsArray(matrix: Matrix4, array: number[], offset: number): boolean;",
        "static equalsArray(matrix: Matrix4, array: ArrayLike<number>, offset: number): boolean;",
      );
  }

  if (workspaceName === "widgets") {
    fixedSource += readFileSync("./packages/widgets/Source/knockout.d.ts")
      .toString()
      .replace(/^\/\/.*\n/gm, "")
      .replace(/export default knockout;\n?/, "");
  }

  return fixedSource;
}

/**
 * Generates the TypeScript definitions file (.d.ts) for a workspace.
 *
 * @param {string} workspaceName The workspace directory name, e.g. "core".
 * @param {string} definitionsPath The path of the .d.ts file to generate.
 * @param {string} configurationPath The path of the JSDoc configuration file that runs tsd-jsdoc for this workspace.
 * @param {function(string): string} [processSourceFunc] Transforms the source after fixTypeScriptDefinitionsSource, before its exports are collected. Receives the source and returns the new source.
 * @param {Object<string, Set<string>>} [dependencyExports] The export names of earlier workspaces, keyed by workspace directory name, used to generate this workspace's imports from them.
 * @returns {Promise<Set<string>>} The names this workspace exports.
 */
function generateWorkspaceTypeScriptDefinitions(
  workspaceName,
  definitionsPath,
  configurationPath,
  processSourceFunc,
  dependencyExports,
) {
  // Run JSDoc with tsd-jsdoc to generate an initial definition file.
  execSync(`npx jsdoc --configure ${configurationPath}`, {
    stdio: `inherit`,
  });

  let source = readFileSync(definitionsPath).toString();

  source = fixTypeScriptDefinitionsSource(source, workspaceName);

  if (processSourceFunc) {
    source = processSourceFunc(source);
  }

  // Collect the names this workspace exports, so that later workspaces can import them.
  const workspaceExports = parseWorkspaceExports(source);

  if (dependencyExports) {
    let imports = "";
    Object.keys(dependencyExports).forEach((workspace) => {
      const usedExports = Array.from(dependencyExports[workspace]).filter(
        (exportName) => source.indexOf(exportName) !== -1,
      );
      if (usedExports.length === 0) {
        return;
      }
      imports += `import { ${usedExports.join(
        ",\n",
      )} } from "@${scope}/${workspace}";\n`;
    });
    source = imports + source;
  }

  // Write the final source file back out
  writeFileSync(definitionsPath, source);

  // Use tsc to compile it and make sure it is valid
  execSync(`npx tsc -p packages/${workspaceName}/tsconfig.types.json`, {
    stdio: "inherit",
  });

  return Promise.resolve(workspaceExports);
}

/**
 * Parses the names exported by a workspace's TypeScript definitions source.
 *
 * @param {string} source The definitions source.
 * @returns {Set<string>} The exported names.
 */
function parseWorkspaceExports(source) {
  const regex =
    /^export (?:declare )?(?:const )?(function|class|namespace|enum|interface|type) (.+)/gm;
  const exportNames = new Set();
  let match;
  while ((match = regex.exec(source))) {
    const nameMatch = match[2].match(/([^<\s|\(]+)/);
    if (nameMatch) {
      exportNames.add(nameMatch[1]);
    }
  }
  return exportNames;
}

/**
 * Reads the names exported by a workspace's previously generated definitions file.
 *
 * @param {string} workspaceName The workspace directory name, e.g. "core".
 * @returns {Set<string>} The exported names.
 */
function readWorkspaceExports(workspaceName) {
  const definitionsPath = `packages/${workspaceName}/index.d.ts`;
  if (!existsSync(definitionsPath)) {
    throw new Error(
      `${definitionsPath} does not exist, but is needed to import @${scope}/${workspaceName} types. Generate it first with: npm run build-ts --workspace @${scope}/${workspaceName}`,
    );
  }
  return parseWorkspaceExports(readFileSync(definitionsPath).toString());
}

/**
 * @param {string} source The engine definitions source.
 * @returns {string} The source, with the Viewer and Transforms workarounds added.
 */
function processEngineSource(source) {
  let newSource = source;
  // Manually add a type definition from Viewer to avoid circular dependency
  // with the widgets package. This will no longer be needed past Cesium 1.100.
  newSource += `
  /**
   * @property scene - The scene in the widget.
   */
  export type Viewer = {
      scene: Scene;
  };
  `;

  // The @borrows tags in Transforms.js can't resolve FixedFrameTransforms from another package.
  // Copy its members from core's declarations into the Transforms namespace.
  const fixedFrameMembers = readFileSync("packages/core/index.d.ts")
    .toString()
    .match(/^export namespace FixedFrameTransforms \{\n([\s\S]*?)^\}$/m)?.[1];
  if (!fixedFrameMembers) {
    throw new Error(
      "Could not find the FixedFrameTransforms namespace in packages/core/index.d.ts",
    );
  }
  newSource = newSource.replace(
    "export namespace Transforms {\n",
    `export namespace Transforms {\n${fixedFrameMembers}`,
  );

  // Each name gets its own @deprecated tag; a plain re-export wouldn't show it in hover.
  // Renaming on export avoids conflicting with a plain import of the same name elsewhere in engine's declarations.
  const deprecatedExports = readNeedsShimList(
    "scripts/core-reexport-shim-candidates.txt",
  )
    .map((name) => {
      const comment = `/**
 * @deprecated ${name} has been moved from cesium/engine to cesium/core in CesiumJS 1.146, and will be removed from cesium/engine in 1.150. Import from cesium/core instead.
 */`;
      // MapProjection is the only moved name that's an interface with no runtime value.
      const declaration =
        name === "MapProjection"
          ? `type _${name}Shim = _${name};`
          : `declare const _${name}Shim: typeof _${name};`;
      return `import { ${name} as _${name} } from "@cesium/core";\n${comment}\n${declaration}\nexport { _${name}Shim as ${name} };`;
    })
    .join("\n");
  newSource = `${deprecatedExports}\n\n${newSource}`;

  return newSource;
}

export async function createTypeScriptDefinitions() {
  return buildTs();
}

async function generateCesiumTypeScriptDefinitions() {
  // Engine's Viewer type stand-in collides with widgets' Viewer under export *,
  // which drops names exported by two modules, so name widgets' Viewer explicitly.
  mkdirSync("Build/Types", { recursive: true });
  writeFileSync(
    "Build/Types/Cesium.entry.d.ts",
    `${getCesiumReexports()}export { Viewer } from "@${scope}/widgets";\n`,
  );

  const extractorResult = Extractor.invoke(
    ExtractorConfig.loadFileAndPrepare("api-extractor.json"),
    { localBuild: true },
  );
  if (!extractorResult.succeeded) {
    throw new Error(
      `API Extractor failed with ${extractorResult.errorCount} errors and ${extractorResult.warningCount} warnings`,
    );
  }

  // API Extractor adds a _2 suffix to declarations whose names match a global, such as
  // DOM's Event, and exports them as `export { Event_2 as Event }`. Restore the names
  // so hovers and error messages show them, unless the file refers to the global too.
  // Comments are removed before the search: the generated declarations continue a
  // description on lines without a leading `*`, and its words are not references.
  // Some of the renamed exports are written indented.
  let source = readFileSync("Source/Cesium.d.ts").toString();
  const renamedExports = Array.from(
    source.matchAll(/^[ \t]*export \{ (\w+)_2 as \1 \};?$/gm),
  );
  const codeLines = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""));
  for (const [exportLine, name] of renamedExports) {
    const reference = new RegExp(`(^|[^\\w.$])${name}\\b`);
    const otherReference = codeLines.find(
      (line) => line !== exportLine && reference.test(line),
    );
    if (otherReference) {
      throw new Error(
        `Cannot restore the name ${name} in Source/Cesium.d.ts, which also refers to the global ${name}: ${otherReference}`,
      );
    }
    source = source.replace(new RegExp(`\\b${name}_2\\b`, "g"), name);
  }

  // API Extractor strips the leading spaces from every line it copies.
  const prettierOptions = await resolveConfig("Source/Cesium.d.ts");
  source = await formatWithPrettier(source, {
    ...prettierOptions,
    filepath: "Source/Cesium.d.ts",
  });
  writeFileSync("Source/Cesium.d.ts", source);

  // Use tsc to compile it and make sure it is valid
  execSync("npx tsc -p tsconfig.types.json", {
    stdio: "inherit",
  });

  // Also compile our smokescreen to make sure interfaces work as expected.
  execSync("npx tsc -p Specs/TypeScript/tsconfig.json", {
    stdio: "inherit",
  });

  return Promise.resolve();
}

/**
 * License information for a third-party dependency, as listed in ThirdParty.json.
 *
 * @typedef {object} LicenseData
 * @property {string} name
 * @property {string[]} license
 * @property {string} version
 * @property {string} url
 * @property {string} [notes]
 */

/**
 * Reads `ThirdParty.extra.json` file
 * @param {string} path Path to `ThirdParty.extra.json`
 * @param {string[]} discoveredDependencies  List of previously discovered modules
 * @returns {Promise<Array<LicenseData|undefined>>} A promise to the license data for each entry, or undefined for entries already discovered
 */
async function getLicenseDataFromThirdPartyExtra(path, discoveredDependencies) {
  if (!existsSync(path)) {
    return Promise.reject(`${path} does not exist`);
  }

  const contents = await readFile(path, "utf8");
  /** @type {LicenseData[]} */
  const thirdPartyExtra = JSON.parse(contents);
  return Promise.all(
    thirdPartyExtra.map(async function (module) {
      if (!discoveredDependencies.includes(module.name)) {
        let result = await getLicenseDataFromPackage(
          packageJson,
          module.name,
          discoveredDependencies,
          module.license,
          module.notes,
        );

        if (result) {
          return result;
        }

        // Recursively check the workspaces
        for (const workspace of getWorkspaces(true)) {
          const workspacePackageJson = require(
            `./packages/${workspace}/package.json`,
          );
          result = await getLicenseDataFromPackage(
            workspacePackageJson,
            module.name,
            discoveredDependencies,
            module.license,
            module.notes,
          );

          if (result) {
            return result;
          }
        }

        // If this is not a npm module, return existing info
        discoveredDependencies.push(module.name);
        return module;
      }
    }),
  );
}

/**
 * Extracts name, license, and url from `package.json` file.
 *
 * @param {{dependencies: Object<string, string>, devDependencies?: Object<string, string>}} packageJson The package.json that may list the package as a dependency.
 * @param {string} packageName Name of package
 * @param {string[]} discoveredDependencies List of previously discovered modules
 * @param {string[]} [licenseOverride] If specified, override info fetched from package.json. Useful in the case where there are multiple licenses and we might chose a single one.
 * @param {string} [notes] Notes to include in the license data.
 * @returns {Promise<LicenseData|undefined>} A promise to the license data, or undefined if the package is not a dependency or was already discovered
 */
async function getLicenseDataFromPackage(
  packageJson,
  packageName,
  discoveredDependencies,
  licenseOverride,
  notes,
) {
  if (
    !packageJson.dependencies[packageName] &&
    (!packageJson.devDependencies || !packageJson.devDependencies[packageName])
  ) {
    return;
  }

  if (discoveredDependencies.includes(packageName)) {
    return;
  }

  discoveredDependencies.push(packageName);

  const packagePath = join("node_modules", packageName, "package.json");

  let contents;
  if (existsSync(packagePath)) {
    // Package exists at top-level, so use it.
    contents = await readFile(packagePath, "utf8");
  }

  if (!contents) {
    return Promise.reject(
      new Error(`Unable to read ${packageName} license information`),
    );
  }

  const packageData = JSON.parse(contents);

  // Check for license
  let licenseField = licenseOverride;

  if (!licenseField) {
    licenseField = [packageData.license];
  }

  if (!licenseField && packageData.licenses) {
    licenseField = packageData.licenses;
  }

  if (!licenseField) {
    console.log(`No license found for ${packageName}`);
    licenseField = ["NONE"];
  }

  let packageVersion = packageData.version;
  if (!packageData.version) {
    console.log(`No version information found for ${packageName}`);
    packageVersion = "NONE";
  }

  return {
    name: packageName,
    license: licenseField,
    version: packageVersion,
    url: `https://www.npmjs.com/package/${packageName}`,
    notes: notes,
  };
}

export async function buildThirdParty() {
  /** @type {LicenseData[]} */
  let licenseJson = [];
  /** @type {string[]} */
  const discoveredDependencies = [];

  // Generate ThirdParty.json from ThirdParty.extra.json and package.json
  const licenseInfo = await getLicenseDataFromThirdPartyExtra(
    "ThirdParty.extra.json",
    discoveredDependencies,
  );

  licenseJson = licenseJson.concat(/** @type {LicenseData[]} */ (licenseInfo));

  licenseJson.sort(function (a, b) {
    const nameA = a.name.toLowerCase();
    const nameB = b.name.toLowerCase();
    if (nameA < nameB) {
      return -1;
    }
    if (nameA > nameB) {
      return 1;
    }
    return 0;
  });

  return writeFile("ThirdParty.json", JSON.stringify(licenseJson, null, 2));
}
