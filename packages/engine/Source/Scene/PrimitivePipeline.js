import {
  BoundingSphere,
  ComponentDatatype,
  DeveloperError,
  GeometryAttribute,
  GeometryPipeline,
  Matrix4,
  defined,
} from "@cesium/core";
import {
  packCombineGeometryParameters,
  packCombineGeometryResults,
  packCreateGeometryResults,
  unpackCombineGeometryParameters,
  unpackCombineGeometryResults,
  unpackCreateGeometryResults,
} from "./PrimitivePipelinePacking.js";
import WasmGeometryPipelineBridge from "./WasmGeometryPipelineBridge.js";
import { isCesiumWasmAccelerationEnabled } from "./WasmLoader.js";
import WasmRTEBridge from "./WasmRTEBridge.js";

let _rteBridge;
let _geometryPipelineBridge;

function getRTEBridge() {
  if (!defined(_rteBridge)) {
    _rteBridge = new WasmRTEBridge();
  }
  return _rteBridge;
}

function getGeometryPipelineBridge() {
  if (
    !defined(_geometryPipelineBridge) ||
    _geometryPipelineBridge.isDestroyed()
  ) {
    _geometryPipelineBridge = new WasmGeometryPipelineBridge();
  }
  return _geometryPipelineBridge;
}

function encodeGeometryAttributeBatch(
  geometry,
  attributeName,
  highName,
  lowName,
  wasmAcceleration,
) {
  const attribute = geometry.attributes[attributeName];
  if (
    wasmAcceleration &&
    defined(attribute) &&
    attribute.componentDatatype === ComponentDatatype.DOUBLE &&
    attribute.componentsPerAttribute === 3 &&
    attribute.values instanceof Float64Array
  ) {
    const values = attribute.values;
    const vertexCount = Math.floor(values.length / 3);
    const rteBridge = getRTEBridge();
    if (vertexCount >= rteBridge.threshold) {
      if (!rteBridge.wasmReady) {
        void rteBridge.loadWasm();
      } else {
        const componentLength = vertexCount * 3;
        const highValues = new Float32Array(componentLength);
        const lowValues = new Float32Array(componentLength);
        rteBridge.batchEncode(values, vertexCount, highValues, lowValues);
        geometry.attributes[highName] = new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 3,
          values: highValues,
        });
        geometry.attributes[lowName] = new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 3,
          values: lowValues,
        });
        delete geometry.attributes[attributeName];
        return;
      }
    }
  }

  GeometryPipeline.encodeAttribute(geometry, attributeName, highName, lowName);
}

function transformInstanceToWorldCoordinates(instance, wasmAcceleration) {
  const geometry = instance.geometry;
  if (!defined(geometry)) {
    return;
  }

  const modelMatrix = instance.modelMatrix;
  if (Matrix4.equals(modelMatrix, Matrix4.IDENTITY)) {
    return;
  }

  const attributes = geometry.attributes;
  const positionAttr = attributes.position;
  if (
    wasmAcceleration &&
    defined(positionAttr) &&
    positionAttr.componentDatatype === ComponentDatatype.FLOAT &&
    positionAttr.values instanceof Float32Array
  ) {
    positionAttr.values = new Float64Array(positionAttr.values);
    positionAttr.componentDatatype = ComponentDatatype.DOUBLE;
  }

  GeometryPipeline.transformToWorldCoordinates(instance);
}

function transformToWorldCoordinates(
  instances,
  primitiveModelMatrix,
  scene3DOnly,
  wasmAcceleration,
) {
  let toWorld = !scene3DOnly;
  const length = instances.length;
  let i;

  if (!toWorld && length > 1) {
    const modelMatrix = instances[0].modelMatrix;

    for (i = 1; i < length; ++i) {
      if (!Matrix4.equals(modelMatrix, instances[i].modelMatrix)) {
        toWorld = true;
        break;
      }
    }
  }

  if (toWorld) {
    for (i = 0; i < length; ++i) {
      if (!defined(instances[i].geometry)) {
        continue;
      }
      if (wasmAcceleration) {
        transformInstanceToWorldCoordinates(instances[i], wasmAcceleration);
      } else {
        GeometryPipeline.transformToWorldCoordinates(instances[i]);
      }
    }
  } else {
    // Leave geometry in local coordinate system; auto update model-matrix.
    Matrix4.multiplyTransformation(
      primitiveModelMatrix,
      instances[0].modelMatrix,
      primitiveModelMatrix,
    );
  }
}

