/**
 * WGSL JIT compiler for declarative {@link Cesium3DTileStyle} expressions.
 *
 * Compiles numeric/vector/color `show`, `color`, and `pointSize` 3D Tiles
 * styling expressions and `conditions` ladders into WGSL functions operating
 * directly on the generated `Metadata` struct from {@link MetadataWGSLPipelineStage}
 * plus a 16-float (`64`-byte) parameterized `TileStyleUniforms` block (`u_p0`..`u_p15`).
 *
 * Interactive style parameter updates (`$u_heightThreshold`, `$u_opacity`, etc.)
 * update only the 64-byte uniform buffer in O(1) without recompiling the shader
 * or iterating over 100k+ features on the CPU. Expressions using regular
 * expressions, string manipulation, or custom JavaScript callbacks cleanly
 * report `compilable: false` so {@link Cesium3DTileStyleEngine} remains the
 * seamless CPU fallback.
 *
 * Backend-agnostic module (zero imports from `Renderer/WebGPU/`).
 *
 * @private
 * @module TileStyleWGSLCompiler
 */

import {
  BUILTIN_SCALAR_FUNCS,
  formatFloatLiteral,
  parseCssOrNamedColor,
  tokenizeExpression,
  UNSUPPORTED_PATTERNS,
  type Token,
} from "./TileStyleWGSLTokenizer.js";

export interface TileStyleMetadataProperty {
  propertyId: string;
  fieldName: string;
  wgslType:
    "f32" | "i32" | "u32" | "bool" | "vec2<f32>" | "vec3<f32>" | "vec4<f32>";
}

export type TileStyleConditionTuple = readonly [string, string];

export interface TileStyleRuleObject {
  conditions?: ReadonlyArray<TileStyleConditionTuple>;
}

export type TileStyleChannelInput =
  string | number | boolean | TileStyleRuleObject | undefined;

export interface TileStyleCompileInput {
  show?: TileStyleChannelInput;
  color?: TileStyleChannelInput;
  pointSize?: TileStyleChannelInput;
  properties: ReadonlyArray<TileStyleMetadataProperty>;
  uniformValues?: Readonly<Record<string, number>>;
}

export interface CompiledTileStyleWGSL {
  compilable: boolean;
  fallbackReason: string | null;
  wgslCode: string;
  uniformData: Float32Array;
  uniformSlots: ReadonlyMap<string, number>;
  referencedProperties: ReadonlyArray<string>;
}

const MAX_STYLE_UNIFORM_FLOATS = 16;

interface ExprResult {
  code: string;
  type: "f32" | "bool" | "vec2<f32>" | "vec3<f32>" | "vec4<f32>";
}

function isVectorWgslType(t: ExprResult["type"]): boolean {
  return t === "vec2<f32>" || t === "vec3<f32>" || t === "vec4<f32>";
}

class StyleExprParser {
  private _tokens: Token[];
  private _pos = 0;
  private _props: Map<string, TileStyleMetadataProperty>;
  private _uniformSlots: Map<string, number>;
  private _uniformValues: Readonly<Record<string, number>>;
  private _uniformData: Float32Array;
  private _referenced: Set<string>;
  error: string | null = null;

  constructor(
    tokens: Token[],
    props: Map<string, TileStyleMetadataProperty>,
    uniformSlots: Map<string, number>,
    uniformValues: Readonly<Record<string, number>>,
    uniformData: Float32Array,
    referenced: Set<string>,
  ) {
    this._tokens = tokens;
    this._props = props;
    this._uniformSlots = uniformSlots;
    this._uniformValues = uniformValues;
    this._uniformData = uniformData;
    this._referenced = referenced;
  }

  private _peek(): Token {
    return this._tokens[this._pos] ?? { kind: "eof", value: "" };
  }

  private _next(): Token {
    const t = this._peek();
    if (t.kind !== "eof") {
      this._pos++;
    }
    return t;
  }

