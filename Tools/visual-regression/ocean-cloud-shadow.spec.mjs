// @purpose Executes the FFT solar shadow law and checks its bound map and relative-to-eye uniforms at draw time.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  compileFunction,
  mat4,
  stripComments,
  vec,
} from "./lib/wgsl-mini-eval.mjs";
import { preprocess, ShaderDefine } from "./lib/wgsl-variant.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
import {
  computeCloudShadowFrame,
  createCloudShadowFrame,
  writeCloudShadowViewProjectionRelativeToEye,
} from "../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudShadowFrame.ts";
import fs from "node:fs";
import * as naga from "./../../packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js";

const shader = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

function opticalCheck(source) {
  const control = { x: 2, y: 0.04, z: 0.8, w: 1 };
  const scale = { x: 1, y: 1 };
  const oceanAtmo = {
    cloudShadowParams: control,
    cloudShadowMatrix: mat4([
      scale.x,
      0,
      0,
      0,
      0,
      scale.y,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      1,
    ]),
  };
  const samples = [];
  const functions = {
    loadCloudShadowOpticalDepth(atlasUv) {
      const dims = { x: 512, y: 512 * 3 };
      const hx = 0.5 / dims.x;
      const hy = 0.5 / dims.y;
      const cu = Math.min(1 - hx, Math.max(hx, atlasUv.x));
      const cv = Math.min(1 - hy, Math.max(hy, atlasUv.y));
      const tile = Math.min(2, Math.max(0, Math.floor(cv * 3)));
      samples.push({ u: cu, v: cv, tile });
      return [0, 8, 90][tile];
    },
  };
  const globals = {
    oceanAtmo,
    INV_LN2: 1 / Math.LN2,
    __functions: functions,
  };
  for (const name of [
    "evaluateOceanCloudBeerTransmittance",
    "sampleOceanCloudTransmittance",
  ]) {
    functions[name] = compileFunction(stripComments(source), name, globals);
  }
  const transmittance = (x, y = 0) =>
    functions.sampleOceanCloudTransmittance(vec(x, y, 0));
  control.x = 4; // atlas tile 0 (tau=0)
  assert.ok(Math.abs(transmittance(0) - 1) < 1e-6);
  control.x = 2; // atlas tile 1 (tau=8)
  const expectedTile1 = 1 + (Math.max(0.03, Math.exp(-8 * 0.04)) - 1) * 0.8;
  assert.ok(Math.abs(transmittance(0) - expectedTile1) < 1e-4);
  control.x = 3; // atlas tile 2 (tau=90, clamped at 0.03 floor)
  const expectedTile2 = 1 + (0.03 - 1) * 0.8;
  assert.ok(Math.abs(transmittance(0) - expectedTile2) < 1e-4);
  assert.deepEqual(
    samples.map(({ tile }) => tile),
    [0, 1, 2],
  );
  control.x = 1;
  transmittance(0, 0.8);
  assert.ok(Math.abs(samples.at(-1).v - 0.1) < 1e-6, "full-map UV");
  // Outside shadow frustum falls back to uniform transmittance (w = 1).
  assert.equal(transmittance(5), 1);
  // Disabled cloud shadow (x = 0) returns 1.
  control.x = 0;
  assert.equal(transmittance(0), 1);
}

test("FFT solar visibility executes atlas modes 0/1/2/3/4, floor clamp, miss, and disabled", () => {
  opticalCheck(shader);
  const from =
    "let tau = select(0.0, max(loadCloudShadowOpticalDepth(atlasUv), 0.0), activeSample);";
  const to = "let tau = 0.0;";
  assert.equal(shader.split(from).length, 2);
  assert.throws(() => opticalCheck(shader.replace(from, to)), {
    name: "AssertionError",
  });
});

