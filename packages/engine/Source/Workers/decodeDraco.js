import {
  ComponentDatatype,
  IndexDatatype,
  RuntimeError,
  defined,
} from "@cesium/core";
// Draco API uses many capitalized non-constructor methods.
/* eslint-disable new-cap */

import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import dracoModule from "draco3d/draco_decoder_nodejs.js";

let draco;

function copyFromDracoHeap(TypedArrayCtor, ptr, length) {
  const out = new TypedArrayCtor(length);
  out.set(new TypedArrayCtor(draco.HEAPU8.buffer, ptr, length));
  return out;
}

function decodeBulkAttributeArray(
  dracoGeometry,
  dracoDecoder,
  dracoAttribute,
  dracoDataType,
  TypedArrayCtor,
  vertexArrayLength,
) {
  if (
    typeof draco._malloc === "function" &&
    typeof draco._free === "function" &&
    typeof dracoDecoder.GetAttributeDataArrayForAllPoints === "function"
  ) {
    const byteLength = vertexArrayLength * TypedArrayCtor.BYTES_PER_ELEMENT;
    if (byteLength === 0) {
      return new TypedArrayCtor(0);
    }
    const ptr = draco._malloc(byteLength);
    if (ptr !== 0) {
      try {
        const ok = dracoDecoder.GetAttributeDataArrayForAllPoints(
          dracoGeometry,
          dracoAttribute,
          dracoDataType,
          byteLength,
          ptr,
        );
        if (ok) {
          return copyFromDracoHeap(TypedArrayCtor, ptr, vertexArrayLength);
        }
      } finally {
        draco._free(ptr);
      }
    }
  }
  return undefined;
}

function decodeIndexArray(dracoGeometry, dracoDecoder) {
  const numPoints = dracoGeometry.num_points();
  const numFaces = dracoGeometry.num_faces();
  const numIndices = numFaces * 3;
  const indexArray = IndexDatatype.createTypedArray(numPoints, numIndices);

  if (
    numIndices > 0 &&
    typeof draco._malloc === "function" &&
    typeof draco._free === "function"
  ) {
    const byteLength = numIndices * indexArray.BYTES_PER_ELEMENT;
    const ptr = draco._malloc(byteLength);
    if (ptr !== 0) {
      try {
        const ok =
          indexArray instanceof Uint32Array
            ? dracoDecoder.GetTrianglesUInt32Array(
                dracoGeometry,
                byteLength,
                ptr,
              )
            : dracoDecoder.GetTrianglesUInt16Array(
                dracoGeometry,
                byteLength,
                ptr,
              );
        if (ok) {
          const HeapView =
            indexArray instanceof Uint32Array ? Uint32Array : Uint16Array;
          indexArray.set(new HeapView(draco.HEAPU8.buffer, ptr, numIndices));
          return {
            typedArray: indexArray,
            numberOfIndices: numIndices,
          };
        }
      } finally {
        draco._free(ptr);
      }
    }
  }

  const faceIndices = new draco.DracoInt32Array();
  let offset = 0;
  for (let i = 0; i < numFaces; ++i) {
    dracoDecoder.GetFaceFromMesh(dracoGeometry, i, faceIndices);

    indexArray[offset + 0] = faceIndices.GetValue(0);
    indexArray[offset + 1] = faceIndices.GetValue(1);
    indexArray[offset + 2] = faceIndices.GetValue(2);
    offset += 3;
  }

  draco.destroy(faceIndices);

  return {
    typedArray: indexArray,
    numberOfIndices: numIndices,
  };
}