  parseFull(): ExprResult | null {
    const res = this._parseTernary();
    if (!res || this.error) {
      return null;
    }
    if (this._peek().kind !== "eof") {
      this.error = `Unexpected token "${this._peek().value}"`;
      return null;
    }
    return res;
  }

  private _toF32(e: ExprResult): ExprResult {
    if (e.type === "f32") {
      return e;
    }
    if (e.type === "bool") {
      return { code: `select(0.0, 1.0, ${e.code})`, type: "f32" };
    }
    this.error = `Cannot coerce ${e.type} to f32`;
    return e;
  }

  private _toBool(e: ExprResult): ExprResult {
    if (e.type === "bool") {
      return e;
    }
    if (e.type === "f32") {
      return { code: `(${e.code} != 0.0)`, type: "bool" };
    }
    this.error = `Cannot coerce ${e.type} to bool`;
    return e;
  }

  private _parseTernary(): ExprResult | null {
    const cond = this._parseLogicalOr();
    if (!cond || this.error) {
      return null;
    }
    if (this._peek().kind === "punc" && this._peek().value === "?") {
      this._next();
      const whenTrue = this._parseTernary();
      if (!whenTrue || this.error) {
        return null;
      }
      const colon = this._next();
      if (colon.kind !== "punc" || colon.value !== ":") {
        this.error = "Expected ':' in ternary expression";
        return null;
      }
      const whenFalse = this._parseTernary();
      if (!whenFalse || this.error) {
        return null;
      }
      const cBool = this._toBool(cond);
      if (whenTrue.type !== whenFalse.type) {
        const tF = this._toF32(whenTrue);
        const fF = this._toF32(whenFalse);
        return {
          code: `select(${fF.code}, ${tF.code}, ${cBool.code})`,
          type: "f32",
        };
      }
      // Note WGSL `select(falseValue, trueValue, condition)` argument order!
      return {
        code: `select(${whenFalse.code}, ${whenTrue.code}, ${cBool.code})`,
        type: whenTrue.type,
      };
    }
    return cond;
  }

  private _parseLogicalOr(): ExprResult | null {
    let left = this._parseLogicalAnd();
    if (!left || this.error) {
      return null;
    }
    while (this._peek().kind === "op" && this._peek().value === "||") {
      this._next();
      const right = this._parseLogicalAnd();
      if (!right || this.error) {
        return null;
      }
      left = {
        code: `(${this._toBool(left).code} || ${this._toBool(right).code})`,
        type: "bool",
      };
    }
    return left;
  }

  private _parseLogicalAnd(): ExprResult | null {
    let left = this._parseEquality();
    if (!left || this.error) {
      return null;
    }
    while (this._peek().kind === "op" && this._peek().value === "&&") {
      this._next();
      const right = this._parseEquality();
      if (!right || this.error) {
        return null;
      }
      left = {
        code: `(${this._toBool(left).code} && ${this._toBool(right).code})`,
        type: "bool",
      };
    }
    return left;
  }

  private _parseEquality(): ExprResult | null {
    let left = this._parseRelational();
    if (!left || this.error) {
      return null;
    }
    while (
      this._peek().kind === "op" &&
      (this._peek().value === "==" || this._peek().value === "!=")
    ) {
      const op = this._next().value;
      const right = this._parseRelational();
      if (!right || this.error) {
        return null;
      }
      if (left.type === "bool" && right.type === "bool") {
        left = { code: `(${left.code} ${op} ${right.code})`, type: "bool" };
      } else {
        left = {
          code: `(${this._toF32(left).code} ${op} ${this._toF32(right).code})`,
          type: "bool",
        };
      }
    }
    return left;
  }

  private _parseRelational(): ExprResult | null {
    let left = this._parseAdditive();
    if (!left || this.error) {
      return null;
    }
    while (
      this._peek().kind === "op" &&
      ["<", "<=", ">", ">="].includes(this._peek().value)
    ) {
      const op = this._next().value;
      const right = this._parseAdditive();
      if (!right || this.error) {
        return null;
      }
      left = {
        code: `(${this._toF32(left).code} ${op} ${this._toF32(right).code})`,
        type: "bool",
      };
    }
    return left;
  }

