export interface ClipSpaceConventionRecord {
  readonly id: number;
  readonly name: "webgl" | "webgpu" | "webgpu-reverse-z";
  readonly nearDepth: -1 | 0 | 1;
  readonly farDepth: 1 | 0;
  readonly depthRangeZeroToOne: boolean;
  readonly reverseZ: boolean;
}

declare const ClipSpaceConvention: {
  readonly WEBGL: ClipSpaceConventionRecord;
  readonly WEBGPU: ClipSpaceConventionRecord;
  readonly WEBGPU_REVERSE_Z: ClipSpaceConventionRecord;
  fromDepthRangeZeroToOne(
    depthRangeZeroToOne: boolean,
    reverseZ?: boolean,
  ): ClipSpaceConventionRecord;
  normalize(convention?: ClipSpaceConventionRecord): ClipSpaceConventionRecord;
};

export default ClipSpaceConvention;
