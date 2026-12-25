// @ts-check

import { buildWidgets, createIndexJs } from "../../../scripts/build.js";

// Widgets depends on engine's runtime assets (Workers/Assets/ThirdParty/CSS) at runtime.
export { runtimeTestAssetFiles } from "../../engine/scripts/build.js";

export { buildWidgets };

/**
 * Writes the workspace's generated `index.js`.
 *
 * @param {object} [options]
 * @param {boolean} [options.write=true] False to return the contents without writing the file.
 * @returns {Promise<string>} The contents of `index.js`.
 */
export const writeIndexJs = (options) => createIndexJs("widgets", options);
