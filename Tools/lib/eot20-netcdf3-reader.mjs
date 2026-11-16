// eot20-netcdf3-reader.mjs — pure-JavaScript NetCDF-3 classic/64-bit-offset reader and CF grid-order resolver for EOT20 constituent bakes.
// @purpose Minimal dependency-free NetCDF-3 (classic / 64-bit offset) variable reader, CF _FillValue / scale_factor / add_offset unpacker, and (lat, lon) vs (lon, lat) axis-order resolver used by Tools/build-eot20-constituent-grid.mjs.
// @status ACTIVE

const NC_BYTE = 1;
const NC_CHAR = 2;
const NC_SHORT = 3;
const NC_INT = 4;
const NC_FLOAT = 5;
const NC_DOUBLE = 6;
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 4, 6: 8 };

function readScalar(buffer, offset, type) {
  switch (type) {
    case NC_BYTE:
      return buffer.readInt8(offset);
    case NC_SHORT:
      return buffer.readInt16BE(offset);
    case NC_INT:
      return buffer.readInt32BE(offset);
    case NC_FLOAT:
      return buffer.readFloatBE(offset);
    case NC_DOUBLE:
      return buffer.readDoubleBE(offset);
    default:
      return undefined;
  }
}

export function readNetcdf3(buffer) {
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x48 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46
  ) {
    throw new Error(
      "this file is HDF5 (NetCDF-4), which this reader cannot parse.\n" +
        "  Convert it once with either of:\n" +
        "    nccopy -k classic in.nc out.nc\n" +
        "    ncks -3 in.nc out.nc\n" +
        "  then re-run with --input pointing at the converted directory.",
    );
  }
  if (buffer[0] !== 0x43 || buffer[1] !== 0x44 || buffer[2] !== 0x46) {
    throw new Error("not a NetCDF file (bad magic)");
  }
  const version = buffer[3];
  if (version !== 1 && version !== 2) {
    throw new Error(`unsupported NetCDF classic version ${version}`);
  }
  let p = 4;
  const i32 = () => {
    const v = buffer.readInt32BE(p);
    p += 4;
    return v;
  };
  const i64 = () => {
    const v = Number(buffer.readBigInt64BE(p));
    p += 8;
    return v;
  };
  const name = () => {
    const n = i32();
    const s = buffer.toString("latin1", p, p + n);
    p += n + ((4 - (n % 4)) % 4);
    return s;
  };
  const skipValues = (type, n) => {
    const bytes = TYPE_SIZE[type] * n;
    p += bytes + ((4 - (bytes % 4)) % 4);
  };
  const attributes = () => {
    const tag = i32();
    const n = tag === 0 ? (i32(), 0) : i32();
    for (let i = 0; i < n; i++) {
      name();
      const type = i32();
      skipValues(type, i32());
    }
  };

  i32(); // numrecs

  const dims = [];
  {
    const tag = i32();
    const n = tag === 0 ? (i32(), 0) : i32();
    for (let i = 0; i < n; i++) {
      dims.push({ name: name(), length: i32() });
    }
  }
  attributes(); // global

  const variables = new Map();
  {
    const tag = i32();
    const n = tag === 0 ? (i32(), 0) : i32();
    for (let i = 0; i < n; i++) {
      const varName = name();
      const rank = i32();
      const shape = [];
      const dimensionNames = [];
      for (let d = 0; d < rank; d++) {
        const dimension = dims[i32()];
        shape.push(dimension.length);
        dimensionNames.push(dimension.name);
      }
      const attrs = new Map();
      const tagA = i32();
      const nA = tagA === 0 ? (i32(), 0) : i32();
      for (let a = 0; a < nA; a++) {
        const attrName = name();
        const attrType = i32();
        const attrCount = i32();
        const start = p;
        let value;
        if (attrType === NC_CHAR) {
          value = buffer.toString("latin1", start, start + attrCount);
        } else if (attrCount >= 1) {
          value = readScalar(buffer, start, attrType);
        }
        const bytes = TYPE_SIZE[attrType] * attrCount;
        p = start + bytes + ((4 - (bytes % 4)) % 4);
        attrs.set(attrName, value);
      }
      const type = i32();
      i32(); // vsize
      const begin = version === 1 ? i32() : i64();
      variables.set(varName, {
        name: varName,
        shape,
        dimensionNames,
        type,
        begin,
        attrs,
      });
    }
  }
  return { variables, dims };
}