test("FFT ordinary and logarithmic WGSL retain both color/MRT entry points and expose @binding(9..10) oceanAtmo + CloudShadowMap", () => {
  naga.initSync({
    module: fs.readFileSync(
      new URL(
        "../../packages/engine/Source/ThirdParty/naga-wasm/naga_wasm_bg.wasm",
        import.meta.url,
      ),
    ),
  });
  for (const lo of [0, ShaderDefine.LOG_DEPTH]) {
    const reflected = JSON.parse(
      naga.validate_wgsl(preprocess(shader, lo, 0, 0)),
    );
    // The four Submerged entry points are the underside wave-ceiling
    // variants that buildOceanSubmergedPipelineDescriptor selects for a
    // camera below the surface; they share the module's bindings.
    assert.deepEqual(reflected.entryPoints.map((e) => e.name).sort(), [
      "fragmentMain",
      "fragmentMainEarlyZ",
      "fragmentMainMrt",
      "fragmentMainMrtEarlyZ",
      "fragmentMainMrtSubmerged",
      "fragmentMainMrtSubmergedEarlyZ",
      "fragmentMainSubmerged",
      "fragmentMainSubmergedEarlyZ",
      "vertexMain",
    ]);
    const bindings = Object.fromEntries(
      reflected.bindings.map((b) => [b.binding, b]),
    );
    assert.equal(bindings[1].minBindingSize, 304);
    assert.equal(bindings[9].name, "oceanAtmo");
    assert.equal(bindings[9].minBindingSize, 208);
    assert.equal(bindings[10].name, "CloudShadowMap");
  }
});

function frameFor(eye, extent) {
  const frame = createCloudShadowFrame();
  assert.equal(
    computeCloudShadowFrame(
      frame,
      eye.x,
      eye.y,
      eye.z,
      0.5,
      0.5,
      0.7,
      extent,
      6378137,
      6356752.314245179,
    ),
    true,
  );
  return frame;
}

async function bindingCheck(api, partial = false) {
  const { device } = createRecordingDevice();
  const fs = makeOceanFrameState(device, { frameNumber: 7, seconds: 10 });
  const context = fs.context,
    eye = context.uniformState.cameraPosition;
  const view = {},
    prim = makeOceanPrimitive();
  fs.view = view;
  fs.mode = 3;
  context.uniformState.frameState = fs;
  const frames = [60000 / 9, 20000, 60000].map((s) => frameFor(eye, s));
  const disk = {},
    atlas = {},
    sampler = {};
  const pub = (context._cloudCache = {
    device,
    shadowActive: true,
    shadowFrame: frameFor(eye, 35000),
    shadowView: disk,
    shadowCascadeActive: true,
    shadowCascadeFrames: frames,
    shadowCascadeView: atlas,
    shadowAbsorption: 0.04,
    shadowStrength: 0.73,
    shadowSampler: sampler,
    shadowPublicationFrame: 6,
    shadowPublicationView: view,
  });
  for (let i = 0; i < 5 && !fs.commandList.length; i++) {
    api.updateWebGPUOcean(prim, fs);
    await new Promise((done) => setImmediate(done));
  }
  const command = fs.commandList.at(-1);
  assert.ok(command, "the normal FFT entry queues a surface");
  const resolve = () => {
    const bg = command.bindGroupResolvers[0]();
    const res = Object.fromEntries(
      bg.descriptor.entries.map((e) => [e.binding, e.resource]),
    );
    const oceanBytes = res[9].buffer.bytes;
    return {
      view: res[10],
      atmo: new Float32Array(
        oceanBytes.buffer,
        oceanBytes.byteOffset + res[9].offset,
        res[9].size / 4,
      ),
      bg,
    };
  };
  for (const slice of [0, 1]) {
    context._currentFrustumIndex = slice;
    let result = resolve();
    assert.ok(result.view === atlas, "expected live atlas");
    assert.equal(result.atmo.length, 52);
    assert.deepEqual([...result.atmo.slice(48)], [0, 0, 0, 0]);
    assert.equal(result.atmo[16], 3);
    assert.ok(Math.abs(result.atmo[17] - 0.04) < 1e-6);
    assert.ok(Math.abs(result.atmo[18] - 0.73) < 1e-6);
    const vp = new Float32Array(16);
    writeCloudShadowViewProjectionRelativeToEye(
      vp,
      0,
      frames[2],
      eye.x,
      eye.y,
      eye.z,
    );
    assert.deepEqual(result.atmo.slice(0, 16), vp);
    assert.ok(
      resolve().bg === result.bg,
      "same resources reuse the bound group",
    );
    if (partial) {
      const diskVp = new Float32Array(16);
      writeCloudShadowViewProjectionRelativeToEye(
        diskVp,
        0,
        pub.shadowFrame,
        eye.x,
        eye.y,
        eye.z,
      );
      assert.notDeepEqual(diskVp, vp);
      for (const invalid of [0, 1, 2]) {
        frames[invalid].valid = false;
        result = resolve();
        assert.equal(result.view, disk);
        assert.equal(result.atmo[16], 1, "disk must select full-map UV");
        assert.deepEqual(result.atmo.slice(0, 16), diskVp);
        pub.shadowFrame.valid = false;
        result = resolve();
        assert.notEqual(result.view, atlas);
        assert.notEqual(result.view, disk);
        assert.equal(result.atmo[16], 0);
        pub.shadowFrame.valid = true;
        frames[invalid].valid = true;
        result = resolve();
        assert.equal(result.view, atlas);
        assert.equal(result.atmo[16], 3);
        assert.deepEqual(result.atmo.slice(0, 16), vp);
      }
    }
    pub.shadowCascadeActive = false;
    result = resolve();
    assert.ok(result.view === disk, "expected live single map");
    assert.equal(result.atmo[16], 1);
    pub.shadowCascadeActive = true;
    for (const [field, invalid] of [
      ["shadowPublicationView", {}],
      ["shadowPublicationFrame", 5],
      ["device", {}],
    ]) {
      const valid = pub[field];
      pub[field] = invalid;
      result = resolve();
      assert.ok(result.view !== atlas, "foreign or stale atlas rejected");
      assert.equal(result.atmo[16], 0);
      assert.equal(result.atmo[17], 0);
      assert.equal(result.atmo[18], 0);
      pub[field] = valid;
    }
    // A recorded map is readable in-order only inside its own command encoder.
    const encoder = {};
    pub.shadowPendingWrite = { lease: { usable: true }, encoder };
    pub.shadowPublicationFrame = fs.frameNumber;
    context.currentCommandEncoder = {};
    assert.equal(resolve().atmo[16], 0);
    context.currentCommandEncoder = encoder;
    assert.equal(resolve().atmo[16], 3);
    pub.shadowPendingWrite.lease.usable = false;
    assert.equal(resolve().atmo[16], 0);
    pub.shadowPendingWrite = null;
    pub.shadowPublicationFrame = fs.frameNumber - 1;
    // Both the live context and producer advanced to B while A was queued.
    fs.view = {};
    pub.shadowPublicationView = fs.view;
    assert.equal(resolve().atmo[16], 0);
    fs.view = view;
    pub.shadowPublicationView = view;
  }
  api.destroyWebGPUOceanResources(prim);
}
test("FFT draw couples the selected publication's texture and RTE matrices across both slices and rejects stale or foreign maps", async () => {
  await bindingCheck(await loadOceanRenderer());
  for (const guard of [
    "cloud.shadowPublicationView !== (frame?.view ?? logicalView)",
    "frame.view !== logicalView",
  ]) {
    let changed = 0;
    const mutant = await loadOceanRenderer({
      transform(file, text) {
        if (!file.endsWith("/WebGPUOceanAtmosphereUniforms.ts")) return text;
        assert.equal(text.split(guard).length, 2);
        changed++;
        return text.replace(guard, "false");
      },
    });
    assert.equal(changed, 1);
    await assert.rejects(() => bindingCheck(mutant), {
      name: "AssertionError",
    });
  }
});