function decodeQuantizedDracoTypedArray(
  dracoGeometry,
  dracoDecoder,
  dracoAttribute,
  quantization,
  vertexArrayLength,
) {
  if (quantization.quantizationBits <= 8) {
    const bulk = decodeBulkAttributeArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      draco.DT_UINT8,
      Uint8Array,
      vertexArrayLength,
    );
    if (defined(bulk)) {
      return bulk;
    }
  } else if (quantization.quantizationBits <= 16) {
    const bulk = decodeBulkAttributeArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      draco.DT_UINT16,
      Uint16Array,
      vertexArrayLength,
    );
    if (defined(bulk)) {
      return bulk;
    }
  } else {
    const bulk = decodeBulkAttributeArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      draco.DT_FLOAT32,
      Float32Array,
      vertexArrayLength,
    );
    if (defined(bulk)) {
      return bulk;
    }
  }

  let vertexArray;
  let attributeData;
  if (quantization.quantizationBits <= 8) {
    attributeData = new draco.DracoUInt8Array();
    vertexArray = new Uint8Array(vertexArrayLength);
    dracoDecoder.GetAttributeUInt8ForAllPoints(
      dracoGeometry,
      dracoAttribute,
      attributeData,
    );
  } else if (quantization.quantizationBits <= 16) {
    attributeData = new draco.DracoUInt16Array();
    vertexArray = new Uint16Array(vertexArrayLength);
    dracoDecoder.GetAttributeUInt16ForAllPoints(
      dracoGeometry,
      dracoAttribute,
      attributeData,
    );
  } else {
    attributeData = new draco.DracoFloat32Array();
    vertexArray = new Float32Array(vertexArrayLength);
    dracoDecoder.GetAttributeFloatForAllPoints(
      dracoGeometry,
      dracoAttribute,
      attributeData,
    );
  }

  for (let i = 0; i < vertexArrayLength; ++i) {
    vertexArray[i] = attributeData.GetValue(i);
  }

  draco.destroy(attributeData);
  return vertexArray;
}

function decodeDracoTypedArray(
  dracoGeometry,
  dracoDecoder,
  dracoAttribute,
  vertexArrayLength,
) {
  let targetDracoType;
  let TargetArrayCtor;
  switch (dracoAttribute.data_type()) {
    case 1:
    case 11:
      targetDracoType = draco.DT_INT8;
      TargetArrayCtor = Int8Array;
      break;
    case 2:
      targetDracoType = draco.DT_UINT8;
      TargetArrayCtor = Uint8Array;
      break;
    case 3:
      targetDracoType = draco.DT_INT16;
      TargetArrayCtor = Int16Array;
      break;
    case 4:
      targetDracoType = draco.DT_UINT16;
      TargetArrayCtor = Uint16Array;
      break;
    case 5:
    case 7:
      targetDracoType = draco.DT_INT32;
      TargetArrayCtor = Int32Array;
      break;
    case 6:
    case 8:
      targetDracoType = draco.DT_UINT32;
      TargetArrayCtor = Uint32Array;
      break;
    case 9:
    case 10:
      targetDracoType = draco.DT_FLOAT32;
      TargetArrayCtor = Float32Array;
      break;
  }

  if (defined(targetDracoType) && defined(TargetArrayCtor)) {
    const bulk = decodeBulkAttributeArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      targetDracoType,
      TargetArrayCtor,
      vertexArrayLength,
    );
    if (defined(bulk)) {
      return bulk;
    }
  }

  let vertexArray;
  let attributeData;

  // Some attribute types are casted down to 32 bit since Draco only returns 32 bit values
  switch (dracoAttribute.data_type()) {
    case 1:
    case 11: // DT_INT8 or DT_BOOL
      attributeData = new draco.DracoInt8Array();
      vertexArray = new Int8Array(vertexArrayLength);
      dracoDecoder.GetAttributeInt8ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 2: // DT_UINT8
      attributeData = new draco.DracoUInt8Array();
      vertexArray = new Uint8Array(vertexArrayLength);
      dracoDecoder.GetAttributeUInt8ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 3: // DT_INT16
      attributeData = new draco.DracoInt16Array();
      vertexArray = new Int16Array(vertexArrayLength);
      dracoDecoder.GetAttributeInt16ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 4: // DT_UINT16
      attributeData = new draco.DracoUInt16Array();
      vertexArray = new Uint16Array(vertexArrayLength);
      dracoDecoder.GetAttributeUInt16ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 5:
    case 7: // DT_INT32 or DT_INT64
      attributeData = new draco.DracoInt32Array();
      vertexArray = new Int32Array(vertexArrayLength);
      dracoDecoder.GetAttributeInt32ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 6:
    case 8: // DT_UINT32 or DT_UINT64
      attributeData = new draco.DracoUInt32Array();
      vertexArray = new Uint32Array(vertexArrayLength);
      dracoDecoder.GetAttributeUInt32ForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
    case 9:
    case 10: // DT_FLOAT32 or DT_FLOAT64
      attributeData = new draco.DracoFloat32Array();
      vertexArray = new Float32Array(vertexArrayLength);
      dracoDecoder.GetAttributeFloatForAllPoints(
        dracoGeometry,
        dracoAttribute,
        attributeData,
      );
      break;
  }

  for (let i = 0; i < vertexArrayLength; ++i) {
    vertexArray[i] = attributeData.GetValue(i);
  }

  draco.destroy(attributeData);
  return vertexArray;
}

