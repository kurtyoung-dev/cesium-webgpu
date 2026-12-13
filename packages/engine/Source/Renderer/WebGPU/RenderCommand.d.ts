/// <reference types="@webgpu/types" />
import type GraphicsContext from "../GraphicsContext.js";
import type WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type { AnyGPUBuffer, IndexFormat } from "./WebGPUDrawCommand.js";
import type { CesiumRenderStateLike } from "./RenderStateToPipelineVariant.js";

export interface RenderCommandVertexData {
  buffer?: AnyGPUBuffer;
  buffers?: AnyGPUBuffer[];
}

export interface RenderCommandIndexData {
  buffer?: AnyGPUBuffer;
  format?: IndexFormat;
}

export interface RenderCommandOptions {
  pass?: number;
  owner?: object;
  modelMatrix?: CesiumMatrix4;
  boundingVolume?: CesiumBoundingSphere;
  shaderHint?: string;
  renderState?: CesiumRenderStateLike | Record<string, unknown>;
  vertexData?: RenderCommandVertexData & Record<string, unknown>;
  indexData?: RenderCommandIndexData & Record<string, unknown>;
  uniformData?: Record<string, unknown>;
  count?: number;
  instanceCount?: number;
  pickId?: string;
  castShadows?: boolean;
  receiveShadows?: boolean;
  cull?: boolean;
  pipeline?: GPURenderPipeline;
  bindGroup?: GPUBindGroup;
  bindGroups?: GPUBindGroup[];
  vertexBuffer?: AnyGPUBuffer;
  vertexBuffers?: AnyGPUBuffer[];
  indexBuffer?: AnyGPUBuffer;
  indexFormat?: IndexFormat;
  vertexCount?: number;
  indexCount?: number;
}

declare class RenderCommand {
  constructor(options?: RenderCommandOptions);
  readonly isRenderCommand: true;
  pass: number;
  owner: object | undefined;
  modelMatrix: CesiumMatrix4 | undefined;
  boundingVolume: CesiumBoundingSphere | undefined;
  shaderHint: string | undefined;
  renderState: CesiumRenderStateLike | Record<string, unknown> | undefined;
  vertexData: (RenderCommandVertexData & Record<string, unknown>) | undefined;
  indexData: (RenderCommandIndexData & Record<string, unknown>) | undefined;
  uniformData: Record<string, unknown> | undefined;
  count: number;
  instanceCount: number;
  pickId: string | undefined;
  debugShowBoundingVolume: boolean;
  castShadows: boolean;
  receiveShadows: boolean;
  cull: boolean;

  setDirty(): void;
  execute(context: GraphicsContext, passState?: unknown): void;
  getNativeCommand(context: GraphicsContext): WebGPUDrawCommand | unknown;
  static isRenderCommand(command: unknown): command is RenderCommand;
}

export default RenderCommand;
