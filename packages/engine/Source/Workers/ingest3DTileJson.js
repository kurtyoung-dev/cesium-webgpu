import createTaskProcessorWorker from "./createTaskProcessorWorker.js";

const utf8Decoder =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : undefined;

function decodePayloadToString(payload) {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    if (utf8Decoder) {
      return utf8Decoder.decode(new Uint8Array(payload));
    }
    const bytes = new Uint8Array(payload);
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }
  if (ArrayBuffer.isView(payload)) {
    const view = new Uint8Array(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    if (utf8Decoder) {
      return utf8Decoder.decode(view);
    }
    let out = "";
    for (let i = 0; i < view.length; i++) {
      out += String.fromCharCode(view[i]);
    }
    return out;
  }
  throw new Error("ingest3DTileJson expected a string or binary buffer.");
}

function summarizeTilesetNode(root) {
  let tileCount = 0;
  let contentUriCount = 0;
  let maxDepth = 0;
  const stack = root ? [{ node: root, depth: 1 }] : [];

  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== "object") {
      continue;
    }
    tileCount++;
    if (depth > maxDepth) {
      maxDepth = depth;
    }
    if (node.content && (node.content.uri || node.content.url)) {
      contentUriCount++;
    }
    if (Array.isArray(node.contents)) {
      contentUriCount += node.contents.length;
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        stack.push({ node: node.children[i], depth: depth + 1 });
      }
    }
  }

  return {
    tileCount,
    contentUriCount,
    maxDepth,
  };
}

function ingest3DTileJson(parameters) {
  const jsonText = decodePayloadToString(parameters.payload);
  const parsed = JSON.parse(jsonText);

  if (
    parameters.includeSummary !== true ||
    !parsed ||
    typeof parsed !== "object"
  ) {
    return parsed;
  }

  const hasImplicitTiling = Boolean(
    parsed.root?.implicitTiling ||
    parsed.root?.extensions?.["3DTILES_implicit_tiling"],
  );
  const summary = summarizeTilesetNode(parsed.root);
  const utf8ByteLength =
    parameters.payload instanceof ArrayBuffer ||
    ArrayBuffer.isView(parameters.payload)
      ? parameters.payload.byteLength
      : typeof TextEncoder !== "undefined"
        ? new TextEncoder().encode(jsonText).byteLength
        : jsonText.length;

  return {
    json: parsed,
    summary: {
      tileCount: summary.tileCount,
      contentUriCount: summary.contentUriCount,
      maxDepth: summary.maxDepth,
      hasImplicitTiling,
      byteLength: utf8ByteLength,
    },
  };
}

export { ingest3DTileJson as _ingest3DTileJsonKernel };
export default createTaskProcessorWorker(ingest3DTileJson);