function decodeAttribute(dracoGeometry, dracoDecoder, dracoAttribute) {
  const numPoints = dracoGeometry.num_points();
  const numComponents = dracoAttribute.num_components();

  let quantization;
  let transform = new draco.AttributeQuantizationTransform();
  if (transform.InitFromAttribute(dracoAttribute)) {
    const minValues = new Array(numComponents);
    for (let i = 0; i < numComponents; ++i) {
      minValues[i] = transform.min_value(i);
    }
    quantization = {
      quantizationBits: transform.quantization_bits(),
      minValues: minValues,
      range: transform.range(),
      octEncoded: false,
    };
  }
  draco.destroy(transform);

  transform = new draco.AttributeOctahedronTransform();
  if (transform.InitFromAttribute(dracoAttribute)) {
    quantization = {
      quantizationBits: transform.quantization_bits(),
      octEncoded: true,
    };
  }
  draco.destroy(transform);

  const vertexArrayLength = numPoints * numComponents;
  let vertexArray;
  if (defined(quantization)) {
    vertexArray = decodeQuantizedDracoTypedArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      quantization,
      vertexArrayLength,
    );
  } else {
    vertexArray = decodeDracoTypedArray(
      dracoGeometry,
      dracoDecoder,
      dracoAttribute,
      vertexArrayLength,
    );
  }

  const componentDatatype = ComponentDatatype.fromTypedArray(vertexArray);

  return {
    array: vertexArray,
    data: {
      componentsPerAttribute: numComponents,
      componentDatatype: componentDatatype,
      byteOffset: dracoAttribute.byte_offset(),
      byteStride:
        ComponentDatatype.getSizeInBytes(componentDatatype) * numComponents,
      normalized: dracoAttribute.normalized(),
      quantization: quantization,
    },
  };
}

function decodePointCloud(parameters) {
  const dracoDecoder = new draco.Decoder();

  if (parameters.dequantizeInShader) {
    dracoDecoder.SkipAttributeTransform(draco.POSITION);
    dracoDecoder.SkipAttributeTransform(draco.NORMAL);
  }

  const buffer = new draco.DecoderBuffer();
  buffer.Init(parameters.buffer, parameters.buffer.length);

  const geometryType = dracoDecoder.GetEncodedGeometryType(buffer);
  if (geometryType !== draco.POINT_CLOUD) {
    throw new RuntimeError("Draco geometry type must be POINT_CLOUD.");
  }

  const dracoPointCloud = new draco.PointCloud();
  const decodingStatus = dracoDecoder.DecodeBufferToPointCloud(
    buffer,
    dracoPointCloud,
  );
  if (!decodingStatus.ok() || dracoPointCloud.ptr === 0) {
    throw new RuntimeError(
      `Error decoding draco point cloud: ${decodingStatus.error_msg()}`,
    );
  }

  draco.destroy(buffer);

  const result = {};

  const properties = parameters.properties;
  for (const propertyName in properties) {
    if (Object.hasOwn(properties, propertyName)) {
      let dracoAttribute;
      if (propertyName === "POSITION" || propertyName === "NORMAL") {
        const dracoAttributeId = dracoDecoder.GetAttributeId(
          dracoPointCloud,
          draco[propertyName],
        );
        dracoAttribute = dracoDecoder.GetAttribute(
          dracoPointCloud,
          dracoAttributeId,
        );
      } else {
        const attributeId = properties[propertyName];
        dracoAttribute = dracoDecoder.GetAttributeByUniqueId(
          dracoPointCloud,
          attributeId,
        );
      }
      result[propertyName] = decodeAttribute(
        dracoPointCloud,
        dracoDecoder,
        dracoAttribute,
      );
    }
  }

  draco.destroy(dracoPointCloud);
  draco.destroy(dracoDecoder);

  return result;
}