  private _parseAdditive(): ExprResult | null {
    let left = this._parseMultiplicative();
    if (!left || this.error) {
      return null;
    }
    while (
      this._peek().kind === "op" &&
      (this._peek().value === "+" || this._peek().value === "-")
    ) {
      const op = this._next().value;
      const right = this._parseMultiplicative();
      if (!right || this.error) {
        return null;
      }
      if (left.type === right.type && left.type !== "bool") {
        left = { code: `(${left.code} ${op} ${right.code})`, type: left.type };
      } else if (isVectorWgslType(left.type) && right.type === "f32") {
        left = { code: `(${left.code} ${op} ${right.code})`, type: left.type };
      } else if (left.type === "f32" && isVectorWgslType(right.type)) {
        left = {
          code: `(${left.code} ${op} ${right.code})`,
          type: right.type,
        };
      } else {
        left = {
          code: `(${this._toF32(left).code} ${op} ${this._toF32(right).code})`,
          type: "f32",
        };
      }
    }
    return left;
  }

  private _parseMultiplicative(): ExprResult | null {
    let left = this._parseUnary();
    if (!left || this.error) {
      return null;
    }
    while (
      this._peek().kind === "op" &&
      ["*", "/", "%"].includes(this._peek().value)
    ) {
      const op = this._next().value;
      const right = this._parseUnary();
      if (!right || this.error) {
        return null;
      }
      if (left.type === right.type && left.type !== "bool") {
        left = { code: `(${left.code} ${op} ${right.code})`, type: left.type };
      } else if (isVectorWgslType(left.type) && right.type === "f32") {
        left = { code: `(${left.code} ${op} ${right.code})`, type: left.type };
      } else if (left.type === "f32" && isVectorWgslType(right.type)) {
        left = {
          code: `(${left.code} ${op} ${right.code})`,
          type: right.type,
        };
      } else {
        left = {
          code: `(${this._toF32(left).code} ${op} ${this._toF32(right).code})`,
          type: "f32",
        };
      }
    }
    return left;
  }

  private _parseUnary(): ExprResult | null {
    if (this._peek().kind === "op") {
      if (this._peek().value === "-") {
        this._next();
        const sub = this._parseUnary();
        if (!sub) {
          return null;
        }
        if (isVectorWgslType(sub.type) || sub.type === "f32") {
          return { code: `(-${sub.code})`, type: sub.type };
        }
        return { code: `(-${this._toF32(sub).code})`, type: "f32" };
      }
      if (this._peek().value === "+") {
        this._next();
        return this._parseUnary();
      }
      if (this._peek().value === "!") {
        this._next();
        const sub = this._parseUnary();
        if (!sub) {
          return null;
        }
        return { code: `(!${this._toBool(sub).code})`, type: "bool" };
      }
    }
    return this._parsePostfix();
  }

  private _parsePostfix(): ExprResult | null {
    let base = this._parsePrimary();
    if (!base || this.error) {
      return null;
    }
    while (this._peek().kind === "punc" && this._peek().value === ".") {
      this._next();
      const swiz = this._next();
      if (swiz.kind !== "ident" || !/^[xyzwrgba]{1,4}$/.test(swiz.value)) {
        this.error = `Unsupported member access ".${swiz.value}"`;
        return null;
      }
      const len = swiz.value.length;
      const nextType =
        len === 1
          ? "f32"
          : (`vec${len}<f32>` as "vec2<f32>" | "vec3<f32>" | "vec4<f32>");
      base = { code: `${base.code}.${swiz.value}`, type: nextType };
    }
    return base;
  }

