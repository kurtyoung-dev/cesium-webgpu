/**
 * The user-stage rebuild of the WebGPU post-process bridge: user WGSL stages
 * and the intercepted PostProcessStageLibrary built-ins from
 * `scene.postProcessStages`, rebuilt when the list changes and synced every
 * frame.
 *
 * @module WebGPUPostProcessUserStages
 */

import { oneTimeWarning } from "@cesium/core";
import type { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";
// Well-known PostProcessStageLibrary stage
// names intercepted and substituted with their WGSL twins.
import {
  getLibraryStageKey,
  type LibraryStageFrameContext,
} from "./WebGPULibraryPostProcessStage.js";
import { requestCachedPostProcessGlslTranspile } from "./WebGPUGlslTranspileAdapter.js";
import { resolveStageSelectionState } from "./WebGPUPostProcessSelectedPass.js";
import type { PostProcessCache } from "./WebGPUPostProcessCache.js";

// True when the live user-stage list differs element-wise, by identity, from
// the instances consumed by the last (re)build. Catches same-frame `remove()`
// then `add()` swaps that leave the list length unchanged, which count-only
// detection misses, leaving the removed stage's WGSL twin running. O(n) over a
// typically tiny list, called once per frame.
function userStagesIdentityChanged(
  userStages: unknown[] | undefined,
  lastRefs: unknown[] | undefined,
): boolean {
  if (!Array.isArray(userStages)) {
    return (lastRefs?.length ?? 0) > 0;
  }
  if (!Array.isArray(lastRefs) || lastRefs.length !== userStages.length) {
    return true;
  }
  for (let i = 0; i < userStages.length; i++) {
    if (userStages[i] !== lastRefs[i]) {
      return true;
    }
  }
  return false;
}

/**
 * Rebuild and sync the user WGSL and intercepted library stages for one
 * configure pass of `configureWebGPUPostProcessPipeline`.
 */
export function syncUserPostProcessStages(
  pipeline: WebGPUPostProcessPipeline,
  collection: CesiumPostProcessStageCollection,
  cache: PostProcessCache,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  scene?: CesiumScene,
): void {
  // User-supplied WGSL stages from `scene.postProcessStages.add(...)`. Built
  // once on the first configure call, and rebuilt if the user clears or adds
  // stages.
  //
  // Recognized stage uniforms:
  //   - `wgslFragmentShader: string` — required. WGSL fragment source.
  //   - `wgslUniformSchema: UniformSchema` — optional. Named-uniform schema
  //     mapping `{ [name]: { type, offset } }`. When present, vec3 and vec4
  //     uniform values may be `number[]` arrays.
  //   - `wgslNumberOfPasses: number` — optional, default 1.
  //   - All other uniform keys: numeric scalars, or arrays when the schema
  //     declares them as vec2, vec3 or vec4, packed into the 64-byte uniform
  //     buffer.
  const userStages = (collection as unknown as { _stages?: unknown[] })._stages;
  const userStageCount = Array.isArray(userStages) ? userStages.length : 0;
  // Rebuild whenever the user-stage list length changes, on an add or a
  // remove, not only on the first build or an emptied list. A runtime add
  // after startup otherwise leaves `_userStagesBuilt` stuck true, so the new
  // stage never compiles if it is WGSL and never warns if it is GLSL.
  // Comparing the live length against the last-built count detects both
  // directions; on a mismatch the existing user-stage compiles are dropped
  // and the list is re-scanned from scratch, so the rebuild below is
  // authoritative. Length alone misses a same-frame `remove()` then `add()`
  // swap, whose net length is unchanged between configure calls, so
  // element-wise stage identity is compared against the last-built list too.
  const listChanged =
    cache._userStagesBuilt &&
    (userStageCount !== (cache._userStagesCount ?? 0) ||
      userStagesIdentityChanged(userStages, cache._userStagesRefs));
  if (listChanged) {
    pipeline.clearUserWGSLStages();
    // Intercepted library stages rebuild on
    // the same add/remove trigger as user WGSL stages.
    pipeline.clearLibraryStages();
    cache._userStagesBuilt = false;
  }
  if (!cache._userStagesBuilt && Array.isArray(userStages)) {
    let glslOnlyCount = 0;
    for (const s of userStages) {
      const stage = s as
        | { name?: string; uniforms?: Record<string, unknown> }
        | null
        | undefined;
      if (!stage) {
        continue;
      }
      // Skip the upstream DoF composite: it is intercepted and routed through
      // `pipeline.addDepthOfField` above. Counting it as a GLSL-only stage
      // would fire a misleading warning and suggest the user supply a WGSL
      // shader for an effect already handled natively.
      if (
        stage.name === "czm_depth_of_field" ||
        stage.name === "czm_depth_of_field_blur" ||
        stage.name === "czm_depth_of_field_composite"
      ) {
        continue;
      }
      // Intercept named PostProcessStageLibrary
      // built-ins (czm_black_and_white, czm_brightness, czm_night_vision,
      // czm_silhouette, czm_edge_detection_*, czm_lens_flare,
      // czm_depth_view) and substitute the pre-translated WGSL twin
      // instead of dropping the GLSL stage. Uniforms + enabled state are
      // synced live each frame below (syncInterceptedLibraryStages), so
      // only registration happens here. NOT counted as GLSL-only — the
      // stage runs natively.
      if (getLibraryStageKey(stage.name) !== null) {
        pipeline.addLibraryStage(device, stage.name as string);
        continue;
      }
      const wgsl = stage.uniforms?.wgslFragmentShader;
      if (typeof wgsl === "string" && wgsl.length > 0) {
        const u = stage.uniforms as Record<string, unknown>;
        // Extract the schema and pass count if provided.
        const schemaRaw = u.wgslUniformSchema;
        const schema =
          schemaRaw && typeof schemaRaw === "object"
            ? (schemaRaw as import("./WebGPUUserPostProcessStage.js").UniformSchema)
            : undefined;
        const numberOfPassesRaw = u.wgslNumberOfPasses;
        const numberOfPasses =
          typeof numberOfPassesRaw === "number" ? numberOfPassesRaw : undefined;

        // Pack uniforms — schema-driven mode allows number[] vec
        // values; iteration-order mode (no schema) accepts only
        // scalars. The user stage class handles the actual packing.
        const reservedKeys = new Set([
          "wgslFragmentShader",
          "wgslUniformSchema",
          "wgslNumberOfPasses",
        ]);
        const userUniforms: Record<string, number | number[]> = {};
        for (const k in u) {
          if (reservedKeys.has(k)) {
            continue;
          }
          const v = u[k];
          if (typeof v === "number") {
            userUniforms[k] = v;
          } else if (
            Array.isArray(v) &&
            v.every((x) => typeof x === "number")
          ) {
            userUniforms[k] = v as number[];
          }
        }

        pipeline.addUserWGSLStage(
          device,
          canvasFormat,
          stage.name ?? "user-wgsl",
          wgsl,
          userUniforms,
          schema,
          numberOfPasses,
        );
      } else {
        const u = (stage.uniforms ?? {}) as Record<string, unknown>;
        const rawGlsl =
          (stage as { _fragmentShader?: string; fragmentShader?: string })
            ._fragmentShader ??
          (stage as { fragmentShader?: string }).fragmentShader;
        const optIn =
          u.webgpuAutoTranspile === true ||
          (scene as { _webgpuAutoTranspileGlsl?: boolean })
            ?._webgpuAutoTranspileGlsl === true;
        if (optIn && typeof rawGlsl === "string" && rawGlsl.length > 0) {
          const packedUniforms: Record<string, number | number[]> = {};
          for (const k of Object.keys(u)) {
            if (k === "webgpuAutoTranspile") {
              continue;
            }
            const v = u[k];
            if (typeof v === "number") {
              packedUniforms[k] = v;
            } else if (
              Array.isArray(v) &&
              v.every((x) => typeof x === "number")
            ) {
              packedUniforms[k] = v as number[];
            } else if (v && typeof v === "object") {
              const o = v as Record<string, unknown>;
              if (
                typeof o.red === "number" &&
                typeof o.green === "number" &&
                typeof o.blue === "number"
              ) {
                packedUniforms[k] = [
                  o.red,
                  o.green,
                  o.blue,
                  typeof o.alpha === "number" ? o.alpha : 1.0,
                ];
              } else if (typeof o.x === "number" && typeof o.y === "number") {
                if (typeof o.z === "number") {
                  packedUniforms[k] =
                    typeof o.w === "number"
                      ? [o.x, o.y, o.z, o.w]
                      : [o.x, o.y, o.z];
                } else {
                  packedUniforms[k] = [o.x, o.y];
                }
              }
            }
          }
          const transpile = requestCachedPostProcessGlslTranspile(
            rawGlsl,
            Object.keys(packedUniforms),
            () => {
              cache._userStagesBuilt = false;
            },
          );
          if (transpile.status === "ready" && transpile.wgsl) {
            const schema =
              Object.keys(transpile.uniformSchema).length > 0
                ? transpile.uniformSchema
                : undefined;
            pipeline.addUserWGSLStage(
              device,
              canvasFormat,
              stage.name ?? "user-glsl-transpiled",
              transpile.wgsl,
              packedUniforms,
              schema,
            );
          } else if (transpile.status === "failed") {
            glslOnlyCount++;
          }
        } else {
          glslOnlyCount++;
        }
      }
    }
    cache._userStagesBuilt = true;
    cache._userStagesCount = userStageCount;
    cache._userStagesRefs = userStages.slice();
    // This warning is permanent, not pragma-stripped. A user-supplied GLSL
    // PostProcessStage is silently dropped on the WebGPU backend, which needs
    // WGSL; the dropped stage produces no output and the user has no other
    // signal that their effect did not run. That is a real, user-actionable
    // error rather than a debug diagnostic, so stripping it in production
    // would leave shipping users with silence. `oneTimeWarning` is
    // production-safe — only its internal `defined(identifier)` assert is
    // pragma-stripped, and the `console.warn` body runs in every build — and
    // it dedupes by identifier, so a scene with the same GLSL stage does not
    // spam the console every frame.
    if (glslOnlyCount > 0) {
      oneTimeWarning(
        "WebGPUPostProcessStageCollection.userStagesGLSL",
        `${glslOnlyCount} user-added PostProcessStage instance(s) without ` +
          "a `wgslFragmentShader` uniform detected on a WebGPU scene. " +
          "GLSL custom shaders are not transpiled on the WebGPU backend; " +
          "these stages are SKIPPED (they produce no output). " +
          "Supply a `wgslFragmentShader: string` uniform on each stage to " +
          "execute custom WGSL post-process effects. Stages with " +
          "`wgslFragmentShader` set are honored.",
      );
    }
  } else if (
    cache._userStagesBuilt &&
    (!Array.isArray(userStages) || userStages.length === 0)
  ) {
    pipeline.clearUserWGSLStages();
    // Drop intercepted library stages when the
    // user collection empties, mirroring the user-WGSL teardown.
    pipeline.clearLibraryStages();
    cache._userStagesBuilt = false;
    cache._userStagesCount = 0;
    cache._userStagesRefs = [];
  }

  // Synchronize intercepted library built-ins each frame. The rebuild above
  // only fires on list-length changes, so
  // `enabled` toggles and uniform edits on an already-added library stage
  // (e.g. `stage.uniforms.gradations = 8`) must be pushed every frame.
  // Cheap: a name-match walk over the (typically tiny) stage list; the
  // uniform repack happens GPU-side only for enabled stages at execute.
  syncInterceptedLibraryStages(pipeline, userStages, scene);
}

// Minimal structural view of a PostProcessStage / PostProcessStageComposite
// for the silhouette uniform walk — both expose `uniforms`, and composites
// expose their children on `_stages`.
interface StageNodeLike {
  uniforms?: Record<string, unknown>;
  _stages?: Array<StageNodeLike | undefined | null>;
}

/**
 * Resolve the effective edge `color`/`length`
 * uniforms for a `czm_silhouette` stage.
 *
 * Single-stage form: the outer composite's `uniforms` alias points at the
 * edge-detection stage's `{ length, color }`, so it's returned directly.
 *
 * Array form (`createSilhouetteStage([edgeStages])`): the outer wrapper's
 * `uniforms` alias is `undefined` because the intermediate
 * `czm_edge_detection_composite` is built without a uniforms option. The
 * real values live on the individual edge-detection stages nested under
 * `_stages`. Depth-first search returns the first descendant carrying an
 * own `length` or `color` uniform (the first edge stage — matching WebGL's
 * "first edge with alpha wins" combine order for the single edge pass the
 * WebGPU twin runs). Returns null when nothing is found.
 */
function resolveSilhouetteEdgeUniforms(
  node: unknown,
): Record<string, unknown> | null {
  const stage = node as StageNodeLike | null | undefined;
  if (!stage || typeof stage !== "object") {
    return null;
  }
  const u = stage.uniforms;
  if (
    u &&
    (Object.prototype.hasOwnProperty.call(u, "length") ||
      Object.prototype.hasOwnProperty.call(u, "color"))
  ) {
    return u;
  }
  const children = stage._stages;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = resolveSilhouetteEdgeUniforms(child);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Synchronize intercepted PostProcessStageLibrary built-ins each frame. Walk
 * the live collection stage list and, for every stage whose name matches a
 * wired library built-in, push its `enabled` flag + uniform values + the frame
 * context
 * (frameNumber for NightVision's animated noise, pixelRatio for
 * EdgeDetection's czm_pixelRatio-scaled texel offsets) into the
 * pipeline's matching library stage. No-op when no library stages were
 * intercepted (the default), keeping untouched scenes byte-identical.
 */
function syncInterceptedLibraryStages(
  pipeline: WebGPUPostProcessPipeline,
  userStages: unknown[] | undefined,
  scene?: CesiumScene,
): void {
  if (!Array.isArray(userStages) || userStages.length === 0) {
    return;
  }
  const fs = (
    scene as unknown as {
      frameState?: { frameNumber?: number; pixelRatio?: number };
    }
  )?.frameState;
  const frame: LibraryStageFrameContext = {
    frameNumber: fs?.frameNumber ?? 0,
    pixelRatio: fs?.pixelRatio ?? 1,
  };
  let lensFlareComputed = false;
  for (const s of userStages) {
    const stage = s as
      | { name?: string; enabled?: boolean; uniforms?: Record<string, unknown> }
      | null
      | undefined;
    if (!stage || typeof stage.name !== "string") {
      continue;
    }
    const key = getLibraryStageKey(stage.name);
    if (key === null) {
      continue;
    }
    if (key === "lensFlare" && !lensFlareComputed) {
      // Compute the czm_* sun/earth screen state the WebGL LensFlare
      // shader reads from built-in uniforms. Once per frame is enough
      // (all lens-flare stages share the camera).
      computeLensFlareFrameContext(scene, stage.uniforms ?? {}, frame);
      lensFlareComputed = true;
    }
    let uniforms = stage.uniforms ?? {};
    if (key === "silhouette") {
      // Array-form createSilhouetteStage([edgeStages]) wraps its edge
      // detection in a `czm_edge_detection_composite` composite that
      // carries NO uniforms, so the outer `czm_silhouette` composite's
      // `uniforms` alias is undefined and packEdgeUniforms would render
      // the black/0.25 defaults. The real color/length live on the
      // inner edge-detection stage(s). Walk `_stages` to find them so the
      // single edge pass matches WebGL's first-edge color/length. The
      // single-stage form already carries color/length on the outer
      // wrapper, so this returns it unchanged.
      const resolved = resolveSilhouetteEdgeUniforms(s);
      if (resolved !== null) {
        uniforms = resolved;
      }
    }
    let stageFrame = frame;
    if (key === "edgeDetection" || key === "silhouette") {
      const sel = resolveStageSelectionState(s as never);
      stageFrame = {
        ...frame,
        selectionMode: sel.mode,
        selectedCount: sel.count,
        selectedPickColors: sel.pickColors,
      };
    }
    pipeline.syncLibraryStage(
      stage.name,
      stage.enabled !== false,
      uniforms,
      stageFrame,
    );
  }
}

// WGS84 maximum radius (metres) — the `earthRadius` uniform default of
// PostProcessStageLibrary.createLensFlareStage (Ellipsoid.WGS84
// .maximumRadius). Matches AP_WGS84_MAX_RADIUS below.
const LENS_FLARE_WGS84_MAX_RADIUS = 6378137.0;

/**
 * Compute the CPU twin of the czm_* frame state the WebGL
 * LensFlare shader reads from built-in uniforms:
 *
 *   - sun NDC position (czm_sunPositionWC → view → window → viewport-
 *     orthographic in GLSL ≡ a plain viewProjection → NDC projection)
 *   - viewer distance from the earth centre (czm_viewerPositionWC length
 *     — the "in space" gate at 6 500 000 m)
 *   - earth-centre NDC + the |NDC x| of an eye-space point offset by
 *     earthRadius * 1.5 (the isInEarth disk-mask radius)
 *
 * Mirrors the matrix-walk pattern of `updateGodRaySunUV` (column-major
 * flat indexing on uniformState's Matrix4s). Leaves the lens-flare
 * fields unset when uniformState isn't ready — the shader's space gate
 * then keeps the stage a pass-through, matching WebGL's conservative
 * behavior.
 */
function computeLensFlareFrameContext(
  scene: CesiumScene | undefined,
  stageUniforms: Record<string, unknown>,
  frame: LibraryStageFrameContext,
): void {
  const us = (
    scene as unknown as {
      context?: { uniformState?: unknown };
    }
  )?.context?.uniformState as
    | {
        viewProjection?: number[] | Float64Array;
        view?: number[] | Float64Array;
        projection?: number[] | Float64Array;
        sunPositionWC?: { x: number; y: number; z: number };
        cameraPosition?: { x: number; y: number; z: number };
      }
    | undefined;
  if (!us?.viewProjection || !us.view || !us.projection) {
    return;
  }
  const vp = us.viewProjection;
  const view = us.view;
  const proj = us.projection;

  const cam = us.cameraPosition;
  if (cam) {
    frame.viewerDistance = Math.sqrt(
      cam.x * cam.x + cam.y * cam.y + cam.z * cam.z,
    );
  }

  // Sun NDC (viewProjection * sunPositionWC, perspective divide).
  const sun = us.sunPositionWC;
  if (sun) {
    const cx = vp[0] * sun.x + vp[4] * sun.y + vp[8] * sun.z + vp[12];
    const cy = vp[1] * sun.x + vp[5] * sun.y + vp[9] * sun.z + vp[13];
    const cw = vp[3] * sun.x + vp[7] * sun.y + vp[11] * sun.z + vp[15];
    if (cw !== 0 && isFinite(cw)) {
      frame.sunNDC = [cx / cw, cy / cw];
    }
  }

  // Earth-centre NDC (viewProjection * origin = the matrix translation
  // column) + the isInEarth edge radius: eye-space earth centre offset
  // by earthRadius * 1.5 along eye X, projected to NDC.
  const ew = vp[15];
  if (ew !== 0 && isFinite(ew)) {
    frame.earthNDC = [vp[12] / ew, vp[13] / ew];
  }
  const earthRadius =
    typeof stageUniforms.earthRadius === "number"
      ? stageUniforms.earthRadius
      : LENS_FLARE_WGS84_MAX_RADIUS;
  // Eye-space earth centre = view matrix translation column.
  const ecx = view[12] + earthRadius * 1.5;
  const ecy = view[13];
  const ecz = view[14];
  const px = proj[0] * ecx + proj[4] * ecy + proj[8] * ecz + proj[12];
  const pw = proj[3] * ecx + proj[7] * ecy + proj[11] * ecz + proj[15];
  if (pw !== 0 && isFinite(pw)) {
    frame.earthEdgeAbsX = Math.abs(px / pw);
  }
}
