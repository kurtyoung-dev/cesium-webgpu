#!/usr/bin/env node
/**
 * Build-time census of the WGSL define variants the engine can request.
 * @purpose Finds, per shader source, the define masks the engine requests through prewarm lists and statically evaluable call sites, preprocesses each with the engine's own preprocessor, validates it with naga, and reports counts, sizes, failures, gaps and structural defects (leftover directives, unknown flags, unpreprocessed directive sources).
 * @status ACTIVE
 *
 * Run: node Tools/shader-pipeline/variant-census.mjs [--root <repo>] [--scan <dir>]
 *        [--ledger <json>] [--out <dir>] [--quiet]
 *
 *   --root    checkout whose preprocessor, define registry and naga build are
 *             loaded (default: the checkout holding this file)
 *   --scan    engine source tree scanned for call sites and WGSL
 *             (default: <root>/packages/engine/Source)
 *   --ledger  allocation ledger (default:
 *             <root>/Tools/visual-regression/fixtures/shader-registry-layout.json)
 *   --out     directory receiving variant-census.json and variant-census.txt;
 *             without it nothing is written and the summary goes to stdout
 *
 * WHAT IT READS. Every `.ts`/`.js` file under the scan root is parsed with the
 * TypeScript compiler API. A request site is found by what it calls, not by a
 * local name: a call to the module cache's `getOrCreate`, `prewarm`,
 * `createPreprocessedModule` or `getOrPreprocessWgsl` (first argument naming a
 * source id, or the receiver naming a module cache) is a request for that
 * source id; a call to `WebGPUShaderPreprocessor`'s `preprocess` through any
 * import binding (`preprocess`, `preprocess as X`, or `P.preprocess` on a
 * namespace import) is a request for the source it names, grouped by the
 * source's file. Mask arguments are evaluated statically: numeric literals,
 * `ShaderDefine*.NAME` (and a `const D = ShaderDefine` alias), `|`, `>>>`,
 * parentheses, `as` casts, ternaries (both arms are taken) and `const`
 * identifiers declared once in the file or exported from a relatively imported
 * module. Anything else - a parameter, a destructured name, a `let`, a call, a
 * member read - is a GAP: the census reports and counts the call site and the
 * expression and never treats the missing variant as absent. Scoping is
 * file-wide, so a name bound twice in a file is a gap too.
 *
 * Source arguments resolve the same way: a default import of a
 * `Shaders/**.js` module reads the `.wgsl` beside it; a `const` bound to a
 * string or template literal is inline WGSL; a template that only joins such
 * sources with whitespace is composed. A source assembled at runtime is a gap.
 *
 * VARIANTS. "reachable" variants are the masks found at call sites and in
 * prewarm lists. "derived" variants are the zero mask plus each single
 * `//>>ifdef` flag of the source; they are a lead (a flag may be meaningful
 * only with another), so a derived failure is reported but does not fail the
 * run. Each variant ends PASS (naga validates it), FAIL (naga rejects it) or
 * UNSCORED: naga rejects it with exactly "the `<name>` enable-extension is not
 * yet supported" for an extension in UNSCORED_EXTENSIONS, an extension the
 * engine enables only on devices that support it. No other naga error is
 * unscored.
 *
 * STRUCTURAL CHECKS. A `//>>` directive line left in a preprocessed variant
 * (the preprocessor recognises only `ifdef`/`else`/`endif`/`include`); a
 * `//>>ifdef` flag in any WGSL text that is in none of the engine's define
 * words; a preprocessor throw; a call that passes a mask of one define word in
 * another word's argument; a `createShaderModule({ code })` whose code resolves
 * to a source that still carries `//>>ifdef` (the device would compile both
 * branches). Reported without gating: engine bits no `//>>ifdef` reads, and
 * engine bits absent from the allocation ledger.
 *
 * EXIT (charter section 1, read from verdict-exit-gate.mjs):
 *   0 PASS        every reachable variant is PASS and nothing is structural;
 *   1 FAIL        a reachable variant is FAIL, every other one scored;
 *   2 ERROR       the census itself failed (bad argument, exception);
 *   3 STRUCTURAL  a structural defect, or a reachable variant is UNSCORED: the
 *                 charter's PASS requires that nothing is unscored, and its FAIL
 *                 a complete measurement, so an unscored reachable variant
 *                 leaves only STRUCTURAL.
 * ERROR outranks STRUCTURAL, which outranks FAIL. The verdict covers the
 * variants found; the gaps (request sites whose source id, text or masks are
 * computed at runtime) are counted on the verdict line and listed, and never
 * read as proof of absence.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { S5_STATUS_EXIT_CODES } from "../visual-regression/lib/verdict-exit-gate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..", "..");

export const EXIT = S5_STATUS_EXIT_CODES;

const WORDS = ["lo", "hi", "ext", "ext2"];
const WORD_OF_NAMESPACE = Object.freeze({
  ShaderDefine: "lo",
  ShaderDefineHi: "hi",
  ShaderDefineExt: "ext",
  ShaderDefineExt2: "ext2",
});
const MODULE_CALLS = new Set([
  "getOrCreate",
  "prewarm",
  "createPreprocessedModule",
  "getOrPreprocessWgsl",
]);
// Positional mask slots of each request: [lo, hi, ext, ext2] argument indices.
const MASK_SLOTS = Object.freeze({
  getOrCreate: [2, 5, 6, 7],
  createPreprocessedModule: [2, 5, 6, 7],
  getOrPreprocessWgsl: [2, 4, 5, 6],
  preprocess: [1, 2, 3, 4],
});
const PREPROCESSOR_MODULE = /(^|\/)WebGPUShaderPreprocessor(\.js|\.ts)?$/;
const MODULE_CACHE_RECEIVER = /module ?cache/i;
const MAX_VALUES = 64;
const DIRECTIVE_LINE = /^\s*\/\/>>/;
const BUILD_PRAGMA_LINE = /^\s*\/\/>>\s*(includeStart|includeEnd)\b/;
const IFDEF_FLAG = /^\s*\/\/>>\s*ifdef\s+([A-Z_][A-Z0-9_]*)\s*$/gm;
// The one naga message that leaves a variant unscored, and the extensions it
// may name: ones the engine enables only on a device that has them.
const UNSCORED_MESSAGE =
  /^WGSL parse: the `([a-z0-9_]+)` enable-extension is not yet supported$/;
export const UNSCORED_EXTENSIONS = Object.freeze(["subgroups"]);

/** The extension a naga error leaves unscored, or null when the error is a real failure. */
export function unscoredExtension(message) {
  const match = UNSCORED_MESSAGE.exec(String(message).trim());
  return match && UNSCORED_EXTENSIONS.includes(match[1]) ? match[1] : null;
}

