// @purpose With nothing set, the WebAssembly acceleration call sites, the
// meshopt worker pool and the MVT worker pool behave as the JavaScript paths
// they gate: a ready cesium_wasm module is never touched, no meshopt Blob-URL
// worker pool is requested and the MVT decoder keeps one worker. Turning
// WasmLoader.accelerationEnabled or GltfBufferViewLoader.meshoptWorkers on
// reaches the delivered paths again, so every gate is shown to be live. It
// also pins the compressed-attribute layout of GeometryPipeline.compressVertices
// against main's function.
import { transformSync } from "esbuild";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, describe, it } from "node:test";

// An engine path; a `Core/` module that moved to `@cesium/core` resolves from
// packages/core/Source instead.
const src = (rel) => {
  const engine = `../../../Source/${rel}`;
  if (
    rel.startsWith("Core/") &&
    !existsSync(new URL(engine, import.meta.url))
  ) {
    const core = `../../../../core/Source/${rel.slice("Core/".length)}`;
    if (existsSync(new URL(core, import.meta.url))) {
      return core;
    }
  }
  return engine;
};

/**
 * Imports a private copy of an engine module whose relative imports resolve
 * to the shared engine modules, with extra module-level names exported. An
 * import named in `stubs` is replaced by the given module source.
 */
async function importExposing(rel, names, stubs = {}) {
  const fileUrl = new URL(src(rel), import.meta.url);
  const text = readFileSync(fileUrl, "utf8").replace(
    /from\s+"(?<specifier>[^"]+)"/g,
    (...args) => {
      const { specifier } = args[args.length - 1];
      if (specifier in stubs) {
        return `from "data:text/javascript,${encodeURIComponent(stubs[specifier])}"`;
      }
      // A data: module cannot resolve a package name, so `@cesium/core` is
      // resolved here to the same module the engine imports.
      if (specifier === "@cesium/core") {
        return `from "${import.meta.resolve(specifier)}"`;
      }
      return specifier.startsWith(".")
        ? `from "${new URL(specifier, fileUrl).href}"`
        : `from "${specifier}"`;
    },
  );
  const exposed = `${text}\nexport { ${names.join(", ")} };\n`;
  return import(
    `data:text/javascript;base64,${Buffer.from(exposed, "utf8").toString("base64")}`
  );
}

const { default: WasmLoader, _setCesiumWasmForTest } = await import(
  src("Scene/WasmLoader.js")
);
const { default: WasmFeatureDetection } = await import(
  src("Core/WasmFeatureDetection.js")
);
const { default: Matrix4 } = await import(src("Core/Matrix4.js"));
const { default: Cartesian3 } = await import(src("Core/Cartesian3.js"));
const { default: OrientedBoundingBox } = await import(
  src("Core/OrientedBoundingBox.js")
);
const { default: GeometryPipeline } = await import(
  src("Core/GeometryPipeline.js")
);
const { default: Geometry } = await import(src("Core/Geometry.js"));
const { default: GeometryAttribute } = await import(
  src("Core/GeometryAttribute.js")
);
const { default: ComponentDatatype } = await import(
  src("Core/ComponentDatatype.js")
);
const { default: PrimitiveType } = await import(src("Core/PrimitiveType.js"));
const { default: ModelSkin } = await import(src("Scene/Model/ModelSkin.js"));
const { default: ImplicitAvailabilityBitstream } = await import(
  src("Scene/ImplicitAvailabilityBitstream.js")
);
// Importing the bridges installs the hooks the call sites consult.
await import(src("Scene/WasmGeometryPipelineBridge.js"));
await import(src("Scene/WasmImplicitTilesBridge.js"));
const { default: MVTTileDecoder } = await import(
  src("Scene/MVTTileDecoder.js")
);
const { default: AttributeCompression } = await import(
  src("Core/AttributeCompression.js")
);
const { default: BoundingSphere } = await import(src("Core/BoundingSphere.js"));
const { default: Cartesian2 } = await import(src("Core/Cartesian2.js"));
const { default: Cartesian4 } = await import(src("Core/Cartesian4.js"));
const { default: Ellipsoid } = await import(src("Core/Ellipsoid.js"));
const { default: EllipsoidGeometry } = await import(
  src("Core/EllipsoidGeometry.js")
);
const { default: GeographicProjection } = await import(
  src("Core/GeographicProjection.js")
);
const { default: GeometryInstance } = await import(
  src("Core/GeometryInstance.js")
);
const { default: HeightmapTessellator } = await import(
  src("Core/HeightmapTessellator.js")
);
const { default: Intersect } = await import(src("Core/Intersect.js"));
const { default: QuantizedMeshTerrainData } = await import(
  src("Core/QuantizedMeshTerrainData.js")
);
const { default: Rectangle } = await import(src("Core/Rectangle.js"));
const { default: VertexFormat } = await import(src("Core/VertexFormat.js"));
const { default: Pass } = await import(src("Renderer/Pass.js"));
const { packNormalsToSnorm1010102 } = await import(
  src("Renderer/WebGPU/WebGPUModelVertexPacking.ts")
);
const { default: CommandSorter } = await import(src("Scene/CommandSorter.js"));
const { default: ModelRuntimeNode } = await import(
  src("Scene/Model/ModelRuntimeNode.js")
);
const { default: PrimitivePipeline } = await import(
  src("Scene/PrimitivePipeline.js")
);
const { default: SceneOctree } = await import(src("Scene/SceneOctree.js"));
const { default: WasmCullBridge } = await import(
  src("Scene/WasmCullBridge.js")
);
const { default: WasmPointCloudBridge } = await import(
  src("Scene/WasmPointCloudBridge.js")
);
const { default: WasmSortBridge } = await import(
  src("Scene/WasmSortBridge.js")
);
const { decodeMVT, getSharedWasmMvtBridge } = await import(
  src("Scene/decodeMVT.js")
);
const { default: buildVectorGltfFromMVT } = await import(
  src("Scene/buildVectorGltfFromMVT.js")
);
// Importing these bridges registers the heightmap bridge with the tessellator
// and the height-grid hooks with QuantizedMeshTerrainData.
await import(src("Scene/WasmHeightmapBridge.js"));
await import(src("Scene/WasmQuantizedMeshBridge.js"));
// The point cloud, its shading and eye-dome lighting pull in shader modules
// Node cannot load; the transparent-point sort reads only these shading fields.
const { renderFrame } = await importExposing(
  "Scene/TimeDynamicPointCloud.js",
  ["renderFrame"],
  {
    "./PointCloud.js": "export default class PointCloud {}",
    "./PointCloudEyeDomeLighting.js":
      "export default class PointCloudEyeDomeLighting {}",
    "./PointCloudShading.js":
      "export default class PointCloudShading { constructor() { this.attenuation = false; this.geometricErrorScale = 1.0; this.normalShading = true; } }",
  },
);
const { default: mainCompressVertices } =
  await import("./mainCompressVerticesFixture.mjs");
