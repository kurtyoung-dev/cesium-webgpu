import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourcePrefix = pathToFileURL(
  path.join(repoRoot, "packages/engine/Source") + path.sep,
).href;
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  path.join(
    repoRoot,
    "packages/engine/Source/ThirdParty/Workers/cesium_wasm.js",
  ),
).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith("ThirdParty/Workers/cesium_wasm.js") ||
      specifier.endsWith("ThirdParty\\Workers\\cesium_wasm.js")
    ) {
      return { url: canonicalCesiumWasmGlueUrl, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")
      ) {
        const tsCandidate = new URL(
          `${specifier.slice(0, -3)}.ts`,
          context.parentURL,
        );
        if (existsSync(fileURLToPath(tsCandidate))) {
          return { url: tsCandidate.href, shortCircuit: true };
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".ts")) {
      const tsSource = readFileSync(fileURLToPath(url), "utf8");
      const { code } = transformSync(tsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

describe("Horizon 0.2a: Correctness, Panics & WASM Bounds", () => {
  let BoundingRectangle;
  let Cartesian3;
  let ClassificationType;
  let ComponentDatatype;
  let GeographicProjection;
  let Geometry;
  let GeometryAttribute;
  let GeometryPipeline;
  let Matrix4;
  let Pass;
  let PrimitivePipeline;
  let PrimitiveType;
  let ViewportQuad;
  let ClassificationPrimitive;
  let WasmGeometryPipelineBridge;
  let WasmArenaSlot;
  let WasmLoader;
  let WebGPUViewportQuad;
  let hasWgslSubgroups;

  before(async () => {
    ({ default: BoundingRectangle } =
      await import("../../../../core/Source/BoundingRectangle.js"));
    ({ default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js"));
    ({ default: ClassificationType } =
      await import("../../../Source/Scene/ClassificationType.js"));
    ({ default: ComponentDatatype } =
      await import("../../../../core/Source/ComponentDatatype.js"));
    ({ default: GeographicProjection } =
      await import("../../../../core/Source/GeographicProjection.js"));
    ({ default: Geometry } =
      await import("../../../../core/Source/Geometry.js"));
    ({ default: GeometryAttribute } =
      await import("../../../../core/Source/GeometryAttribute.js"));
    ({ default: GeometryPipeline } =
      await import("../../../../core/Source/GeometryPipeline.js"));
    ({ default: Matrix4 } = await import("../../../../core/Source/Matrix4.js"));
    ({ default: Pass } = await import("../../../Source/Renderer/Pass.js"));
    ({ default: PrimitivePipeline } =
      await import("../../../Source/Scene/PrimitivePipeline.js"));
    ({ default: PrimitiveType } =
      await import("../../../../core/Source/PrimitiveType.js"));
    ({ default: ViewportQuad } =
      await import("../../../Source/Scene/ViewportQuad.js"));
    ({ default: ClassificationPrimitive } =
      await import("../../../Source/Scene/ClassificationPrimitive.js"));
    ({ default: WasmGeometryPipelineBridge } =
      await import("../../../Source/Scene/WasmGeometryPipelineBridge.js"));
    ({ WasmArenaSlot } =
      await import("../../../Source/Scene/WasmArenaSlots.js"));
    WasmLoader = await import("../../../Source/Scene/WasmLoader.js");
    // These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
    WasmLoader.default.accelerationEnabled = true;
    ({ WebGPUViewportQuad } =
      await import("../../../Source/Renderer/WebGPU/WebGPUViewportQuad.ts"));
    ({ hasWgslSubgroups } =
      await import("../../../Source/Renderer/WebGPU/WebGPUWave15ShaderSpecializer.ts"));

    const wasmPath = path.join(
      repoRoot,
      "packages/engine/Source/ThirdParty/Workers/cesium_wasm_bg.wasm",
    );
    const wasmBytes = new Uint8Array(readFileSync(wasmPath));
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url =
        typeof input === "string" ? input : (input?.href ?? String(input));
      if (url.includes("cesium_wasm_bg.wasm")) {
        return new Response(wasmBytes, {
          headers: { "Content-Type": "application/wasm" },
        });
      }
      return origFetch(input);
    };
    try {
      WasmLoader._setCesiumWasmForTest(null, null, false);
      const ok = await WasmLoader.loadCesiumWasm();
      assert.equal(ok, true, "cesium-wasm must load in Node");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  function makeCompressionGeometry(vertexCount) {
    const st = new Float32Array(vertexCount * 2);
    const tangent = new Float32Array(vertexCount * 3);
    const bitangent = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      st[i * 2] = (i % 17) / 16;
      st[i * 2 + 1] = ((i * 3) % 19) / 18;
      tangent[i * 3] = 1;
      tangent[i * 3 + 1] = 0;
      tangent[i * 3 + 2] = 0;
      bitangent[i * 3] = 0;
      bitangent[i * 3 + 1] = 1;
      bitangent[i * 3 + 2] = 0;
    }
    return new Geometry({
      primitiveType: PrimitiveType.TRIANGLES,
      attributes: {
        st: new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 2,
          values: st,
        }),
        tangent: new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 3,
          values: tangent,
        }),
        bitangent: new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 3,
          values: bitangent,
        }),
      },
    });
  }

  it("compress_normals_and_st and GeometryPipeline match on !hasNormal && hasSt && hasTangent && hasBitangent without WASM panic", async () => {
    const vertexCount = 32;
    const geomJs = makeCompressionGeometry(vertexCount);
    const geomWasm = makeCompressionGeometry(vertexCount);

    GeometryPipeline.compressVertices(geomJs);

    const bridge = new WasmGeometryPipelineBridge();
    bridge.threshold = 4;
    await bridge.loadWasm();
    bridge.compressVertices(geomWasm);

    assert.equal(bridge._lastWasmUsed, true);
    assert.equal(
      geomJs.attributes.compressedAttributes.componentsPerAttribute,
      3,
    );
    assert.equal(
      geomWasm.attributes.compressedAttributes.componentsPerAttribute,
      3,
    );
    assert.equal(
      geomWasm.attributes.compressedAttributes.values.length,
      vertexCount * 3,
    );
    for (let i = 0; i < vertexCount * 3; i++) {
      assert.ok(
        Math.abs(
          geomJs.attributes.compressedAttributes.values[i] -
            geomWasm.attributes.compressedAttributes.values[i],
        ) <= 1e-6,
        `mismatch at compressed[${i}]`,
      );
    }
  });

  it("query_terrain_height_grid_batch guards OOB vertex indices and inverted CSR cell offsets", () => {
    const wasm = WasmLoader.getCesiumWasm();
    const slot = WasmArenaSlot.TERRAIN_MESH ?? 0;
    const totalBytes = 4096;
    const basePtr = wasm.alloc_buffer_slot(slot, totalBytes);
    assert.ok(basePtr !== 0);

    const mem = WasmLoader.getCesiumWasmMemory();
    const dv = new DataView(mem.buffer);

    // Layout inside basePtr: u(3*2=6 -> 8), v(8), h(8), idx(3*4=12 -> 16),
    // offsets(257*4=1028), triList(4*4=16), queryUv(16), outH(8).
    let cur = basePtr;
    const uPtr = cur;
    cur += 8;
    const vPtr = cur;
    cur += 8;
    const hPtr = cur;
    cur += 8;
    const idxPtr = cur;
    cur += 16;
    const offPtr = cur;
    cur += 1032; // 257 * 4 = 1028 rounded up to 8-byte alignment
    const triPtr = cur;
    cur += 16;
    const qPtr = cur;
    cur += 16;
    const outPtr = cur;

    new Uint16Array(mem.buffer, uPtr, 3).set([0, 32767, 0]);
    new Uint16Array(mem.buffer, vPtr, 3).set([0, 0, 32767]);
    new Uint16Array(mem.buffer, hPtr, 3).set([0, 16384, 32767]);

    // Case A: valid triangle vs OOB vertex index (9999 >= vertex_count=3)
    new Uint32Array(mem.buffer, idxPtr, 6).set([0, 1, 9999, 0, 1, 2]);
    const offsets = new Uint32Array(mem.buffer, offPtr, 257);
    offsets.fill(0);
    offsets[0] = 0;
    offsets[1] = 1; // tri 0 has i2=9999 (OOB)
    new Uint32Array(mem.buffer, triPtr, 4).set([0, 1, 0, 0]);
    new Float64Array(mem.buffer, qPtr, 2).set([327.67, 327.67]);
    new Float64Array(mem.buffer, outPtr, 1).set([1234.0]);

    const rcOob = wasm.query_terrain_height_grid_batch(
      uPtr,
      vPtr,
      hPtr,
      3,
      idxPtr,
      6,
      offPtr,
      triPtr,
      4,
      0.0,
      32767.0,
      qPtr,
      1,
      outPtr,
    );
    assert.equal(rcOob, 1);
    assert.ok(Number.isNaN(dv.getFloat64(outPtr, true)));

    // Case B: inverted CSR offsets (start=3 > end=1) must not slice-panic
    offsets[0] = 3;
    offsets[1] = 1;
    const rcInv = wasm.query_terrain_height_grid_batch(
      uPtr,
      vPtr,
      hPtr,
      3,
      idxPtr,
      6,
      offPtr,
      triPtr,
      4,
      0.0,
      32767.0,
      qPtr,
      1,
      outPtr,
    );
    assert.equal(rcInv, 1);
    assert.ok(Number.isNaN(dv.getFloat64(outPtr, true)));

    // Case C: valid tri index 1 yields interpolated height
    offsets[0] = 1;
    offsets[1] = 2;
    const rcValid = wasm.query_terrain_height_grid_batch(
      uPtr,
      vPtr,
      hPtr,
      3,
      idxPtr,
      6,
      offPtr,
      triPtr,
      4,
      0.0,
      32767.0,
      qPtr,
      1,
      outPtr,
    );
    assert.equal(rcValid, 1);
    const expectedH = (0.01 * (16384 / 32767) + 0.01 * 1.0) * 32767.0;
    assert.ok(
      Math.abs(dv.getFloat64(outPtr, true) - expectedH) < 1.0,
      `got ${dv.getFloat64(outPtr, true)} expected ${expectedH}`,
    );
  });

  it("ViewportQuad preserves WebGPU materialUniforms function across frames, reuses Float32Array(4) scratch, and warns once on bind-group mismatch", () => {
    const mockMat = {
      uniforms: {
        color: { red: 0.1, green: 0.2, blue: 0.3, alpha: 0.4 },
      },
      shaderSource: "",
      _uniforms: {},
      update() {},
    };
    const quad = new ViewportQuad(new BoundingRectangle(0, 0, 10, 10), mockMat);
    const createdCommands = [];
    const context = {
      isWebGPU: true,
      createViewportQuadCommand(...args) {
        const opts = args[1];
        const cmd = {
          uniformMap: opts.uniformMap,
          renderState: opts.renderState,
          owner: opts.owner,
        };
        createdCommands.push(cmd);
        return cmd;
      },
    };
    const frameState = {
      passes: { render: true },
      context,
      commandList: [],
    };

    quad.material.uniforms.color = {
      red: 0.1,
      green: 0.2,
      blue: 0.3,
      alpha: 0.4,
    };
    quad.update(frameState);
    assert.equal(createdCommands.length, 1);
    const fn1 = createdCommands[0].uniformMap.materialUniforms;
    assert.equal(typeof fn1, "function");
    const scratch1 = fn1();

    quad.material.uniforms.color = {
      red: 0.5,
      green: 0.6,
      blue: 0.7,
      alpha: 0.8,
    };
    quad.update(frameState);
    assert.equal(
      typeof createdCommands[0].uniformMap.materialUniforms,
      "function",
    );
    assert.equal(createdCommands[0].uniformMap.materialUniforms, fn1);
    const scratch2 = fn1();
    assert.equal(scratch2, scratch1, "must reuse persistent Float32Array(4)");
    assert.ok(Math.abs(scratch2[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(scratch2[3] - 0.8) < 1e-6);

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const fakeDevice = {
        createShaderModule: () => ({}),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
        createSampler: () => ({}),
        createTexture: () => ({ createView: () => ({}) }),
        createBuffer: () => ({
          destroy() {},
          getMappedRange: () => new ArrayBuffer(16),
          unmap() {},
        }),
        queue: { writeBuffer() {} },
      };
      const vq = new WebGPUViewportQuad(fakeDevice);
      const cmd = vq.createCommand("fn fs() {}", "bgra8unorm", {
        uniformMap: { broken: () => 42 },
      });
      const pass = { setPipeline() {}, setBindGroup() {}, draw() {} };
      cmd.execute(pass);
      cmd.execute(pass);
      assert.equal(warnings.length, 1, "bind-group mismatch must warn once");
    } finally {
      console.warn = origWarn;
    }
  });

  it("WebGPUGroundPrimitiveRenderer routes 3D-Tile classification to Pass 7/8 and ClassificationPrimitive pushes ignoreShowCommand under invertClassification", () => {
    const rendererSrc = readFileSync(
      path.join(
        repoRoot,
        "packages/engine/Source/Renderer/WebGPU/WebGPUGroundPrimitiveRenderer.js",
      ),
      "utf8",
    );
    assert.ok(
      rendererSrc.includes(
        "groundPasses.push(Pass.CESIUM_3D_TILE_CLASSIFICATION);",
      ),
      "must route 3D-Tile classification to Pass.CESIUM_3D_TILE_CLASSIFICATION (7)",
    );
    assert.ok(
      rendererSrc.includes(
        "groundPasses.includes(Pass.CESIUM_3D_TILE_CLASSIFICATION)",
      ),
      "ignoreShowCommand check must inspect Pass.CESIUM_3D_TILE_CLASSIFICATION (7)",
    );
    assert.ok(
      rendererSrc.includes(
        "pass: Pass.CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW",
      ),
      "ignoreShowCommand must carry Pass.CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW (8)",
    );
    assert.equal(Pass.CESIUM_3D_TILE_CLASSIFICATION, 7);
    assert.equal(Pass.CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW, 8);

    const cp = Object.create(ClassificationPrimitive.prototype);
    cp._show = true;
    cp._primitive = { update() {}, ready: false };
    const colorCmd = { tag: "color" };
    const ignoreCmd = { tag: "ignoreShow" };
    const frameBase = {
      context: {
        isWebGPU: true,
        getFeatureRenderer: () => ({
          createCommands: () => ({
            colorCommands: [colorCmd],
            ignoreShowCommand: ignoreCmd,
          }),
        }),
      },
      afterRender: [],
      invertClassification: false,
      commandList: [],
    };
    cp.update(frameBase);
    assert.deepEqual(frameBase.commandList, [colorCmd]);

    frameBase.commandList = [];
    frameBase.invertClassification = true;
    cp.update(frameBase);
    assert.deepEqual(frameBase.commandList, [colorCmd, ignoreCmd]);
    assert.equal(ClassificationType.CESIUM_3D_TILE, 1);
  });

  it("Scene.js render(scene) starts from the default view unless _renderFromCurrentView, and binds view.effectiveContext before uniformState.update", () => {
    const sceneSrc = readFileSync(
      path.join(repoRoot, "packages/engine/Source/Scene/Scene.js"),
      "utf8",
    );
    const fnStart = sceneSrc.indexOf("function render(scene) {");
    assert.ok(fnStart >= 0);
    const slice = sceneSrc
      .slice(fnStart, fnStart + 1800)
      .replace(/\r\n/g, "\n");
    assert.ok(
      slice.includes(
        "scene._renderFromCurrentView === true && defined(scene._view)\n      ? scene._view\n      : scene._defaultView;",
      ),
      "caller-assigned scene._view is kept only while _renderFromCurrentView is true",
    );
    const effIdx = slice.indexOf("const viewContext = view.effectiveContext;");
    const ctxIdx = slice.indexOf(
      "const context = defined(viewContext) ? viewContext : scene.context;",
    );
    const usDeclIdx = slice.indexOf("const { uniformState } = context;");
    const usUpdIdx = slice.indexOf("uniformState.update(frameState);");
    assert.ok(
      effIdx > 0 &&
        ctxIdx > effIdx &&
        usDeclIdx > ctxIdx &&
        usUpdIdx > usDeclIdx,
    );
  });

  it("hasWgslSubgroups gates exclusively on device.features even when navigator exposes wgslLanguageFeatures", () => {
    const prevDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          wgslLanguageFeatures: new Set(["subgroups"]),
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      assert.equal(hasWgslSubgroups(null), false);
      assert.equal(hasWgslSubgroups({ features: new Set() }), false);
      assert.equal(
        hasWgslSubgroups({ features: new Set(["subgroups"]) }),
        true,
      );
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, "navigator", prevDescriptor);
      } else {
        delete globalThis.navigator;
      }
    }
  });

  it("PrimitivePipeline.combineGeometry preserves sub-millimeter Earth-radius Float64 precision through RTE encoding", () => {
    const makeTri = () =>
      new Geometry({
        primitiveType: PrimitiveType.TRIANGLES,
        attributes: {
          position: new GeometryAttribute({
            componentDatatype: ComponentDatatype.FLOAT,
            componentsPerAttribute: 3,
            values: new Float32Array([
              0.0, 0.0, 0.0, 1.0, 0.25, -0.5, -0.75, 2.0, 0.125,
            ]),
          }),
        },
        indices: new Uint16Array([0, 1, 2]),
      });
    const modelMatrix0 = Matrix4.fromTranslation(
      new Cartesian3(6378137.0, 1234.5, -5678.25),
    );
    const modelMatrix1 = Matrix4.fromTranslation(
      new Cartesian3(6378200.0, 2000.0, -5000.0),
    );

    const packed = PrimitivePipeline.combineGeometry({
      instances: [
        { geometry: makeTri(), modelMatrix: modelMatrix0 },
        { geometry: makeTri(), modelMatrix: modelMatrix1 },
      ],
      ellipsoid: GeographicProjection.defaultEllipsoid,
      projection: new GeographicProjection(),
      elementIndexUintSupported: true,
      scene3DOnly: true,
      vertexCacheOptimize: false,
      compressVertices: false,
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    });

    const outGeom = packed.geometries[0];
    const high = outGeom.attributes.position3DHigh.values;
    const low = outGeom.attributes.position3DLow.values;
    assert.ok(high && low);
    // Vertex 1: (6378137 + 1.0, 1234.5 + 0.25, -5678.25 - 0.5)
    const rx = high[3] + low[3];
    const ry = high[4] + low[4];
    const rz = high[5] + low[5];
    assert.ok(Math.abs(rx - 6378138.0) < 1e-4, `rx=${rx}`);
    assert.ok(Math.abs(ry - 1234.75) < 1e-4, `ry=${ry}`);
    assert.ok(Math.abs(rz - -5678.75) < 1e-4, `rz=${rz}`);
  });
});
