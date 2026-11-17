// @purpose Extends the existing source-executing WGSL runtime only for the actual formed density-law witness.
// @status ACTIVE
import { read, root } from "./source-support.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
read("Tools/visual-regression/lib/wgsl-mini-eval.mjs");
let source = read(
  "Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs",
);
function change(a, b) {
  if (source.split(a).length !== 2)
    throw Error("runtime extension anchor drift");
  source = source.replace(a, b);
}
change(
  'new URL("./lib/wgsl-mini-eval.mjs", import.meta.url)',
  "new URL(" +
    JSON.stringify(
      pathToFileURL(
        path.join(root, "Tools/visual-regression/lib/wgsl-mini-eval.mjs"),
      ).href,
    ) +
    ")",
);
const extensions = [
  ['  ">>",', '  "<<",\n  "||",\n  "|",\n  ">>",'],
  [
    '  const shift = () => binary(add, [">>"]);',
    '  const shift = () => binary(add, ["<<",">>"]);',
  ],
  [
    "  const cmp = () => binary(bitand,",
    '  const bitor = () => binary(bitand, ["|"]);\n  const cmp = () => binary(bitor,',
  ],
  [
    "  function unary() {\n",
    '  function unary() {\n    if (peek()?.text === "&") {pos++;return {type:"address",operand:unary()};}\n',
  ],
  [
    "  switch (node.type) {",
    '  switch (node.type) {\n    case "address": return evaluate(node.operand,env);',
  ],
  [
    "      switch (node.op) {",
    '      switch (node.op) {\n        case "|": return evaluate(node.left,env) | evaluate(node.right,env);\n        case "<<": return evaluate(node.left,env) << evaluate(node.right,env);',
  ],
  [
    "      const b = evaluate(node.right, env);",
    '      const b = ((node.op === "&&" && !a) || (node.op === "||" && a)) ? undefined : evaluate(node.right, env);',
  ],
  [
    "          return a === b;",
    '          return isVec(a)||isVec(b) ? componentWise("equal",(x,y)=>x===y)(a,b) : a === b;',
  ],
  [
    "          return a !== b;",
    '          return isVec(a)||isVec(b) ? componentWise("unequal",(x,y)=>x!==y)(a,b) : a !== b;',
  ],
  [
    "  if (isMat4(a) || isMat4(b)) {",
    '  if (a && a.__mat3) {if(op!=="*" || !isVec(b) || laneCount(b)!==3)throw Error("only mat3 * vec3 supported");const v=laneValues(b),o=[0,0,0];for(let c=0;c<3;c++)for(let r=0;r<3;r++)o[r]=round(o[r]+round(a.__mat3[c][r]*v[c]));return vec(...o);}\n  if (isMat4(a) || isMat4(b)) {',
  ],
  [
    "function arith(op, a, b) {",
    "function arith(op, a, b, round=(value)=>value) {",
  ],
  [
    "return quantize(arith(node.op, a, b), env);",
    "return quantize(arith(node.op, a, b, env.__round), env);",
  ],
];
change(
  "const mini = await import(",
  extensions
    .map(
      ([a, b]) =>
        "replace(" + JSON.stringify(a) + "," + JSON.stringify(b) + ");",
    )
    .join("\n") + "\nconst mini = await import(",
);
change(
  "export const { vec, vec2, vec4, laneValues, stripComments } = mini;",
  "export const { vec, vec2, vec4, laneValues, stripComments,tokenize,parseExpression,evaluate } = mini;",
);
change(
  '    .replace(/vec([234])<i32>/g, "vec$1<f32>");',
  '    .replace(/vec([234])<(?:i32|u32)>/g, "vec$1<f32>")\n    .replace(/mat3x3<f32>/g,"mat3")\n    .replace(/bitcast<f32>/g,"bitcastF32");',
);
change("globals.__zero?.(type)", "globals.__zero?.(type, name)");
change(
  "        if (expression(header, env)) {\n          const outcome = execute(body, env, globals);\n          if (outcome) return outcome;\n        }",
  '        const matches=expression(header,env);\n        if(matches){const outcome=execute(body,env,globals);if(outcome)return outcome;}\n        if(tokens[end]?.text==="else"){\n          if(tokens[end+1]?.text==="{"){const other=blockEnd(tokens,end+1);if(!matches){const outcome=execute(tokens.slice(end+2,other-1),env,globals);if(outcome)return outcome;}at=other;continue;}\n          if(tokens[end+1]?.text==="if"){const other=conditionalEnd(tokens,end+1);if(!matches){const outcome=execute(tokens.slice(end+1,other),env,globals);if(outcome)return outcome;}at=other;continue;}\n          throw Error("unsupported WGSL else");\n        }',
);
change(
  "function execute(tokens, env, globals) {",
  'function conditionalEnd(tokens,start){if(tokens[start]?.text!=="if"||tokens[start+1]?.text!=="(")throw Error("bad else-if");let p=start+2,d=1;for(;d;p++){if(tokens[p]?.text==="(")d++;if(tokens[p]?.text===")")d--;if(p>=tokens.length)throw Error("unterminated else-if");}if(tokens[p]?.text!=="{")throw Error("unbraced else-if");let end=blockEnd(tokens,p);if(tokens[end]?.text==="else"){if(tokens[end+1]?.text==="{")end=blockEnd(tokens,end+1);else end=conditionalEnd(tokens,end+1);}return end;}\nfunction execute(tokens, env, globals) {',
);
change(
  'function binary(a, operator, b) {\n  return expression(mini.tokenize("a " + operator + " b"), { a, b });\n}',
  'function binary(a, operator, b, round) {\n  return expression(mini.tokenize("a " + operator + " b"), { a, b, __round:round });\n}',
);
change(
  "compound ? binary(target.get(), tokens[assign - 1].text, value) : value,",
  "compound ? binary(target.get(), tokens[assign - 1].text, value, globals.__round) : value,",
);
export const runtimeApi = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
export const {
  runtime,
  vec,
  vec2,
  vec4,
  laneValues,
  stripComments,
  tokenize,
  parseExpression,
  evaluate,
} = runtimeApi;
export function expression(text, globals) {
  const normalized = stripComments(text)
    .replace(/,\s*\)/g, ")")
    .replace(/\b(\d+)(?:u|i)\b/g, "$1")
    .replace(/array<(?:vec[234]<f32>|f32|i32|u32)\s*,\s*\d+>/g, "array")
    .replace(/mat3x3<f32>/g, "mat3");
  const tokens = tokenize(normalized),
    p = parseExpression(tokens, 0);
  if (p.next !== tokens.length)
    throw Error("unsupported global expression " + text);
  return evaluate(p.node, globals);
}