function addGeometryBatchId(geometry, batchId) {
  const attributes = geometry.attributes;
  const positionAttr = attributes.position;
  const numberOfComponents =
    positionAttr.values.length / positionAttr.componentsPerAttribute;

  attributes.batchId = new GeometryAttribute({
    componentDatatype: ComponentDatatype.FLOAT,
    componentsPerAttribute: 1,
    values: new Float32Array(numberOfComponents),
  });

  const values = attributes.batchId.values;
  for (let j = 0; j < numberOfComponents; ++j) {
    values[j] = batchId;
  }
}

function addBatchIds(instances) {
  const length = instances.length;

  for (let i = 0; i < length; ++i) {
    const instance = instances[i];
    if (defined(instance.geometry)) {
      addGeometryBatchId(instance.geometry, i);
    } else if (
      defined(instance.westHemisphereGeometry) &&
      defined(instance.eastHemisphereGeometry)
    ) {
      addGeometryBatchId(instance.westHemisphereGeometry, i);
      addGeometryBatchId(instance.eastHemisphereGeometry, i);
    }
  }
}

function geometryPipeline(parameters) {
  const instances = parameters.instances;
  const projection = parameters.projection;
  const uintIndexSupport = parameters.elementIndexUintSupported;
  const scene3DOnly = parameters.scene3DOnly;
  const vertexCacheOptimize = parameters.vertexCacheOptimize;
  const compressVertices = parameters.compressVertices;
  const modelMatrix = parameters.modelMatrix;
  const wasmAcceleration =
    parameters.wasmAcceleration ?? isCesiumWasmAccelerationEnabled();

  let i;
  let geometry;
  let primitiveType;
  let length = instances.length;

  for (i = 0; i < length; ++i) {
    if (defined(instances[i].geometry)) {
      primitiveType = instances[i].geometry.primitiveType;
      break;
    }
  }

  //>>includeStart('debug', pragmas.debug);
  for (i = 1; i < length; ++i) {
    if (
      defined(instances[i].geometry) &&
      instances[i].geometry.primitiveType !== primitiveType
    ) {
      throw new DeveloperError(
        "All instance geometries must have the same primitiveType.",
      );
    }
  }
  //>>includeEnd('debug');

  // Unify to world coordinates before combining.
  transformToWorldCoordinates(
    instances,
    modelMatrix,
    scene3DOnly,
    wasmAcceleration,
  );

  // Clip to IDL
  if (!scene3DOnly) {
    for (i = 0; i < length; ++i) {
      if (defined(instances[i].geometry)) {
        GeometryPipeline.splitLongitude(instances[i]);
      }
    }
  }

  addBatchIds(instances);

  // Optimize for vertex shader caches
  if (vertexCacheOptimize && !wasmAcceleration) {
    for (i = 0; i < length; ++i) {
      const instance = instances[i];
      if (defined(instance.geometry)) {
        GeometryPipeline.reorderForPostVertexCache(instance.geometry);
        GeometryPipeline.reorderForPreVertexCache(instance.geometry);
      } else if (
        defined(instance.westHemisphereGeometry) &&
        defined(instance.eastHemisphereGeometry)
      ) {
        GeometryPipeline.reorderForPostVertexCache(
          instance.westHemisphereGeometry,
        );
        GeometryPipeline.reorderForPreVertexCache(
          instance.westHemisphereGeometry,
        );

        GeometryPipeline.reorderForPostVertexCache(
          instance.eastHemisphereGeometry,
        );
        GeometryPipeline.reorderForPreVertexCache(
          instance.eastHemisphereGeometry,
        );
      }
    }
  } else if (vertexCacheOptimize) {
    const geomBridge = getGeometryPipelineBridge();
    for (i = 0; i < length; ++i) {
      const instance = instances[i];
      if (defined(instance.geometry)) {
        geomBridge.reorderForPostVertexCache(instance.geometry);
        geomBridge.reorderForPreVertexCache(instance.geometry);
      } else if (
        defined(instance.westHemisphereGeometry) &&
        defined(instance.eastHemisphereGeometry)
      ) {
        geomBridge.reorderForPostVertexCache(instance.westHemisphereGeometry);
        geomBridge.reorderForPreVertexCache(instance.westHemisphereGeometry);

        geomBridge.reorderForPostVertexCache(instance.eastHemisphereGeometry);
        geomBridge.reorderForPreVertexCache(instance.eastHemisphereGeometry);
      }
    }
  }

  // Combine into single geometry for better rendering performance.
  let geometries = GeometryPipeline.combineInstances(instances);

  length = geometries.length;
  for (i = 0; i < length; ++i) {
    geometry = geometries[i];

    // Split positions for GPU RTE
    const attributes = geometry.attributes;
    if (!scene3DOnly) {
      for (const name in attributes) {
        if (
          attributes.hasOwnProperty(name) &&
          attributes[name].componentDatatype === ComponentDatatype.DOUBLE
        ) {
          const name3D = `${name}3D`;
          const name2D = `${name}2D`;

          // Compute 2D positions
          GeometryPipeline.projectTo2D(
            geometry,
            name,
            name3D,
            name2D,
            projection,
          );
          if (defined(geometry.boundingSphere) && name === "position") {
            geometry.boundingSphereCV = BoundingSphere.fromVertices(
              geometry.attributes.position2D.values,
            );
          }

          encodeGeometryAttributeBatch(
            geometry,
            name3D,
            `${name3D}High`,
            `${name3D}Low`,
            wasmAcceleration,
          );
          encodeGeometryAttributeBatch(
            geometry,
            name2D,
            `${name2D}High`,
            `${name2D}Low`,
            wasmAcceleration,
          );
        }
      }
    } else {
      for (const name in attributes) {
        if (
          attributes.hasOwnProperty(name) &&
          attributes[name].componentDatatype === ComponentDatatype.DOUBLE
        ) {
          encodeGeometryAttributeBatch(
            geometry,
            name,
            `${name}3DHigh`,
            `${name}3DLow`,
            wasmAcceleration,
          );
        }
      }
    }

    // oct encode and pack normals, compress texture coordinates
    if (compressVertices && wasmAcceleration) {
      getGeometryPipelineBridge().compressVertices(geometry);
    } else if (compressVertices) {
      GeometryPipeline.compressVertices(geometry);
    }
  }

  if (!uintIndexSupport) {
    // Break into multiple geometries to fit within unsigned short indices if needed
    let splitGeometries = [];
    length = geometries.length;
    for (i = 0; i < length; ++i) {
      geometry = geometries[i];
      splitGeometries = splitGeometries.concat(
        GeometryPipeline.fitToUnsignedShortIndices(geometry),
      );
    }

    geometries = splitGeometries;
  }

  return geometries;
}

