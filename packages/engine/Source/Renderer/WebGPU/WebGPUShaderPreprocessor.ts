/**
 * Runtime WGSL preprocessor extending Cesium's existing `//>>` pragma
 * style with `//>>ifdef`, `//>>else`, and `//>>endif` conditional
 * compilation directives. Runs before `device.createShaderModule`
 * and emits valid WGSL with directive blocks expanded against an
 * active-defines bitmask.
 *
 * # Why comment-style directives
 *
 * WGSL has no native preprocessor. The two common alternatives —
 * `#ifdef`-style or WGSL-attribute-style (`@if(...)`) — both produce
 * source that is *invalid WGSL* before preprocessing, which breaks IDE
 * plugins, linters, and any tool that reads the raw `.wgsl` file. The
 * `//>>` prefix piggybacks on the same pattern Cesium already uses for
 * `//>>includeStart('debug', pragmas.debug)` — raw source is always
 * valid WGSL (comments are ignored by the compiler) and tooling that
 * doesn't know about the preprocessor still parses the file.
 *
 * # Directive syntax
 *
 * Directives are line-oriented. Each directive consumes its entire
 * line; directive lines never appear in the output.
 *
 *     //>>ifdef FLAG_NAME
 *     <wgsl emitted only when (defines & ShaderDefine.FLAG_NAME) != 0>
 *     //>>else                            (optional)
 *     <wgsl emitted only when the ifdef was false>
 *     //>>endif
 *
 * Nesting is supported to arbitrary depth. Flag names must be
 * registered in `WebGPUShaderDefines.ShaderDefine` (lo word) or
 * `ShaderDefineHi` (hi word) or `ShaderDefineExt` (extra word); unknown names throw
 * at preprocess time (better to fail loudly than silently emit the
 * wrong branch). A hi-word flag tests against the `definesHi`
 * argument; legacy 1-/2-arg callers implicitly pass `definesHi = 0`,
 * so a hi-gated block correctly emits its `//>>else` branch for them.
 *
 * # Purity
 *
 * `preprocess(source, defines, definesHi, definesExt)` is a pure function: same
 * inputs always produce byte-identical output. In particular,
 * `preprocess(source, defines, 0)` is byte-identical to the historical
 * two-argument `preprocess(source, defines)`. Callers cache results in
 * `WebGPUShaderModuleCache`. Parsed source templates are shared across
 * variants; each call evaluates its own active branches.
 *
 * @private
 * @module WebGPUShaderPreprocessor
 */

import {
  resolveDefineBit,
  resolveDefineBitHi,
  resolveDefineBitExt,
  resolveDefineBitExt2,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";
import {
  getWgslIncludeVersion,
  registerWgslIncludeChunk,
  resolveWgslIncludeChunk,
} from "./WebGPUWgslIncludeChunks.js";

export {
  getWgslIncludeVersion,
  registerWgslIncludeChunk,
  resolveWgslIncludeChunk,
};

// Directive lines look like:
//   //>>ifdef FLAG_NAME
//   //>>else
//   //>>endif
//   //>>include "chunks/functions/csm_atmosphereCommon"
// Leading whitespace is allowed (authors may indent inside blocks for
// readability). Flag names are uppercase identifiers with underscores;
// only complete directive lines with uppercase names are recognized.
const DIRECTIVE_PATTERN =
  /^\s*\/\/>>\s*(ifdef|else|endif)(?:\s+([A-Z_][A-Z0-9_]*))?\s*$/;
const INCLUDE_PATTERN = /^\s*\/\/>>\s*include\s+["']([^"']+)["']\s*$/;

interface Frame {
  conditionWasTrue: boolean;
  inElse: boolean;
  startOffset: number;
}

interface TemplateOp {
  kind: "text" | "ifdef" | "else" | "endif";
  slice?: string;
  flag?: string;
  charOffset: number;
}

const _expandedCache = new Map<string, string>();
let _expandedCacheVersion = -1;
const _zeroMaskPreprocessCache = new Map<string, string>();
let _zeroMaskPreprocessVersion = -1;
const _templateCache = new Map<string, ReadonlyArray<TemplateOp>>();
const MAX_TEMPLATE_CACHE_ENTRIES = 128;

function expandIncludesRecursive(
  source: string,
  originLabel: string,
  activeStack: Set<string>,
  included: Set<string>,
): string {
  if (!source.includes("//>>include")) {
    return source;
  }

  const lines = source.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = INCLUDE_PATTERN.exec(line);
    if (!match) {
      out.push(line);
      continue;
    }

    const chunkName = match[1];
    if (activeStack.has(chunkName)) {
      const chain = [...activeStack, chunkName].join(" -> ");
      throw new Error(
        `WGSL preprocessor: cyclic //>>include "${chunkName}" at ${originLabel}:${i + 1} (${chain})`,
      );
    }

    if (included.has(chunkName)) {
      continue;
    }

    const chunkSource = resolveWgslIncludeChunk(chunkName);
    if (chunkSource === undefined) {
      throw new Error(
        `WGSL preprocessor: unknown //>>include "${chunkName}" at ${originLabel}:${i + 1}`,
      );
    }

    included.add(chunkName);
    activeStack.add(chunkName);
    const expandedChunk = expandIncludesRecursive(
      chunkSource,
      chunkName,
      activeStack,
      included,
    );
    activeStack.delete(chunkName);
    if (expandedChunk.length > 0) {
      out.push(expandedChunk);
    }
  }

  return out.join("\n");
}

