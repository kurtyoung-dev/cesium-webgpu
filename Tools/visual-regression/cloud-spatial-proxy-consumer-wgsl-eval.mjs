import fs from "node:fs";
const original = fs.readFileSync(
  new URL("./lib/wgsl-mini-eval.mjs", import.meta.url),
  "utf8",
);
let text = original.replace(/\r\n/g, "\n");
function replace(from, to) {
  if (!text.includes(from)) throw Error("mini-eval extension anchor drift");
  text = text.replace(from, to);
}
replace(
  '  "<=",',
  '  ">>",\n  "!=",\n  "!",\n  "%",\n  "&&",\n  "&",\n  "<=",',
);
replace(
  "  function unary() {\n",
  '  function unary() {\n    if (peek()?.text === "!") { pos++; return {type:"not", operand:unary()}; }\n',
);
replace(
  'const mul = () => binary(unary, ["*", "/"]);',
  'const mul = () => binary(unary, ["*", "/", "%"]);',
);
replace(
  "  const cmp = () => binary(add,",
  '  const shift = () => binary(add, [">>"]);\n  const bitand = () => binary(shift, ["&"]);\n  const cmp = () => binary(bitand,',
);
replace(
  "  switch (node.type) {",
  '  switch (node.type) {\n    case "not": return !evaluate(node.operand,env);',
);
replace(
  "      switch (node.op) {",
  '      switch (node.op) {\n        case "%": return evaluate(node.left,env) % evaluate(node.right,env);\n        case "&": return evaluate(node.left,env) & evaluate(node.right,env);\n        case ">>": return evaluate(node.left,env) >> evaluate(node.right,env);',
);
replace(
  "      const at = evaluate(node.subscript, env);",
  '      const at = evaluate(node.subscript, env);\n      if (Array.isArray(obj)) { if (!Number.isInteger(at) || at < 0 || at >= obj.length) throw Error("array subscript out of range"); return obj[at]; }',
);
replace(
  '      if (obj === null || typeof obj !== "object" || !(node.name in obj)) {',
  '      if (isVec(obj) && /^[xyzwrgba]{1,4}$/.test(node.name)) { const names="xyzw", aliases="rgba"; const values=[...node.name].map(c=>obj[names[aliases.includes(c)?aliases.indexOf(c):names.indexOf(c)]]); if(values.length===1)return values[0]; if(values.length===2)return vec2(...values); if(values.length===3)return vec(...values); return vec4(...values); }\n      if (obj === null || typeof obj !== "object" || !(node.name in obj)) {',
);
const mini = await import(
  "data:text/javascript;base64," + Buffer.from(text).toString("base64")
);
export const { vec, vec2, vec4, laneValues, stripComments } = mini;