const { default: TaskProcessor } = await import(src("Core/TaskProcessor.js"));
const { default: GeographicTilingScheme } = await import(
  src("Core/GeographicTilingScheme.js")
);
const { default: HeightmapTerrainData } = await import(
  src("Core/HeightmapTerrainData.js")
);
const { default: CesiumTerrainProviderHelpers } = await import(
  src("Core/CesiumTerrainProviderHelpers.js")
);
const { default: PrimitiveState } = await import(
  src("Scene/PrimitiveState.js")
);
// The primitive helpers pull in renderer modules Node cannot load; the
// geometry loading paths read none of them.
const primitiveGeometryHelpers = await importExposing(
  "Scene/PrimitiveGeometryHelpers.js",
  [],
  {
    "../Renderer/VertexArray.js": "export default class VertexArray {}",
    "./BatchTable.js": "export default class BatchTable {}",
    "./PrimitiveCommandHelpers.js":
      "export function updateBoundingVolumes() {}",
  },
);
// Each worker module's default export is its task function once the
// task-processor wrapper is replaced by the identity.
const workerStubs = {
  "./createTaskProcessorWorker.js":
    "export default function (taskFunction) { return taskFunction; }",
  lerc: "export default {}",
};
const workerTasks = [];
for (const name of [
  "combineGeometry",
  "createGeometry",
  "createVerticesFromHeightmap",
  "createVerticesFromQuantizedTerrainMesh",
  "decodeMVTTile",
]) {
  const { default: task } = await importExposing(
    `Workers/${name}.js`,
    [],
    workerStubs,
  );
  workerTasks.push({ name, task });
}

/**
 * A cesium_wasm stand-in that records every export a caller reads. Every
 * export is a function returning 0, so arena allocations fail and bridges
 * fall back to JavaScript after touching the module.
 */
function makeRecordingWasm() {
  const touched = [];
  const module = new Proxy(
    {},
    {
      get(target, key) {
        if (typeof key === "symbol" || key === "then") {
          return Reflect.get(target, key);
        }
        touched.push(String(key));
        return () => 0;
      },
    },
  );
  return { module, touched };
}

function makeSkin(count) {
  const joints = [];
  const inverseBindMatrices = [];
  for (let i = 0; i < count; i++) {
    joints.push({
      transformToRoot: Matrix4.fromTranslation(
        new Cartesian3(i, -i, 0.5 * i),
        new Matrix4(),
      ),
      transform: Matrix4.fromUniformScale(1.0 + 0.01 * i, new Matrix4()),
    });
    inverseBindMatrices.push(
      Matrix4.fromTranslation(new Cartesian3(-0.1 * i, 0.2, -2), new Matrix4()),
    );
  }
  return {
    joints,
    inverseBindMatrices,
    _jointMatrices: Array.from({ length: count }, () => new Matrix4()),
    updateJointMatrices: ModelSkin.prototype.updateJointMatrices,
  };
}

function makePoints(count) {
  const points = [];
  for (let i = 0; i < count; i++) {
    points.push(
      new Cartesian3(
        6378137.0 + 10 * Math.sin(i),
        25 * Math.cos(i * 0.7),
        5 * i,
      ),
    );
  }
  return points;
}

function makeGridGeometry(side) {
  const positions = new Float64Array(side * side * 3);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const o = (y * side + x) * 3;
      positions[o] = x;
      positions[o + 1] = y;
      positions[o + 2] = Math.sin(x * 0.3) * Math.cos(y * 0.2);
    }
  }
  const indices = [];
  for (let y = 0; y < side - 1; y++) {
    for (let x = 0; x < side - 1; x++) {
      const i = y * side + x;
      indices.push(i, i + 1, i + side, i + 1, i + side + 1, i + side);
    }
  }
  return new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values: positions,
      }),
    },
    indices: new Uint32Array(indices),
    primitiveType: PrimitiveType.TRIANGLES,
  });
}

function makeBitstream(lengthBits) {
  const bytes = new Uint8Array(Math.ceil(lengthBits / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (i * 37 + 11) & 0xff;
  }
  return bytes;
}

function countBits(bytes, lengthBits) {
  let count = 0;
  for (let i = 0; i < lengthBits; i++) {
    count += (bytes[i >> 3] >> (i % 8)) & 1;
  }
  return count;
}

function makeSortCommands(count) {
  const commands = [];
  for (let i = 0; i < count; i++) {
    commands.push({
      id: i,
      boundingVolume: new BoundingSphere(
        new Cartesian3(((i * 7) % count) * 2 + 10, 3, -4),
        1,
      ),
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
      pass: Pass.TRANSLUCENT,
      cull: true,
      occlude: true,
      visibilityMask: 0xffffffff,
    });
  }
  return commands;
}

const sortScene = {
  _wasmSortThresholdOverride: 1,
  camera: { positionWC: new Cartesian3(0, 0, 0) },
};

const insideCullingVolume = {
  planes: [
    new Cartesian4(1, 0, 0, 1.0e6),
    new Cartesian4(-1, 0, 0, 1.0e6),
    new Cartesian4(0, 1, 0, 1.0e6),
    new Cartesian4(0, -1, 0, 1.0e6),
    new Cartesian4(0, 0, 1, 1.0e6),
    new Cartesian4(0, 0, -1, 1.0e6),
  ],
  computeVisibility: () => Intersect.INSIDE,
  computeVisibilityWithPlaneMask: () => Intersect.INSIDE,
};

function makeHeightmap(side) {
  const heights = new Float32Array(side * side);
  for (let i = 0; i < heights.length; i++) {
    heights[i] = 100 + 5 * Math.sin(i * 0.1);
  }
  return heights;
}

function makeQuantizedMesh(side) {
  const vertexCount = side * side;
  const quantized = new Uint16Array(vertexCount * 3);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = y * side + x;
      quantized[i] = Math.round((x / (side - 1)) * 32767);
      quantized[vertexCount + i] = Math.round((y / (side - 1)) * 32767);
      quantized[2 * vertexCount + i] = (i * 97) % 32768;
    }
  }
  const indices = [];
  for (let y = 0; y < side - 1; y++) {
    for (let x = 0; x < side - 1; x++) {
      const i = y * side + x;
      indices.push(i, i + 1, i + side, i + 1, i + side + 1, i + side);
    }
  }
  return new QuantizedMeshTerrainData({
    minimumHeight: 0.0,
    maximumHeight: 100.0,
    quantizedVertices: quantized,
    indices: new Uint16Array(indices),
    boundingSphere: new BoundingSphere(),
    horizonOcclusionPoint: new Cartesian3(),
    westIndices: [],
    southIndices: [],
    eastIndices: [],
    northIndices: [],
    westSkirtHeight: 1.0,
    southSkirtHeight: 1.0,
    eastSkirtHeight: 1.0,
    northSkirtHeight: 1.0,
    childTileMask: 15,
  });
}

