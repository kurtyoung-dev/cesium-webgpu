import { Color } from "@cesium/core";
/**
 * Lexical tokenizer, literal formatting, and built-in math function table for
 * {@link TileStyleWGSLCompiler}.
 *
 * Backend-agnostic module (zero imports from `Renderer/WebGPU/`).
 *
 * @private
 * @module TileStyleWGSLTokenizer
 */

export interface Token {
  kind: "num" | "ident" | "prop" | "param" | "str" | "op" | "punc" | "eof";
  value: string;
}

export const UNSUPPORTED_PATTERNS = [
  /\bregExp\s*\(/,
  /\btest\s*\(/,
  /\bexec\s*\(/,
  /\btoString\s*\(/,
  /\bindexOf\s*\(/,
  /\bsubstring\s*\(/,
  /\bsplit\s*\(/,
];

export const BUILTIN_SCALAR_FUNCS: Record<
  string,
  { wgsl: string; arity: number }
> = {
  abs: { wgsl: "abs", arity: 1 },
  sqrt: { wgsl: "sqrt", arity: 1 },
  floor: { wgsl: "floor", arity: 1 },
  ceil: { wgsl: "ceil", arity: 1 },
  round: { wgsl: "round", arity: 1 },
  fract: { wgsl: "fract", arity: 1 },
  sin: { wgsl: "sin", arity: 1 },
  cos: { wgsl: "cos", arity: 1 },
  tan: { wgsl: "tan", arity: 1 },
  exp: { wgsl: "exp", arity: 1 },
  log: { wgsl: "log", arity: 1 },
  sign: { wgsl: "sign", arity: 1 },
  radians: { wgsl: "radians", arity: 1 },
  degrees: { wgsl: "degrees", arity: 1 },
  min: { wgsl: "min", arity: 2 },
  max: { wgsl: "max", arity: 2 },
  pow: { wgsl: "pow", arity: 2 },
  atan2: { wgsl: "atan2", arity: 2 },
  clamp: { wgsl: "clamp", arity: 3 },
  mix: { wgsl: "mix", arity: 3 },
  smoothstep: { wgsl: "smoothstep", arity: 3 },
};

export function formatFloatLiteral(n: number): string {
  if (!Number.isFinite(n)) {
    return "0.0";
  }
  const s = String(n);
  return s.includes(".") || s.includes("e") || s.includes("E") ? s : `${s}.0`;
}

export function parseCssOrNamedColor(raw: string): Color | null {
  const trimmed = raw.trim();
  const fromCss = Color.fromCssColorString(trimmed);
  return fromCss ?? null;
}

export function tokenizeExpression(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const n = expr.length;

  while (i < n) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === "$" && expr[i + 1] === "{") {
      const end = expr.indexOf("}", i + 2);
      if (end < 0) {
        return null;
      }
      let inner = expr.slice(i + 2, end).trim();
      const bracketMatch = /^feature\[['"]([^'"]+)['"]\]$/.exec(inner);
      if (bracketMatch) {
        inner = bracketMatch[1];
      }
      tokens.push({ kind: "prop", value: inner });
      i = end + 1;
      continue;
    }

    if (ch === "$" && /[A-Za-z_]/.test(expr[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(expr[j])) {
        j++;
      }
      tokens.push({ kind: "param", value: expr.slice(i + 1, j) });
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let str = "";
      while (j < n && expr[j] !== quote) {
        if (expr[j] === "\\") {
          j++;
        }
        str += expr[j] ?? "";
        j++;
      }
      if (j >= n) {
        return null;
      }
      tokens.push({ kind: "str", value: str });
      i = j + 1;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(expr[i + 1] ?? ""))) {
      let j = i;
      while (j < n && /[0-9._eE+-]/.test(expr[j])) {
        if (
          (expr[j] === "+" || expr[j] === "-") &&
          expr[j - 1] !== "e" &&
          expr[j - 1] !== "E"
        ) {
          break;
        }
        j++;
      }
      tokens.push({ kind: "num", value: expr.slice(i, j) });
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(expr[j])) {
        j++;
      }
      tokens.push({ kind: "ident", value: expr.slice(i, j) });
      i = j;
      continue;
    }

    const three = expr.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ kind: "op", value: three.slice(0, 2) });
      i += 3;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||"
    ) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }

    if ("+-*/%<>!".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }

    if ("(),?:.".includes(ch)) {
      tokens.push({ kind: "punc", value: ch });
      i++;
      continue;
    }

    return null;
  }

  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

export default {
  tokenizeExpression,
  formatFloatLiteral,
  parseCssOrNamedColor,
};
