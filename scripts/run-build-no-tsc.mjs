// @purpose Dev build helper: converts WGSL then builds core, gltf, engine, widgets and Cesium (development, unminified, sourcemapped) skipping tsc.
// @status ACTIVE

import {
  wgslToJavaScript,
  buildEngine,
  buildWidgets,
  buildCesium,
} from "./build.js";
import { buildCore } from "../packages/core/scripts/build.js";
import { buildGltf } from "../packages/gltf/scripts/build.js";

console.log("Converting WGSL shaders...");
await wgslToJavaScript(false, "Build/minifyShaders.state", "engine");

const buildOptions = {
  development: true,
  iife: true,
  minify: false,
  removePragmas: false,
  sourcemap: true,
  node: true,
};

// The engine's barrel re-exports core's, which a fresh clone does not have yet.
console.log("Building core and gltf...");
await buildCore(buildOptions);
await buildGltf(buildOptions);
console.log("Building engine...");
await buildEngine(buildOptions);
console.log("Building widgets...");
await buildWidgets(buildOptions);
console.log("Building cesium...");
await buildCesium(buildOptions);
console.log("DONE");