export function expandIncludes(source: string): string {
  if (!source.includes("//>>include")) {
    return source;
  }

  const version = getWgslIncludeVersion();
  if (_expandedCacheVersion !== version) {
    _expandedCache.clear();
    _expandedCacheVersion = version;
  }
  const cached = _expandedCache.get(source);
  if (cached !== undefined) {
    return cached;
  }

  const expanded = expandIncludesRecursive(
    source,
    "<root>",
    new Set<string>(),
    new Set<string>(),
  );

  if (_expandedCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
    const oldest = _expandedCache.keys().next().value;
    if (oldest !== undefined) {
      _expandedCache.delete(oldest);
    }
  }
  _expandedCache.set(source, expanded);
  return expanded;
}

function lineOfOffset(source: string, charOffset: number): number {
  let line = 1;
  for (
    let p = source.indexOf("\n", 0);
    p !== -1 && p < charOffset;
    p = source.indexOf("\n", p + 1)
  ) {
    line++;
  }
  return line;
}

function getParsedTemplate(source: string): ReadonlyArray<TemplateOp> {
  const ops = _templateCache.get(source);
  if (ops !== undefined) {
    // Promote hit to MRU so bounded eviction acts as true LRU.
    _templateCache.delete(source);
    _templateCache.set(source, ops);
    return ops;
  }

  const parsed: TemplateOp[] = [];
  let blockStart = 0;
  let searchPos = 0;
  const len = source.length;

  while (searchPos < len) {
    const idx = source.indexOf("//>>", searchPos);
    if (idx === -1) {
      break;
    }
    let lineStart = idx;
    while (lineStart > 0 && source.charCodeAt(lineStart - 1) !== 10) {
      lineStart--;
    }
    let lineEnd = source.indexOf("\n", idx + 4);
    if (lineEnd === -1) {
      lineEnd = len;
    }

    const line = source.slice(lineStart, lineEnd);
    const m = DIRECTIVE_PATTERN.exec(line);
    if (m) {
      if (lineStart > blockStart) {
        parsed.push({
          kind: "text",
          slice: source.slice(blockStart, lineStart - 1),
          charOffset: blockStart,
        });
      }
      parsed.push({
        kind: m[1] as "ifdef" | "else" | "endif",
        flag: m[2],
        charOffset: lineStart,
      });
      blockStart = lineEnd < len ? lineEnd + 1 : len + 1;
    }
    searchPos = lineEnd + 1;
  }

  if (blockStart <= len) {
    parsed.push({
      kind: "text",
      slice: source.slice(blockStart, len),
      charOffset: blockStart,
    });
  }

  if (_templateCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
    const oldest = _templateCache.keys().next().value;
    if (oldest !== undefined) {
      _templateCache.delete(oldest);
    }
  }
  _templateCache.set(source, parsed);
  return parsed;
}

/**
 * Preprocess a WGSL source string against an active-defines bitmask.
 *
 * @param source Raw WGSL source (as imported from a `.wgsl` module;
 *   debug pragmas already stripped at build time for release builds).
 * @param defines Active LO-word defines bitmask. Each set bit
 *   corresponds to an entry in `ShaderDefine` and enables the matching
 *   `//>>ifdef` block. Pass `0` for "no conditional blocks active."
 *   Typed as `ShaderDefineLoMask` so a branded `ShaderDefineHi` bit
 *   passed here is a compile error (it would silently test false).
 * @param definesHi Active hi-word defines bitmask.
 *   Each set bit corresponds to an entry in `ShaderDefineHi`. Defaults
 *   to `0`, which leaves a lo-only call site's output unchanged.
 * @param definesExt Active additional-word bitmask, defaulting to zero.
 * @returns Preprocessed WGSL, ready for `device.createShaderModule`.
 * @throws {Error} when the source contains an unknown `//>>ifdef FLAG`
 *   (registered in none of the flag registries), an unbalanced directive
 *   (extra `//>>endif`, unclosed `//>>ifdef`), or a duplicate
 *   `//>>else` within a single block. Errors carry the offending line
 *   number.
 */