  private _parsePrimary(): ExprResult | null {
    const tok = this._peek();
    if (tok.kind === "punc" && tok.value === "(") {
      this._next();
      const inner = this._parseTernary();
      if (!inner) {
        return null;
      }
      const close = this._next();
      if (close.kind !== "punc" || close.value !== ")") {
        this.error = "Expected ')'";
        return null;
      }
      return inner;
    }

    if (tok.kind === "num") {
      this._next();
      const parsed = Number(tok.value);
      if (!Number.isFinite(parsed)) {
        this.error = `Invalid number "${tok.value}"`;
        return null;
      }
      return { code: formatFloatLiteral(parsed), type: "f32" };
    }

    if (tok.kind === "str") {
      this._next();
      const c = parseCssOrNamedColor(tok.value);
      if (c) {
        return {
          code: `vec4<f32>(${formatFloatLiteral(c.red)}, ${formatFloatLiteral(c.green)}, ${formatFloatLiteral(c.blue)}, ${formatFloatLiteral(c.alpha)})`,
          type: "vec4<f32>",
        };
      }
      this.error = `Unsupported string literal "${tok.value}"`;
      return null;
    }

    if (tok.kind === "prop") {
      this._next();
      const meta = this._props.get(tok.value);
      if (!meta) {
        this.error = `Unknown or non-GPU metadata property "${tok.value}"`;
        return null;
      }
      this._referenced.add(meta.propertyId);
      if (meta.wgslType === "i32" || meta.wgslType === "u32") {
        return { code: `f32(metadata.${meta.fieldName})`, type: "f32" };
      }
      return { code: `metadata.${meta.fieldName}`, type: meta.wgslType };
    }

    if (tok.kind === "param") {
      this._next();
      let slot = this._uniformSlots.get(tok.value);
      if (slot === undefined) {
        if (this._uniformSlots.size >= MAX_STYLE_UNIFORM_FLOATS) {
          this.error = `Style uniform parameter limit (${MAX_STYLE_UNIFORM_FLOATS}) exceeded`;
          return null;
        }
        slot = this._uniformSlots.size;
        this._uniformSlots.set(tok.value, slot);
        this._uniformData[slot] = this._uniformValues[tok.value] ?? 0;
      }
      const vecIdx = slot >> 2;
      const comp = "xyzw"[slot & 3];
      return { code: `uStyle.params[${vecIdx}u].${comp}`, type: "f32" };
    }

    if (tok.kind === "ident") {
      this._next();
      if (tok.value === "true" || tok.value === "false") {
        return { code: tok.value, type: "bool" };
      }
      if (tok.value === "PI") {
        return { code: "3.141592653589793", type: "f32" };
      }
      if (tok.value === "E") {
        return { code: "2.718281828459045", type: "f32" };
      }
      // Bare identifier matching a metadata property (3D Tiles style shorthand)
      if (this._peek().value !== "(" && this._props.has(tok.value)) {
        const meta = this._props.get(tok.value)!;
        this._referenced.add(meta.propertyId);
        if (meta.wgslType === "i32" || meta.wgslType === "u32") {
          return { code: `f32(metadata.${meta.fieldName})`, type: "f32" };
        }
        return { code: `metadata.${meta.fieldName}`, type: meta.wgslType };
      }
      if (this._peek().kind === "punc" && this._peek().value === "(") {
        return this._parseCall(tok.value);
      }
      this.error = `Unknown identifier "${tok.value}"`;
      return null;
    }

    this.error = `Unexpected token "${tok.value}"`;
    return null;
  }

