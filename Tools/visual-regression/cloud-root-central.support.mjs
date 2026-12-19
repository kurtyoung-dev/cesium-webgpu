// @purpose Loads actual central cloud hooks with a deterministic optional-family contract fake.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { makeCleanupFixture } from "./cloud-context-feature-cleanup.support.mjs";
export { makeCleanupFixture };
const fake = `export const bridgeState={instances:[],frames:[],mode:'ready',current:true,deny:new Set(),calls:[]}; export class CloudSpatialProxyRootBridge{constructor(context,retire){this.context=context;this.retire=retire;this.needsFrame=false;this.family={mainPipeline:{family:'spatial-main'},maskPipeline:{family:'spatial-mask'},forEncoder:(encoder,color)=>{bridgeState.calls.push({encoder,color,frame:this.frame});if(!bridgeState.current||bridgeState.deny.has(encoder)||!this.frame.encoderCurrent(encoder))return null;this.groups??=new Map();if(!this.groups.has(color))this.groups.set(color,{family:'spatial-group',owner:this,color});this.group=this.groups.get(color);return{mainPipeline:this.family.mainPipeline,bindGroup:this.group};}};bridgeState.instances.push(this);}prepare(frame){this.frame=frame;bridgeState.frames.push(frame);return bridgeState.mode==='ready'?this.family:null;}cancel(){this.cancelled=(this.cancelled??0)+1;if(bridgeState.cancelError)throw bridgeState.cancelError;}destroy(){this.detached=this.context._cloudCache?.spatialRootBridge===null;this.destroyed=(this.destroyed??0)+1;if(bridgeState.throwDestroy)throw new Error('foreign bridge destroy');}}`;
export async function loadCentral(mutate = (text) => text) {
  const directory = path.resolve("packages/engine/Source/Renderer/WebGPU");
  const result = await build({
    stdin: {
      contents:
        'export {GraphicsContext} from "../GraphicsContext.js";export {WebGPUContext} from "./WebGPUContext.js";export {registerWebGPUFeatureRenderers} from "./WebGPUFeatureRenderers.js";export {WebGPUDevicePool} from "./WebGPUDevicePool.js";export {default as FeatureRendererKey} from "../FeatureRendererKey.js";export {cloudMarchDefines} from "./WebGPUCloudMarchRecipe.js";export {cloudMarchActiveFeatures,cloudMarchFeatureDefinesExt} from "./WebGPUCloudMarchFeatures.js";export {bridgeState} from "./WebGPUCloudSpatialProxyRootBridge.js";export {ShaderDefineExt2} from "./WebGPUShaderDefines.js";export {WebGPUDeviceInvalidationBus} from "./WebGPUDeviceInvalidationBus.js";export {WebGPUCloudToroidalClipmap} from "./WebGPUCloudToroidalClipmap.js";export {releaseCloudViewResources,ensureCloudCache,beginCloudFrameAttempt,prepareCloudFrameAndEncodeMask,completePreparedCloudMask,executePreparedCloudFrame,cancelPreparedCloudFrame,setCloudTransmittanceCapture,destroyCloudContextResources,destroyProceduralCloudResources} from "./WebGPUProceduralCloudRenderer.js";',
      resolveDir: directory,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "actual-central-contract",
        setup(api) {
          api.onResolve({ filter: /WebGPUCloudMainLayout\.js$/ }, () => ({
            path: path.join(directory, "WebGPUCloudMainLayout.ts"),
          }));
          api.onResolve(
            { filter: /WebGPUCloudSpatialProxyRootBridge\.js$/ },
            () => ({ path: "root-bridge-contract", namespace: "contract" }),
          );
          api.onLoad({ filter: /.*/, namespace: "contract" }, () => ({
            contents: fake,
            loader: "ts",
          }));
          api.onResolve({ filter: /\/Shaders\// }, (args) => ({
            path: args.path,
            namespace: "shader-text",
          }));
          api.onLoad({ filter: /.*/, namespace: "shader-text" }, () => ({
            contents: 'export default "";',
            loader: "js",
          }));
          api.onLoad(
            {
              filter: /WebGPUProceduralCloudRenderer\.ts$|WebGPUCloud.*\.ts$/,
            },
            (args) => {
              const name = path.basename(args.path),
                override =
                  process.env[
                    name === "WebGPUProceduralCloudRenderer.ts"
                      ? "CLOUD_ROOT_CENTRAL_TEST_RENDERER"
                      : name === "WebGPUCloudMainLayout.ts"
                        ? "CLOUD_ROOT_CENTRAL_TEST_LAYOUT"
                        : ""
                  ];
              return {
                contents: mutate(
                  fs
                    .readFileSync(override ?? args.path, "utf8")
                    .replaceAll("\r\n", "\n"),
                  name,
                ),
                loader: "ts",
              };
            },
          );
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
export function fixture(engine, enabled = true) {
  const f = makeCleanupFixture(engine);
  // A real context's invalidation bus, so the context's own `asyncResources`
  // getter builds the real monitor the cloud shadow pass registers with.
  f.context._deviceInvalidationBus = new engine.WebGPUDeviceInvalidationBus(
    () => f.context.id,
  );
  // A browser device compiles render pipelines asynchronously; each request
  // waits here until `settleRenderPipelines` resolves it.
  f.pipelineRequests = [];
  f.device.createRenderPipelineAsync = (descriptor) =>
    new Promise((resolve, reject) => {
      f.pipelineRequests.push({ descriptor, resolve, reject });
    });
  const c = engine.ensureCloudCache(f.context);
  engine.setCloudTransmittanceCapture(f.context, true);
  c.noiseBaked = true;
  c.noise = {
    shapeSampleView: { noise: "shape" },
    detailSampleView: { noise: "detail" },
    sampler3d: { noise: "sampler" },
    shapePWSampleView: null,
  };
  f.view = {
    get effectiveContext() {
      return f.context;
    },
  };
  f.config.cloudSpatialHlod = enabled;
  return f;
}
export function prepare(engine, f) {
  const plan = Object.freeze({
    frameNumber: f.frameState.frameNumber,
    view: f.view,
  });
  const attempt = engine.beginCloudFrameAttempt(f.context, f.frameState, plan);
  return engine.prepareCloudFrameAndEncodeMask(
    f.context,
    f.frameState,
    attempt,
    f.color,
    f.depth,
    f.config,
    true,
  );
}
export function late(engine, f, outcome) {
  return engine.executePreparedCloudFrame(
    f.context,
    f.frameState,
    f.color,
    f.depth,
    f.output,
    outcome,
  );
}
/**
 * Resolves every pending asynchronous render-pipeline request with the
 * recording device's pipeline for the same descriptor, then lets the
 * resolution callbacks run. Returns the settled requests.
 */
export async function settleRenderPipelines(f) {
  const requests = f.pipelineRequests.splice(0);
  for (const request of requests) {
    request.resolve(f.device.createRenderPipeline(request.descriptor));
  }
  await new Promise((done) => setImmediate(done));
  return requests;
}
export const pipeline = (pass) =>
  pass.calls?.find((call) => call.op === "pipeline")?.pipeline;
export const group = (pass) =>
  pass.calls?.find((call) => call.op === "bind")?.bindGroup;