test("an incomplete cascade atlas uses a matched single map or disables shadows", async () => {
  await bindingCheck(await loadOceanRenderer(), true);
});

function glintCheck(source) {
  const statement = (prefix) => {
    const lines = source
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(prefix));
    assert.equal(lines.length, 1, prefix);
    return lines[0];
  };
  const sun = [
    statement("let linearHdrOcean ="),
    statement("let cloudTransmittance ="),
    statement("color += sunContribution + moonContribution;"),
    statement("let sunScaled ="),
    statement("let sunFilmic ="),
    statement("let sunOut ="),
    statement("color = color - (sunContribution + moonContribution)"),
  ];
  const fallback = [
    sun[1],
    statement("color += vec3<f32>(1.0, 0.98, 0.9) * spec"),
    statement("color = color - vec3<f32>(1.0, 0.98, 0.9) * spec"),
  ];
  for (const hdr of [0, 1]) {
    for (const [sunElev, transmission] of [
      [-0.1, 1],
      [0.04, 0.625],
      [0.2, 0.25],
    ]) {
      const globals = {
        sunElev,
        oceanAtmo: { hdrControl: vec(hdr, 0, 0, 0) },
        input: { posRelEye: vec(0, 0, 0) },
        sunContribution: vec(2, 0, 0),
        moonContribution: vec(0, 1.5, 0),
        starGlint: vec(0, 0, 0.25),
        macroAo: vec(1, 0.8),
        leanExtraDamp: 0.75,
        sunAniso: 0.5,
        moonAniso: 0.4,
        spec: 0.7,
        nDotV: 0.6,
        __functions: {
          sampleOceanCloudTransmittance: () => 0.25,
          mix: (a, b, t) => a + t * (b - a),
        },
      };
      const run = (statements) =>
        compileFunction(
          "fn glint(color: vec3<f32>) -> vec3<f32> {\n" +
            statements.join("\n") +
            "\nreturn color;\n}",
          "glint",
          globals,
        )(vec(0, 0, 0));
      const light = run(sun);
      const x = 2 * 0.5 * 0.75 * transmission * 0.8 * 1.18;
      const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + " vs " + b);
      near(light.x, hdr ? x * 1.15 : x / (1 + 0.16 * x));
      near(light.y, 1.5 * 0.4 * 0.8);
      near(light.z, 0.25);
      const spec = run(fallback);
      const value = 0.7 * 0.6 * transmission * 0.8;
      near(spec.x, value);
      near(spec.y, value * 0.98);
      near(spec.z, value * 0.9);
    }
  }
}