  private _parseCall(fnName: string): ExprResult | null {
    this._next(); // consume '('
    const rawArgs: (ExprResult | string)[] = [];
    if (!(this._peek().kind === "punc" && this._peek().value === ")")) {
      while (true) {
        if (fnName === "color" && this._peek().kind === "str") {
          rawArgs.push(this._next().value);
        } else {
          const arg = this._parseTernary();
          if (!arg) {
            return null;
          }
          rawArgs.push(arg);
        }
        if (this._peek().kind === "punc" && this._peek().value === ",") {
          this._next();
          continue;
        }
        break;
      }
    }
    const close = this._next();
    if (close.kind !== "punc" || close.value !== ")") {
      this.error = `Expected ')' after ${fnName}(...)`;
      return null;
    }

    if (fnName === "color") {
      if (rawArgs.length === 0) {
        return { code: "vec4<f32>(1.0, 1.0, 1.0, 1.0)", type: "vec4<f32>" };
      }
      if (typeof rawArgs[0] !== "string") {
        this.error = "color() first argument must be a CSS color literal";
        return null;
      }
      const parsed = parseCssOrNamedColor(rawArgs[0]);
      if (!parsed) {
        this.error = `Unsupported CSS color "${rawArgs[0]}"`;
        return null;
      }
      const alphaCode =
        rawArgs.length >= 2 && typeof rawArgs[1] !== "string"
          ? this._toF32(rawArgs[1]).code
          : formatFloatLiteral(parsed.alpha);
      return {
        code: `vec4<f32>(${formatFloatLiteral(parsed.red)}, ${formatFloatLiteral(parsed.green)}, ${formatFloatLiteral(parsed.blue)}, ${alphaCode})`,
        type: "vec4<f32>",
      };
    }

    const exprArgs = rawArgs as ExprResult[];
    if (fnName === "rgb" && exprArgs.length === 3) {
      const r = this._toF32(exprArgs[0]).code;
      const g = this._toF32(exprArgs[1]).code;
      const b = this._toF32(exprArgs[2]).code;
      return {
        code: `vec4<f32>((${r}) / 255.0, (${g}) / 255.0, (${b}) / 255.0, 1.0)`,
        type: "vec4<f32>",
      };
    }
    if (fnName === "rgba" && exprArgs.length === 4) {
      const r = this._toF32(exprArgs[0]).code;
      const g = this._toF32(exprArgs[1]).code;
      const b = this._toF32(exprArgs[2]).code;
      const a = this._toF32(exprArgs[3]).code;
      return {
        code: `vec4<f32>((${r}) / 255.0, (${g}) / 255.0, (${b}) / 255.0, ${a})`,
        type: "vec4<f32>",
      };
    }
    if (
      (fnName === "vec2" || fnName === "vec3" || fnName === "vec4") &&
      exprArgs.length >= 1
    ) {
      const wgslVec = `${fnName}<f32>` as
        "vec2<f32>" | "vec3<f32>" | "vec4<f32>";
      return {
        code: `${wgslVec}(${exprArgs.map((a) => a.code).join(", ")})`,
        type: wgslVec,
      };
    }

    const builtin = BUILTIN_SCALAR_FUNCS[fnName];
    if (builtin && exprArgs.length === builtin.arity) {
      const outType = exprArgs[0].type === "bool" ? "f32" : exprArgs[0].type;
      return {
        code: `${builtin.wgsl}(${exprArgs.map((a) => (a.type === "bool" ? this._toF32(a).code : a.code)).join(", ")})`,
        type: outType,
      };
    }

    this.error = `Unsupported style function "${fnName}"`;
    return null;
  }
}

