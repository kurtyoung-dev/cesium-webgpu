// @purpose Adds brace-block statements to the installed actual-law evaluator for selected production shader scopes.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { root } from "./support.mjs";
const installed = path.join(
  root,
  "Tools/visual-regression/cloud-formed-current/law-tests/runtime-support.mjs",
);
let text = fs.readFileSync(installed, "utf8");
const importText = '"./source-support.mjs"';
if (text.split(importText).length !== 2)
  throw Error("one installed runtime source-support import");
text = text.replace(
  importText,
  JSON.stringify(
    pathToFileURL(path.join(path.dirname(installed), "source-support.mjs"))
      .href,
  ),
);
const anchor = "export const runtimeApi = await import(";
if (text.split(anchor).length !== 2)
  throw Error("one installed runtime export anchor");
const from = "    const kind = tokens[at].text;";
const to =
  from +
  '\n    if(kind==="{"){const end=blockEnd(tokens,at);const outcome=execute(tokens.slice(at+1,end-1),env,globals);if(outcome)return outcome;at=end;continue;}';
text = text.replace(
  anchor,
  "change(" + JSON.stringify(from) + "," + JSON.stringify(to) + ");\n" + anchor,
);

const loopFrom = "    const kind = tokens[at].text;";
const loopTo =
  loopFrom +
  '\n    if(kind==="loop"){if(tokens[at+1]?.text!=="{")throw Error("unsupported loop syntax");const end=blockEnd(tokens,at+1),body=tokens.slice(at+2,end-1);let count=0;for(;;){if(++count>4096)throw Error("bounded WGSL loop exceeded4096");const outcome=execute(body,env,globals);if(outcome?.kind==="return")return outcome;if(outcome?.kind==="break")break;}at=end;continue;}';
text = text.replace(
  anchor,
  "change(" +
    JSON.stringify(loopFrom) +
    "," +
    JSON.stringify(loopTo) +
    ");\n" +
    anchor,
);

const loaded = await import(
  "data:text/javascript;base64," + Buffer.from(text).toString("base64")
);
export const {
  runtime,
  expression,
  vec,
  vec2,
  vec4,
  laneValues,
  stripComments,
} = loaded;