const toPosix = (p) => p.split(path.sep).join("/");
const lf = (text) => text.replace(/\r\n/g, "\n");
const hex = (n) => `0x${(n >>> 0).toString(16)}`;
const maskKey = (m) => WORDS.map((w) => hex(m[w] ?? 0)).join("/");
const zeroMask = () => ({ lo: 0, hi: 0, ext: 0, ext2: 0 });

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) {
        throw new Error(`${arg} needs a value`);
      }
      return v;
    };
    if (arg === "--root") {
      options.root = value();
    } else if (arg === "--scan") {
      options.scanRoot = value();
    } else if (arg === "--ledger") {
      options.ledgerPath = value();
    } else if (arg === "--out") {
      options.outDir = value();
    } else if (arg === "--quiet") {
      options.quiet = true;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

function loadTypeScript(root) {
  const bases = [
    path.join(root, "package.json"),
    fileURLToPath(import.meta.url),
    process.env.VARIANT_CENSUS_TS_FROM,
  ].filter(Boolean);
  for (const base of bases) {
    try {
      return createRequire(base)("typescript");
    } catch {
      // try the next base
    }
  }
  throw new Error("variant-census: the typescript package is not resolvable");
}

async function loadEngine(root) {
  const resolver = path.join(
    root,
    "Tools/visual-regression/lib/engine-ts-resolver.mjs",
  );
  const { enableEngineTsResolution } = await import(
    pathToFileURL(resolver).href
  );
  enableEngineTsResolution();
  const webgpu = path.join(root, "packages/engine/Source/Renderer/WebGPU");
  const defines = await import(
    pathToFileURL(path.join(webgpu, "WebGPUShaderDefines.ts")).href
  );
  const { preprocess } = await import(
    pathToFileURL(path.join(webgpu, "WebGPUShaderPreprocessor.ts")).href
  );
  const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
  const naga = await import(
    pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: fs.readFileSync(
      path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
    ),
  });
  const registry = {};
  for (const [namespace, word] of Object.entries(WORD_OF_NAMESPACE)) {
    registry[word] = defines[namespace] ? { ...defines[namespace] } : {};
  }
  return {
    preprocess,
    naga,
    registry,
    sourceIds: { ...defines.ShaderSourceId },
  };
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "ThirdParty") {
        walk(full, out);
      }
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** Union of value sets, as a sorted list, or null when it exceeds the cap. */
function combine(a, b, op) {
  const out = new Set();
  for (const x of a) {
    for (const y of b) {
      out.add(op(x, y) >>> 0);
    }
  }
  return out.size > MAX_VALUES ? null : [...out];
}

class SourceModel {
  constructor(ts, scanRoot, engineSourceIds) {
    this.ts = ts;
    this.scanRoot = scanRoot;
    this.sourceIds = engineSourceIds;
    this.files = new Map();
  }