function compileChannel(
  channel: TileStyleChannelInput,
  expectedType: "bool" | "f32" | "vec4<f32>",
  defaultWgsl: string,
  props: Map<string, TileStyleMetadataProperty>,
  uniformSlots: Map<string, number>,
  uniformValues: Readonly<Record<string, number>>,
  uniformData: Float32Array,
  referenced: Set<string>,
): { bodyLines: string[]; error: string | null } {
  if (channel === undefined || channel === null) {
    return { bodyLines: [`  return ${defaultWgsl};`], error: null };
  }

  const parseSingle = (
    raw: string,
  ): { code: string | null; err: string | null } => {
    for (const pat of UNSUPPORTED_PATTERNS) {
      if (pat.test(raw)) {
        return {
          code: null,
          err: `Unsupported expression construct in "${raw}"`,
        };
      }
    }
    const tokens = tokenizeExpression(raw);
    if (!tokens) {
      return { code: null, err: `Failed to tokenize "${raw}"` };
    }
    const parser = new StyleExprParser(
      tokens,
      props,
      uniformSlots,
      uniformValues,
      uniformData,
      referenced,
    );
    const parsed = parser.parseFull();
    if (!parsed || parser.error) {
      return { code: null, err: parser.error ?? "Parse error" };
    }
    if (expectedType === "bool") {
      return {
        code: parsed.type === "bool" ? parsed.code : `(${parsed.code} != 0.0)`,
        err: null,
      };
    }
    if (expectedType === "f32") {
      if (parsed.type === "f32") {
        return { code: parsed.code, err: null };
      }
      if (parsed.type === "bool") {
        return { code: `select(0.0, 1.0, ${parsed.code})`, err: null };
      }
      return { code: null, err: `Expected scalar f32, got ${parsed.type}` };
    }
    if (parsed.type === "vec4<f32>") {
      return { code: parsed.code, err: null };
    }
    if (parsed.type === "vec3<f32>") {
      return { code: `vec4<f32>(${parsed.code}, 1.0)`, err: null };
    }
    return { code: null, err: `Expected color vec4<f32>, got ${parsed.type}` };
  };

  if (typeof channel === "boolean" || typeof channel === "number") {
    return compileChannel(
      String(channel),
      expectedType,
      defaultWgsl,
      props,
      uniformSlots,
      uniformValues,
      uniformData,
      referenced,
    );
  }

  if (typeof channel === "string") {
    // Direct CSS color shorthand (e.g. `color: "#ff8800"` without `color(...)`)
    if (expectedType === "vec4<f32>") {
      const directCss = parseCssOrNamedColor(channel);
      if (directCss) {
        return {
          bodyLines: [
            `  return vec4<f32>(${formatFloatLiteral(directCss.red)}, ${formatFloatLiteral(directCss.green)}, ${formatFloatLiteral(directCss.blue)}, ${formatFloatLiteral(directCss.alpha)});`,
          ],
          error: null,
        };
      }
    }
    const single = parseSingle(channel);
    if (single.err || !single.code) {
      return { bodyLines: [], error: single.err };
    }
    return { bodyLines: [`  return ${single.code};`], error: null };
  }

  if (typeof channel === "object" && Array.isArray(channel.conditions)) {
    const lines: string[] = [];
    for (const [condStr, valStr] of channel.conditions) {
      const condParsed = parseSingleForBool(
        condStr,
        props,
        uniformSlots,
        uniformValues,
        uniformData,
        referenced,
      );
      if (condParsed.err || !condParsed.code) {
        return { bodyLines: [], error: condParsed.err };
      }
      const valParsed = parseSingle(valStr);
      if (valParsed.err || !valParsed.code) {
        return { bodyLines: [], error: valParsed.err };
      }
      if (condStr.trim() === "true") {
        lines.push(`  return ${valParsed.code};`);
        return { bodyLines: lines, error: null };
      }
      lines.push(
        `  if (${condParsed.code}) {\n    return ${valParsed.code};\n  }`,
      );
    }
    lines.push(`  return ${defaultWgsl};`);
    return { bodyLines: lines, error: null };
  }

  return { bodyLines: [], error: "Unsupported style channel definition" };
}

function parseSingleForBool(
  raw: string,
  props: Map<string, TileStyleMetadataProperty>,
  uniformSlots: Map<string, number>,
  uniformValues: Readonly<Record<string, number>>,
  uniformData: Float32Array,
  referenced: Set<string>,
): { code: string | null; err: string | null } {
  for (const pat of UNSUPPORTED_PATTERNS) {
    if (pat.test(raw)) {
      return { code: null, err: `Unsupported condition construct in "${raw}"` };
    }
  }
  const tokens = tokenizeExpression(raw);
  if (!tokens) {
    return { code: null, err: `Failed to tokenize condition "${raw}"` };
  }
  const parser = new StyleExprParser(
    tokens,
    props,
    uniformSlots,
    uniformValues,
    uniformData,
    referenced,
  );
  const parsed = parser.parseFull();
  if (!parsed || parser.error) {
    return { code: null, err: parser.error ?? "Condition parse error" };
  }
  return {
    code: parsed.type === "bool" ? parsed.code : `(${parsed.code} != 0.0)`,
    err: null,
  };
}

