/**
 * @purpose Pins that the WebGPU command executor's RenderCommand unwrap is the identity for every command that is not a RenderCommand: the same object, or the same derived variant, is executed as on the main line, and getNativeCommand is never called.
 * @status ACTIVE
 *
 * `executeBatch` hands each command to `executeWebGPUCommand`, which asks a
 * command flagged `isRenderCommand === true` with a `getNativeCommand`
 * function for its native command before derived-variant selection. Every
 * other command reaches variant selection unchanged. No engine code creates a
 * RenderCommand, so the unwrap is reached only from application code.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installWebGPUModuleHooks } from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const { executeBatch } = await import(
  pathToFileURL(
    resolve(
      repoRoot,
      "packages/engine/Source/Renderer/WebGPU/WebGPUSceneRendererCommandBatch.ts",
    ),
  ).href
);

function harness({ useLogDepth = false } = {}) {
  const executed = [];
  const nativeCalls = [];
  const renderPass = { label: "scene pass" };
  const context = { currentRenderPassEncoder: renderPass };
  const scene = {
    frameState: {
      useLogDepth,
      passes: { render: true, pick: false, pickVoxel: false, depth: false },
    },
  };
  const gpuCommand = (label, extra = {}) => ({
    label,
    pipeline: {},
    execute(pass, ctx) {
      executed.push({ command: this, pass, ctx });
    },
    getNativeCommand(ctx) {
      nativeCalls.push({ label, ctx });
      return gpuCommand(`${label} native`);
    },
    ...extra,
  });
  const glCommand = (label, extra = {}) => ({
    label,
    shaderProgram: {},
    execute(ctx, passState) {
      executed.push({ command: this, ctx, passState });
    },
    getNativeCommand(ctx) {
      nativeCalls.push({ label, ctx });
      return gpuCommand(`${label} native`);
    },
    ...extra,
  });
  return {
    executed,
    nativeCalls,
    renderPass,
    context,
    scene,
    gpuCommand,
    glCommand,
  };
}

// Every shape of command that is not a RenderCommand.
const NOT_WRAPPED = Object.freeze([
  { label: "no flag", extra: {} },
  { label: "flag false", extra: { isRenderCommand: false } },
  { label: "flag a string", extra: { isRenderCommand: "true" } },
  { label: "flag 1", extra: { isRenderCommand: 1 } },
]);

test("a command that is not a RenderCommand is executed as itself", () => {
  for (const shape of NOT_WRAPPED) {
    for (const kind of ["gpuCommand", "glCommand"]) {
      const h = harness();
      const command = h[kind](`${kind} ${shape.label}`, shape.extra);
      const passState = { label: "passState" };
      executeBatch([command], 1, h.scene, h.context, passState);
      assert.equal(h.nativeCalls.length, 0, `${command.label}: not unwrapped`);
      assert.equal(h.executed.length, 1, command.label);
      assert.equal(h.executed[0].command, command, command.label);
      if (kind === "gpuCommand") {
        assert.equal(h.executed[0].pass, h.renderPass);
      } else {
        assert.equal(h.executed[0].passState, passState);
      }
    }
  }
});

test("a command that is not a RenderCommand selects the main line's derived variant", () => {
  const h = harness({ useLogDepth: true });
  const logDepth = h.gpuCommand("log-depth variant");
  const command = h.gpuCommand("base", {
    isRenderCommand: false,
    derivedCommands: { logDepth: { command: logDepth } },
  });
  executeBatch([command], 1, h.scene, h.context, {});
  assert.equal(h.nativeCalls.length, 0);
  assert.equal(h.executed.length, 1);
  assert.equal(h.executed[0].command, logDepth);
});

test("a RenderCommand is unwrapped through the context once", () => {
  const h = harness();
  const command = h.gpuCommand("render command", { isRenderCommand: true });
  executeBatch([command], 1, h.scene, h.context, {});
  assert.equal(h.nativeCalls.length, 1);
  assert.equal(h.nativeCalls[0].ctx, h.context);
  assert.equal(h.executed[0].command.label, "render command native");
});
