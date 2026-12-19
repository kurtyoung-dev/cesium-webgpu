// WebGPUPipelineDepthWriteCensusSpec.mjs
// @purpose Census of every `new WebGPUDrawCommand(` in the engine source: per file, how many commands it builds and how many of them declare `pipelineWritesDepth`, against a table that says, for each command that does not, why the transmissive list may take it to write depth (its pipeline writes depth, it draws outside Pass.OPAQUE, or it only draws in a pick or velocity pass). A command added anywhere, or a flag dropped, turns the census red until the table says why.
// @status ACTIVE
//
// WHAT IT PINS AND WHAT IT DOES NOT
//
// The WebGPU frustum loop draws a Pass.OPAQUE command that writes no depth,
// pushed after a held-out transmissive command, after that glass
// (`WebGPUSceneRendererTransmissivePass.ts` `collectTransmissiveCommands`),
// and reads "writes no depth" from the command's `pipelineWritesDepth`. A
// WebGPU draw command that says nothing is taken to write depth, so a
// producer whose pipeline writes no depth must declare the flag. Most
// producers build their pipelines by hand from literal descriptors; the
// command cannot see its pipeline's descriptor, so the flag is set where the
// command is built.
//
// This census reads source text: it pins how many commands each file builds
// and how many of them declare the flag, not that a flag's value matches its
// pipeline. The value is pinned behaviourally where a harness exists
// (`Tools/visual-regression/polyline-command-bounding-volume.spec.mjs` A7 for
// the polyline renderer), and the loop's handling of each family is pinned by
// `WebGPUSceneRendererTransmissivePassSpec.mjs`.
//
// RUN: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPipelineDepthWriteCensusSpec.mjs

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const engineSource = resolve(here, "../../../Source");

const PICK_ONLY =
  "pick, snap and hover commands draw only in pick passes, which hold nothing back";
const VELOCITY = "velocity commands draw in the velocity pass";

/**
 * Per file: the commands it builds, how many declare `pipelineWritesDepth`,
 * and why each of the others may be taken to write depth.
 */