export function readVariable(buffer, variable) {
  const count = variable.shape.reduce((a, b) => a * b, 1);
  const size = TYPE_SIZE[variable.type];
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = readScalar(buffer, variable.begin + i * size, variable.type);
  }
  const fill =
    variable.attrs.get("_FillValue") ?? variable.attrs.get("missing_value");
  if (typeof fill === "number") {
    for (let i = 0; i < count; i++) {
      if (out[i] === fill) {
        out[i] = NaN;
      }
    }
  }
  const scale = variable.attrs.get("scale_factor");
  const offset = variable.attrs.get("add_offset");
  const hasScale = typeof scale === "number" && scale !== 1.0;
  const hasOffset = typeof offset === "number" && offset !== 0.0;
  if (hasScale || hasOffset) {
    const s = hasScale ? scale : 1.0;
    const o = hasOffset ? offset : 0.0;
    for (let i = 0; i < count; i++) {
      out[i] = out[i] * s + o;
    }
    console.log(
      `    ${variable.name}: CF packing applied (scale_factor ${s}, add_offset ${o})`,
    );
  }
  return out;
}

export function resolveGridOrder(variable, lonName, latName, slon, slat, file) {
  const axes = [];
  for (let i = 0; i < variable.shape.length; i++) {
    if (variable.shape[i] > 1) {
      axes.push({
        length: variable.shape[i],
        name: variable.dimensionNames[i],
      });
    }
  }
  const describe = `${variable.name}${JSON.stringify(variable.shape)} dims [${variable.dimensionNames.join(", ")}]`;
  const elements = variable.shape.reduce((a, b) => a * b, 1);
  if (elements !== slon * slat) {
    throw new Error(
      `${file}: ${describe} has ${elements} elements but the coordinate ` +
        `variables describe a ${slon} x ${slat} grid (${slon * slat} nodes).`,
    );
  }
  if (axes.length !== 2) {
    throw new Error(
      `${file}: ${describe} does not reduce to two non-singleton axes.`,
    );
  }
  const isLat = (n) => n === latName || /^(lat|latitude|y|nlat|j)$/i.test(n);
  const isLon = (n) => n === lonName || /^(lon|longitude|x|nlon|i)$/i.test(n);
  if (isLat(axes[0].name) && isLon(axes[1].name)) {
    return { rowsAreLatitude: true, rows: slat, columns: slon };
  }
  if (isLon(axes[0].name) && isLat(axes[1].name)) {
    console.warn(
      `    NOTE: ${describe} is (lon, lat); transposing to (lat, lon).`,
    );
    return { rowsAreLatitude: false, rows: slon, columns: slat };
  }
  if (slon !== slat) {
    if (axes[0].length === slat && axes[1].length === slon) {
      console.warn(
        `    NOTE: ${describe} dimension names unrecognised; inferred (lat, lon) from shape.`,
      );
      return { rowsAreLatitude: true, rows: slat, columns: slon };
    }
    if (axes[0].length === slon && axes[1].length === slat) {
      console.warn(
        `    NOTE: ${describe} dimension names unrecognised; inferred (lon, lat) from shape and transposing.`,
      );
      return { rowsAreLatitude: false, rows: slon, columns: slat };
    }
  }
  throw new Error(
    `${file}: cannot determine the dimension order of ${describe} ` +
      `against coordinate variables "${latName}" (${slat}) and "${lonName}" (${slon}). ` +
      `Rename the dimensions or extend the recognised names in resolveGridOrder().`,
  );
}

export function transposeToLatMajor(values, slon, slat) {
  const out = new Float64Array(values.length);
  for (let j = 0; j < slat; j++) {
    for (let i = 0; i < slon; i++) {
      out[j * slon + i] = values[i * slat + j];
    }
  }
  return out;
}