export function preprocess(
  source: string,
  defines: ShaderDefineLoMask,
  definesHi: number = 0,
  definesExt: number = 0,
  definesExt2: number = 0,
): string {
  const isZeroMask =
    (defines as number) === 0 &&
    definesHi === 0 &&
    definesExt === 0 &&
    definesExt2 === 0;
  if (isZeroMask) {
    const version = getWgslIncludeVersion();
    if (_zeroMaskPreprocessVersion !== version) {
      _zeroMaskPreprocessCache.clear();
      _zeroMaskPreprocessVersion = version;
    }
    const cachedZero = _zeroMaskPreprocessCache.get(source);
    if (cachedZero !== undefined) {
      return cachedZero;
    }
  }

  const expandedSource = expandIncludes(source);
  const ops = getParsedTemplate(expandedSource);
  if (ops.length === 1 && ops[0].kind === "text") {
    if (isZeroMask) {
      if (_zeroMaskPreprocessCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
        const oldest = _zeroMaskPreprocessCache.keys().next().value;
        if (oldest !== undefined) {
          _zeroMaskPreprocessCache.delete(oldest);
        }
      }
      _zeroMaskPreprocessCache.set(source, expandedSource);
    }
    return expandedSource;
  }

  const output: string[] = [];
  const stack: Frame[] = [];

  // Walk the frame stack to decide whether the current block should be
  // emitted. O(depth) per call; depth is almost always ≤2 in practice.
  const shouldEmit = (): boolean => {
    for (let f = 0; f < stack.length; f++) {
      const frame = stack[f];
      const branchEmitting = frame.inElse
        ? !frame.conditionWasTrue
        : frame.conditionWasTrue;
      if (!branchEmitting) return false;
    }
    return true;
  };

  let emitting = true;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === "text") {
      if (emitting && op.slice !== undefined) {
        output.push(op.slice);
      }
      continue;
    }

    const directive = op.kind;
    const flag = op.flag;

    if (directive === "ifdef") {
      if (flag === undefined) {
        const lineNum = lineOfOffset(expandedSource, op.charOffset);
        throw new Error(
          `WGSL preprocessor: //>>ifdef at line ${lineNum} missing flag name`,
        );
      }
      let conditionWasTrue: boolean;
      const ext2Bit = resolveDefineBitExt2(flag);
      const extBit = resolveDefineBitExt(flag);
      const hiBit = resolveDefineBitHi(flag);
      if (ext2Bit !== undefined) {
        conditionWasTrue = (definesExt2 & ext2Bit) !== 0;
      } else if (extBit !== undefined) {
        conditionWasTrue = (definesExt & extBit) !== 0;
      } else if (hiBit !== undefined) {
        conditionWasTrue = (definesHi & hiBit) !== 0;
      } else {
        const bit = resolveDefineBit(flag);
        if (bit === undefined) {
          const lineNum = lineOfOffset(expandedSource, op.charOffset);
          throw new Error(
            `WGSL preprocessor: unknown define "${flag}" at line ${lineNum}. ` +
              `Register it in WebGPUShaderDefines.ShaderDefine (lo word) ` +
              `or ShaderDefineHi/ShaderDefineExt before use.`,
          );
        }
        conditionWasTrue = (defines & bit) !== 0;
      }
      stack.push({
        conditionWasTrue,
        inElse: false,
        startOffset: op.charOffset,
      });
      emitting = emitting && conditionWasTrue;
    } else if (directive === "else") {
      if (stack.length === 0) {
        const lineNum = lineOfOffset(expandedSource, op.charOffset);
        throw new Error(
          `WGSL preprocessor: //>>else at line ${lineNum} without matching //>>ifdef`,
        );
      }
      const top = stack[stack.length - 1];
      if (top.inElse) {
        const lineNum = lineOfOffset(expandedSource, op.charOffset);
        const startLine = lineOfOffset(expandedSource, top.startOffset);
        throw new Error(
          `WGSL preprocessor: duplicate //>>else at line ${lineNum} ` +
            `(ifdef opened at line ${startLine})`,
        );
      }
      top.inElse = true;
      emitting = shouldEmit();
    } else if (directive === "endif") {
      if (stack.length === 0) {
        const lineNum = lineOfOffset(expandedSource, op.charOffset);
        throw new Error(
          `WGSL preprocessor: //>>endif at line ${lineNum} without matching //>>ifdef`,
        );
      }
      stack.pop();
      emitting = shouldEmit();
    }
  }

  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    const startLine = lineOfOffset(expandedSource, top.startOffset);
    throw new Error(
      `WGSL preprocessor: unclosed //>>ifdef opened at line ${startLine}`,
    );
  }

  const result = output.join("\n");
  if (isZeroMask) {
    if (_zeroMaskPreprocessCache.size >= MAX_TEMPLATE_CACHE_ENTRIES) {
      const oldest = _zeroMaskPreprocessCache.keys().next().value;
      if (oldest !== undefined) {
        _zeroMaskPreprocessCache.delete(oldest);
      }
    }
    _zeroMaskPreprocessCache.set(source, result);
  }
  return result;
}
