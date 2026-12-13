/// <reference types="@webgpu/types" />
/**
 * Implements the multiple-render-target weighted blended
 * order-independent-transparency approximation. Translucent fragments
 * accumulate weighted premultiplied color in `rgba16float` and revealage in
 * `r8unorm`; a fullscreen pass composites those textures over opaque scene
 * color.
 *
 * Allocation and execution require the scene's OIT request and the default-off
 * `CesiumDebug.webgpuOIT` containment control. Otherwise translucent commands
 * use sorted alpha blending. This module does not implement the
 * dual-source-blending variant.
 *
 * References:
 *   - Morgan McGuire and Louis Bavoil, "Weighted Blended Order-Independent
 *     Transparency" (JCGT 2013) — the accumulation and revealage equations,
 *     reimplemented here.
 *
 * @private
 */

import { WebGPURenderTarget } from "./WebGPURenderTarget.js";
import {
  getSceneNearDepth,
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import {
  makeBindGroupLayout,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import {
  buildDualSourceColorTargetState,
  buildDualSourceOITHeader,
  supportsDualSourceBlending,
  supportsImmediatePushConstants,
} from "./WebGPUDualSourceOIT.js";

// OIT composite shader: combines accumulation + revealage textures with opaque scene
const OIT_COMPOSITE_WGSL = /* wgsl */ `
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@group(0) @binding(0) var accumulationTex: texture_2d<f32>;
@group(0) @binding(1) var revealageTex: texture_2d<f32>;
@group(0) @binding(2) var oitSampler: sampler;

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  // Fullscreen triangle
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0)
  );
  var uvs = array<vec2<f32>, 3>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(2.0, 1.0),
    vec2<f32>(0.0, -1.0)
  );
  var out: VertexOutput;
  out.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  out.uv = uvs[vertexIndex];
  return out;
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let accum = textureSample(accumulationTex, oitSampler, in.uv);
  let reveal = textureSample(revealageTex, oitSampler, in.uv).r;

  // Avoid division by zero
  let eps = 0.00001;

  // Weighted blended OIT composite
  let averageColor = accum.rgb / max(accum.a, eps);

  // revealage is the product of (1-alpha) for all fragments
  // So alpha = 1 - revealage
  let alpha = 1.0 - reveal;

  return vec4<f32>(averageColor * alpha, alpha);
}
`;

export class WebGPUOIT {
  private readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  private _device: GPUDevice | null = null;
  private _width: number = 0;
  private _height: number = 0;

  // MRT render targets for OIT accumulation pass (1x resolved + optional MSAA)
  private _accumulationTexture: GPUTexture | null = null;
  private _revealageTexture: GPUTexture | null = null;
  private _accumulationView: GPUTextureView | null = null;
  private _revealageView: GPUTextureView | null = null;
  private _accumulationMsaaTexture: GPUTexture | null = null;
  private _revealageMsaaTexture: GPUTexture | null = null;
  private _accumulationMsaaView: GPUTextureView | null = null;
  private _revealageMsaaView: GPUTextureView | null = null;

  // Shared depth-stencil (borrowed from opaque pass)
  private _depthStencilView: GPUTextureView | null = null;

  // Composite pipeline resources
  private _compositePipeline: GPURenderPipeline | null = null;
  // The composite pipeline writes into scene color, whose format is
  // `bgra8unorm` by default and `rgba16float` in HDR. Its target format must
  // match the attachment exactly.
  private _compositeFormat: GPUTextureFormat = "rgba8unorm";
  private _compositeBindGroupLayout: GPUBindGroupLayout | null = null;
  private _compositeBindGroup: GPUBindGroup | null = null;
  private _compositeSampler: GPUSampler | null = null;

  // Scene color format for format-compatible single-target mode
  private _sceneColorFormat: GPUTextureFormat = "bgra8unorm";

  // Whether OIT is supported and enabled
  private _supported: boolean = false;
  private _isDestroyed: boolean = false;

  constructor(timestampProvider?: WebGPUPassTimestampProvider) {
    this._timestampProvider = timestampProvider ?? null;
  }

  /**
   * Whether OIT is supported on this device.
   */
  get isSupported(): boolean {
    return this._supported;
  }

  /** Active scene-framebuffer sample count matched by OIT attachments. */
  get sampleCount(): number {
    return this._sampleCount;
  }

  /**
   * The MRT render pass descriptor for the OIT accumulation pass.
   * Translucent geometry is rendered using this pass.
   */
  getAccumulationPassDescriptor(
    depthStencilView: GPUTextureView,
  ): GPURenderPassDescriptor | null {
    if (!this._accumulationView || !this._revealageView) {
      return null;
    }

    const useMsaa =
      this._sampleCount > 1 &&
      this._accumulationMsaaView !== null &&
      this._revealageMsaaView !== null;

    return {
      label: "OIT-Accumulation-Pass",
      colorAttachments: [
        useMsaa
          ? {
              view: this._accumulationMsaaView!,
              resolveTarget: this._accumulationView,
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              loadOp: "clear" as GPULoadOp,
              storeOp: "discard" as GPUStoreOp,
            }
          : {
              view: this._accumulationView,
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              loadOp: "clear" as GPULoadOp,
              storeOp: "store" as GPUStoreOp,
            },
        useMsaa
          ? {
              view: this._revealageMsaaView!,
              resolveTarget: this._revealageView,
              clearValue: { r: 1, g: 1, b: 1, a: 1 },
              loadOp: "clear" as GPULoadOp,
              storeOp: "discard" as GPUStoreOp,
            }
          : {
              view: this._revealageView,
              clearValue: { r: 1, g: 1, b: 1, a: 1 },
              loadOp: "clear" as GPULoadOp,
              storeOp: "store" as GPUStoreOp,
            },
      ],
      // The accumulation pass tests translucent fragments against opaque depth
      // without modifying depth or stencil. A combined
      // `depth24plus-stencil8` attachment therefore declares both aspects
      // read-only and omits their load/store operations, as required by WebGPU.
      // `depthStencilView` must encompass all attachment aspects rather than be
      // the depth-only sampling view.
      depthStencilAttachment: {
        view: depthStencilView,
        depthReadOnly: true,
        stencilReadOnly: true,
      },
    };
  }

  // Scene-framebuffer sample count matched by accumulation/revealage/composite MSAA targets.
  private _sampleCount: number = 1;

  /**
   * Update OIT render targets to match viewport size.
   *
   * @param device GPU device
   * @param width  Viewport width in pixels
   * @param height Viewport height in pixels
   * @param sampleCount Scene FB MSAA sample count (defaults to 1).
   *   The composite pipeline writes into `_sceneColorView` which is
   *   the MSAA target when the scene FB is MSAA; the pipeline must
   *   match that sample count or attachment validation fails.
   */
  update(
    device: GPUDevice,
    width: number,
    height: number,
    sampleCount: number = 1,
  ): void {
    if (width <= 0 || height <= 0) return;

    const needsRecreate =
      this._device !== device ||
      this._width !== width ||
      this._height !== height ||
      this._sampleCount !== sampleCount;

    if (!needsRecreate) return;

    const sampleCountChanged =
      this._sampleCount !== sampleCount || this._device !== device;
    if (sampleCountChanged) {
      this._oitPipelineCache.clear();
    }

    this._device = device;
    this._width = width;
    this._height = height;
    this._sampleCount = sampleCount;
    this._supported = true;

    this._destroyTargets();

    // Accumulation texture: rgba16float for high precision
    this._accumulationTexture = device.createTexture({
      label: "OIT-Accumulation",
      size: { width, height },
      format: "rgba16float",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._accumulationView = this._accumulationTexture.createView();

    // Revealage texture: r8unorm is sufficient (single channel)
    this._revealageTexture = device.createTexture({
      label: "OIT-Revealage",
      size: { width, height },
      format: "r8unorm",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._revealageView = this._revealageTexture.createView();

    if (sampleCount > 1) {
      this._accumulationMsaaTexture = device.createTexture({
        label: "OIT-Accumulation-MSAA",
        size: { width, height },
        sampleCount,
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this._accumulationMsaaView = this._accumulationMsaaTexture.createView();

      this._revealageMsaaTexture = device.createTexture({
        label: "OIT-Revealage-MSAA",
        size: { width, height },
        sampleCount,
        format: "r8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this._revealageMsaaView = this._revealageMsaaTexture.createView();
    }

    // Create composite pipeline for the current scene-color format. The actual
    // target format is authoritative at draw time (`executeComposite` rebuilds
    // on mismatch — e.g. HDR toggle), but seed it from the known scene color.
    this._createCompositePipeline(device, this._sceneColorFormat);
  }

  /**
   * Execute the OIT composite pass: blend accumulated transparency over the opaque scene.
   * @param encoder Command encoder
   * @param targetView The opaque scene color texture view to composite onto
   * @param targetFormat The format of the target texture
   */
  executeComposite(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    targetFormat: GPUTextureFormat,
    viewport?: { x: number; y: number; width: number; height: number },
    scissorRect?: { x: number; y: number; width: number; height: number },
  ): void {
    if (!this._accumulationView || !this._revealageView) {
      return;
    }

    // Rebuild when the pipeline's color-target format differs from the current
    // scene-color attachment. The attachment is `bgra8unorm` by default and
    // `rgba16float` in HDR; WebGPU rejects any other pipeline target format.
    if (
      this._device &&
      (!this._compositePipeline || this._compositeFormat !== targetFormat)
    ) {
      this._createCompositePipeline(this._device, targetFormat);
    }
    if (!this._compositePipeline) {
      return;
    }

    this._updateCompositeBindGroup();
    if (!this._compositeBindGroup) return;

    const passDesc: GPURenderPassDescriptor = {
      label: "OIT-Composite-Pass",
      colorAttachments: [
        {
          view: targetView,
          loadOp: "load" as GPULoadOp, // Preserve opaque content
          storeOp: "store" as GPUStoreOp,
        },
      ],
    };

    const pass = encoder.beginRenderPass(
      this._timestampProvider?.withRenderPassTimestamps(passDesc) ?? passDesc,
    );
    if (viewport && this._width > 0 && this._height > 0) {
      const vx = Math.max(0, Math.min(this._width, viewport.x));
      const vy = Math.max(0, Math.min(this._height, viewport.y));
      const vw = Math.max(0, Math.min(this._width - vx, viewport.width));
      const vh = Math.max(0, Math.min(this._height - vy, viewport.height));
      pass.setViewport(vx, vy, vw, vh, 0, 1);
    }
    if (scissorRect && this._width > 0 && this._height > 0) {
      const sx = Math.max(0, Math.min(this._width, scissorRect.x | 0));
      const sy = Math.max(0, Math.min(this._height, scissorRect.y | 0));
      const sw = Math.max(0, Math.min(this._width - sx, scissorRect.width | 0));
      const sh = Math.max(
        0,
        Math.min(this._height - sy, scissorRect.height | 0),
      );
      pass.setScissorRect(sx, sy, sw, sh);
    }
    pass.setPipeline(this._compositePipeline);
    pass.setBindGroup(0, this._compositeBindGroup);
    pass.draw(3); // Fullscreen triangle
    pass.end();
  }

  private _createCompositePipeline(
    device: GPUDevice,
    targetFormat: GPUTextureFormat,
  ): void {
    this._compositeFormat = targetFormat;
    const shaderModule = device.createShaderModule({
      label: "OIT-Composite-Shader",
      code: OIT_COMPOSITE_WGSL,
    });

    this._compositeBindGroupLayout = makeBindGroupLayout(
      device,
      "OIT-Composite-BindGroupLayout",
      [
        texture(0, Stage.FRAGMENT),
        texture(1, Stage.FRAGMENT),
        sampler(2, Stage.FRAGMENT),
      ],
    );

    this._compositeSampler = device.createSampler({
      label: "OIT-Composite-Sampler",
      magFilter: "nearest",
      minFilter: "nearest",
    });

    const pipelineLayout = device.createPipelineLayout({
      label: "OIT-Composite-PipelineLayout",
      bindGroupLayouts: [this._compositeBindGroupLayout],
    });

    this._compositePipeline = device.createRenderPipeline({
      label: "OIT-Composite-Pipeline",
      layout: pipelineLayout,
      vertex: {
        module: shaderModule,
        entryPoint: "vertexMain",
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format: targetFormat, // matches the scene-color attachment
            blend: {
              color: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
      // Match the scene framebuffer's sample count for render-target
      // compatibility; the sampled accumulation and revealage inputs remain
      // single-sampled.
      multisample:
        this._sampleCount > 1 ? { count: this._sampleCount } : undefined,
    });
  }

  private _compositeBindGroupAccumView: GPUTextureView | null = null;
  private _compositeBindGroupRevealView: GPUTextureView | null = null;
  private _compositeBindGroupSampler: GPUSampler | null = null;

  private _updateCompositeBindGroup(): void {
    if (
      !this._device ||
      !this._compositeBindGroupLayout ||
      !this._compositeSampler ||
      !this._accumulationView ||
      !this._revealageView
    ) {
      return;
    }

    if (
      this._compositeBindGroup &&
      this._compositeBindGroupAccumView === this._accumulationView &&
      this._compositeBindGroupRevealView === this._revealageView &&
      this._compositeBindGroupSampler === this._compositeSampler
    ) {
      return;
    }

    this._compositeBindGroup = this._device.createBindGroup({
      label: "OIT-Composite-BindGroup",
      layout: this._compositeBindGroupLayout,
      entries: [
        { binding: 0, resource: this._accumulationView },
        { binding: 1, resource: this._revealageView },
        { binding: 2, resource: this._compositeSampler },
      ],
    });
    this._compositeBindGroupAccumView = this._accumulationView;
    this._compositeBindGroupRevealView = this._revealageView;
    this._compositeBindGroupSampler = this._compositeSampler;
  }

  private _destroyTargets(): void {
    this._accumulationMsaaTexture?.destroy();
    this._revealageMsaaTexture?.destroy();
    this._accumulationMsaaTexture = null;
    this._revealageMsaaTexture = null;
    this._accumulationMsaaView = null;
    this._revealageMsaaView = null;
    this._accumulationTexture?.destroy();
    this._revealageTexture?.destroy();
    this._accumulationTexture = null;
    this._revealageTexture = null;
    this._accumulationView = null;
    this._revealageView = null;
    this._compositeBindGroup = null;
    this._compositeBindGroupAccumView = null;
    this._compositeBindGroupRevealView = null;
    this._compositeBindGroupSampler = null;
  }

  // Shader modules and pipelines are keyed by shader-code length, fragment
  // entry point, and pipeline label in `createOITPipeline`.
  private _oitShaderCache = new Map<string, GPUShaderModule>();
  private _oitPipelineCache = new Map<string, GPURenderPipeline>();

  /**
   * The MRT blend states for OIT accumulation targets.
   * Target 0 (accumulation rgba16float): additive blend
   * Target 1 (revealage r8unorm): zero-src multiplicative
   */
  static readonly OIT_TARGETS: GPUColorTargetState[] = [
    {
      format: "rgba16float" as GPUTextureFormat,
      blend: {
        color: { srcFactor: "one", dstFactor: "one", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
      },
    },
    {
      format: "r8unorm" as GPUTextureFormat,
      blend: {
        color: {
          srcFactor: "zero",
          dstFactor: "one-minus-src" as GPUBlendFactor,
          operation: "add",
        },
        alpha: {
          srcFactor: "zero",
          dstFactor: "one-minus-src" as GPUBlendFactor,
          operation: "add",
        },
      },
    },
  ];

  /**
   * Inject OIT output into a WGSL fragment shader.
   * Transforms single-target fragment output into dual MRT output
   * with weighted blended OIT accumulation.
   *
   * The injection:
   * 1. Adds OITFragOutput struct with @location(0) and @location(1)
   * 2. Adds csm_alphaWeight function
   * 3. Replaces the fragment return type and wraps the output
   *
   * @param baseWGSL The original WGSL shader code
   * @param fragmentEntryPoint The fragment entry point name (default: "fragmentMain")
   * @returns Modified WGSL with OIT output
   */
  static injectOITOutput(
    baseWGSL: string,
    fragmentEntryPoint: string = "fragmentMain",
  ): string {
    const structInfo = WebGPUOIT._analyzeStructFragmentReturn(
      baseWGSL,
      fragmentEntryPoint,
    );
    const hasFragDepth = Boolean(structInfo?.depthField);
    const oitHelpers = `
// ─── OIT Weighted Blended Output ───
override OVR_OIT_REVERSE_Z: bool = false;

struct OITFragOutput {
  @location(0) accumulation: vec4<f32>,
  @location(1) revealage: vec4<f32>,${hasFragDepth ? "\n  @builtin(frag_depth) depth: f32," : ""}
}

fn csm_oitWeight(a: f32, z: f32) -> f32 {
  return clamp(a * max(1e-2, min(3e3, 0.03 / (1e-5 + pow(clamp(z, 0.0, 1.0), 4.0)))), 1e-2, 3e3);
}

fn csm_oitOutput(color: vec4<f32>, clipZ: f32) -> OITFragOutput {
  let alpha = color.a;
  let depthZ = select(clipZ, 1.0 - clipZ, OVR_OIT_REVERSE_Z);
  let weight = csm_oitWeight(alpha, depthZ);
  var out: OITFragOutput;
  out.accumulation = vec4<f32>(color.rgb * alpha * weight, alpha * weight);
  out.revealage = vec4<f32>(alpha, 0.0, 0.0, 0.0);${hasFragDepth ? "\n  out.depth = clipZ;" : ""}
  return out;
}
`;

    if (structInfo) {
      return WebGPUOIT._injectOITStructReturn(
        baseWGSL,
        fragmentEntryPoint,
        structInfo,
        oitHelpers,
      );
    }

    // Strategy: rename the original fragment entry point, then create a wrapper
    // that calls it and transforms the output.
    const entryRegex = new RegExp(
      `(@fragment\\s*\\n\\s*fn\\s+)(${fragmentEntryPoint})(\\s*\\()`,
    );

    if (!entryRegex.test(baseWGSL)) {
      // Try a more lenient match
      const lenientRegex = new RegExp(
        `(@fragment[\\s\\S]*?fn\\s+)(${fragmentEntryPoint})(\\s*\\()`,
      );
      if (!lenientRegex.test(baseWGSL)) {
        //>>includeStart('debug', pragmas.debug);
        console.warn(
          `[OIT] Could not find fragment entry '${fragmentEntryPoint}' for OIT injection`,
        );
        //>>includeEnd('debug');
        return baseWGSL;
      }
    }

    // Rename original entry point and change return type annotation
    let modified = baseWGSL.replace(
      new RegExp(`@fragment([\\s\\S]*?)fn\\s+${fragmentEntryPoint}`),
      `fn _oit_base_${fragmentEntryPoint}`,
    );

    // Remove @location(0) from the renamed function's return type
    modified = modified.replace(
      /fn _oit_base_\w+\([^)]*\)\s*->\s*@location\(0\)\s*/,
      (match) => match.replace(/@location\(0\)\s*/, ""),
    );

    // Find the input parameter type from the original function signature
    const paramMatch = modified.match(
      new RegExp(`fn _oit_base_${fragmentEntryPoint}\\(([^)]+)\\)`),
    );
    const paramDecl = paramMatch ? paramMatch[1].trim() : "input: VertexOutput";
    const paramName = paramDecl.split(":")[0].trim();
    const paramType = paramDecl.split(":").slice(1).join(":").trim();

    // Create OIT wrapper function
    const oitWrapper = `
@fragment
fn ${fragmentEntryPoint}(${paramName}: ${paramType}) -> OITFragOutput {
  let _oitBaseColor = _oit_base_${fragmentEntryPoint}(${paramName});
  return csm_oitOutput(_oitBaseColor, ${paramName}.position.z);
}
`;

    return oitHelpers + modified + oitWrapper;
  }

  /**
   * Analyzes a fragment entry point that returns a named structure such as the
   * lit or multiple-render-target `FragOutput` shape. Returns `null` for a
   * direct `@location(0)` return or when the shader cannot be parsed. On
   * success, returns the structure name, location-zero color member, fragment
   * input parameter name and type, and its builtin-position member name.
   * @private
   */
  private static _analyzeStructFragmentReturn(
    baseWGSL: string,
    fragmentEntryPoint: string,
  ): {
    structName: string;
    colorField: string;
    depthField: string | null;
    paramName: string;
    paramType: string;
    posField: string;
  } | null {
    // Entry signature: `@fragment fn <entry>(<params>) -> <ret> {`.
    const sigRe = new RegExp(
      `@fragment\\s+fn\\s+${fragmentEntryPoint}\\s*\\(([^)]*)\\)\\s*->\\s*([A-Za-z_]\\w*|@[\\s\\S]*?)\\s*\\{`,
    );
    const sig = baseWGSL.match(sigRe);
    if (!sig) {
      return null;
    }
    const paramDecl = sig[1].trim();
    const returnType = sig[2].trim();
    // An attribute-prefixed return is the direct single-target form, not a
    // structure, and is handled by the single-location branch.
    if (returnType.startsWith("@") || !/^[A-Za-z_]\w*$/.test(returnType)) {
      return null;
    }
    const structName = returnType;
    const structBody = WebGPUOIT._extractStructBody(baseWGSL, structName);
    if (!structBody) {
      return null;
    }
    const colorMatch = structBody.match(/@location\(0\)\s+([A-Za-z_]\w*)\s*:/);
    if (!colorMatch) {
      return null;
    }
    const colorField = colorMatch[1];
    const depthMatch = structBody.match(
      /@builtin\(frag_depth\)\s+([A-Za-z_]\w*)\s*:/,
    );
    const depthField = depthMatch ? depthMatch[1] : null;
    const paramName = paramDecl.split(":")[0].trim();
    const paramType = paramDecl.split(":").slice(1).join(":").trim();
    // The `@builtin(position)` member of the input struct is the framebuffer
    // position; its `.z` (NDC depth) feeds csm_oitWeight when no frag_depth exists.
    let posField = "position";
    const inputBody = WebGPUOIT._extractStructBody(baseWGSL, paramType);
    if (inputBody) {
      const posMatch = inputBody.match(
        /@builtin\(position\)\s+([A-Za-z_]\w*)\s*:/,
      );
      if (posMatch) {
        posField = posMatch[1];
      }
    }
    return {
      structName,
      colorField,
      depthField,
      paramName,
      paramType,
      posField,
    };
  }

  /**
   * Extract the `{ ... }` body text of `struct <name>`, or null if not found.
   * WGSL struct member declarations contain no nested `{}` (composite types use
   * `<>` / `[]`), so scanning to the first `}` after the opening `{` is exact.
   * @private
   */
  private static _extractStructBody(
    wgsl: string,
    structName: string,
  ): string | null {
    const decl = new RegExp(`struct\\s+${structName}\\b`).exec(wgsl);
    if (!decl) {
      return null;
    }
    const open = wgsl.indexOf("{", decl.index);
    if (open < 0) {
      return null;
    }
    const close = wgsl.indexOf("}", open);
    if (close < 0) {
      return null;
    }
    return wgsl.slice(open + 1, close);
  }

  /**
   * Remove `@location(n)` and `@builtin(...)` attributes from the members of
   * `struct <structName>`. Required so the renamed non-entry `_oit_base_*`
   * function can return the (formerly entry-point) output struct without WGSL
   * rejecting its now-orphaned I/O attributes.
   * @private
   */
  private static _stripStructIOAttributes(
    wgsl: string,
    structName: string,
  ): string {
    const decl = new RegExp(`struct\\s+${structName}\\b`).exec(wgsl);
    if (!decl) {
      return wgsl;
    }
    const open = wgsl.indexOf("{", decl.index);
    if (open < 0) {
      return wgsl;
    }
    const close = wgsl.indexOf("}", open);
    if (close < 0) {
      return wgsl;
    }
    const body = wgsl.slice(open + 1, close);
    const strippedBody = body
      .replace(/@location\([^)]*\)\s*/g, "")
      .replace(/@builtin\([^)]*\)\s*/g, "");
    return wgsl.slice(0, open + 1) + strippedBody + wgsl.slice(close);
  }

  /**
   * Transforms a structure-returning fragment shader into a weighted-blended
   * OIT variant with two outputs. Renames the entry point to a helper, removes
   * its return structure's I/O attributes, and appends a wrapper that converts
   * the location-zero color and fragment depth with `csm_oitOutput`.
   * @private
   */
  private static _injectOITStructReturn(
    baseWGSL: string,
    fragmentEntryPoint: string,
    info: {
      structName: string;
      colorField: string;
      depthField: string | null;
      paramName: string;
      paramType: string;
      posField: string;
    },
    oitHelpers: string,
  ): string {
    let modified = baseWGSL.replace(
      new RegExp(`@fragment([\\s\\S]*?)fn\\s+${fragmentEntryPoint}`),
      `fn _oit_base_${fragmentEntryPoint}`,
    );
    modified = WebGPUOIT._stripStructIOAttributes(modified, info.structName);
    const depthExpr = info.depthField
      ? `_oitBase.${info.depthField}`
      : `${info.paramName}.${info.posField}.z`;
    const oitWrapper = `
@fragment
fn ${fragmentEntryPoint}(${info.paramName}: ${info.paramType}) -> OITFragOutput {
  let _oitBase = _oit_base_${fragmentEntryPoint}(${info.paramName});
  return csm_oitOutput(_oitBase.${info.colorField}, ${depthExpr});
}
`;
    return oitHelpers + modified + oitWrapper;
  }

  /**
   * Create an OIT pipeline variant from a command's pipeline configuration.
   * The resulting pipeline renders to 2 MRT targets (accumulation + revealage).
   *
   * @param device GPU device
   * @param shaderCode Original WGSL shader code
   * @param config Pipeline configuration from the base command
   * @returns The OIT pipeline, or null if creation fails
   */
  private static _hashStringPair(text: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= ch + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16)}_${h2.toString(16)}_${text.length}`;
  }

  private static _serializeVertexBuffers(
    buffers?: GPUVertexBufferLayout[],
  ): string {
    if (!buffers || buffers.length === 0) {
      return "";
    }
    const parts: string[] = [];
    for (let i = 0; i < buffers.length; i++) {
      const b = buffers[i];
      if (!b) {
        parts.push("null");
        continue;
      }
      const attrs: string[] = [];
      for (const a of b.attributes) {
        attrs.push(`${a.shaderLocation}:${a.offset}:${a.format}`);
      }
      parts.push(
        `${b.arrayStride}:${b.stepMode ?? "vertex"}[${attrs.join(",")}]`,
      );
    }
    return parts.join("|");
  }

  createOITPipeline(
    device: GPUDevice,
    shaderCode: string,
    config: {
      label?: string;
      layout: GPUPipelineLayout | "auto";
      vertexBuffers?: GPUVertexBufferLayout[];
      vertexEntryPoint?: string;
      fragmentEntryPoint?: string;
      primitive?: GPUPrimitiveState;
      depthStencil?: GPUDepthStencilState;
      multisample?: GPUMultisampleState;
    },
  ): GPURenderPipeline | null {
    const fragEntry = config.fragmentEntryPoint ?? "fragmentMain";
    const vertEntry = config.vertexEntryPoint ?? "vertexMain";
    const shaderDigest = WebGPUOIT._hashStringPair(shaderCode);
    const shaderKey = `${shaderDigest}_${fragEntry}`;
    const prim = config.primitive;
    const ds = config.depthStencil;
    const ms = config.multisample;
    const effectiveSampleCount = Math.max(1, this._sampleCount);
    const revZ = isDeviceReverseZ(device) === true;
    const stateSignature = [
      vertEntry,
      fragEntry,
      prim?.topology ?? "triangle-list",
      prim?.cullMode ?? "none",
      prim?.frontFace ?? "ccw",
      prim?.stripIndexFormat ?? "",
      ds?.format ?? "",
      ds?.depthCompare ?? "",
      revZ ? 1 : 0,
      effectiveSampleCount,
      ms?.alphaToCoverageEnabled ? 1 : 0,
      WebGPUOIT._serializeVertexBuffers(config.vertexBuffers),
    ].join("|");
    const cacheKey = `${shaderDigest}_${stateSignature}`;
    const cached = this._oitPipelineCache.get(cacheKey);
    if (cached) return cached;

    try {
      let shaderModule = this._oitShaderCache.get(shaderKey);
      if (!shaderModule) {
        const oitCode = WebGPUOIT.injectOITOutput(shaderCode, fragEntry);
        shaderModule = device.createShaderModule({
          label: `OIT-${config.label ?? "unknown"}`,
          code: oitCode,
        });
        this._oitShaderCache.set(shaderKey, shaderModule);
      }

      const depthStencil = resolveSceneDepthStencil(
        device,
        config.depthStencil
          ? {
              ...config.depthStencil,
              depthWriteEnabled: false, // OIT never writes depth
            }
          : undefined,
      );

      const hasNearDepthOverride =
        typeof shaderCode === "string" &&
        shaderCode.includes("OVR_NEAR_DEPTH_NDC");
      const hasSplatPremultOverride =
        typeof shaderCode === "string" &&
        shaderCode.includes("OVR_SPLAT_PREMULTIPLY");
      const pipeline = device.createRenderPipeline({
        label: `OIT-Pipeline-${config.label ?? "unknown"}`,
        layout: config.layout,
        vertex: {
          module: shaderModule,
          entryPoint: vertEntry,
          buffers: config.vertexBuffers ?? [],
          constants: hasNearDepthOverride
            ? { OVR_NEAR_DEPTH_NDC: getSceneNearDepth(device) }
            : undefined,
        },
        fragment: {
          module: shaderModule,
          entryPoint: fragEntry,
          targets: WebGPUOIT.OIT_TARGETS,
          constants: hasSplatPremultOverride
            ? {
                OVR_OIT_REVERSE_Z: revZ ? 1 : 0,
                OVR_SPLAT_PREMULTIPLY: 0,
              }
            : { OVR_OIT_REVERSE_Z: revZ ? 1 : 0 },
        },
        primitive: config.primitive ?? { topology: "triangle-list" },
        depthStencil,
        multisample:
          effectiveSampleCount > 1
            ? {
                count: effectiveSampleCount,
                alphaToCoverageEnabled: ms?.alphaToCoverageEnabled,
              }
            : undefined,
      });

      this._oitPipelineCache.set(cacheKey, pipeline);
      return pipeline;
    } catch (e) {
      // Pipeline creation failures are permanent runtime errors; release
      // stripping must not remove their diagnostics.
      console.error(`[OIT] Failed to create OIT pipeline variant:`, e);
      return null;
    }
  }

  destroy(): void {
    if (this._isDestroyed) return;
    this._destroyTargets();
    this._oitShaderCache.clear();
    this._oitPipelineCache.clear();
    this._compositePipeline = null;
    this._compositeBindGroupLayout = null;
    this._compositeSampler = null;
    this._isDestroyed = true;
  }

  get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  /**
   * Optional dual-source blending (`@blend_src(0)` / `@blend_src(1)`) fast-path
   * toggle when `device.features.has("dual-source-blending")` is granted.
   */
  useDualSourceOIT: boolean = false;

  get canUseDualSourceBlending(): boolean {
    return Boolean(
      this.useDualSourceOIT && supportsDualSourceBlending(this._device),
    );
  }

  get canUseImmediatePushConstants(): boolean {
    return supportsImmediatePushConstants(this._device);
  }

  getDualSourceOITHeader(): string {
    return buildDualSourceOITHeader(this.canUseDualSourceBlending);
  }

  getDualSourceColorTargetState(
    format?: GPUTextureFormat,
  ): GPUColorTargetState {
    return buildDualSourceColorTargetState(
      format ?? this._compositeFormat,
      this.canUseDualSourceBlending,
    );
  }
}