const terrainRectangle = new Rectangle(0.0, 0.0, 0.01, 0.01);

function encodeVarint(value, out) {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function zigzag(n) {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function lengthDelimited(tag, bytes, out) {
  out.push(tag);
  encodeVarint(bytes.length, out);
  out.push(...bytes);
}

// A Mapbox Vector Tile with one layer holding one square polygon.
function makeMvtTile() {
  const geometry = [];
  for (const c of [
    (1 << 3) | 1,
    zigzag(256),
    zigzag(256),
    (3 << 3) | 2,
    zigzag(512),
    zigzag(0),
    zigzag(0),
    zigzag(512),
    zigzag(-512),
    zigzag(0),
    (1 << 3) | 7,
  ]) {
    encodeVarint(c, geometry);
  }
  const feature = [0x08, 0x07, 0x18, 0x03];
  lengthDelimited(0x22, geometry, feature);
  const layer = [0x78, 0x02];
  lengthDelimited(0x0a, Array.from(Buffer.from("squares", "utf8")), layer);
  lengthDelimited(0x12, feature, layer);
  layer.push(0x28);
  encodeVarint(4096, layer);
  const tile = [];
  lengthDelimited(0x1a, layer, tile);
  return new Uint8Array(tile);
}

const pointCloudCount = 6000;

// Points on the x axis at distinct distances from the origin, in shuffled
// order, so back-to-front order is the order of decreasing x.
function makePointCloudFrame() {
  const positions = new Float32Array(pointCloudCount * 3);
  for (let i = 0; i < pointCloudCount; i++) {
    positions[i * 3] = ((i * 7919) % pointCloudCount) * 2 + 100;
  }
  const pointCloud = {
    _isTranslucent: true,
    _pointsLength: pointCloudCount,
    pointsLength: pointCloudCount,
    _parsedContent: { positions, pointsLength: pointCloudCount },
    update() {},
  };
  const owner = {
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    sortTransparentPoints: true,
    _pointCloudBridge: null,
  };
  const frameState = {
    camera: { positionWC: new Cartesian3(0, 0, 0) },
    context: undefined,
    frameNumber: 1,
  };
  return { owner, frame: { pointCloud, uri: "frame" }, frameState, positions };
}

function renderPointCloudFrame() {
  const { owner, frame, frameState } = makePointCloudFrame();
  renderFrame(owner, frame, { timeSinceLoad: 0, isClipped: false }, frameState);
  return { owner, pointCloud: frame.pointCloud };
}

function makePointCloudBridge() {
  const bridge = new WasmPointCloudBridge();
  bridge.threshold = 1;
  return bridge;
}

const pointCloudPlanes = new Float32Array([
  1, 0, 0, 1.0e6, -1, 0, 0, 1.0e6, 0, 1, 0, 1.0e6, 0, -1, 0, 1.0e6, 0, 0, 1,
  1.0e6, 0, 0, -1, 1.0e6,
]);

// The class: a call site that runs WebAssembly where the delivered tree
// added it. Each case runs the site once with a ready recording module.
const accelerationSites = [
  {
    name: "CommandSorter translucent back-to-front sort (5000 commands)",
    run: () =>
      CommandSorter.executeTranslucentCommandsBackToFront(
        sortScene,
        () => {},
        undefined,
        makeSortCommands(5000),
      ),
  },
  {
    name: "CommandSorter translucent front-to-back sort (5000 commands)",
    run: () =>
      CommandSorter.executeTranslucentCommandsFrontToBack(
        sortScene,
        () => {},
        undefined,
        makeSortCommands(5000),
      ),
  },
  {
    name: "ModelRuntimeNode.updateJointMatrices (40 joints)",
    run: () =>
      ModelRuntimeNode.prototype.updateJointMatrices.call({
        _runtimeSkin: {
          updateJointMatrices() {},
          jointMatrices: makeSkin(40).inverseBindMatrices,
        },
        _computedJointMatrices: [],
        _wasmJointThresholdOverride: 1,
        transformToRoot: Matrix4.fromTranslation(new Cartesian3(1, 2, 3)),
        transform: Matrix4.fromUniformScale(2.0),
      }),
  },
  {
    name: "SceneOctree.collectVisibleSorted",
    run: () => {
      const octree = new SceneOctree({
        enabled: true,
        maxCommandsPerNode: 1,
        maxDepth: 1,
        minCommandsForOctree: 1,
        rootHalfExtent: 100,
      });
      const commands = makeSortCommands(16);
      octree.build(commands, 1, octree.updateCommandSetRevision(commands));
      octree._sortBridge = new WasmSortBridge({ threshold: 1 });
      return octree.collectVisibleSorted(
        insideCullingVolume,
        undefined,
        new Cartesian3(0, 0, 0),
        true,
      );
    },
  },
  {
    name: "SceneOctree.cullBypassCommands through WasmCullBridge",
    run: () => {
      const octree = new SceneOctree({ enabled: true });
      octree._cullBridge = new WasmCullBridge({ threshold: 1 });
      return octree.cullBypassCommands(
        insideCullingVolume,
        makeSortCommands(16),
        new Cartesian3(0, 0, 0),
      );
    },
  },
  {
    name: "HeightmapTessellator.computeVertices (65x65)",
    run: () =>
      HeightmapTessellator.computeVertices({
        heightmap: makeHeightmap(65),
        width: 65,
        height: 65,
        skirtHeight: 0.0,
        nativeRectangle: terrainRectangle,
        _wasmThresholdOverride: 1,
      }),
  },
  {
    name: "PrimitivePipeline.combineGeometry (ellipsoid, compressed)",
    run: () =>
      PrimitivePipeline.combineGeometry({
        instances: [
          new GeometryInstance({
            geometry: EllipsoidGeometry.createGeometry(
              new EllipsoidGeometry({
                radii: new Cartesian3(10, 10, 10),
                stackPartitions: 32,
                slicePartitions: 32,
                vertexFormat: VertexFormat.POSITION_NORMAL_AND_ST,
              }),
            ),
          }),
        ],
        ellipsoid: Ellipsoid.WGS84,
        projection: new GeographicProjection(),
        elementIndexUintSupported: true,
        scene3DOnly: true,
        vertexCacheOptimize: false,
        compressVertices: true,
        modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
        createPickOffsets: false,
      }),
  },
  {
    name: "QuantizedMeshTerrainData.interpolateHeight (33x33)",
    run: () =>
      makeQuantizedMesh(33).interpolateHeight(terrainRectangle, 0.004, 0.006),
  },
  {
    name: "QuantizedMeshTerrainData.interpolateHeightsBatch (33x33)",
    run: () =>
      makeQuantizedMesh(33).interpolateHeightsBatch(
        terrainRectangle,
        [0.004, 0.002],
        [0.006, 0.008],
      ),
  },
  {
    name: "decodeMVT",
    run: () => {
      getSharedWasmMvtBridge().threshold = 1;
      return decodeMVT(makeMvtTile());
    },
  },
  {
    name: "buildVectorGltfFromMVT",
    run: () => {
      getSharedWasmMvtBridge().threshold = 1;
      const enabled = WasmLoader.accelerationEnabled;
      WasmLoader.accelerationEnabled = false;
      const tile = decodeMVT(makeMvtTile());
      WasmLoader.accelerationEnabled = enabled;
      return buildVectorGltfFromMVT(
        tile,
        { tileX: 1205, tileY: 1539, tileZ: 12 },
        { ellipsoid: Ellipsoid.WGS84 },
      );
    },
  },
  {
    name: "packNormalsToSnorm1010102 (2048 normals)",
    run: () =>
      packNormalsToSnorm1010102(new Float32Array(2048 * 3).fill(0.57735)),
  },
  {
    name: "TimeDynamicPointCloud transparent point sort (6000 points)",
    run: renderPointCloudFrame,
  },
  {
    name: "WasmPointCloudBridge.lodFilter",
    run: () =>
      makePointCloudBridge().lodFilter(
        new Float32Array(64).fill(4),
        9,
        64,
        new Uint8Array(64),
      ),
  },
  {
    name: "WasmPointCloudBridge.compactVisible",
    run: () =>
      makePointCloudBridge().compactVisible(
        new Uint8Array(64).fill(1),
        64,
        new Uint32Array(64),
      ),
  },
  {
    name: "WasmPointCloudBridge.batchAABBFrustumTest",
    run: () =>
      makePointCloudBridge().batchAABBFrustumTest(
        new Float32Array(64),
        new Float32Array(64),
        new Float32Array(64),
        new Float32Array(64).fill(1),
        new Float32Array(64).fill(1),
        new Float32Array(64).fill(1),
        pointCloudPlanes,
        64,
        new Uint8Array(64),
      ),
  },
  {
    name: "WasmPointCloudBridge.lodFilterAndSort",
    run: () =>
      makePointCloudBridge().lodFilterAndSort(
        new Float32Array(64).fill(4),
        9,
        64,
        new Uint32Array(64),
      ),
  },
  {
    name: "WasmSortBridge.sortWithPackedKeys (64 commands)",
    run: () =>
      new WasmSortBridge({ threshold: 1, capacity: 64 }).sortWithPackedKeys(
        makeSortCommands(64),
        new Cartesian3(),
        true,
      ),
  },
  {
    name: "ModelSkin.updateJointMatrices (24 joints)",
    run: () => makeSkin(24).updateJointMatrices(),
  },
  {
    name: "OrientedBoundingBox.fromPoints hook (64 points)",
    run: () => OrientedBoundingBox.fromPoints(makePoints(64)),
  },
  {
    name: "GeometryPipeline.computeNormal hook (40x40 grid)",
    run: () => GeometryPipeline.computeNormal(makeGridGeometry(40)),
  },
  {
    name: "ImplicitAvailabilityBitstream available count (8192 bits)",
    run: () =>
      new ImplicitAvailabilityBitstream({
        lengthBits: 8192,
        bitstream: makeBitstream(8192),
        computeAvailableCountEnabled: true,
      }),
  },
  {
    name: "ImplicitAvailabilityBitstream.getRank1 rank blocks (8192 bits)",
    run: () => {
      const bits = makeBitstream(8192);
      const stream = new ImplicitAvailabilityBitstream({
        lengthBits: 8192,
        bitstream: bits,
      });
      const rank = stream.getRank1(5000);
      if (!WasmLoader.accelerationEnabled) {
        assert.equal(rank, countBits(bits, 5000));
      }
    },
  },
];

describe("neutral defaults of the WebAssembly, meshopt and MVT switches", () => {
  after(() => {
    WasmLoader.accelerationEnabled = false;
    _setCesiumWasmForTest(null);
    MVTTileDecoder._taskProcessor = undefined;
  });

  it("WasmLoader.accelerationEnabled defaults to false and only true enables it", () => {
    assert.equal(WasmLoader.accelerationEnabled, false);
    assert.equal(WasmLoader.isCesiumWasmAccelerationEnabled(), false);
    WasmLoader.accelerationEnabled = "yes";
    assert.equal(WasmLoader.accelerationEnabled, false);
    assert.equal(WasmFeatureDetection.isAccelerationEnabled(), false);
    WasmLoader.accelerationEnabled = true;
    assert.equal(WasmLoader.isCesiumWasmAccelerationEnabled(), true);
    // Core terrain modules read the same state through WasmFeatureDetection.
    assert.equal(WasmFeatureDetection.isAccelerationEnabled(), true);
    WasmLoader.accelerationEnabled = false;
    assert.equal(WasmFeatureDetection.isAccelerationEnabled(), false);
  });

  for (const site of accelerationSites) {
    it(`${site.name}: a ready module is untouched when off and used when on`, () => {
      const { module, touched } = makeRecordingWasm();
      _setCesiumWasmForTest(module, module, true);
      try {
        WasmLoader.accelerationEnabled = false;
        touched.length = 0;
        site.run();
        assert.deepEqual(touched, [], `${site.name} touched WASM while off`);

        WasmLoader.accelerationEnabled = true;
        touched.length = 0;
        try {
          site.run();
        } catch {
          // The recording module returns 0 for every call; a bridge may
          // reject that after it has read the module, which is what counts.
        }
        assert.ok(
          touched.length > 0,
          `${site.name} never reached WASM when on`,
        );
      } finally {
        WasmLoader.accelerationEnabled = false;
        _setCesiumWasmForTest(null);
      }
    });
  }

  it("time-dynamic transparent points: with acceleration off the frame does main's work (no position copy, no distances, no sorted order, no WASM) and with it on the delivered sort runs", async () => {
    const { module, touched } = makeRecordingWasm();
    _setCesiumWasmForTest(module, module, true);
    const loadWasm = WasmPointCloudBridge.prototype.loadWasm;
    let loadCalls = 0;
    WasmPointCloudBridge.prototype.loadWasm = function () {
      loadCalls++;
      return loadWasm.call(this);
    };
    const backToFront = (positions) =>
      [...Array(pointCloudCount).keys()].sort(
        (a, b) => positions[b * 3] - positions[a * 3],
      );
    try {
      WasmLoader.accelerationEnabled = false;
      touched.length = 0;
      const off = renderPointCloudFrame();
      const offBridge = off.owner._pointCloudBridge;
      assert.equal(loadCalls, 0, "the sort requested a WASM load while off");
      assert.equal(offBridge.wasmReady, false);
      assert.equal(await offBridge.loadWasm(), false);
      assert.deepEqual(touched, [], "the sort touched WASM while off");
      // Each check is a boolean so a failure reports its message, not a
      // dump of thousands of values.
      assert.ok(
        off.pointCloud._cpuSortPositionsSOA === undefined,
        "the frame holds a position copy while off",
      );
      assert.ok(
        off.pointCloud._sortedPointIndices === undefined,
        "the frame holds a sorted order while off",
      );
      assert.equal(offBridge._processCount, 0, "distances computed while off");
      // Main's lines: the zero-filled distances are sorted, which leaves the
      // identity order in the owner's scratch indices.
      assert.ok(
        off.owner._sortIndices.length === pointCloudCount &&
          off.owner._sortIndices.every((value, index) => value === index),
        "the owner's scratch indices are not the identity order while off",
      );

      WasmLoader.accelerationEnabled = true;
      touched.length = 0;
      loadCalls = 0;
      const on = renderPointCloudFrame();
      assert.ok(loadCalls > 0, "the sort never requested WASM when on");
      assert.ok(touched.length > 0, "the sort never reached WASM when on");
      const positions = on.pointCloud._parsedContent.positions;
      const soa = on.pointCloud._cpuSortPositionsSOA;
      assert.equal(soa.count, pointCloudCount);
      for (let i = 0; i < pointCloudCount; i++) {
        assert.equal(soa.x[i], positions[i * 3]);
      }
      assert.deepEqual(
        Array.from(on.pointCloud._sortedPointIndices),
        backToFront(positions),
      );
    } finally {
      WasmPointCloudBridge.prototype.loadWasm = loadWasm;
      WasmLoader.accelerationEnabled = false;
      _setCesiumWasmForTest(null);
    }
  });

  it("CommandSorter requests no sort-bridge load while off and one per sort when on", () => {
    const loadWasm = WasmSortBridge.prototype.loadWasm;
    let loadCalls = 0;
    WasmSortBridge.prototype.loadWasm = function () {
      loadCalls++;
      return Promise.resolve(false);
    };
    const sorterSites = accelerationSites.filter((site) =>
      site.name.startsWith("CommandSorter"),
    );
    try {
      // No module is ready, so every sort that reaches the bridge asks for one.
      _setCesiumWasmForTest(null);
      WasmLoader.accelerationEnabled = false;
      for (const site of sorterSites) {
        site.run();
      }
      assert.equal(loadCalls, 0, "a sort-bridge load was requested while off");

      WasmLoader.accelerationEnabled = true;
      for (const site of sorterSites) {
        site.run();
      }
      assert.equal(loadCalls, sorterSites.length);
    } finally {
      WasmSortBridge.prototype.loadWasm = loadWasm;
      WasmLoader.accelerationEnabled = false;
    }
  });

  it("the point-cloud and sort bridges report ready only when acceleration is on and the module is ready", async () => {
    const { module } = makeRecordingWasm();
    _setCesiumWasmForTest(module, module, true);
    try {
      for (const enabled of [false, true]) {
        WasmLoader.accelerationEnabled = enabled;
        const pointCloudBridge = new WasmPointCloudBridge();
        assert.equal(pointCloudBridge.wasmReady, enabled);
        assert.equal(pointCloudBridge.getDiagnostics().wasmReady, enabled);
        pointCloudBridge.destroy();
        assert.equal(pointCloudBridge.getDiagnostics().wasmReady, false);

        const sortBridge = new WasmSortBridge({ threshold: 1, capacity: 64 });
        assert.equal(sortBridge.wasmReady, enabled);
        assert.equal(sortBridge.isAvailable, enabled);
        assert.equal(
          sortBridge.getDiagnostics().includes("WASM: READY"),
          enabled,
        );
        if (!enabled) {
          assert.equal(await sortBridge.loadWasm(), false);
        }
      }
    } finally {
      WasmLoader.accelerationEnabled = false;
      _setCesiumWasmForTest(null);
    }
  });

  it("the point-cloud and sort bridges free their arena slot on destroy only when they allocated from it, whatever the switch says then", () => {
    const freed = [];
    const exports = {
      memory: new WebAssembly.Memory({ initial: 1 }),
      alloc_buffer_slot: () => 64,
      free_buffer_slot: (slot) => {
        freed.push(slot);
      },
    };
    // Every other export is a kernel that returns 0.
    const module = new Proxy(exports, {
      get: (...args) => {
        const [target, key] = args;
        if (key in target || typeof key === "symbol" || key === "then") {
          return Reflect.get(...args);
        }
        return () => 0;
      },
    });
    _setCesiumWasmForTest(module, module, true);
    const runPointCloud = () => {
      const bridge = makePointCloudBridge();
      bridge.lodFilter(new Float32Array(64).fill(4), 9, 64, new Uint8Array(64));
      return bridge;
    };
    const runSort = () => {
      const bridge = new WasmSortBridge({ threshold: 1, capacity: 64 });
      bridge.sortWithPackedKeys(makeSortCommands(64), new Cartesian3(), true);
      return bridge;
    };
    try {
      for (const run of [runPointCloud, runSort]) {
        // Allocated with the switch on, destroyed with it off: freed.
        WasmLoader.accelerationEnabled = true;
        const allocated = run();
        assert.equal(allocated._ownsArenaSlot, true);
        WasmLoader.accelerationEnabled = false;
        freed.length = 0;
        allocated.destroy();
        assert.equal(freed.length, 1, `${run.name} kept its slot`);

        // Never allocated (switch off), destroyed with it on: nothing freed.
        const unused = run();
        assert.equal(unused._ownsArenaSlot, false);
        WasmLoader.accelerationEnabled = true;
        freed.length = 0;
        unused.destroy();
        assert.deepEqual(freed, [], `${run.name} freed a slot it never used`);
        WasmLoader.accelerationEnabled = false;
      }
    } finally {
      WasmLoader.accelerationEnabled = false;
      _setCesiumWasmForTest(null);
    }
  });

  it("ImplicitAvailabilityBitstream.getRank1 counts the set bits below every bitEnd, block boundaries and the end included, off and on", () => {
    _setCesiumWasmForTest(null);
    try {
      for (const lengthBits of [8, 504, 512, 520, 1027, 4096, 8000, 8192]) {
        const bits = makeBitstream(lengthBits);
        // below[i] is the number of set bits in [0, i).
        const below = new Uint32Array(lengthBits + 1);
        for (let i = 0; i < lengthBits; i++) {
          below[i + 1] = below[i] + ((bits[i >> 3] >> (i % 8)) & 1);
        }
        for (const enabled of [false, true]) {
          WasmLoader.accelerationEnabled = enabled;
          const stream = new ImplicitAvailabilityBitstream({
            lengthBits,
            bitstream: bits,
          });
          let wrong = 0;
          let firstWrong;
          for (let bitEnd = 0; bitEnd <= lengthBits; bitEnd++) {
            if (stream.getRank1(bitEnd) !== below[bitEnd]) {
              wrong++;
              firstWrong = firstWrong ?? bitEnd;
            }
          }
          assert.equal(
            wrong,
            0,
            `${lengthBits} bits, switch ${enabled}: first wrong bitEnd ${firstWrong}`,
          );
        }
      }
    } finally {
      WasmLoader.accelerationEnabled = false;
    }
  });

  it("with acceleration off the JavaScript results are the delivered JavaScript paths", () => {
    const points = makePoints(64);
    const viaSite = OrientedBoundingBox.fromPoints(points);
    const hook = OrientedBoundingBox._wasmFromPointsHook;
    let direct;
    try {
      OrientedBoundingBox._wasmFromPointsHook = undefined;
      direct = OrientedBoundingBox.fromPoints(points);
    } finally {
      OrientedBoundingBox._wasmFromPointsHook = hook;
    }
    assert.ok(OrientedBoundingBox.equals(viaSite, direct));

    const bits = makeBitstream(8192);
    const stream = new ImplicitAvailabilityBitstream({
      lengthBits: 8192,
      bitstream: bits,
      computeAvailableCountEnabled: true,
    });
    assert.equal(stream.availableCount, countBits(bits, 8192));
    assert.equal(stream._rankBlocks, undefined);
  });

  it("MVTTileDecoder keeps one worker when off and up to four when on", () => {
    MVTTileDecoder._taskProcessor = undefined;
    WasmLoader.accelerationEnabled = false;
    assert.equal(MVTTileDecoder._getTaskProcessor()._maximumWorkers, 1);

    MVTTileDecoder._taskProcessor = undefined;
    WasmLoader.accelerationEnabled = true;
    assert.equal(
      MVTTileDecoder._getTaskProcessor()._maximumWorkers,
      Math.min(MVTTileDecoder._maxConcurrency, 4),
    );
    WasmLoader.accelerationEnabled = false;
    MVTTileDecoder._taskProcessor = undefined;
  });

  it("meshopt buffer views start no worker pool unless GltfBufferViewLoader.meshoptWorkers is true", async () => {
    const { MeshoptDecoder } = await import("meshoptimizer/decoder");
    const saved = {
      Worker: globalThis.Worker,
      Blob: globalThis.Blob,
      createObjectURL: URL.createObjectURL,
      useWorkers: MeshoptDecoder.useWorkers,
    };
    let useWorkersCalls = 0;
    globalThis.Worker = globalThis.Worker ?? function () {};
    globalThis.Blob = globalThis.Blob ?? function () {};
    URL.createObjectURL = URL.createObjectURL ?? (() => "blob:stub");
    MeshoptDecoder.useWorkers = () => {
      useWorkersCalls++;
    };

    const loadOnce = async (moduleUrl, meshoptWorkers) => {
      const { default: Loader } = await import(moduleUrl);
      assert.equal(Loader.meshoptWorkers, false);
      Loader.meshoptWorkers = meshoptWorkers;
      const resourceCache = Object.assign(function () {}, {
        getEmbeddedBufferLoader: () => ({
          load: async () => {},
          typedArray: new Uint8Array(64),
          isDestroyed: () => false,
        }),
        unload: () => {},
      });
      const loader = new Loader({
        resourceCache,
        gltf: {
          buffers: [
            {
              byteLength: 64,
              extras: { _pipeline: { source: new Uint8Array(64) } },
            },
          ],
          bufferViews: [
            {
              buffer: 0,
              byteOffset: 0,
              byteLength: 16,
              extensions: {
                EXT_meshopt_compression: {
                  buffer: 0,
                  byteOffset: 0,
                  byteLength: 16,
                  byteStride: 4,
                  count: 4,
                  mode: "ATTRIBUTES",
                },
              },
            },
          ],
        },
        bufferViewId: 0,
        gltfResource: {},
        baseResource: {},
      });
      try {
        await loader.load();
      } catch {
        // Synthetic bytes may not decode; the worker pool request is what is measured.
      }
    };

    try {
      const base = new URL(
        src("Scene/GltfBufferViewLoader.js"),
        import.meta.url,
      ).href;
      await loadOnce(`${base}?neutral-off`, false);
      assert.equal(useWorkersCalls, 0);
      await loadOnce(`${base}?neutral-on`, true);
      assert.ok(useWorkersCalls > 0);
    } finally {
      globalThis.Worker = saved.Worker;
      globalThis.Blob = saved.Blob;
      URL.createObjectURL = saved.createObjectURL;
      MeshoptDecoder.useWorkers = saved.useWorkers;
    }
  });
});

/** Thrown by a stand-in once it has recorded what it was handed. */
class Captured extends Error {}

function refuse() {
  throw new Captured();
}

/**
 * Replaces `target[key]` with a stand-in that records its first argument and
 * stops the caller, runs `run`, restores the original and returns what the
 * caller handed over.
 */
function captureForwarded(target, key, run) {
  const original = target[key];
  let forwarded;
  target[key] = function (parameters) {
    forwarded = parameters;
    refuse();
  };
  try {
    run();
  } catch (error) {
    if (!(error instanceof Captured)) {
      throw error;
    }
  } finally {
    target[key] = original;
  }
  assert.notEqual(forwarded, undefined, "nothing was forwarded");
  return forwarded;
}

const terrainTilingScheme = new GeographicTilingScheme();
const terrainTile = { tilingScheme: terrainTilingScheme, x: 0, y: 0, level: 0 };

function makeHeightmapTerrainData() {
  return new HeightmapTerrainData({
    buffer: new Uint16Array(65 * 65),
    width: 65,
    height: 65,
  });
}

function makeLoadingPrimitive(state) {
  return {
    _state: state,
    _instanceIds: [],
    geometryInstances: [
      {
        id: "ellipsoid",
        geometry: new EllipsoidGeometry({
          vertexFormat: VertexFormat.POSITION_ONLY,
          stackPartitions: 4,
          slicePartitions: 4,
        }),
        modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
      },
    ],
    _createGeometryResults: [],
    vertexCacheOptimize: false,
    compressVertices: true,
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    _createPickOffsets: false,
  };
}

function makeLoadingFrameState() {
  return {
    scene3DOnly: true,
    mapProjection: new GeographicProjection(),
    context: { elementIndexUint: true },
    afterRender: [],
  };
}

// Every call site that hands the switch to a worker or to a function that
// takes it as a parameter, with what it handed over.
const forwarders = [
  {
    name: "QuantizedMeshTerrainData.createMesh to the terrain worker",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () => makeQuantizedMesh(9).createMesh(terrainTile),
  },
  {
    name: "HeightmapTerrainData.createMesh to the heightmap worker",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () => makeHeightmapTerrainData().createMesh(terrainTile),
  },
  {
    name: "HeightmapTerrainData._createMeshSync to HeightmapTessellator.computeVertices",
    target: HeightmapTessellator,
    key: "computeVertices",
    run: () => makeHeightmapTerrainData()._createMeshSync(terrainTile),
  },
  {
    name: "Primitive asynchronous load (READY) to the createGeometry worker",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () =>
      primitiveGeometryHelpers.loadAsynchronous(
        makeLoadingPrimitive(PrimitiveState.READY),
        makeLoadingFrameState(),
      ),
  },
  {
    name: "Primitive asynchronous load (CREATED) through packCombineGeometryParameters to the combineGeometry worker",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () =>
      primitiveGeometryHelpers.loadAsynchronous(
        makeLoadingPrimitive(PrimitiveState.CREATED),
        makeLoadingFrameState(),
      ),
  },
  {
    name: "the combineGeometry worker's unpackCombineGeometryParameters",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () =>
      primitiveGeometryHelpers.loadAsynchronous(
        makeLoadingPrimitive(PrimitiveState.CREATED),
        makeLoadingFrameState(),
      ),
    read: (packed) => PrimitivePipeline.unpackCombineGeometryParameters(packed),
  },
  {
    name: "Primitive synchronous load to PrimitivePipeline.combineGeometry",
    target: PrimitivePipeline,
    key: "combineGeometry",
    run: () =>
      primitiveGeometryHelpers.loadSynchronous(
        makeLoadingPrimitive(PrimitiveState.READY),
        makeLoadingFrameState(),
      ),
  },
  {
    name: "MVTTileDecoder.decode to the decodeMVTTile worker",
    target: TaskProcessor.prototype,
    key: "scheduleTask",
    run: () =>
      MVTTileDecoder.decode({
        arrayBuffer: new ArrayBuffer(0),
        tileCoordinates: { tileX: 0, tileY: 0, tileZ: 0 },
      }),
  },
];

// A quantized-mesh tile with three vertices, one triangle and no extensions.
function makeQuantizedMeshTile() {
  const buffer = new ArrayBuffer(136);
  const view = new DataView(buffer);
  view.setFloat32(28, 100.0, true);
  view.setFloat64(56, 1.0, true);
  view.setUint32(88, 3, true);
  new Uint16Array(buffer, 92, 9).set([0, 200, 1, 0, 200, 1, 0, 200, 1]);
  view.setUint32(110, 1, true);
  return buffer;
}

const quantizedMeshProvider = {
  _tilingScheme: terrainTilingScheme,
  _requestVertexNormals: false,
  _requestWaterMask: false,
  _requestMetadata: false,
  _tileCredits: undefined,
  getLevelMaximumGeometricError: () => 1.0,
  availability: { computeChildMaskForTile: () => 0 },
};

describe("the switch handed to workers and parameter-driven paths", () => {
  after(() => {
    WasmLoader.accelerationEnabled = false;
    MVTTileDecoder._taskProcessor = undefined;
  });

  for (const forwarder of forwarders) {
    it(`${forwarder.name} hands over false when off and true when on`, () => {
      try {
        for (const enabled of [false, true]) {
          WasmLoader.accelerationEnabled = enabled;
          const forwarded = captureForwarded(
            forwarder.target,
            forwarder.key,
            forwarder.run,
          );
          const parameters = forwarder.read?.(forwarded) ?? forwarded;
          assert.equal(parameters.wasmAcceleration, enabled);
        }
      } finally {
        WasmLoader.accelerationEnabled = false;
        MVTTileDecoder._taskProcessor = undefined;
      }
    });
  }

  for (const { name, task } of workerTasks) {
    it(`the ${name} worker takes the switch from its parameters`, async () => {
      try {
        for (const enabled of [false, true]) {
          WasmLoader.accelerationEnabled = !enabled;
          // The task reads the switch first; any later read stops it.
          const parameters = new Proxy(
            {},
            {
              get: (...args) =>
                args[1] === "wasmAcceleration" ? enabled : refuse(),
            },
          );
          try {
            await task(parameters, []);
          } catch (error) {
            if (!(error instanceof Captured)) {
              throw error;
            }
          }
          assert.equal(WasmLoader.accelerationEnabled, enabled);
        }
      } finally {
        WasmLoader.accelerationEnabled = false;
      }
    });
  }

  it("a quantized-mesh tile is decoded on the main thread when off and handed over raw when on", () => {
    const encoded = [0, 200, 1];
    const decoded = new Uint16Array(9);
    decoded.set([0, 200, 1, 0, 200, 1, 0, 200, 1]);
    AttributeCompression.zigZagDeltaDecode(
      decoded.subarray(0, 3),
      decoded.subarray(3, 6),
      decoded.subarray(6, 9),
    );
    const load = () =>
      CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        quantizedMeshProvider,
        makeQuantizedMeshTile(),
        0,
        0,
        0,
        { littleEndianExtensionSize: true },
      );
    try {
      WasmLoader.accelerationEnabled = false;
      const off = load();
      assert.equal(off._needsRawDecode, false);
      assert.deepEqual(Array.from(off._qVerticesStorage), Array.from(decoded));
      assert.deepEqual(Array.from(off._indicesStorage), [0, 1, 2]);

      WasmLoader.accelerationEnabled = true;
      const on = load();
      assert.equal(on._needsRawDecode, true);
      assert.deepEqual(Array.from(on._qVerticesStorage), [
        ...encoded,
        ...encoded,
        ...encoded,
      ]);
      assert.deepEqual(Array.from(on._indicesStorage), [0, 0, 0]);
    } finally {
      WasmLoader.accelerationEnabled = false;
    }
  });
});

describe("GeometryPipeline.compressVertices compressed attribute layout", () => {
  const vertexCount = 6;

  function unit(x, y, z) {
    return Cartesian3.normalize(new Cartesian3(x, y, z), new Cartesian3());
  }

  const inputs = [...Array(vertexCount).keys()].map((i) => ({
    normal: unit(1, 0.2 * i, 0.5),
    st: new Cartesian2(0.1 + 0.12 * i, 0.9 - 0.11 * i),
    tangent: unit(-0.3 * i, 1, 0.1),
    bitangent: unit(0.2, -0.4, 1 + 0.1 * i),
  }));

  function vectorAttribute(name) {
    const values = new Float32Array(vertexCount * 3);
    inputs.forEach((input, i) => Cartesian3.pack(input[name], values, i * 3));
    return new GeometryAttribute({
      componentDatatype: ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values,
    });
  }

  function makeGeometry(normal, st, tangent, bitangent) {
    const attributes = {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values: new Float64Array(vertexCount * 3).fill(1),
      }),
    };
    if (normal) {
      attributes.normal = vectorAttribute("normal");
    }
    if (st) {
      const values = new Float32Array(vertexCount * 2);
      inputs.forEach((input, i) => Cartesian2.pack(input.st, values, i * 2));
      attributes.st = new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 2,
        values,
      });
    }
    if (tangent) {
      attributes.tangent = vectorAttribute("tangent");
    }
    if (bitangent) {
      attributes.bitangent = vectorAttribute("bitangent");
    }
    return new Geometry({
      attributes,
      primitiveType: PrimitiveType.TRIANGLES,
    });
  }

  it("st + tangent + bitangent without a normal packs three values per vertex: st, tangent, bitangent", () => {
    const geometry = GeometryPipeline.compressVertices(
      makeGeometry(false, true, true, true),
    );
    const compressed = geometry.attributes.compressedAttributes;
    assert.equal(compressed.componentsPerAttribute, 3);
    assert.equal(compressed.values.length, vertexCount * 3);
    const stStep = 1.0 / 4095.0;
    for (let i = 0; i < vertexCount; i++) {
      const st = AttributeCompression.decompressTextureCoordinates(
        compressed.values[i * 3],
        new Cartesian2(),
      );
      assert.ok(
        Math.abs(st.x - inputs[i].st.x) <= stStep &&
          Math.abs(st.y - inputs[i].st.y) <= stStep,
        `st of vertex ${i}`,
      );
      const tangent = AttributeCompression.octDecodeFloat(
        compressed.values[i * 3 + 1],
        new Cartesian3(),
      );
      const bitangent = AttributeCompression.octDecodeFloat(
        compressed.values[i * 3 + 2],
        new Cartesian3(),
      );
      assert.ok(
        Cartesian3.equalsEpsilon(tangent, inputs[i].tangent, 0.02),
        `tangent of vertex ${i}`,
      );
      assert.ok(
        Cartesian3.equalsEpsilon(bitangent, inputs[i].bitangent, 0.02),
        `bitangent of vertex ${i}`,
      );
    }

    // Main's function declares two components for this layout while it
    // writes three values per vertex into an array sized for two.
    const onMain = mainCompressVertices(makeGeometry(false, true, true, true));
    assert.equal(
      onMain.attributes.compressedAttributes.componentsPerAttribute,
      2,
    );
    assert.equal(
      onMain.attributes.compressedAttributes.values.length,
      vertexCount * 2,
    );
  });

  it("every other attribute combination that reaches the packing loop is byte-identical to main's function", () => {
    let compared = 0;
    for (let mask = 0; mask < 16; mask++) {
      const normal = (mask & 1) !== 0;
      const st = (mask & 2) !== 0;
      const tangent = (mask & 4) !== 0;
      const bitangent = (mask & 8) !== 0;
      if ((!normal && !st) || (!normal && st && tangent && bitangent)) {
        continue;
      }
      const label = `normal=${normal} st=${st} tangent=${tangent} bitangent=${bitangent}`;
      const current = GeometryPipeline.compressVertices(
        makeGeometry(normal, st, tangent, bitangent),
      );
      const onMain = mainCompressVertices(
        makeGeometry(normal, st, tangent, bitangent),
      );
      assert.deepEqual(
        Object.keys(current.attributes).sort(),
        Object.keys(onMain.attributes).sort(),
        label,
      );
      const a = current.attributes.compressedAttributes;
      const b = onMain.attributes.compressedAttributes;
      assert.equal(a.componentsPerAttribute, b.componentsPerAttribute, label);
      assert.equal(a.componentDatatype, b.componentDatatype, label);
      assert.ok(
        Buffer.from(a.values.buffer).equals(Buffer.from(b.values.buffer)),
        label,
      );
      compared++;
    }
    assert.equal(compared, 11);
  });

  it("the WebGPU reader expects the slot count the pipeline writes for all sixteen attribute combinations", async () => {
    // expectedCompressedSlots is module-private in WebGPUPrimitiveCommands.ts;
    // its source is taken from the file and its types stripped.
    const readerUrl = new URL(
      src("Renderer/WebGPU/WebGPUPrimitiveCommands.ts"),
      import.meta.url,
    );
    const functionSource = readFileSync(readerUrl, "utf8").match(
      /function expectedCompressedSlots\([\s\S]*?\r?\n\}\r?\n/,
    );
    assert.ok(functionSource, "expectedCompressedSlots not found");
    const { code } = transformSync(
      `${functionSource[0]}\nexport default expectedCompressedSlots;\n`,
      { loader: "ts", format: "esm" },
    );
    const { default: expectedCompressedSlots } = await import(
      `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`
    );

    let compared = 0;
    for (let mask = 0; mask < 16; mask++) {
      const hint = {
        hasNormal: (mask & 1) !== 0,
        hasSt: (mask & 2) !== 0,
        hasTangent: (mask & 4) !== 0,
        hasBitangent: (mask & 8) !== 0,
      };
      // With neither a normal nor an st the pipeline adds no compressed
      // attribute, which is a width of 0.
      const written =
        GeometryPipeline.compressVertices(
          makeGeometry(
            hint.hasNormal,
            hint.hasSt,
            hint.hasTangent,
            hint.hasBitangent,
          ),
        ).attributes.compressedAttributes?.componentsPerAttribute ?? 0;
      assert.equal(
        expectedCompressedSlots(hint),
        written,
        `normal=${hint.hasNormal} st=${hint.hasSt} tangent=${hint.hasTangent} bitangent=${hint.hasBitangent}`,
      );
      compared++;
    }
    assert.equal(compared, 16);
  });
});