  file(absPath) {
    let entry = this.files.get(absPath);
    if (entry) {
      return entry;
    }
    const text = fs.readFileSync(absPath, "utf8");
    const kind = absPath.endsWith(".ts")
      ? this.ts.ScriptKind.TS
      : this.ts.ScriptKind.JS;
    const sf = this.ts.createSourceFile(
      absPath,
      text,
      this.ts.ScriptTarget.Latest,
      true,
      kind,
    );
    entry = {
      path: absPath,
      sf,
      consts: new Map(),
      imports: new Map(),
      lets: new Set(),
      // Local names bound to the preprocessor's `preprocess`, and namespace
      // imports of the preprocessor module.
      preprocessNames: new Set(),
      preprocessNamespaces: new Set(),
    };
    // Every name a destructuring pattern binds is a runtime binding.
    const bindPattern = (name) => {
      if (this.ts.isIdentifier(name)) {
        entry.lets.add(name.text);
        return;
      }
      for (const el of name.elements) {
        if (!this.ts.isOmittedExpression(el)) {
          bindPattern(el.name);
        }
      }
    };
    const visit = (node) => {
      if (this.ts.isVariableDeclarationList(node)) {
        const isConst = (node.flags & this.ts.NodeFlags.Const) !== 0;
        for (const d of node.declarations) {
          if (this.ts.isIdentifier(d.name)) {
            if (isConst && d.initializer) {
              const list = entry.consts.get(d.name.text) ?? [];
              list.push(d.initializer);
              entry.consts.set(d.name.text, list);
            } else {
              entry.lets.add(d.name.text);
            }
          } else {
            bindPattern(d.name);
          }
        }
      } else if (this.ts.isParameter(node)) {
        bindPattern(node.name);
      } else if (this.ts.isImportDeclaration(node) && node.importClause) {
        const spec = node.moduleSpecifier.text;
        const fromPreprocessor = PREPROCESSOR_MODULE.test(spec);
        const clause = node.importClause;
        if (clause.name) {
          entry.imports.set(clause.name.text, { spec, name: "default" });
        }
        const bindings = clause.namedBindings;
        if (bindings && this.ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            entry.imports.set(el.name.text, { spec, name: imported });
            if (fromPreprocessor && imported === "preprocess") {
              entry.preprocessNames.add(el.name.text);
            }
          }
        } else if (
          bindings &&
          this.ts.isNamespaceImport(bindings) &&
          fromPreprocessor
        ) {
          entry.preprocessNamespaces.add(bindings.name.text);
        }
      }
      this.ts.forEachChild(node, visit);
    };
    visit(sf);
    this.files.set(absPath, entry);
    return entry;
  }

  lineOf(entry, node) {
    return (
      entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1
    );
  }

  where(entry, node) {
    return `${toPosix(path.relative(this.scanRoot, entry.path))}:${this.lineOf(entry, node)}`;
  }

  /** Resolves an import specifier to a file on disk, preferring .ts over a missing .js. */
  resolveImport(entry, spec) {
    if (!spec.startsWith(".")) {
      return null;
    }
    const base = path.resolve(path.dirname(entry.path), spec);
    const candidates = [
      base,
      base.replace(/\.js$/, ".ts"),
      `${base}.ts`,
      `${base}.js`,
    ];
    return (
      candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ??
      null
    );
  }

  /** The single const initializer bound to `name`, in this file or an imported one. */
  binding(entry, name, depth = 0) {
    const local = entry.consts.get(name);
    if (local && local.length === 1 && !entry.lets.has(name)) {
      return { entry, init: local[0] };
    }
    if (local && local.length > 1) {
      return { ambiguous: true };
    }
    const imported = entry.imports.get(name);
    if (imported && imported.name !== "default" && depth < 4) {
      const target = this.resolveImport(entry, imported.spec);
      if (target && /\.(ts|js)$/.test(target)) {
        return this.binding(this.file(target), imported.name, depth + 1);
      }
    }
    return null;
  }

  /**
   * Static value set of a numeric mask expression.
   * @returns {{values:number[], words:Set<string>} | {gap:string}}
   */
  evalMask(entry, node, seen = new Set()) {
    const ts = this.ts;
    const gap = (why) => ({
      gap: `${why}: ${node.getText(entry.sf).replace(/\s+/g, " ").slice(0, 120)}`,
    });
    if (node === undefined) {
      return { values: [0], words: new Set() };
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return this.evalMask(entry, node.expression, seen);
    }
    if (ts.isTypeAssertionExpression?.(node)) {
      return this.evalMask(entry, node.expression, seen);
    }
    if (ts.isNumericLiteral(node)) {
      return { values: [Number(node.text) >>> 0], words: new Set() };
    }
    if (
      node.kind === ts.SyntaxKind.UndefinedKeyword ||
      (ts.isIdentifier(node) && node.text === "undefined")
    ) {
      return { values: [0], words: new Set() };
    }
    if (ts.isConditionalExpression(node)) {
      const a = this.evalMask(entry, node.whenTrue, seen);
      const b = this.evalMask(entry, node.whenFalse, seen);
      if (a.gap) {
        return a;
      }
      if (b.gap) {
        return b;
      }
      const values = [...new Set([...a.values, ...b.values])];
      return values.length > MAX_VALUES
        ? gap("too many values")
        : { values, words: new Set([...a.words, ...b.words]) };
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const fn =
        op === ts.SyntaxKind.BarToken
          ? (x, y) => x | y
          : op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
            ? (x, y) => x >>> y
            : op === ts.SyntaxKind.LessThanLessThanToken
              ? (x, y) => x << y
              : op === ts.SyntaxKind.AmpersandToken
                ? (x, y) => x & y
                : op === ts.SyntaxKind.PlusToken
                  ? (x, y) => x + y
                  : null;
      if (!fn) {
        return gap("operator");
      }
      const a = this.evalMask(entry, node.left, seen);
      if (a.gap) {
        return a;
      }
      const b = this.evalMask(entry, node.right, seen);
      if (b.gap) {
        return b;
      }
      const values = combine(a.values, b.values, fn);
      return values
        ? { values, words: new Set([...a.words, ...b.words]) }
        : gap("too many values");
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression)
    ) {
      const ns = this.namespaceOf(entry, node.expression.text);
      if (ns) {
        const word = WORD_OF_NAMESPACE[ns];
        const value = this.registry[word]?.[node.name.text];
        if (value === undefined) {
          return gap(`unknown ${ns} entry`);
        }
        return { values: [value >>> 0], words: new Set([word]) };
      }
      return gap("member read at runtime");
    }
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text)) {
        return gap("cyclic binding");
      }
      const bound = this.binding(entry, node.text);
      if (!bound || bound.ambiguous) {
        return gap("runtime binding");
      }
      return this.evalMask(
        bound.entry,
        bound.init,
        new Set([...seen, node.text]),
      );
    }
    return gap("not static");
  }

  /** `ShaderDefine`-family namespace an identifier denotes (direct or a const alias). */
  namespaceOf(entry, name) {
    if (
      WORD_OF_NAMESPACE[name] &&
      (entry.imports.has(name) || entry.consts.has(name) === false)
    ) {
      return name;
    }
    const bound = this.binding(entry, name);
    if (
      bound?.init &&
      this.ts.isIdentifier(bound.init) &&
      WORD_OF_NAMESPACE[bound.init.text]
    ) {
      return bound.init.text;
    }
    return null;
  }

  /** Source id named by an expression, or a gap. */
  evalSourceId(entry, node) {
    const ts = this.ts;
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression)
    ) {
      if (node.expression.text === "ShaderSourceId") {
        const id = this.sourceIds[node.name.text];
        return id === undefined
          ? { gap: `unknown ShaderSourceId.${node.name.text}` }
          : { ids: [{ id, name: node.name.text }] };
      }
    }
    if (ts.isIdentifier(node)) {
      const bound = this.binding(entry, node.text);
      if (bound?.init) {
        return this.evalSourceId(bound.entry, bound.init);
      }
    }
    if (ts.isConditionalExpression(node)) {
      const a = this.evalSourceId(entry, node.whenTrue);
      const b = this.evalSourceId(entry, node.whenFalse);
      if (a.gap) {
        return a;
      }
      if (b.gap) {
        return b;
      }
      return { ids: [...a.ids, ...b.ids] };
    }
    return {
      gap: `source id computed at runtime: ${node.getText(entry.sf).slice(0, 80)}`,
    };
  }

  /**
   * WGSL text an expression denotes.
   * @returns {{text:string, origin:string, key:string} | {gap:string}}
   */
  evalSource(entry, node, depth = 0) {
    const ts = this.ts;
    const text = () =>
      node.getText(entry.sf).replace(/\s+/g, " ").slice(0, 100);
    if (depth > 6) {
      return { gap: `source binding too deep: ${text()}` };
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      return this.evalSource(entry, node.expression, depth + 1);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return {
        text: lf(node.text),
        origin: this.where(entry, node),
        key: this.where(entry, node),
      };
    }
    if (ts.isTemplateExpression(node)) {
      const parts = [lf(node.head.text)];
      const keys = [];
      for (const span of node.templateSpans) {
        const inner = this.evalSource(entry, span.expression, depth + 1);
        if (inner.gap) {
          return { gap: `template part not static: ${inner.gap}` };
        }
        parts.push(inner.text, lf(span.literal.text));
        keys.push(inner.key);
      }
      return {
        text: parts.join(""),
        origin: this.where(entry, node),
        key: this.where(entry, node),
      };
    }
    if (ts.isIdentifier(node)) {
      const imported = entry.imports.get(node.text);
      if (
        imported &&
        imported.name === "default" &&
        /\/Shaders\/.+\.js$/.test(imported.spec)
      ) {
        const wgsl = path.resolve(
          path.dirname(entry.path),
          imported.spec.replace(/\.js$/, ".wgsl"),
        );
        if (fs.existsSync(wgsl)) {
          const rel = toPosix(path.relative(this.scanRoot, wgsl));
          return {
            text: lf(fs.readFileSync(wgsl, "utf8")),
            origin: rel,
            key: rel,
            wgslPath: wgsl,
          };
        }
        return {
          gap: `imported shader has no .wgsl beside it: ${imported.spec}`,
        };
      }
      const bound = this.binding(entry, node.text);
      if (bound?.init) {
        return this.evalSource(bound.entry, bound.init, depth + 1);
      }
      return { gap: `source bound at runtime: ${text()}` };
    }
    return { gap: `source composed at runtime: ${text()}` };
  }
}