const CENSUS = {
  "Renderer/WebGPU/WebGPUBillboardRenderer.js": {
    sites: 3,
    flagged: 1,
    why: `the colour command is flagged; ${VELOCITY}; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPULabelRenderer.js": {
    sites: 2,
    flagged: 1,
    why: `the SDF glyph command is flagged; ${VELOCITY}`,
  },
  "Renderer/WebGPU/WebGPUPointPrimitiveRenderer.js": {
    sites: 4,
    flagged: 1,
    why: `the colour command is flagged; split-blend command is Pass.TRANSLUCENT; ${VELOCITY}; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUPolylineRenderer.js": {
    sites: 3,
    flagged: 1,
    why: `the colour command is flagged (no depth write in settled 2D and Columbus view); ${VELOCITY}; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUBufferPointRenderer.ts": {
    sites: 2,
    flagged: 1,
    why: `the colour command is flagged; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUBufferPolygonRenderer.ts": {
    sites: 2,
    flagged: 1,
    why: `the colour command is flagged; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUBufferPolylineRenderer.ts": {
    sites: 2,
    flagged: 1,
    why: `the colour command is flagged; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUPrimitiveCommands.ts": {
    sites: 8,
    flagged: 2,
    why: `both depth-fail twins (the colour and the material appearance, depthCompare greater) are flagged; the main and the material main colour commands draw in Pass.OPAQUE only when opaque, with pipelines that write depth then (depthWriteEnabled: !translucent); the OIT carrier is Pass.TRANSLUCENT; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUPrimitivePolylinePick.ts": {
    sites: 1,
    flagged: 0,
    why: `the polyline Primitive pick command; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUDrawCommand.ts": {
    sites: 1,
    flagged: 1,
    why: "clone() carries the flag",
  },
  "Renderer/WebGPU/WebGPUModelPrimitiveColorAndPick.ts": {
    sites: 13,
    flagged: 0,
    why: `the colour command and its 2D wrap copy write depth unless BLEND (Pass.TRANSLUCENT); classifiers draw in classification passes; the pending pick carrier is pickOnly`,
  },
  "Renderer/WebGPU/WebGPUModelPrimitiveDerivedAndEdges.ts": {
    sites: 7,
    flagged: 0,
    why: `the silhouette colour command writes depth unless Pass.TRANSLUCENT; edge commands draw in 3D Tiles edge passes; ${PICK_ONLY}; ${VELOCITY}`,
  },
  "Renderer/WebGPU/WebGPUEllipsoidPrimitiveRenderer.ts": {
    sites: 2,
    flagged: 0,
    why: `the colour command is Pass.OPAQUE only when opaque, and its pipeline writes depth; ${PICK_ONLY}`,
  },
  "Renderer/WebGPU/WebGPUEnvironmentRenderer.js": {
    sites: 3,
    flagged: 0,
    why: "the sun and far-plane moon commands are Pass.ENVIRONMENT; the physical moon's Pass.OPAQUE command writes depth",
  },
  "Renderer/WebGPU/WebGPUOceanCdlod.ts": {
    sites: 1,
    flagged: 0,
    why: "the CDLOD ocean surface writes depth (depthWriteEnabled: true)",
  },
  "Renderer/WebGPU/WebGPUOceanPipelineSetup.ts": {
    sites: 1,
    flagged: 0,
    why: "the FFT ocean surface writes depth and is held out of the opaque pass as a deferred ocean surface",
  },
  "Renderer/WebGPU/WebGPUOceanSpindriftAndWakes.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUOceanShoreRibbons.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT (the shore ribbon pipeline writes no depth either)",
  },
  "Renderer/WebGPU/WebGPUHtmlBillboardRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUParticleSystemRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUPointCloudRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.OPAQUE only when opaque, with a pipeline that writes depth then",
  },
  "Renderer/WebGPU/WebGPUPointCloudPickAndStyle.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.OPAQUE when opaque, with a pipeline that writes depth (depthWriteEnabled: true)",
  },
  "Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.OPAQUE only when opaque, with a pipeline that writes depth then",
  },
  "Renderer/WebGPU/WebGPUPointCloudLodAndVelocity.ts": {
    sites: 3,
    flagged: 0,
    why: `the LOD command is Pass.OPAQUE only when opaque, with a pipeline that writes depth then; ${VELOCITY}`,
  },
  "Renderer/WebGPU/WebGPUGroundPolylineRenderer.js": {
    sites: 1,
    flagged: 0,
    why: "classification passes, which draw before Pass.OPAQUE",
  },
  "Renderer/WebGPU/WebGPUGroundPrimitiveRenderer.js": {
    sites: 2,
    flagged: 0,
    why: "classification passes, which draw before Pass.OPAQUE",
  },
  "Renderer/WebGPU/WebGPUVector3DTilePrimitiveRenderer.js": {
    sites: 5,
    flagged: 0,
    why: "classification passes, which draw before Pass.OPAQUE",
  },
  "Renderer/WebGPU/WebGPUVector3DTileClampedPolylinesRenderer.js": {
    sites: 4,
    flagged: 0,
    why: "the terrain classification and 3D Tiles passes, which draw before Pass.OPAQUE",
  },
  "Renderer/WebGPU/WebGPUVector3DTilePolylinesRenderer.js": {
    sites: 3,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUCloudRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUCloudResourcesAndVelocity.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUComputeInstanceRenderer.ts": {
    sites: 3,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUContext.ts": {
    sites: 1,
    flagged: 1,
    why: "buildRenderCommand forwards caller pipelineWritesDepth or renderState.depthMask",
  },
  "Renderer/WebGPU/WebGPUFlowFieldRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
  "Renderer/WebGPU/WebGPUGaussianSplatRenderer.ts": {
    sites: 2,
    flagged: 0,
    why: "Pass.GAUSSIAN_SPLATS",
  },
  "Renderer/WebGPU/WebGPUGaussianSplatPipelines.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.GAUSSIAN_SPLATS",
  },
  "Renderer/WebGPU/WebGPUVoxelRenderer.ts": {
    sites: 4,
    flagged: 0,
    why: "Pass.VOXELS",
  },
  "Renderer/WebGPU/WebGPUCubeMapPanoramaRenderer.js": {
    sites: 1,
    flagged: 0,
    why: "Pass.ENVIRONMENT",
  },
  "Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js": {
    sites: 2,
    flagged: 0,
    why: "Pass.ENVIRONMENT",
  },
  "Renderer/WebGPU/WebGPUStarFieldRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.ENVIRONMENT",
  },
  "Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.OPAQUE with a pipeline that writes depth (depthWriteEnabled: true)",
  },
  "Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts": {
    sites: 1,
    flagged: 0,
    why: "Pass.TRANSLUCENT",
  },
};

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(js|ts)$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

