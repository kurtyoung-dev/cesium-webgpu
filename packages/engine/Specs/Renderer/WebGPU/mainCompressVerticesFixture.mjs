// GeometryPipeline.compressVertices as it is on main (main's
// packages/core/Source/GeometryPipeline.js), copied verbatim apart
// from the function header, so specs can compare the current function with
// main's for every attribute combination.
import { existsSync } from "node:fs";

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
const { default: AttributeCompression } = await import(
  src("Core/AttributeCompression.js")
);
const { default: Cartesian2 } = await import(src("Core/Cartesian2.js"));
const { default: Cartesian3 } = await import(src("Core/Cartesian3.js"));
const { default: ComponentDatatype } = await import(
  src("Core/ComponentDatatype.js")
);
const { default: defined } = await import(src("Core/defined.js"));
const { default: DeveloperError } = await import(src("Core/DeveloperError.js"));
const { default: GeometryAttribute } = await import(
  src("Core/GeometryAttribute.js")
);

const scratchCartesian2 = new Cartesian2();
const toEncode1 = new Cartesian3();
const toEncode2 = new Cartesian3();
const toEncode3 = new Cartesian3();
let encodeResult2 = new Cartesian2();

function mainCompressVertices(geometry) {
  //>>includeStart('debug', pragmas.debug);
  if (!defined(geometry)) {
    throw new DeveloperError("geometry is required.");
  }
  //>>includeEnd('debug');

  const extrudeAttribute = geometry.attributes.extrudeDirection;
  let i;
  let numVertices;
  if (defined(extrudeAttribute)) {
    //only shadow volumes use extrudeDirection, and shadow volumes use vertexFormat: POSITION_ONLY so we don't need to check other attributes
    const extrudeDirections = extrudeAttribute.values;
    numVertices = extrudeDirections.length / 3.0;
    const compressedDirections = new Float32Array(numVertices * 2);

    let i2 = 0;
    for (i = 0; i < numVertices; ++i) {
      Cartesian3.fromArray(extrudeDirections, i * 3.0, toEncode1);
      if (Cartesian3.equals(toEncode1, Cartesian3.ZERO)) {
        i2 += 2;
        continue;
      }
      encodeResult2 = AttributeCompression.octEncodeInRange(
        toEncode1,
        65535,
        encodeResult2,
      );
      compressedDirections[i2++] = encodeResult2.x;
      compressedDirections[i2++] = encodeResult2.y;
    }

    geometry.attributes.compressedAttributes = new GeometryAttribute({
      componentDatatype: ComponentDatatype.FLOAT,
      componentsPerAttribute: 2,
      values: compressedDirections,
    });
    delete geometry.attributes.extrudeDirection;
    // Mark the extrudeDirection branch so the WebGPU decoder knows
    // there's no normal / st to reconstruct here (shadow
    // volumes route through a different renderer and don't care about
    // these fields on the primitive path).
    geometry._compressedAttributesMeta = {
      hasNormal: false,
      hasSt: false,
      hasTangent: false,
      hasBitangent: false,
      isExtrude: true,
    };
    return geometry;
  }

  const normalAttribute = geometry.attributes.normal;
  const stAttribute = geometry.attributes.st;

  const hasNormal = defined(normalAttribute);
  const hasSt = defined(stAttribute);
  if (!hasNormal && !hasSt) {
    return geometry;
  }

  const tangentAttribute = geometry.attributes.tangent;
  const bitangentAttribute = geometry.attributes.bitangent;

  const hasTangent = defined(tangentAttribute);
  const hasBitangent = defined(bitangentAttribute);

  // Stash which source attributes fed the
  // compression so consumers (notably `WebGPUPrimitiveCommands` in the
  // WebGPU path) can unambiguously decode `compressedAttributes` back
  // into `normal` / `st`. Without this snapshot, decoders would have
  // to infer from `componentsPerAttribute` which is ambiguous for some
  // combinations (e.g. `hasSt + hasTangent` and `hasNormal + hasBitangent`
  // both produce 2-component compressed entries). The metadata is
  // cheap (5 booleans on the geometry object) and has no effect on the
  // WebGL code path.
  geometry._compressedAttributesMeta = {
    hasNormal: hasNormal,
    hasSt: hasSt,
    hasTangent: hasTangent,
    hasBitangent: hasBitangent,
    isExtrude: false,
  };

  let normals;
  let st;
  let tangents;
  let bitangents;

  if (hasNormal) {
    normals = normalAttribute.values;
  }
  if (hasSt) {
    st = stAttribute.values;
  }
  if (hasTangent) {
    tangents = tangentAttribute.values;
  }
  if (hasBitangent) {
    bitangents = bitangentAttribute.values;
  }

  const length = hasNormal ? normals.length : st.length;
  const numComponents = hasNormal ? 3.0 : 2.0;
  numVertices = length / numComponents;

  let compressedLength = numVertices;
  let numCompressedComponents = hasSt && hasNormal ? 2.0 : 1.0;
  numCompressedComponents += hasTangent || hasBitangent ? 1.0 : 0.0;
  compressedLength *= numCompressedComponents;

  const compressedAttributes = new Float32Array(compressedLength);

  let normalIndex = 0;
  for (i = 0; i < numVertices; ++i) {
    if (hasSt) {
      Cartesian2.fromArray(st, i * 2.0, scratchCartesian2);
      compressedAttributes[normalIndex++] =
        AttributeCompression.compressTextureCoordinates(scratchCartesian2);
    }

    const index = i * 3.0;
    if (hasNormal && defined(tangents) && defined(bitangents)) {
      Cartesian3.fromArray(normals, index, toEncode1);
      Cartesian3.fromArray(tangents, index, toEncode2);
      Cartesian3.fromArray(bitangents, index, toEncode3);

      AttributeCompression.octPack(
        toEncode1,
        toEncode2,
        toEncode3,
        scratchCartesian2,
      );
      compressedAttributes[normalIndex++] = scratchCartesian2.x;
      compressedAttributes[normalIndex++] = scratchCartesian2.y;
    } else {
      if (hasNormal) {
        Cartesian3.fromArray(normals, index, toEncode1);
        compressedAttributes[normalIndex++] =
          AttributeCompression.octEncodeFloat(toEncode1);
      }

      if (hasTangent) {
        Cartesian3.fromArray(tangents, index, toEncode1);
        compressedAttributes[normalIndex++] =
          AttributeCompression.octEncodeFloat(toEncode1);
      }

      if (hasBitangent) {
        Cartesian3.fromArray(bitangents, index, toEncode1);
        compressedAttributes[normalIndex++] =
          AttributeCompression.octEncodeFloat(toEncode1);
      }
    }
  }

  geometry.attributes.compressedAttributes = new GeometryAttribute({
    componentDatatype: ComponentDatatype.FLOAT,
    componentsPerAttribute: numCompressedComponents,
    values: compressedAttributes,
  });

  if (hasNormal) {
    delete geometry.attributes.normal;
  }
  if (hasSt) {
    delete geometry.attributes.st;
  }
  if (hasBitangent) {
    delete geometry.attributes.bitangent;
  }
  if (hasTangent) {
    delete geometry.attributes.tangent;
  }

  return geometry;
}

export default mainCompressVertices;