function createPickOffsets(instances, geometryName, geometries, pickOffsets) {
  let offset;
  let indexCount;
  let geometryIndex;

  const offsetIndex = pickOffsets.length - 1;
  if (offsetIndex >= 0) {
    const pickOffset = pickOffsets[offsetIndex];
    offset = pickOffset.offset + pickOffset.count;
    geometryIndex = pickOffset.index;
    indexCount = geometries[geometryIndex].indices.length;
  } else {
    offset = 0;
    geometryIndex = 0;
    indexCount = geometries[geometryIndex].indices.length;
  }

  const length = instances.length;
  for (let i = 0; i < length; ++i) {
    const instance = instances[i];
    const geometry = instance[geometryName];
    if (!defined(geometry)) {
      continue;
    }

    const count = geometry.indices.length;

    if (offset + count > indexCount) {
      offset = 0;
      indexCount = geometries[++geometryIndex].indices.length;
    }

    pickOffsets.push({
      index: geometryIndex,
      offset: offset,
      count: count,
    });
    offset += count;
  }
}

function createInstancePickOffsets(instances, geometries) {
  const pickOffsets = [];
  createPickOffsets(instances, "geometry", geometries, pickOffsets);
  createPickOffsets(
    instances,
    "westHemisphereGeometry",
    geometries,
    pickOffsets,
  );
  createPickOffsets(
    instances,
    "eastHemisphereGeometry",
    geometries,
    pickOffsets,
  );
  return pickOffsets;
}