/** The text of the call that starts at `start`, through its closing parenthesis. */
function callText(text, start) {
  let depth = 0;
  for (let i = text.indexOf("(", start); i < text.length; i++) {
    if (text[i] === "(") {
      depth += 1;
    } else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return text.slice(start);
}

/** Per file: the `new WebGPUDrawCommand(` calls and how many declare the flag. */
function takeCensus(files) {
  const census = {};
  for (const file of files) {
    const text = readFileSync(file, "utf8").split("\r\n").join("\n");
    const key = relative(engineSource, file).split("\\").join("/");
    let at = text.indexOf("new WebGPUDrawCommand(");
    while (at !== -1) {
      const call = callText(text, at);
      census[key] ??= { sites: 0, flagged: 0 };
      census[key].sites += 1;
      if (/\bpipelineWritesDepth\b/.test(call)) {
        census[key].flagged += 1;
      }
      at = text.indexOf("new WebGPUDrawCommand(", at + 1);
    }
  }
  return census;
}

test("every file that builds a WebGPU draw command is in the census, with as many commands and as many depth-write flags as the table gives", () => {
  const census = takeCensus(sourceFiles(engineSource));
  const files = new Set([...Object.keys(census), ...Object.keys(CENSUS)]);
  for (const file of [...files].sort()) {
    const found = census[file] ?? { sites: 0, flagged: 0 };
    const given = CENSUS[file];
    assert.ok(
      given,
      `${file} builds ${found.sites} WebGPU draw command(s), ${found.flagged} with pipelineWritesDepth: add it to the census, with why each command without the flag may be taken to write depth`,
    );
    assert.equal(
      found.sites,
      given.sites,
      `${file}: ${found.sites} WebGPU draw commands built, the census gives ${given.sites}; classify the new or removed one`,
    );
    assert.equal(
      found.flagged,
      given.flagged,
      `${file}: ${found.flagged} of them declare pipelineWritesDepth, the census gives ${given.flagged} (${given.why})`,
    );
  }
});

test("the census reads the calls it counts: a call's options are read through its closing parenthesis", () => {
  const text = [
    "const a = new WebGPUDrawCommand({ pipeline: p, pass: f(x) });",
    "const b = new WebGPUDrawCommand({",
    "  pipeline: q,",
    "  pipelineWritesDepth: entry.descriptor.depthStencil.depthWriteEnabled,",
    "});",
  ].join("\n");
  const first = callText(text, text.indexOf("new WebGPUDrawCommand("));
  assert.equal(first, "new WebGPUDrawCommand({ pipeline: p, pass: f(x) })");
  const second = callText(
    text,
    text.indexOf("new WebGPUDrawCommand(", first.length),
  );
  assert.match(second, /pipelineWritesDepth/);
  assert.ok(second.endsWith("})"));
});