function ifdefFlags(text) {
  const flags = new Set();
  for (const m of text.matchAll(IFDEF_FLAG)) {
    flags.add(m[1]);
  }
  return flags;
}

function lineOfIndex(text, index) {
  let line = 1;
  for (
    let i = text.indexOf("\n");
    i !== -1 && i < index;
    i = text.indexOf("\n", i + 1)
  ) {
    line++;
  }
  return line;
}

/**
 * Runs the census.
 * @param {{root?:string, scanRoot?:string, ledgerPath?:string}} [options]
 * @returns {Promise<object>} The report; `report.exitCode` follows the charter.
 */
export async function runCensus(options = {}) {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const scanRoot = path.resolve(
    options.scanRoot ?? path.join(root, "packages/engine/Source"),
  );
  const ledgerPath = path.resolve(
    options.ledgerPath ??
      path.join(
        root,
        "Tools/visual-regression/fixtures/shader-registry-layout.json",
      ),
  );
  const ts = loadTypeScript(root);
  const engine = await loadEngine(root);
  const model = new SourceModel(ts, scanRoot, engine.sourceIds);
  model.registry = engine.registry;
  const wordOfFlag = new Map();
  for (const word of WORDS) {
    for (const name of Object.keys(engine.registry[word])) {
      wordOfFlag.set(name, word);
    }
  }

  const report = {
    tool: "variant-census",
    root: toPosix(root),
    scanRoot: toPosix(scanRoot),
    sources: [],
    gaps: [],
    maskOnly: [],
    failures: [],
    derivedFailures: [],
    unscored: [],
    structural: [],
    notes: [],
    registry: { unreadBits: [], ledgerMissing: [], ledgerOnly: [] },
    totals: {},
  };

  // 1. Call sites.
  const codeFiles = walk(scanRoot).filter(
    (f) => /\.(ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts"),
  );
  const groups = new Map();
  const groupFor = (key, sourceId, sourceName, src) => {
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        sourceIds: new Map(),
        origin: src.origin,
        text: src.text,
        wgslPath: src.wgslPath,
        requests: [],
      };
      groups.set(key, g);
    }
    if (sourceId !== null) {
      g.sourceIds.set(sourceId, sourceName);
    }
    return g;
  };
  const evalSlots = (entry, call, slots, site) => {
    const perWord = {};
    for (let w = 0; w < WORDS.length; w++) {
      const arg = call.arguments[slots[w]];
      const r = model.evalMask(entry, arg);
      if (r.gap) {
        return { gap: `${WORDS[w]} mask ${r.gap}` };
      }
      for (const word of r.words) {
        if (word !== WORDS[w]) {
          report.structural.push({
            kind: "word-mismatch",
            where: site,
            detail: `a ${word}-word define is passed in the ${WORDS[w]} argument`,
          });
        }
      }
      perWord[WORDS[w]] = r.values;
    }
    let masks = [zeroMask()];
    for (const word of WORDS) {
      const next = [];
      for (const m of masks) {
        for (const v of perWord[word]) {
          next.push({ ...m, [word]: v });
        }
      }
      masks = next;
      if (masks.length > MAX_VALUES) {
        return { gap: "too many mask combinations" };
      }
    }
    return { masks };
  };
  const evalPrewarmSets = (entry, node, site) => {
    let list = node;
    for (let i = 0; i < 4 && list && ts.isIdentifier(list); i++) {
      const bound = model.binding(entry, list.text);
      if (!bound?.init) {
        return { gap: `prewarm list bound at runtime: ${list.text}` };
      }
      entry = bound.entry;
      list = bound.init;
    }
    while (
      list &&
      (ts.isAsExpression(list) || ts.isParenthesizedExpression(list))
    ) {
      list = list.expression;
    }
    if (!list || !ts.isArrayLiteralExpression(list)) {
      return { gap: "prewarm list not a literal" };
    }
    const masks = [];
    for (const el of list.elements) {
      // `prewarm` reads at most `[lo, hi, ext]`; ext2 is always zero there.
      const parts = ts.isArrayLiteralExpression(el) ? [...el.elements] : [el];
      const fake = {
        arguments: [null, null, parts[0], null, null, parts[1], parts[2]],
      };
      const r = evalSlots(entry, fake, [2, 5, 6, 7], site);
      if (r.gap) {
        return r;
      }
      masks.push(...r.masks);
    }
    return { masks };
  };

  const counts = { callSites: 0 };
  for (const file of codeFiles) {
    // The cache and the preprocessor implement the request API; the calls
    // inside them forward a caller's request and are counted at the caller.
    if (
      /^WebGPUShader(ModuleCache|Preprocessor)\.ts$/.test(path.basename(file))
    ) {
      continue;
    }
    const raw = fs.readFileSync(file, "utf8");
    if (
      !/getOrCreate|prewarm|createPreprocessedModule|getOrPreprocessWgsl|WebGPUShaderPreprocessor|createShaderModule/.test(
        raw,
      )
    ) {
      continue;
    }
    const entry = model.file(file);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isIdentifier(callee)
            ? callee.text
            : null;
        const site = model.where(entry, node);
        const isPreprocessCall =
          (ts.isIdentifier(callee) && entry.preprocessNames.has(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) &&
            callee.name.text === "preprocess" &&
            ts.isIdentifier(callee.expression) &&
            entry.preprocessNamespaces.has(callee.expression.text));
        if (
          name &&
          MODULE_CALLS.has(name) &&
          ts.isPropertyAccessExpression(callee) &&
          node.arguments.length >= 3
        ) {
          const firstText = node.arguments[0].getText(entry.sf);
          const receiverText = callee.expression.getText(entry.sf);
          if (
            /ShaderSourceId|sourceId/i.test(firstText) ||
            MODULE_CACHE_RECEIVER.test(receiverText)
          ) {
            counts.callSites++;
            const ids = model.evalSourceId(entry, node.arguments[0]);
            const src = model.evalSource(entry, node.arguments[1]);
            if (!ids.gap && src.gap && name !== "createPreprocessedModule") {
              // The text is out of reach but the masks may not be: record them
              // per source id so the census still lists what is requested.
              const masks =
                name === "prewarm"
                  ? evalPrewarmSets(entry, node.arguments[2], site)
                  : evalSlots(entry, node, MASK_SLOTS[name], site);
              for (const { name: idName } of ids.ids) {
                report.maskOnly.push({
                  sourceId: idName,
                  where: site,
                  via: name,
                  masks: masks.gap ? null : masks.masks.map(maskKey),
                  maskGap: masks.gap ?? null,
                });
              }
            }
            if (ids.gap || src.gap) {
              report.gaps.push({
                where: site,
                call: name,
                reason: ids.gap ?? src.gap,
              });
            } else if (name === "createPreprocessedModule") {
              report.gaps.push({
                where: site,
                call: name,
                reason:
                  "already-preprocessed code; its source is read at the preprocess call",
              });
            } else {
              const masks =
                name === "prewarm"
                  ? evalPrewarmSets(entry, node.arguments[2], site)
                  : evalSlots(entry, node, MASK_SLOTS[name], site);
              for (const { id, name: idName } of ids.ids) {
                const g = groupFor(src.key, id, idName, src);
                if (masks.gap) {
                  report.gaps.push({
                    where: site,
                    call: name,
                    sourceId: idName,
                    reason: masks.gap,
                  });
                } else {
                  g.requests.push({
                    where: site,
                    via: name,
                    masks: masks.masks,
                  });
                }
              }
            }
          }
        } else if (isPreprocessCall) {
          counts.callSites++;
          const src = model.evalSource(entry, node.arguments[0]);
          let parent = node.parent;
          while (parent && ts.isParenthesizedExpression(parent)) {
            parent = parent.parent;
          }
          const joined =
            (parent &&
              ts.isBinaryExpression(parent) &&
              parent.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
            (parent &&
              (ts.isTemplateSpan(parent) ||
                ts.isArrayLiteralExpression(parent)));
          if (joined) {
            report.gaps.push({
              where: site,
              call: name,
              reason:
                "preprocessed text is joined into a larger module; validated only as part of it",
            });
          } else if (src.gap) {
            report.gaps.push({ where: site, call: name, reason: src.gap });
          } else {
            const masks = evalSlots(entry, node, MASK_SLOTS.preprocess, site);
            const g = groupFor(src.key, null, null, src);
            if (masks.gap) {
              report.gaps.push({ where: site, call: name, reason: masks.gap });
            } else {
              g.requests.push({ where: site, via: name, masks: masks.masks });
            }
          }
        } else if (
          name === "createShaderModule" &&
          node.arguments.length >= 1
        ) {
          const desc = node.arguments[0];
          if (ts.isObjectLiteralExpression(desc)) {
            const code = desc.properties.find(
              (p) =>
                ts.isPropertyAssignment(p) &&
                p.name.getText(entry.sf) === "code",
            );
            if (code) {
              const src = model.evalSource(entry, code.initializer);
              if (
                !src.gap &&
                /^\s*\/\/>>\s*(ifdef|include)\b/m.test(src.text)
              ) {
                report.structural.push({
                  kind: "unpreprocessed-directive-source",
                  where: site,
                  detail: `createShaderModule receives ${src.origin} with its //>> directives unresolved; every branch compiles`,
                });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.sf);
  }

  // 2. Variants: preprocess, check, validate.
  let variantCount = 0;
  let validCount = 0;
  for (const g of groups.values()) {
    const flags = ifdefFlags(g.text);
    const expandedFlags = new Set(flags);
    const reachable = new Map();
    for (const req of g.requests) {
      for (const m of req.masks) {
        const k = maskKey(m);
        if (!reachable.has(k)) {
          reachable.set(k, { mask: m, sites: [] });
        }
        reachable.get(k).sites.push(`${req.where} (${req.via})`);
      }
    }
    const derived = new Map();
    const zero = zeroMask();
    if (!reachable.has(maskKey(zero))) {
      derived.set(maskKey(zero), { mask: zero, sites: ["zero mask"] });
    }
    for (const flag of flags) {
      const word = wordOfFlag.get(flag);
      if (!word) {
        continue;
      }
      const m = { ...zeroMask(), [word]: engine.registry[word][flag] >>> 0 };
      const k = maskKey(m);
      if (!reachable.has(k) && !derived.has(k)) {
        derived.set(k, { mask: m, sites: [`single flag ${flag}`] });
      }
    }
    const sourceIdNames = [...g.sourceIds.entries()].map(
      ([id, n]) => `${n}(${id})`,
    );
    const label = sourceIdNames.length
      ? sourceIdNames.join(",")
      : `preprocess:${g.origin}`;
    const summary = {
      source: g.origin,
      sourceIds: sourceIdNames,
      flags: [...flags].sort(),
      sourceBytes: Buffer.byteLength(g.text),
      requests: g.requests.map((r) => r.where),
      variants: [],
    };
    for (const [tier, map] of [
      ["reachable", reachable],
      ["derived", derived],
    ]) {
      for (const [k, { mask, sites }] of map) {
        variantCount++;
        const v = { tier, mask: k, sites, bytes: null, status: "UNSCORED" };
        let out;
        try {
          out = engine.preprocess(
            g.text,
            mask.lo,
            mask.hi,
            mask.ext,
            mask.ext2,
          );
        } catch (error) {
          v.status = "STRUCTURAL";
          v.error = String(error.message ?? error).slice(0, 300);
          report.structural.push({
            kind: "preprocess-throws",
            where: g.origin,
            mask: k,
            detail: v.error,
          });
          summary.variants.push(v);
          continue;
        }
        v.bytes = Buffer.byteLength(out);
        for (const f of ifdefFlags(out)) {
          expandedFlags.add(f);
        }
        const lines = out.split("\n");
        lines.forEach((line, i) => {
          if (DIRECTIVE_LINE.test(line)) {
            const pragma = BUILD_PRAGMA_LINE.test(line);
            const item = {
              kind: pragma ? "build-pragma-left" : "leftover-directive",
              where: g.origin,
              mask: k,
              detail: `variant line ${i + 1}: ${line.trim().slice(0, 100)}`,
            };
            if (pragma) {
              report.notes.push(item);
            } else {
              report.structural.push(item);
            }
          }
        });
        try {
          engine.naga.validate_wgsl(out);
          v.status = "PASS";
          validCount++;
        } catch (error) {
          v.error = String(error?.message ?? error).slice(0, 400);
          const failure = {
            source: g.origin,
            sourceIds: sourceIdNames,
            mask: k,
            tier,
            sites,
            error: v.error,
          };
          const extension = unscoredExtension(v.error);
          if (extension !== null) {
            v.status = "UNSCORED";
            report.unscored.push({ ...failure, extension });
          } else {
            v.status = "FAIL";
            (tier === "reachable"
              ? report.failures
              : report.derivedFailures
            ).push(failure);
          }
        }
        summary.variants.push(v);
      }
    }
    summary.maxVariantBytes = Math.max(
      0,
      ...summary.variants.map((v) => v.bytes ?? 0),
    );
    summary.label = label;
    report.sources.push(summary);
  }

  // 3. Flags across every WGSL text in the tree (files and inline templates).
  const readers = new Map();
  const noteReader = (flag, where) => {
    if (!readers.has(flag)) {
      readers.set(flag, []);
    }
    readers.get(flag).push(where);
  };
  // A template that spells its directives with newline escapes is read only
  // once evaluated, so the resolved texts count as readers too.
  for (const g of groups.values()) {
    for (const flag of ifdefFlags(g.text)) {
      noteReader(flag, g.origin);
    }
  }
  for (const file of walk(scanRoot)) {
    if (!/\.(wgsl|ts|js)$/.test(file) || file.endsWith(".d.ts")) {
      continue;
    }
    const text = lf(fs.readFileSync(file, "utf8"));
    if (!text.includes("//>>")) {
      continue;
    }
    for (const m of text.matchAll(IFDEF_FLAG)) {
      const where = `${toPosix(path.relative(scanRoot, file))}:${lineOfIndex(text, m.index)}`;
      noteReader(m[1], where);
      if (!wordOfFlag.has(m[1])) {
        report.structural.push({
          kind: "unknown-flag",
          where,
          detail: `//>>ifdef ${m[1]} is in no define word`,
        });
      }
    }
  }
  const ledgerStatus = new Map();
  try {
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    for (const e of ledger.entries ?? []) {
      ledgerStatus.set(`${e.word}:${e.name}`, e.status ?? "unknown");
    }
  } catch (error) {
    report.registry.ledgerError = String(error.message ?? error);
  }
  // A bit without a reader is expected while the ledger reserves it; only a
  // bit the ledger calls consumed, or one it does not list, is called out.
  report.registry.consumedUnread = [];
  for (const word of WORDS) {
    for (const name of Object.keys(engine.registry[word])) {
      if (readers.has(name)) {
        continue;
      }
      const status = ledgerStatus.get(`${word}:${name}`) ?? "not in ledger";
      report.registry.unreadBits.push(`${word}:${name} (${status})`);
      if (status === "consumed") {
        report.registry.consumedUnread.push(`${word}:${name}`);
      }
    }
  }
  if (!report.registry.ledgerError) {
    const inLedger = new Set(ledgerStatus.keys());
    for (const word of WORDS) {
      for (const name of Object.keys(engine.registry[word])) {
        if (!inLedger.has(`${word}:${name}`)) {
          report.registry.ledgerMissing.push(`${word}:${name}`);
        }
      }
    }
    for (const key of inLedger) {
      const [word, name] = key.split(":");
      if (!engine.registry[word] || engine.registry[word][name] === undefined) {
        report.registry.ledgerOnly.push(key);
      }
    }
    report.registry.ledger = toPosix(path.relative(root, ledgerPath));
  }

  report.totals = {
    callSites: counts.callSites,
    sources: report.sources.length,
    sourceIdsSeen: new Set(report.sources.flatMap((s) => s.sourceIds)).size,
    sourceIdsRegistered: Object.keys(engine.sourceIds).length,
    variants: variantCount,
    reachableVariants: report.sources.reduce(
      (n, s) => n + s.variants.filter((v) => v.tier === "reachable").length,
      0,
    ),
    valid: validCount,
    reachableFailures: report.failures.length,
    derivedFailures: report.derivedFailures.length,
    unscored: report.unscored.length,
    reachableUnscored: report.unscored.filter((u) => u.tier === "reachable")
      .length,
    gaps: report.gaps.length,
    maskOnlySites: report.maskOnly.length,
    structural: report.structural.length,
  };
  const registeredNames = new Set(Object.keys(engine.sourceIds));
  const seenNames = new Set(
    report.sources.flatMap((s) =>
      [...s.sourceIds].map((x) => x.replace(/\(\d+\)$/, "")),
    ),
  );
  const maskOnlyNames = new Set(
    report.maskOnly.filter((m) => m.masks).map((m) => m.sourceId),
  );
  report.unseenSourceIds = [...registeredNames].filter(
    (n) => !seenNames.has(n),
  );
  // Per source id: every mask found, with or without its text.
  report.sourceIdMasks = {};
  for (const s of report.sources) {
    for (const label of s.sourceIds) {
      const n = label.replace(/\(\d+\)$/, "");
      const set = (report.sourceIdMasks[n] ??= new Set());
      for (const v of s.variants) {
        if (v.tier === "reachable") {
          set.add(v.mask);
        }
      }
    }
  }
  for (const m of report.maskOnly) {
    if (!m.masks) {
      continue;
    }
    const set = (report.sourceIdMasks[m.sourceId] ??= new Set());
    for (const k of m.masks) {
      set.add(k);
    }
  }
  for (const n of Object.keys(report.sourceIdMasks)) {
    report.sourceIdMasks[n] = [...report.sourceIdMasks[n]].sort();
  }
  report.totals.sourceIdsWithMasksOnly = [...maskOnlyNames].filter(
    (n) => !seenNames.has(n),
  ).length;
  // A reachable UNSCORED variant leaves the measurement incomplete: the
  // charter's PASS and FAIL both need every predicate scored.
  report.verdict =
    report.structural.length > 0 || report.totals.reachableUnscored > 0
      ? "STRUCTURAL"
      : report.failures.length > 0
        ? "FAIL"
        : "PASS";
  report.exitCode = EXIT[report.verdict];
  return report;
}

/** Short text summary of a report. */
export function formatSummary(report) {
  const t = report.totals;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const lines = [
    `variant-census: ${report.verdict} (exit ${report.exitCode}): ${t.reachableVariants} reachable variants, ` +
      `${t.reachableFailures} FAIL, ${plural(t.reachableUnscored, "reachable variant")} UNSCORED, ` +
      `${t.structural} structural; ${t.gaps} request sites are gaps`,
    `call sites ${t.callSites}; sources ${t.sources}; source ids seen ${t.sourceIdsSeen}/${t.sourceIdsRegistered}`,
    `variants ${t.variants} (reachable ${t.reachableVariants}); PASS ${t.valid}; UNSCORED ${t.unscored}`,
    `derived failures ${t.derivedFailures} (lead only); source ids whose masks were found but whose text is composed at runtime ${t.sourceIdsWithMasksOnly}`,
    "",
    "largest sources (max variant bytes):",
  ];
  if (report.registry.ledgerError) {
    lines.splice(4, 0, `ledger unreadable: ${report.registry.ledgerError}`);
  }
  for (const s of [...report.sources]
    .sort((a, b) => b.maxVariantBytes - a.maxVariantBytes)
    .slice(0, 10)) {
    lines.push(
      `  ${s.maxVariantBytes}  ${s.label}  [${s.variants.length} variants, ${s.flags.length} flags]`,
    );
  }
  const list = (title, items, fmt) => {
    if (items.length === 0) {
      return;
    }
    lines.push("", `${title} (${items.length}):`);
    for (const item of items.slice(0, 40)) {
      lines.push(`  ${fmt(item)}`);
    }
    if (items.length > 40) {
      lines.push(`  ... ${items.length - 40} more in the JSON`);
    }
  };
  list(
    "reachable failures",
    report.failures,
    (f) =>
      `${f.sourceIds.join(",") || f.source} mask ${f.mask} at ${f.sites[0]}: ${f.error.split("\n")[0].slice(0, 160)}`,
  );
  list(
    "structural",
    report.structural,
    (s) =>
      `${s.kind} ${s.where}${s.mask ? ` mask ${s.mask}` : ""}: ${s.detail}`,
  );
  list(
    "UNSCORED (naga lacks the extension; never PASS)",
    report.unscored,
    (f) =>
      `${f.tier} ${f.sourceIds.join(",") || f.source} mask ${f.mask} at ${f.sites[0]}: ${f.extension}`,
  );
  list(
    "derived failures (lead only)",
    report.derivedFailures,
    (f) =>
      `${f.sourceIds.join(",") || f.source} mask ${f.mask} (${f.sites[0]}): ${f.error.split("\n")[0].slice(0, 140)}`,
  );
  list(
    "gaps (not proof of absence)",
    report.gaps,
    (g) =>
      `${g.where} ${g.call}${g.sourceId ? ` ${g.sourceId}` : ""}: ${g.reason}`,
  );
  list(
    "registered source ids with no resolved request",
    report.unseenSourceIds,
    (n) => n,
  );
  list(
    "engine bits the ledger calls consumed but no //>>ifdef reads",
    report.registry.consumedUnread,
    (n) => n,
  );
  list(
    "engine bits with no //>>ifdef reader (ledger status)",
    report.registry.unreadBits,
    (n) => n,
  );
  list(
    "engine bits missing from the ledger",
    report.registry.ledgerMissing,
    (n) => n,
  );
  return `${lines.join("\n")}\n`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`variant-census: ${error.message}`);
    return EXIT.ERROR;
  }
  let report;
  try {
    report = await runCensus(options);
  } catch (error) {
    console.error(`variant-census: ERROR ${error?.stack ?? error}`);
    return EXIT.ERROR;
  }
  const summary = formatSummary(report);
  if (options.outDir) {
    fs.mkdirSync(options.outDir, { recursive: true });
    fs.writeFileSync(
      path.join(options.outDir, "variant-census.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(options.outDir, "variant-census.txt"), summary);
  }
  if (!options.quiet) {
    process.stdout.write(summary);
  }
  return report.exitCode;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main();
}
