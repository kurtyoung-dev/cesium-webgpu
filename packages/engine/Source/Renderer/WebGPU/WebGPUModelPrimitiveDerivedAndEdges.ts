/// <reference types="@webgpu/types" />
import Matrix4 from "../../Core/Matrix4.js";

// Scratch matrices for the edge-emitter MVP/MV build (avoids per-
// primitive allocation inside the hot loop).
export const scratchEdgeMVP = new Matrix4();
export const scratchEdgeMVPArray = new Float32Array(16);
export const scratchEdgeMV = new Matrix4();
export const scratchEdgeMVArray = new Float32Array(16);
// Scratch CameraUniforms-shaped lane carrier, so the edge UB's snap
// log-depth pair is derived by `packCameraLogDepthLanes` rather than a
// re-implementation. Sized to reach the highest lane the packer writes
// (CAMERA_LOG_FAR_FLOAT = 59).
export const scratchEdgeLogLanes = new Float32Array(60);