test("the solar shadow fades at the horizon in both glint paths and leaves the lunar term independent", () => {
  glintCheck(shader);
  for (const [from, to] of [
    ["leanExtraDamp * cloudTransmittance", "leanExtraDamp * 1.0"],
    ["moonAniso * macroAo.y", "moonAniso * cloudTransmittance * macroAo.y"],
    ["sunScaled * 1.15, linearHdrOcean", "sunScaled * 1.15, !linearHdrOcean"],
    ["smoothstep(0.0, 0.08, sunElev)", "1.0"],
    ["1.0 - cloudTransmittance * macroAo.y", "1.0 - macroAo.y"],
  ]) {
    assert.equal(shader.split(from).length, 2);
    assert.throws(
      () => glintCheck(shader.replace(from, to)),
      assert.AssertionError,
    );
  }
});

test("only the matching cloud lease and its actual late shadow encoder may settle the ocean atlas", async () => {
  const { engine, gpu } =
    await import("./cloud-formed-current/consumer-tests/support.mjs");
  const { enrollCloudPreparationEncoder } = engine().load(
    gpu + "WebGPUCloudDestroyLifecycle.ts",
  );
  const events = [];
  const context = {
    enqueueAfterCommandEncoderSubmit(encoder, callback) {
      events.push({ encoder, callback });
      return true;
    },
  };
  const viewA = {},
    viewB = {},
    cache = { shadowPublicationView: viewA };
  function lease() {
    return {
      context,
      cache,
      attempt: { totalEnded: true },
      usable: true,
      terminal: false,
      producerEncoder: {},
      pendingEncoders: new Set(),
      submittedEncoders: new Set(),
      abandonedEncoders: new Set(),
      retiredMaskEpochs: new Set(),
      godRayFutureOpen: true,
      lateVisibleFutureOpen: false,
    };
  }
  function register(owner, encoder) {
    assert.equal(enrollCloudPreparationEncoder(owner, encoder), true);
    return events.at(-1).callback;
  }
  const prior = lease(),
    current = lease(),
    oldEncoder = {},
    lateEncoder = {};
  const oldQuits = register(prior, oldEncoder);
  const prepSubmits = register(current, current.producerEncoder);
  const lateAbandons = register(current, lateEncoder);
  const pending = (cache.shadowPendingWrite = {
    lease: current,
    encoder: lateEncoder,
  });
  cache.shadowPublicationView = viewB;
  prepSubmits(true);
  oldQuits(false);
  assert.equal(cache.shadowPendingWrite, pending);
  assert.equal(cache.shadowPublicationView, viewB);
  lateAbandons(false);
  assert.equal(cache.shadowPendingWrite, null);
  assert.equal(cache.shadowPublicationView, null);

  const third = lease(),
    encoder = {};
  const completes = register(third, encoder);
  cache.shadowPendingWrite = { lease: third, encoder };
  cache.shadowPublicationView = viewA;
  completes(true);
  assert.equal(cache.shadowPendingWrite, null);
  assert.equal(cache.shadowPublicationView, viewA);
  // Duplicate disposition from the older lease cannot change this publication.
  lateAbandons(false);
  assert.equal(cache.shadowPublicationView, viewA);

  // A recorded weather bake is also provisional until its producer submits.
  const stale = lease(),
    writer = lease();
  const staleDrop = register(stale, stale.producerEncoder);
  const drop = register(writer, writer.producerEncoder);
  let invalidated = 0;
  Object.assign(cache, {
    shadowLastRenderKey: "prev",
    weatherPendingEncoder: writer.producerEncoder,
    weatherContentVersion: 12,
    weatherDispatchedFrame: 60,
    toroidalClipmap: {
      invalidateColumns() {
        invalidated++;
      },
    },
  });
  staleDrop(false);
  assert.equal(cache.weatherContentVersion, 12);
  assert.equal(invalidated, 0);
  assert.equal(cache.shadowLastRenderKey, "prev");
  drop(false);
  assert.equal(cache.shadowLastRenderKey, undefined);
  assert.equal(cache.weatherContentVersion, -2);
  assert.equal(cache.weatherPendingEncoder, undefined);
  assert.equal(cache.weatherDispatchedFrame, undefined);
  assert.equal(invalidated, 1);
  const next = lease();
  cache.weatherPendingEncoder = next.producerEncoder;
  cache.weatherContentVersion = 13;
  register(next, next.producerEncoder)(true);
  assert.equal(cache.weatherPendingEncoder, undefined);
  assert.equal(cache.weatherContentVersion, 13);
  assert.equal(invalidated, 1);
});