/**
 * Compile declarative `Cesium3DTileStyle` `show`, `color`, and `pointSize`
 * rules into a WGSL snippet and parameterized 64-byte uniform buffer payload.
 */
export function compileTileStyleToWGSL(
  input: TileStyleCompileInput,
): CompiledTileStyleWGSL {
  const propsMap = new Map<string, TileStyleMetadataProperty>();
  for (const p of input.properties) {
    propsMap.set(p.propertyId, p);
  }
  const uniformSlots = new Map<string, number>();
  const uniformData = new Float32Array(MAX_STYLE_UNIFORM_FLOATS);
  const uniformValues = input.uniformValues ?? {};
  const referenced = new Set<string>();

  const showRes = compileChannel(
    input.show,
    "bool",
    "true",
    propsMap,
    uniformSlots,
    uniformValues,
    uniformData,
    referenced,
  );
  if (showRes.error) {
    return {
      compilable: false,
      fallbackReason: `show: ${showRes.error}`,
      wgslCode: "",
      uniformData,
      uniformSlots,
      referencedProperties: [],
    };
  }

  const colorRes = compileChannel(
    input.color,
    "vec4<f32>",
    "vec4<f32>(1.0, 1.0, 1.0, 1.0)",
    propsMap,
    uniformSlots,
    uniformValues,
    uniformData,
    referenced,
  );
  if (colorRes.error) {
    return {
      compilable: false,
      fallbackReason: `color: ${colorRes.error}`,
      wgslCode: "",
      uniformData,
      uniformSlots,
      referencedProperties: [],
    };
  }

  const sizeRes = compileChannel(
    input.pointSize,
    "f32",
    "1.0",
    propsMap,
    uniformSlots,
    uniformValues,
    uniformData,
    referenced,
  );
  if (sizeRes.error) {
    return {
      compilable: false,
      fallbackReason: `pointSize: ${sizeRes.error}`,
      wgslCode: "",
      uniformData,
      uniformSlots,
      referencedProperties: [],
    };
  }

  const wgslCode = [
    "struct TileStyleUniforms {",
    "  params: array<vec4<f32>, 4>,",
    "};",
    "",
    "fn evaluateTileStyleShow(metadata: Metadata, uStyle: TileStyleUniforms) -> bool {",
    ...showRes.bodyLines,
    "}",
    "",
    "fn evaluateTileStyleColor(metadata: Metadata, uStyle: TileStyleUniforms) -> vec4<f32> {",
    ...colorRes.bodyLines,
    "}",
    "",
    "fn evaluateTileStylePointSize(metadata: Metadata, uStyle: TileStyleUniforms) -> f32 {",
    ...sizeRes.bodyLines,
    "}",
  ].join("\n");

  return {
    compilable: true,
    fallbackReason: null,
    wgslCode,
    uniformData,
    uniformSlots,
    referencedProperties: [...referenced],
  };
}

/**
 * Update parameterized `$param` uniform values in O(1) without recompiling the
 * generated WGSL style snippet.
 */
export function updateTileStyleUniforms(
  compiled: CompiledTileStyleWGSL,
  values: Readonly<Record<string, number>>,
  target?: Float32Array,
): Float32Array {
  const out = target ?? compiled.uniformData;
  for (const [name, slot] of compiled.uniformSlots.entries()) {
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      out[slot] = values[name];
    }
  }
  return out;
}

export default {
  compileTileStyleToWGSL,
  updateTileStyleUniforms,
};
