/// <reference types="@webgpu/types" />
/**
 * Camera-relative reference frame of the last cloud atlas update. A water
 * pass can run before the sky pass and still sample the preceding frame.
 * @private
 */
import type { CloudClipmapFrameInputs } from "./WebGPUCloudToroidalClipmap.js";

export class CloudReflectionFrame {
  readonly view: object | null;
  readonly frameNumber: number;
  readonly cameraX: number;
  readonly cameraY: number;
  readonly cameraZ: number;
  readonly bottom: number;
  readonly top: number;
  readonly multiDeck: boolean;
  readonly revision: number;
  private pending: GPUCommandEncoder | null;
  private valid = true;

  constructor(
    context: CesiumGraphicsContext,
    encoder: GPUCommandEncoder,
    inputs: CloudClipmapFrameInputs,
    revision: number,
    abandoned?: (frame: CloudReflectionFrame) => void,
  ) {
    this.view = inputs.view ?? null;
    this.frameNumber = inputs.frameNumber ?? -1;
    this.cameraX = inputs.cameraX;
    this.cameraY = inputs.cameraY;
    this.cameraZ = inputs.cameraZ;
    this.bottom = inputs.layerBottomM;
    this.top = inputs.layerTopM;
    this.multiDeck = inputs.multiDeck;
    this.revision = revision;
    this.pending = encoder;
    const accepted = context.enqueueAfterCommandEncoderSubmit?.(
      encoder,
      (submitted) => {
        this.valid = submitted;
        if (!submitted) {
          abandoned?.(this);
        }
        this.pending = null;
      },
    );
    if (!accepted && !context.enqueueAfterCommandEncoderSubmit) {
      this.pending = null;
    }
  }

  available(
    view: object | undefined,
    frameNumber: number,
    encoder: GPUCommandEncoder | null,
  ): boolean {
    return (
      this.valid &&
      this.view === (view ?? null) &&
      (this.frameNumber === frameNumber ||
        (this.pending === null && this.frameNumber === frameNumber - 1)) &&
      (this.pending === null || this.pending === encoder)
    );
  }
}