/**
 * @private
 */
const PrimitivePipeline = {};

/**
 * @private
 */
PrimitivePipeline.combineGeometry = function (parameters) {
  let geometries;
  let attributeLocations;
  const instances = parameters.instances;
  const length = instances.length;
  let pickOffsets;

  let offsetInstanceExtend;
  let hasOffset = false;
  if (length > 0) {
    geometries = geometryPipeline(parameters);
    if (geometries.length > 0) {
      attributeLocations = GeometryPipeline.createAttributeLocations(
        geometries[0],
      );
      if (parameters.createPickOffsets) {
        pickOffsets = createInstancePickOffsets(instances, geometries);
      }
    }
    if (
      defined(instances[0].attributes) &&
      defined(instances[0].attributes.offset)
    ) {
      offsetInstanceExtend = new Array(length);
      hasOffset = true;
    }
  }

  const boundingSpheres = new Array(length);
  const boundingSpheresCV = new Array(length);
  for (let i = 0; i < length; ++i) {
    const instance = instances[i];
    const geometry = instance.geometry;
    if (defined(geometry)) {
      boundingSpheres[i] = geometry.boundingSphere;
      boundingSpheresCV[i] = geometry.boundingSphereCV;
      if (hasOffset) {
        offsetInstanceExtend[i] = instance.geometry.offsetAttribute;
      }
    }

    const eastHemisphereGeometry = instance.eastHemisphereGeometry;
    const westHemisphereGeometry = instance.westHemisphereGeometry;
    if (defined(eastHemisphereGeometry) && defined(westHemisphereGeometry)) {
      if (
        defined(eastHemisphereGeometry.boundingSphere) &&
        defined(westHemisphereGeometry.boundingSphere)
      ) {
        boundingSpheres[i] = BoundingSphere.union(
          eastHemisphereGeometry.boundingSphere,
          westHemisphereGeometry.boundingSphere,
        );
      }
      if (
        defined(eastHemisphereGeometry.boundingSphereCV) &&
        defined(westHemisphereGeometry.boundingSphereCV)
      ) {
        boundingSpheresCV[i] = BoundingSphere.union(
          eastHemisphereGeometry.boundingSphereCV,
          westHemisphereGeometry.boundingSphereCV,
        );
      }
    }
  }

  return {
    geometries: geometries,
    modelMatrix: parameters.modelMatrix,
    attributeLocations: attributeLocations,
    pickOffsets: pickOffsets,
    offsetInstanceExtend: offsetInstanceExtend,
    boundingSpheres: boundingSpheres,
    boundingSpheresCV: boundingSpheresCV,
  };
};

PrimitivePipeline.packCreateGeometryResults = packCreateGeometryResults;
PrimitivePipeline.unpackCreateGeometryResults = unpackCreateGeometryResults;
PrimitivePipeline.packCombineGeometryParameters = packCombineGeometryParameters;
PrimitivePipeline.unpackCombineGeometryParameters =
  unpackCombineGeometryParameters;
PrimitivePipeline.packCombineGeometryResults = packCombineGeometryResults;
PrimitivePipeline.unpackCombineGeometryResults = unpackCombineGeometryResults;
PrimitivePipeline._getGeometryPipelineBridge = getGeometryPipelineBridge;

export default PrimitivePipeline;
