/// <reference types="@webgpu/types" />
/**
 * Lazy 1x1 pick-depth framebuffer wrapper for `scene.pickTranslucentDepth` on WebGPU.
 *
 * Allocates zero GPU resources at view construction. Only when
 * `renderTranslucentDepthForPick` calls `update(...)` does it allocate an inner
 * `WebGPUPickFramebuffer` to capture depth across opaque and translucent
 * pick variants.
 *
 * @private
 * @module WebGPUPickDepthFramebuffer
 */

import { BoundingRectangle } from "@cesium/core";
import type WebGPUContext from "./WebGPUContext.js";
import type { WebGPUPickFramebuffer } from "./WebGPUPickFramebuffer.js";

interface PickFramebufferAttachments {
  colorView?: GPUTextureView | null;
  depthView?: GPUTextureView | null;
  depthTexture?: GPUTexture | null;
  width?: number;
  height?: number;
  pickScissor?: { x: number; y: number; width: number; height: number };
  ensureOffscreenRayDepth?: (frustumIndex: number) => {
    texture: GPUTexture;
    view: GPUTextureView;
  } | null;
}

export class WebGPUPickDepthFramebuffer {
  private _context: WebGPUContext;
  private _pickFramebuffer: WebGPUPickFramebuffer | null = null;
  private _screenRect: BoundingRectangle = new BoundingRectangle(0, 0, 1, 1);
  private _isDestroyed = false;

  readonly _isWebGPUPickFBO = true;
  readonly _isWebGPUPickDepthFBO = true;

  constructor(context: WebGPUContext) {
    this._context = context;
  }

  private get _attachments(): PickFramebufferAttachments | null {
    return this
      ._pickFramebuffer as unknown as PickFramebufferAttachments | null;
  }

  get framebuffer(): WebGPUPickFramebuffer | null {
    return this._pickFramebuffer;
  }

  get colorView(): GPUTextureView | null | undefined {
    return this._attachments?.colorView;
  }

  get depthView(): GPUTextureView | null | undefined {
    return this._attachments?.depthView;
  }

  get depthTexture(): GPUTexture | null | undefined {
    return this._attachments?.depthTexture;
  }

  get width(): number | undefined {
    return this._attachments?.width;
  }

  get height(): number | undefined {
    return this._attachments?.height;
  }

  get pickScissor():
    { x: number; y: number; width: number; height: number } | undefined {
    return this._attachments?.pickScissor;
  }

  ensureOffscreenRayDepth(frustumIndex: number): {
    texture: GPUTexture;
    view: GPUTextureView;
  } | null {
    return this._attachments?.ensureOffscreenRayDepth?.(frustumIndex) ?? null;
  }

  /**
   * Prepare the lazy pick framebuffer around the requested 1x1 cursor pixel
   * for translucent depth pick readback.
   */
  update(
    context: WebGPUContext,
    drawingBufferPosition: { x: number; y: number },
    viewport: CesiumBoundingRectangle,
  ): CesiumPassState {
    if (!this._pickFramebuffer || this._pickFramebuffer.isDestroyed()) {
      this._pickFramebuffer = (
        context ?? this._context
      ).createPickFramebuffer();
    }
    const height = Math.max(
      1,
      Math.floor(viewport?.height ?? context.drawingBufferHeight ?? 1),
    );
    this._screenRect.x = Math.floor(drawingBufferPosition?.x ?? 0);
    this._screenRect.y = Math.max(
      0,
      height - Math.floor(drawingBufferPosition?.y ?? 0) - 1,
    );
    this._screenRect.width = 1;
    this._screenRect.height = 1;

    const passState = this._pickFramebuffer.begin(this._screenRect, viewport);
    const fb = passState.framebuffer as
      | (typeof passState.framebuffer & { _isWebGPUPickDepthFBO?: boolean })
      | undefined;
    if (fb) {
      fb._isWebGPUPickDepthFBO = true;
    }
    return passState;
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    if (this._pickFramebuffer && !this._pickFramebuffer.isDestroyed()) {
      this._pickFramebuffer.destroy();
    }
    this._pickFramebuffer = null;
    this._isDestroyed = true;
  }
}