function normalize(source) {
  return mini
    .stripComments(source)
    .replace(/,\s*\)/g, ")")
    .replace(/\b(\d+)(?:u|i)\b/g, "$1")
    .replace(/array<(?:vec[234]<f32>|f32|i32|u32)\s*,\s*\d+>/g, "array")
    .replace(/vec([234])<i32>/g, "vec$1<f32>");
}
function blockEnd(tokens, open) {
  let depth = 1,
    end = open + 1;
  for (; end < tokens.length && depth; end++) {
    if (tokens[end].text === "{") depth++;
    if (tokens[end].text === "}") depth--;
  }
  if (depth) throw Error("unterminated WGSL block");
  return end;
}
function expression(tokens, env) {
  const parsed = mini.parseExpression(tokens, 0);
  if (parsed.next !== tokens.length)
    throw Error(
      "expression remainder " +
        tokens
          .slice(parsed.next)
          .map((t) => t.text)
          .join(" "),
    );
  return mini.evaluate(parsed.node, env);
}
function binary(a, operator, b) {
  return expression(mini.tokenize("a " + operator + " b"), { a, b });
}
function destination(tokens, env) {
  const node = mini.parseExpression(tokens, 0).node;
  if (node.type === "ref")
    return {
      get: () => env[node.name],
      set: (value) => {
        let owner = env;
        while (
          !Object.hasOwn(owner, node.name) &&
          Object.getPrototypeOf(owner) &&
          Object.getPrototypeOf(owner) !== Object.prototype
        )
          owner = Object.getPrototypeOf(owner);
        owner[node.name] = value;
      },
    };
  if (node.type === "member") {
    const object = mini.evaluate(node.object, env);
    return {
      get: () => object[node.name],
      set: (value) => (object[node.name] = value),
    };
  }
  if (node.type === "index") {
    const object = mini.evaluate(node.object, env),
      index = mini.evaluate(node.subscript, env);
    return {
      get: () => object[index],
      set: (value) => (object[index] = value),
    };
  }
  throw Error("unsupported lvalue " + node.type);
}
function copy(value) {
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === "object") {
    if ("x" in value) {
      const lanes = mini.laneValues(value);
      return lanes.length === 2
        ? mini.vec2(...lanes)
        : lanes.length === 3
          ? mini.vec(...lanes)
          : mini.vec4(...lanes);
    }
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, copy(v)]),
    );
  }
  return value;
}
function statement(tokens, env, globals) {
  if (!tokens.length) return;
  if (tokens[0].text === "let" || tokens[0].text === "var") {
    const name = tokens[1].text,
      equals = tokens.findIndex((t) => t.text === "=");
    const type = tokens[3]?.text;
    env[name] =
      equals < 0
        ? globals.__zero?.(type)
        : copy(expression(tokens.slice(equals + 1), env));
    return;
  }
  const assign = tokens.findIndex((t) => t.text === "=");
  if (assign >= 0) {
    const compound = ["+", "-", "*", "/"].includes(tokens[assign - 1]?.text);
    const target = destination(
      tokens.slice(0, assign - (compound ? 1 : 0)),
      env,
    );
    const value = expression(tokens.slice(assign + 1), env);
    target.set(
      compound ? binary(target.get(), tokens[assign - 1].text, value) : value,
    );
    return;
  }
  if (tokens.at(-1)?.text === "+" && tokens.at(-2)?.text === "+") {
    const target = destination(tokens.slice(0, -2), env);
    target.set(target.get() + 1);
    return;
  }
  if (tokens.at(-1)?.text === "-" && tokens.at(-2)?.text === "-") {
    const target = destination(tokens.slice(0, -2), env);
    target.set(target.get() - 1);
    return;
  }
  expression(tokens, env);
}
function execute(tokens, env, globals) {
  let at = 0;
  while (at < tokens.length) {
    const kind = tokens[at].text;
    if (kind === "if" || kind === "for") {
      if (tokens[at + 1].text !== "(") throw Error("missing condition");
      let depth = 1,
        close = at + 2;
      for (; depth; close++) {
        if (tokens[close].text === "(") depth++;
        if (tokens[close].text === ")") depth--;
      }
      const header = tokens.slice(at + 2, close - 1),
        open = close,
        end = blockEnd(tokens, open);
      const body = tokens.slice(open + 1, end - 1);
      if (kind === "if") {
        if (expression(header, env)) {
          const outcome = execute(body, env, globals);
          if (outcome) return outcome;
        }
      } else {
        const separators = header.flatMap((t, i) =>
          t.text === ";" ? [i] : [],
        );
        const [a, b] = separators;
        statement(header.slice(0, a), env, globals);
        let count = 0;
        while (expression(header.slice(a + 1, b), env)) {
          if (++count > 64) throw Error("bounded WGSL loop exceeded");
          const outcome = execute(body, env, globals);
          if (outcome?.kind === "return") return outcome;
          if (outcome?.kind === "break") break;
          statement(header.slice(b + 1), env, globals);
        }
      }
      at = end;
      continue;
    }
    let end = at;
    while (end < tokens.length && tokens[end].text !== ";") end++;
    const part = tokens.slice(at, end);
    if (kind === "return")
      return {
        kind: "return",
        value: part.length === 1 ? undefined : expression(part.slice(1), env),
      };
    if (kind === "break" || kind === "continue") return { kind };
    statement(part, env, globals);
    at = end + 1;
  }
}
export function compile(source, name, globals) {
  const selected = mini.extractFunction(normalize(source), name);
  const tokens = mini.tokenize(selected.body);
  return (...args) => {
    const env = Object.create(globals);
    selected.params.forEach((p, i) => (env[p] = args[i]));
    const outcome = execute(tokens, env, globals);
    if (outcome?.kind === "return") return outcome.value;
    return undefined;
  };
}
export function runtime(source, globals, names) {
  globals.__functions ??= {};
  globals.__functions.array = (...args) => args;
  globals.__functions.exp = Math.exp;
  globals.__functions.mix = (a, b, t) =>
    binary(a, "+", binary(binary(b, "-", a), "*", t));
  globals.__functions.fract = (value) => {
    if (typeof value === "number") return value - Math.floor(value);
    const lanes = mini.laneValues(value).map((v) => v - Math.floor(v));
    return lanes.length === 2
      ? mini.vec2(...lanes)
      : lanes.length === 3
        ? mini.vec(...lanes)
        : mini.vec4(...lanes);
  };
  for (const name of ["atan2", "asin", "log2"])
    globals.__functions[name] = Math[name];
  globals.__functions.u32 = (v) => v >>> 0;
  globals.__functions.i32 = (v) => Math.trunc(v);
  for (const name of names)
    globals.__functions[name] = compile(source, name, globals);
  return globals.__functions;
}
