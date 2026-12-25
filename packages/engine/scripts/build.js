// @ts-check

import {
  buildEngine as buildEngineWorkspace,
  copyEngineAssets,
  copyFiles,
  createIndexJs,
} from "../../../scripts/build.js";

/** @import {CesiumBundles} from "../../../scripts/build-utilities.js"; */

/** Karma file patterns for runtime assets (workers, static assets, ThirdParty files, widget CSS). */
export const runtimeTestAssetFiles = [
  { pattern: "packages/engine/Build/Workers/**", included: false },
  { pattern: "packages/engine/Build/Assets/**", included: false },
  { pattern: "packages/engine/Build/ThirdParty/**", included: false },
  { pattern: "packages/engine/Build/Widgets/CesiumWidget/**", included: false },
];

/**
 * Writes the workspace's generated barrels, `index.js` and `index-wgsl.js`.
 *
 * @param {object} [options]
 * @param {boolean} [options.write=true] False to return the contents of `index.js` without writing a file.
 * @returns {Promise<string>} The contents of `index.js`.
 */
export const writeIndexJs = (options) => createIndexJs("engine", options);

/**
 * Builds the engine workspace, and copies its static assets beside the
 * bundles, where package-scoped tests resolve them.
 *
 * @param {object} options
 * @param {boolean} [options.incremental=false] True if builds should be generated incrementally.
 * @param {boolean} [options.minify=false] True if bundles should be minified.
 * @param {boolean} [options.write=true] True if bundles generated are written to files instead of in-memory buffers.
 * @returns {Promise<CesiumBundles>}
 */
export const buildEngine = async (options) => {
  const bundles = await buildEngineWorkspace(options);
  await copyEngineAssets("packages/engine/Build");
  await copyFiles(
    [
      "packages/engine/Source/ThirdParty/google-earth-dbroot-parser.js",
      "packages/engine/Source/ThirdParty/Workers/zip-web-worker.js",
    ],
    "packages/engine/Build/ThirdParty",
    "packages/engine/Source/ThirdParty",
  );
  return bundles;
};