function decodePrimitive(parameters) {
  const dracoDecoder = new draco.Decoder();

  if (parameters.dequantizeInShader) {
    for (let i = 0; i < parameters.attributesToSkipTransform.length; ++i) {
      dracoDecoder.SkipAttributeTransform(
        draco[parameters.attributesToSkipTransform[i]],
      );
    }
  }

  const bufferView = parameters.bufferView;
  const buffer = new draco.DecoderBuffer();
  buffer.Init(parameters.array, bufferView.byteLength);

  const geometryType = dracoDecoder.GetEncodedGeometryType(buffer);
  if (geometryType !== draco.TRIANGULAR_MESH) {
    throw new RuntimeError("Unsupported draco mesh geometry type.");
  }

  const dracoGeometry = new draco.Mesh();
  const decodingStatus = dracoDecoder.DecodeBufferToMesh(buffer, dracoGeometry);
  if (!decodingStatus.ok() || dracoGeometry.ptr === 0) {
    throw new RuntimeError(
      `Error decoding draco mesh geometry: ${decodingStatus.error_msg()}`,
    );
  }

  draco.destroy(buffer);

  const attributeData = {};

  const compressedAttributes = parameters.compressedAttributes;
  for (const attributeName in compressedAttributes) {
    if (Object.hasOwn(compressedAttributes, attributeName)) {
      const compressedAttribute = compressedAttributes[attributeName];
      const dracoAttribute = dracoDecoder.GetAttributeByUniqueId(
        dracoGeometry,
        compressedAttribute,
      );
      attributeData[attributeName] = decodeAttribute(
        dracoGeometry,
        dracoDecoder,
        dracoAttribute,
      );
    }
  }

  const result = {
    indexArray: decodeIndexArray(dracoGeometry, dracoDecoder),
    attributeData: attributeData,
  };

  draco.destroy(dracoGeometry);
  draco.destroy(dracoDecoder);

  return result;
}

function collectTransferableBuffers(decoded, transferableObjects) {
  if (!defined(transferableObjects) || !defined(decoded)) {
    return;
  }
  const seen = new Set();
  const pushBuffer = (typedArray) => {
    if (
      ArrayBuffer.isView(typedArray) &&
      typedArray.buffer instanceof ArrayBuffer &&
      typedArray.buffer.byteLength > 0 &&
      !seen.has(typedArray.buffer)
    ) {
      seen.add(typedArray.buffer);
      transferableObjects.push(typedArray.buffer);
    }
  };

  if (defined(decoded.indexArray)) {
    pushBuffer(decoded.indexArray.typedArray);
  }
  const attributes = decoded.attributeData ?? decoded;
  for (const key in attributes) {
    if (Object.hasOwn(attributes, key)) {
      pushBuffer(attributes[key]?.array);
    }
  }
}

async function decode(parameters, transferableObjects) {
  const decoded = defined(parameters.bufferView)
    ? decodePrimitive(parameters)
    : decodePointCloud(parameters);
  collectTransferableBuffers(decoded, transferableObjects);
  return decoded;
}

async function tryCompileStreamingWasm(wasmBinaryFile) {
  if (
    typeof WebAssembly === "undefined" ||
    typeof WebAssembly.compileStreaming !== "function" ||
    typeof fetch !== "function" ||
    typeof wasmBinaryFile !== "string" ||
    !/^(https?:|blob:)/i.test(wasmBinaryFile)
  ) {
    return undefined;
  }
  try {
    return await WebAssembly.compileStreaming(fetch(wasmBinaryFile));
  } catch {
    return undefined;
  }
}

async function initWorker(parameters, transferableObjects) {
  // Require and compile WebAssembly module, or use fallback if not supported
  const wasmConfig = parameters.webAssemblyConfig;
  if (defined(wasmConfig) && defined(wasmConfig.wasmBinaryFile)) {
    let compiledModule = wasmConfig.wasmModule;
    if (!defined(compiledModule) && !defined(wasmConfig.wasmBinary)) {
      compiledModule = await tryCompileStreamingWasm(wasmConfig.wasmBinaryFile);
    }
    if (defined(compiledModule)) {
      const moduleConfig = {
        ...wasmConfig,
        instantiateWasm(imports, successCallback) {
          WebAssembly.instantiate(compiledModule, imports).then(
            function (instance) {
              successCallback(instance, compiledModule);
            },
          );
          return {};
        },
      };
      draco = await dracoModule(moduleConfig);
    } else {
      draco = await dracoModule(wasmConfig);
    }
  } else {
    draco = await dracoModule();
  }

  return true;
}

async function decodeDraco(parameters, transferableObjects) {
  // Expect the first message to be to load a web assembly module
  const wasmConfig = parameters.webAssemblyConfig;
  if (defined(wasmConfig)) {
    return initWorker(parameters, transferableObjects);
  }

  return decode(parameters, transferableObjects);
}

export default createTaskProcessorWorker(decodeDraco);