test("view release evicts only its published shadow and prevents late or disabled writes from retaining it", async () => {
  const { engine, gpu } =
    await import("./cloud-formed-current/consumer-tests/support.mjs");
  const api = engine();
  const { releaseCloudViewResources } = api.load(
    gpu + "WebGPUCloudDestroyLifecycle.ts",
  );
  const { openCloudFrameAttempts } = api.load(gpu + "WebGPUCloudCacheTypes.ts");
  const { isViewFeatureResourcesCurrent } = api.load(
    "packages/engine/Source/Scene/ViewFeatureResources.js",
  );
  const src = fs
    .readFileSync(
      new URL(
        "../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
        import.meta.url,
      ),
      "utf8",
    )
    .replaceAll("\r\n", "\n");
  const assignment = "cache.shadowPublicationFrame = pubFrame;";
  assert.equal(src.split(assignment).length, 2);
  const begin = src.lastIndexOf(
    "\n      if (cache.shadowActive",
    src.indexOf(assignment),
  );
  const end = src.indexOf("stages.endStage(CloudCpuStage.SHADOW);", begin);
  assert.ok(begin >= 0 && end > src.indexOf(assignment));
  // Execute the actual publisher and real lifecycle methods with a retained attempt.
  // eslint-disable-next-line no-new-func -- these are the shipped producer's statements
  const publish = new Function(
    "cache",
    "attempt",
    "context",
    "lease",
    "encoder",
    "frameState",
    "frameView",
    "isViewFeatureResourcesCurrent",
    src.slice(begin, end).replace(/\n\s*\}\s*$/, ""),
  );
  const cache = { shadowActive: true, shadowCascadeActive: false },
    context = { _cloudCache: cache };
  const a = { effectiveContext: context },
    b = { effectiveContext: context },
    attempt = { view: a, frameNumber: 7 };
  const invoke = () =>
    publish(
      cache,
      attempt,
      context,
      {},
      {},
      { frameNumber: 7, view: a },
      a,
      isViewFeatureResourcesCurrent,
    );
  try {
    openCloudFrameAttempts.set(context, attempt);
    invoke();
    assert.equal(cache.shadowPublicationView, a);
    releaseCloudViewResources(context, b);
    assert.equal(cache.shadowPublicationView, a);
    assert.equal(attempt.shadowViewReleased, undefined);
    releaseCloudViewResources(context, a);
    assert.equal(cache.shadowPublicationView, null);
    assert.equal(cache.shadowPendingWrite, null);
    assert.equal(attempt.shadowViewReleased, true);
    invoke();
    assert.equal(cache.shadowPublicationView, null);
    delete attempt.shadowViewReleased;
    cache.shadowActive = false;
    invoke();
    assert.equal(cache.shadowPublicationView, null);
    cache.shadowCascadeActive = true;
    invoke();
    assert.equal(cache.shadowPublicationView, a);
  } finally {
    openCloudFrameAttempts.delete(context);
  }
});
