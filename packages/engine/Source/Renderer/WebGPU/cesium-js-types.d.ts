/**
 * Ambient type declarations for CesiumJS JavaScript modules consumed by
 * WebGPU TypeScript files. These declarations allow WebGPU TS code to
 * reference FrameState, UniformState, DrawCommand, etc. with proper
 * types instead of `any`.
 *
 * NOTE: These are MINIMAL interfaces — they expose only what the WebGPU
 * renderer actually reads. The full JS classes have many more properties.
 * Add fields here as the WebGPU code touches new parts of the JS API.
 *
 * To update: grep for `as any` in the WebGPU directory, check what
 * property is being accessed, and add it to the appropriate interface.
 */

// ─── Opaque branded types ────────────────────────────────────────────────
// For CesiumJS objects that WebGPU code passes through without accessing
// internals. Branded unknowns prevent accidental property access while
// remaining assignable from the real JS classes.

// Pass-through types: WebGPU code receives these from JS but doesn't
// access their internals. We use `object` (not `Record<string, unknown>`)
// because `Record` requires an explicit index signature that JS classes
// don't have. `object` is assignable from any class instance while still
// preventing primitive assignment. Property access requires explicit
// narrowing via `as` casts, which is the correct behavior for opaque
// cross-language boundaries.
type CesiumOpaqueObject = object;
type CesiumOpaqueTexture = CesiumOpaqueObject;
// Framebuffer is one of: WebGPU render-target wrapper (method-based),
// legacy WebGL Framebuffer.js (field-based), WebGPU pick FBO (direct GPU
// texture refs), or a raw GPUTexture. Every member is optional so the
// type still accepts any pass-through JS object, but narrowing via
// `typeof fb.getColorTexture === "function"`, `fb._colorTextures`, or
// `fb._isWebGPUPickFBO` works directly without `as unknown as` casts.
// When adding a fifth framebuffer shape, extend this intersection rather
// than casting around it at the call site.
type CesiumOpaqueFramebuffer = Partial<WebGPURenderTargetLike> & {
  _colorTextures?: CesiumTextureWithSource[];
  destroy?(): void;
  // WebGPU pick FBO marker + fields (see WebGPUPickFramebuffer.ts)
  _isWebGPUPickFBO?: boolean;
  colorTexture?: GPUTexture | null;
  depthTexture?: GPUTexture | null;
  colorView?: GPUTextureView;
  depthView?: GPUTextureView;
  width?: number;
  height?: number;
  // Snap FBO marker and payload attachment; see
  // `WebGPUSnapFramebuffer.ts`. A snap FBO also sets `_isWebGPUPickFBO`: its
  // occluder phase IS the ordinary pick pass, and the snap marker is what
  // upgrades `executePickPass` to the two-phase (occluder, payload) schedule.
  _isWebGPUSnapFBO?: boolean;
  snapColorView?: GPUTextureView;
  snapColorFormat?: GPUTextureFormat;
};
type CesiumOpaqueVertexArray = CesiumOpaqueObject;
type CesiumOpaqueShaderProgram = CesiumOpaqueObject;
type CesiumOpaqueShaderSource = CesiumOpaqueObject;
type CesiumOpaqueRenderState = CesiumOpaqueObject;
// Frustum culling volume with the six world-space planes Cesium's
// `CullingVolume` exposes. Previously typed as `CesiumOpaqueObject`
// which made `.planes` a type error even though it's a well-known
// public property. Typing it explicitly unblocks point-cloud + occlusion
// culling paths without pulling in the full Core type.
interface CesiumOpaqueCullingVolume {
  // Six Cartesian4 planes: (n.xyz = outward-facing unit normal,
  // w = -distance from world origin along the normal). Order is
  // near, far, left, right, top, bottom per `CullingVolume.planes`.
  planes: ReadonlyArray<CesiumCartesian4>;
}
type CesiumOpaqueJulianDate = CesiumOpaqueObject;
type CesiumOpaqueMapProjection = CesiumOpaqueObject;
type CesiumOpaqueTerrainProvider = CesiumOpaqueObject;
type CesiumOpaqueSampler = CesiumOpaqueObject;

// ─── Math types (minimal) ────────────────────────────────────────────────

interface CesiumCartesian2 {
  x: number;
  y: number;
  clone(result?: CesiumCartesian2): CesiumCartesian2;
  equals(right?: CesiumCartesian2): boolean;
  equalsEpsilon(
    right?: CesiumCartesian2,
    relativeEpsilon?: number,
    absoluteEpsilon?: number,
  ): boolean;
}

interface CesiumCartesian3 {
  x: number;
  y: number;
  z: number;
  clone(result?: CesiumCartesian3): CesiumCartesian3;
  equals(right?: CesiumCartesian3): boolean;
  equalsEpsilon(
    right?: CesiumCartesian3,
    relativeEpsilon?: number,
    absoluteEpsilon?: number,
  ): boolean;
}

interface CesiumCartesian4 {
  x: number;
  y: number;
  z: number;
  w: number;
}

interface CesiumColor {
  red: number;
  green: number;
  blue: number;
  alpha: number;
  // Cartesian4-compatible aliases (Color is used as vec4 in some paths)
  x?: number;
  y?: number;
  z?: number;
  w?: number;
  clone(result?: CesiumColor): CesiumColor;
  equals(right?: CesiumColor): boolean;
  equalsEpsilon(right?: CesiumColor, epsilon?: number): boolean;
  toCssColorString(): string;
  toCssHexString(): string;
  toRgba(): number;
  toBytes(result?: number[]): number[];
  withAlpha(alpha: number, result?: CesiumColor): CesiumColor;
  brighten(magnitude: number, result: CesiumColor): CesiumColor;
  darken(magnitude: number, result: CesiumColor): CesiumColor;
}

// ─── Ellipsoid ──────────────────────────────────────────────────────────

interface CesiumEllipsoid {
  radii: CesiumCartesian3;
  radiiSquared: CesiumCartesian3;
  radiiToTheFourth: CesiumCartesian3;
  oneOverRadii: CesiumCartesian3;
  oneOverRadiiSquared: CesiumCartesian3;
  minimumRadius: number;
  maximumRadius: number;
  geocentricSurfaceNormal(
    cartesian: CesiumCartesian3,
    result?: CesiumCartesian3,
  ): CesiumCartesian3;
  geodeticSurfaceNormal(
    cartesian: CesiumCartesian3,
    result?: CesiumCartesian3,
  ): CesiumCartesian3;
  cartographicToCartesian(
    cartographic: { longitude: number; latitude: number; height: number },
    result?: CesiumCartesian3,
  ): CesiumCartesian3;
  scaleToGeodeticSurface(
    cartesian: CesiumCartesian3,
    result?: CesiumCartesian3,
  ): CesiumCartesian3 | undefined;
}

/**
 * Column-major 9-element matrix — structurally compatible with the real
 * `Matrix3` class (`packages/core/Source/Matrix3.js:62`, numeric-indexed
 * 0..8 slots assigned in the constructor). Index = column × 3 + row, the same
 * convention `Matrix4` uses. No `length`: `Matrix3` instances do not carry one.
 */
interface CesiumMatrix3 {
  [index: number]: number;
}

/**
 * Column-major 16-element matrix — structurally compatible with the real
 * `Matrix4` class (plain ES6 class with numeric-indexed 0..15 slots).
 * NOTE: Matrix4 is NOT a Float64Array subclass; using an interface (not
 * a Float64Array intersection) so assignments from real `Matrix4`
 * instances type-check without casts.
 */
interface CesiumMatrix4 {
  readonly length: 16;
  [index: number]: number;
  0: number;
  1: number;
  2: number;
  3: number;
  4: number;
  5: number;
  6: number;
  7: number;
  8: number;
  9: number;
  10: number;
  11: number;
  12: number;
  13: number;
  14: number;
  15: number;
  clone(result?: CesiumMatrix4): CesiumMatrix4;
  equals(right?: CesiumMatrix4): boolean;
  equalsEpsilon(right?: CesiumMatrix4, epsilon?: number): boolean;
}

interface CesiumBoundingRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CesiumBoundingSphere {
  center: CesiumCartesian3;
  radius: number;
  boundingSphere?: CesiumBoundingSphere;
}

interface CesiumRectangle {
  west: number;
  south: number;
  east: number;
  north: number;
  width: number;
  height: number;
}

// ─── Post-process stage types ───────────────────────────────────────────

interface CesiumPostProcessStage {
  enabled: boolean;
  type?: number;
  // PostProcessStage uniforms are user-provided and structurally
  // polymorphic: numeric scalars (`intensity`, `sigma`, `threshold`),
  // string discriminators (`algorithm`: `"gtao" | "hbao"`), and
  // booleans (`glowOnly`, `ambientOcclusionOnly`). Consumers narrow
  // per-uniform via `as number ?? default` (numeric reads) or by
  // typed string-literal checks (discriminators). Direct
  // `Record<string, number>` would block the AO algorithm path
  // from compiling.
  uniforms?: Record<string, number | string | boolean | undefined>;
}

interface CesiumPostProcessStageCollection {
  bloom: CesiumPostProcessStage;
  ambientOcclusion: CesiumPostProcessStage;
  fxaa: CesiumPostProcessStage;
  _tonemapping: CesiumPostProcessStage;
  _tonemappingType: number;
  _depthOfField: CesiumPostProcessStage;
  _activeStagesChanged: boolean;
  length: number;
  /** Sidecar WebGPU cache attached by WebGPUPostProcessStageCollection —
   *  tracks which stages are enabled / initialized on the WebGPU pipeline. */
  _webgpuCache?: import("./WebGPUPostProcessStageCollection.js").PostProcessCache;
  get(index: number): CesiumPostProcessStage;
}

// ─── Weather ────────────────────────────────────────────────────────────

interface CesiumWeatherConfig {
  /** Owner of the camera-relative precipitation simulation. */
  view?: object;
  enabled: boolean;
  type: string | number;
  intensity: number;
  windSpeed: number;
  windDirection: CesiumCartesian3;
  maxParticles: number;
  particleLifetime: number;
  particleSize: number;
  turbulence: number;
  spawnRadius: number;
  groundAltitude: number;
  humidity: number;
  // Optional data-driven extras. `densityScale`, at least 1, multiplies the
  // effective particle density, so heavy precipitation means lower visibility
  // and denser particles; `snowCover`, 0 to 1, is the time-integrated ground
  // snow-cover scalar. Both are optional and the renderer applies `?? 1` and
  // `?? 0`, so a config that omits them behaves as if they were absent.
  densityScale?: number;
  snowCover?: number;
  cloudBaseMeters?: number;
}

// ─── Environment state ──────────────────────────────────────────────────

interface CesiumEnvironmentState {
  originalFramebuffer: CesiumOpaqueFramebuffer | undefined;
  clearGlobeDepth: boolean;
  useDepthPlane: boolean;
  useGlobeDepthFramebuffer: boolean;
  useOIT: boolean;
  usePostProcess: boolean;
  usePostProcessSelected: boolean;
  useInvertClassification: boolean;
  renderTranslucentDepthForPick: boolean;
  useWebVR: boolean;
  // Gates the G-buffer producer and its downstream consumers: SSAO, SSR and
  // clustered lighting.
  useDeferredLighting?: boolean;
}

// ─── Globe translucency state ───────────────────────────────────────────

interface CesiumGlobeTranslucencyState {
  translucent: boolean;
  useDepthPlane: boolean;
}

// ─── FrameState ──────────────────────────────────────────────────────────

interface CesiumFrameStatePasses {
  render: boolean;
  pick: boolean;
  pickVoxel: boolean;
  depth: boolean;
  postProcess: boolean;
  offscreen: boolean;
  // Pick variant routing. Set by `Scene.pickHover()` and `pickPrecise()`
  // before invoking the pick render, and read by `selectCommandVariant` to
  // choose between the default, hover (dithered) and precise (two-pass) pick
  // command derivations. Undefined or `"default"` routes to `pickCommand`.
  pickMode?: "default" | "hover" | "precise";
  // True while the current pick mini-frame is a snapping pass
  // (`Scene.snap`). Only ever true while `pick` is also true. Set
  // by `Picking.pickBegin` from `Snapping.snap`'s `{ snap: true }` option and
  // cleared in `pickEnd`. Read by the model feature renderer (to materialize
  // the snap draw command) and by `WebGPUSceneRendererPickPass`.
  snap?: boolean;
}

interface CesiumFrameStateFog {
  configuredEnabled: boolean;
  enabled: boolean;
  renderable: boolean;
  density: number | undefined;
  visualDensityScalar: number | undefined;
  sse: number | undefined;
  minimumBrightness: number | undefined;
  offset: number | undefined;
}

interface CesiumFrameState {
  context: CesiumGraphicsContext;
  graphicsContext: CesiumGraphicsContext;
  commandList: CesiumAnyDrawCommand[];
  panoramaCommandList: CesiumAnyDrawCommand[];
  /**
   * Count of draws a producer wanted to emit this frame and could not because
   * a resource was not ready. Reset per frame by `Scene.updateFrameState`.
   */
  commandsDeferred: number;
  shadowMaps: CesiumShadowMap[];
  mode: number;
  morphTime: number;
  frameNumber: number;
  newFrame: boolean;
  time: CesiumOpaqueJulianDate;
  mapProjection: CesiumOpaqueMapProjection;
  camera: CesiumCamera | undefined;
  cameraUnderground: boolean;
  useCascadedShadowMaps: boolean;
  /**
   * Whether cascades 2 and 3 may reuse their last depth layer on frames their
   * amortized schedule skips. Published by `Scene.updateFrameState`; false
   * whenever `useCascadedShadowMaps` is false.
   */
  amortizeFarShadowCascades: boolean;
  globeVisible: boolean;
  globeTranslucencyState: CesiumGlobeTranslucencyState | undefined;
  cullingVolume: CesiumOpaqueCullingVolume;
  maximumScreenSpaceError: number | undefined;
  pixelRatio: number;
  passes: CesiumFrameStatePasses;
  /** True when a pick pass is collecting metadata rather than object IDs.
   *  Set by Picking.js for metadata-picking render cycles. */
  pickingMetadata: boolean;
  afterRender: Array<() => boolean | undefined>;
  scene3DOnly: boolean;
  creditDisplay?: unknown;
  fog: CesiumFrameStateFog;
  atmosphere:
    | {
        hueShift: number;
        saturationShift: number;
        brightnessShift: number;
        // Scattering terms (Scene/Atmosphere.js) — read by the dynamic
        // environment-map sky fill so its IBL source tracks the same
        // per-scene atmosphere as the visible SkyAtmosphere + WebGL IBL.
        lightIntensity?: number;
        rayleighCoefficient?: CesiumCartesian3;
        rayleighScaleHeight?: number;
        mieCoefficient?: CesiumCartesian3;
        mieScaleHeight?: number;
        mieAnisotropy?: number;
        dynamicLighting?: number;
      }
    | undefined;
  atmosphericConditions:
    | {
        fogDensity?: number;
        volumetricFog?: {
          enabled: boolean;
          density?: number;
          scatteringCoefficient?: number;
          maxDistance?: number;
          heightFalloff?: number;
          falloff?: number;
          quality?: string;
          fogAlbedo?: { r: number; g: number; b: number };
          fogAnisotropy?: number;
          ambientStrength?: number;
          enableScatteringOcclusion?: boolean;
          // Opt-in sky-LUT / IBL fog ambient. The default false keeps the
          // flat-constant ambient.
          iblAmbient?: boolean;
          // Opt-in temporal reprojection and blue-noise jitter accumulation
          // for the froxel integrate pass. The default false skips the
          // resolve pass and the history blend.
          temporal?: boolean;
          // Opt-in high-fidelity cloud shadow in fog. When true, and when
          // `globe.cloudCastShadows` is on, the fog scattering pass samples
          // the procedural cloud renderer's beer shadow map instead of the
          // cheap one-sample local-fbm `sampleCloudShadow`. The default false
          // keeps the local-fbm path.
          cloudShadowHiFi?: boolean;
          // Opt-in crepuscular cloud god rays (altitude-gated hi-fi cloud
          // shadows + sub-cloud haze confinement + in-cloud immersion vapor).
          cloudGodRays?: boolean;
          // Opt-in lean froxel resolve: a six-neighbour history clamp and a
          // skip of slices with negligible optical depth. The default false
          // reads all twenty-six neighbours and integrates every slice.
          leanTemporalResolve?: boolean;
          // Opt-in multiple-scattering octaves in the fog
          // light-scattering pass. When true AND `msOctaves` > 1, the in-scatter
          // sun/moon term is replaced by a Frostbite multi-octave sum so a dense
          // mist reads as a lit volume. Default false (or octaves 1) keeps the
          // single-scatter term byte-identical.
          multiScatter?: boolean;
          // Number of MS octaves (renderer-clamped to [1, 8]). 1 == single-
          // scatter (parity). Only consumed when `multiScatter` is true.
          msOctaves?: number;
          // Opt-in: measure the base height fog from the ellipsoid surface
          // instead of the inscribed sphere, removing an 8.5x
          // latitude-dependent density error. The default false packs a 0.0
          // datum, which the shader subtracts bit-exactly.
          surfaceRelativeAltitude?: boolean;
          // Opt-in: `quality: "auto"` picks the froxel grid from the device's
          // limits. The default false resolves "auto" to the low grid.
          autoQualityFromDeviceLimits?: boolean;
        };
        lighting?: {
          enabled?: boolean;
          moonIntensity?: number;
          // Earth's shadow on the lunar disc, and the moonlight dimming that
          // rides with it. Default on; the false position withholds both.
          enableLunarEclipse?: boolean;
        };
        varyingAtmosphereDensity?:
          | number
          | { enabled?: boolean; noiseScale?: number; noiseStrength?: number };
        weather?: CesiumWeatherConfig;
        // Unified atmospheric-effects hierarchy. `effects.groundFog` feeds
        // the WebGPU froxel fog renderer as a near-surface mist density
        // boost; the other leaves are consumed by their own backends, with
        // shimmer going to the heat-shimmer post-process.
        effects?: {
          auto?: boolean;
          groundFog?: { enabled?: boolean; intensity?: number };
        };
      }
    | undefined;
  verticalExaggeration: number;
  verticalExaggerationRelativeHeight: number;
  shadowState: {
    shadowsEnabled: boolean;
    // True when at least one shadow-casting LIGHT source is present
    // (as opposed to analytical shadow passes). Gating receive-side
    // logic on this flag matches Scene.js:4344 / OIT.js. Declared
    // separately from `shadowsEnabled` because analytical shadows
    // (e.g. debug picking) can be active without a light source.
    lightShadowsEnabled: boolean;
    shadowMaps: CesiumShadowMap[];
    lightShadowMaps: CesiumShadowMap[];
    nearPlane: number;
    farPlane: number;
  };
  splitPosition: number;
  backgroundColor: CesiumColor | undefined;
  light:
    | { direction?: CesiumCartesian3; color?: CesiumColor; intensity?: number }
    | undefined;
  lights:
    | Array<{
        direction?: CesiumCartesian3;
        color?: CesiumColor;
        intensity?: number;
      }>
    | undefined;
  useLogDepth: boolean;
  /**
   * Canonical per-frame mirror of `scene.taaEnabled`, published by
   * `Scene.updateFrameState`. Velocity-emission gates in
   * every WebGPU feature renderer read this flag, never
   * `frameState.scene`, which does not exist at runtime.
   */
  taaEnabled: boolean;
  /**
   * Canonical per-frame mirror of `scene.snapshotMode`, published by
   * `Scene.updateFrameState`, for the same reason as `taaEnabled`. A renderer
   * registering snapshot freezables reads this, never `frameState.scene`.
   */
  snapshotMode?: CesiumScene["snapshotMode"];
  minimumTerrainHeight: number;
  invertClassification: boolean;
  // Gates the WebGPU G-buffer producer; the `scene.deferredLighting` flag
  // forwarded by `Scene.updateFrameState`.
  useDeferredLighting?: boolean;
  oceanFftActive?: boolean;
  oceanFftCoreRadiusM?: number;
  _globeSceneWaterTileProvider?: CesiumGlobeTileProvider;
  _globeSceneWaterFrame?: number;
  _oceanSceneWaterPrimitive?: CesiumOpaqueObject;
  _oceanSceneWaterFrame?: number;
  invertClassificationColor: CesiumColor | undefined;
  highDynamicRange: boolean;
  // Written by `Scene#unifiedLinearHdr`'s setter; absent or false keeps the
  // environmental effects after the tone map.
  unifiedLinearHdr?: boolean;
  sunDirectionWC: CesiumCartesian3;
  moonDirectionWC: CesiumCartesian3;
  /**
   * Per-view globe-shadow carrier. Geocentric directions and
   * inverse ranges keep the payload independent of terrain tile and capture
   * camera while preserving RTE precision in the fragment shader.
   */
  eclipseGlobeShadow?: {
    revision: number;
    sunDirectionAndInvRange: CesiumCartesian4;
    moonDirectionDeltaAndInvRange: CesiumCartesian4;
    params: CesiumCartesian4;
    params2: CesiumCartesian4;
  };
  moonPhaseFraction: number;
  // Per-frame zenith atmospheric transmittance for
  // the starfield (published by StarField.update). Undefined when the effect
  // is disabled (atmosphere hidden / from orbit).
  starZenithTransmittance?: CesiumCartesian3 | undefined;
  // Angular solar-glare star washout, resolved once per frame by
  // `Scene.updateEnvironment` (`Scene/SolarGlareAppearance.js`) and read by
  // both star paths on both backends. Undefined when the environment is not
  // drawn.
  solarGlareAppearance?:
    | {
        enabled: boolean;
        strength: number;
        angularCore: number;
        pedestal: number;
        support: number;
        sunDirectionTeme: CesiumCartesian3;
      }
    | undefined;
  // Per-frame RGB transmittance along the camera→sun
  // ray (published by Sun.update). Undefined when the effect is disabled.
  sunAtmosphereExtinction?: CesiumCartesian3 | undefined;
  // Per-frame Sun alpha co-fade derived from the strongest surviving channel
  // of sunAtmosphereExtinction (published by Sun.update).
  sunAtmosphereAlpha?: number | undefined;
  deltaTime: number;
  brdfLutGenerator: import("../GraphicsContext.js").Renderable | undefined;
  // Debug flags
  debugShowFrustums: boolean;
  debugShowDepthAsColor: boolean;
  debugShowCommands: boolean;
  debugShowImageryProbe: boolean;
  debugShowImageryLayer: boolean;
  debugShowGlobeWireframe: boolean;
  debugShowTriangulation: boolean;
  debugShowTerrainLOD: boolean;
  debugShowTerrainNormals: boolean;
  debugDepthAsColorMode: number;
  debugDepthWindowMin: number;
  debugDepthWindowMax: number;
  debugDepthWindowTurbo: boolean;
}

// ─── Camera (minimal) ────────────────────────────────────────────────────

interface CesiumCamera {
  positionWC: CesiumCartesian3;
  positionCartographic: { longitude: number; latitude: number; height: number };
  directionWC: CesiumCartesian3;
  upWC: CesiumCartesian3;
  rightWC: CesiumCartesian3;
  frustum: {
    near: number;
    far: number;
    fov?: number;
    aspectRatio?: number;
    projectionMatrix?: CesiumMatrix4;
    getProjectionMatrix?: (
      clipSpaceConvention: import("@cesium/core").ClipSpaceConventionRecord,
    ) => CesiumMatrix4;
    getInfiniteProjectionMatrix?: (
      clipSpaceConvention: import("@cesium/core").ClipSpaceConventionRecord,
    ) => CesiumMatrix4;
    // Screen-space-error denominator (2 * tan(fovy / 2)
    // for perspective frustums). Consumed by the WebGPU voxel SSE refine
    // test, mirroring VoxelTraversal.js's screenSpaceErrorMultiplier.
    sseDenominator?: number;
  };
  viewMatrix: CesiumMatrix4;
  inverseViewMatrix: CesiumMatrix4;
  inverseViewProjection: CesiumMatrix4;
  setView(options: {
    destination?: CesiumCartesian3;
    // HeadingPitchRoll or Quaternion — pass-through to the JS side.
    orientation?: CesiumOpaqueObject;
  }): void;
}

// ─── UniformState ────────────────────────────────────────────────────────

interface CesiumUniformState {
  readonly frameState: CesiumFrameState | undefined;
  readonly view: CesiumMatrix4;
  readonly projection: CesiumMatrix4;
  readonly inverseProjection: CesiumMatrix4;
  readonly inverseView: CesiumMatrix4;
  /**
   * Inverse-transpose of the view matrix, used to transform plane
   * equations from world to eye space (plane `n_eye = view^-T · n_world`).
   * Computed lazily by `UniformState` — may be undefined until first
   * `update()`. Marked optional because upstream `UniformState.js` does
   * not declare the property at construction time; consumers handle the
   * undefined case via the `view`-only fallback path in
   * `WebGPUClippingPlaneCollection`.
   */
  readonly inverseViewTranspose?: CesiumMatrix4 | undefined;
  readonly viewProjection: CesiumMatrix4;
  readonly inverseViewProjection: CesiumMatrix4;
  /** Model-independent projection × rotation-only view for RTE reprojection. */
  readonly viewProjectionRelativeToEye: CesiumMatrix4;
  /**
   * Last frame's `viewProjection`, cloned before current-frame state is
   * written. Consumed by the TAA and motion-vector path.
   */
  readonly previousViewProjection: CesiumMatrix4;
  /** Previous frame's model-independent relative-to-eye view-projection. */
  readonly previousViewProjectionRelativeToEye: CesiumMatrix4;
  readonly normal: CesiumMatrix4;
  readonly modelView: CesiumMatrix4;
  readonly modelViewProjection: CesiumMatrix4;
  readonly modelViewProjectionRelativeToEye: CesiumMatrix4;
  readonly modelViewRelativeToEye: CesiumMatrix4;
  readonly inverseModelView: CesiumMatrix4;
  readonly encodedCameraPositionMCHigh: CesiumCartesian3;
  readonly encodedCameraPositionMCLow: CesiumCartesian3;
  /** Previous frame's world-space camera position for CPU-f64 deltas. */
  readonly previousCameraPosition: CesiumCartesian3;
  readonly sunDirectionEC: CesiumCartesian3;
  readonly sunDirectionWC: CesiumCartesian3;
  readonly sunPositionWC: CesiumCartesian3;
  readonly moonDirectionEC: CesiumCartesian3;
  readonly lightDirectionEC: CesiumCartesian3;
  readonly lightDirectionWC: CesiumCartesian3;
  readonly lightColor: CesiumCartesian3;
  readonly lightColorHdr: CesiumCartesian3;
  readonly eyeHeight: number;
  /**
   * `czm_eyeCartographic` — geodetic longitude (x) and latitude (y) in
   * radians and height (z) in metres of the eye. Only refreshed when the
   * camera has a cartographic position, in which case `.z` IS `eyeHeight`
   * (`UniformStateComputations.js:87-105`); stale otherwise.
   */
  readonly eyeCartographic: CesiumCartesian3;
  /**
   * `czm_eyeEllipsoidCurvature` — (prime-vertical, meridional) curvature of
   * the ellipsoid below the eye. Skipped entirely when the ellipsoid is not
   * one of revolution (`UniformStateComputations.js:157-170`).
   */
  readonly eyeEllipsoidCurvature: CesiumCartesian2;
  /**
   * `czm_eyeToEnu` — rotation from eye coordinates to the east-north-up frame
   * under the camera (`UniformStateComputations.js:155`).
   */
  readonly eyeToEnu: CesiumMatrix3;
  readonly fogDensity: number | undefined;
  readonly fogVisualDensityScalar: number | undefined;
  readonly fogMinimumBrightness: number | undefined;
  readonly currentFrustum: CesiumCartesian2;
  readonly entireFrustum: CesiumCartesian2;
  /**
   * `1 / log2((far - near) + 1)` for the current frustum — the per-frustum
   * log-depth factor (`czm_oneOverLog2FarDepthFromNearPlusOne`). Consumed by
   * the renderer-wide log-depth producers, including the collections and the
   * EllipsoidPrimitive and Vector3DTile classifiers.
   */
  readonly oneOverLog2FarDepthFromNearPlusOne: number;
  /**
   * Frame-stable log-depth encode frustum stash `[near, far]` — the full
   * camera frustum every renderer-wide log-depth producer must encode
   * against. Published by the globe camera-UB pack
   * (`WebGPUGlobeSurfaceCameraUB`) and by both frustum loops before any
   * per-slice `updateFrustum` remap
   * (`WebGPUSceneRendererFrustumState.publishLogDepthEncodeNearFar`); see
   * also `WebGPUDepthPlane.ts`. Absent or `null` only before the first
   * publication, on very early frames, where producers fall back to
   * `currentFrustum`.
   */
  readonly _logDepthEncodeNearFar?: Float32Array | null;
  /**
   * Frame-stable factor derived alongside `_logDepthEncodeNearFar`. General
   * primitive camera packs reuse it to avoid recalculating `Math.log2` for
   * every command. Absent only for early frames and legacy test doubles.
   */
  readonly _logDepthEncodeFactor?: number;
  readonly pixelRatio: number;
  readonly pass: number | undefined;
  readonly backgroundColor: CesiumColor;
  readonly splitPosition: number;
  readonly cameraPosition: CesiumCartesian3;
  readonly orthographicIn3D: boolean;
  readonly _context: CesiumGraphicsContext;
  readonly clipSpaceConvention: import("@cesium/core").ClipSpaceConventionRecord;
  viewport: CesiumBoundingRectangle;
  model: CesiumMatrix4;
  globeDepthTexture: CesiumOpaqueTexture | undefined;
  update(frameState: CesiumFrameState): void;
  updateCamera(camera: CesiumCamera): void;
  updateFrustum(frustum: { near: number; far: number }): void;
  updatePass(pass: number): void;
  setClipSpaceConvention(
    clipSpaceConvention: import("@cesium/core").ClipSpaceConventionRecord,
  ): void;
}

// ─── GraphicsContext (base) ──────────────────────────────────────────────

interface CesiumGraphicsContext {
  scheduleCloudResourceDestroy?(
    resource: { destroy(): void },
    onDestroyed: (success: boolean) => void,
  ): void;
  readonly id: string;
  readonly rendererType: string;
  readonly isWebGPU: boolean;
  readonly clipSpaceConvention: import("@cesium/core").ClipSpaceConventionRecord;
  readonly graphicsCapabilities: import("../GraphicsCapabilities.js").GraphicsCapabilitiesRecord;
  readonly limits: import("../GraphicsCapabilities.js").GraphicsCapabilitiesRecord;
  // Backend-agnostic predicates that Scene uses instead of `isWebGPU`.
  // Defaults (WebGL) live on `GraphicsContext`; WebGPU overrides both.
  readonly requiresSceneRenderer: boolean;
  readonly supportsTriangulationDebug: boolean;
  readonly renderBundleManager: { asFreezable?: () => unknown } | null;
  readonly uniformState: CesiumUniformState;
  readonly cache: SceneGlobalCache;
  readonly defaultTexture: CesiumOpaqueTexture;
  readonly stencilBuffer: boolean;
  readonly msaa: boolean;
  /** WebGPU-only: MSAA sample count of the scene framebuffer (1, 2, or 4).
   *  Feature-renderer pipelines that draw into the scene FB must set their
   *  `multisample.count` to this or the render pass rejects them with an
   *  attachment-state mismatch. `1` (or absent) on WebGL / before MSAA is
   *  configured. */
  readonly _msaaSamples?: number;
  /** WebGPU-only: renderer-wide log-depth master switch. Gate producer and
   *  consumer log-depth code on
   *  `isWebGPULogDepthActive(context, frameState)` (`WebGPULogDepth.ts`), not
   *  on this directly. Absent on WebGL. */
  readonly _logDepthWriteEnabled?: boolean;
  /** WebGPU-only: pick-fleet log-depth master switch, separate from the scene
   *  `_logDepthWriteEnabled`, because the pick mini-frame's shared depth
   *  attachment is all-or-nothing. Gate pick-path log-depth on
   *  `isWebGPUPickLogDepthActive(context, frameState)` (`WebGPULogDepth.ts`),
   *  not on this directly. Absent on WebGL. */
  readonly _pickLogDepthWriteEnabled?: boolean;
  readonly drawingBufferWidth: number;
  readonly drawingBufferHeight: number;
  readonly device?: GPUDevice | null;
  readonly canvas: { width: number; height: number };
  readonly _canvas?: { width: number; height: number } | null;
  readonly _device?: GPUDevice | null;
  readonly shaderCache?: CesiumShaderCache & {
    preprocessOnly?: (source: string, options?: { label?: string }) => string;
  };
  readonly _canvasFormat?: GPUTextureFormat;
  readonly presentationFormat?: GPUTextureFormat;
  /** WebGPU-only scene framebuffer color target (HDR-capable/MRT). */
  readonly scenePipelineFormat?: GPUTextureFormat;
  /** WebGPU-only byte-exact, single-sample object-ID pick color target. */
  readonly pickPipelineFormat?: GPUTextureFormat;
  readonly depthFormat?: GPUTextureFormat;
  useHardwareClipDistances?: boolean;
  /** WebGPU-only: opt-in flag selecting the hand-tuned f16 post-process
   *  shader variants. Default false. Only takes
   *  effect when the device also granted `shader-f16`
   *  (`hasFeature('shader-f16')`). Absent on WebGL. */
  useShaderF16?: boolean;
  /** WebGPU-only: check whether a device feature was granted (e.g.
   *  `'shader-f16'`). Absent on WebGL. */
  hasFeature?(featureName: string): boolean;
  /** WebGPU-only: lazy-initialized ring buffer for per-frame uniform
   *  uploads. Present as `object | null` on WebGPUContext; absent on
   *  WebGL Context. Touched eagerly by GlobeSurfaceRenderer to force
   *  construction. */
  readonly uniformAllocator?: object | null;
  /** WebGPU-only: context-owned model camera/light bind-group arena paired
   *  with `uniformAllocator`. Mutable arena state is never device-shared. */
  readonly modelCameraArena?: object | null;
  /** WebGPU-only: lazy-initialized GPU compute LOD processor for point
   *  clouds. `null` until first point cloud dispatches; absent on
   *  WebGL Context. Typed as `object | null` here (not
   *  `WebGPUPointCloudLODProcessorInstance`) to keep this file free of
   *  WebGPU-renderer imports — consumers cast to the real interface at
   *  the call site via an explicit `import type`. */
  readonly pointCloudLOD?: object | null;
  /**
   * Register work that must begin only after the current frame buffer has been
   * submitted (for example mapAsync on a frame-owned readback copy).
   */
  enqueueAfterFrameSubmit?(callback: (submitted: boolean) => void): boolean;
  /**
   * WebGPU-only: register a submit-owned lease against one exact active command
   * encoder. Unlike `enqueueAfterFrameSubmit`, this settles at intermediate
   * Scene2D/readback encoder rotations as well as at final frame submission.
   */
  enqueueAfterCommandEncoderSubmit?(
    encoder: GPUCommandEncoder,
    callback: (submitted: boolean) => void,
  ): boolean;
  /** WebGPU-only: lazy-initialized cascaded shadow map renderer.
   *  `null` until `scene.useCascadedShadowMaps` activates it; absent
   *  on WebGL Context. Same typing-boundary pattern as
   *  `pointCloudLOD` — consumers cast to the real interface at the
   *  call site. */
  readonly csmRenderer?: object | null;
  /** WebGPU-only: class constructor for compute command objects.
   *  Registered by WebGPUContext after PerformanceManager wires up
   *  compute dispatchers. Optional because WebGL has no analogue. */
  _computeCommandClass?: new (...args: unknown[]) => object;
  // Dynamic sidecar caches attached by effect renderers. Each effect
  // module defines and exports its own cache shape, and only its own
  // module reads or writes its slot — the cache owner stays the source
  // of truth. We reference the exported types via `import()` rather than
  // a top-level import so this ambient declaration file stays a script
  // (no `export` at top level) and its types remain globally visible.
  _ssrCache?: import("./WebGPUSSREffect.js").SSRCache;
  _cloudCache?: import("./WebGPUProceduralCloudRenderer.js").CloudCache;
  _weatherCache?: import("./WebGPUWeatherRenderer.js").WeatherCache;
  getOrCreateSampler?(descriptor: GPUSamplerDescriptor): GPUSampler;
  createRenderTarget?(options: {
    width: number;
    height: number;
    colorFormats?: GPUTextureFormat[];
    depthStencilFormat?: GPUTextureFormat;
    sampleCount?: number;
    label?: string;
  }): WebGPURenderTargetLike | null;
  /** WebGPU-only: lazy-instantiated central render-pipeline cache. Feature
   *  renderers should route their `device.createRenderPipeline()` calls
   *  through this cache (`getPipeline(descriptor)`) so identical
   *  descriptors dedupe across renderer instances. `null` on WebGL and
   *  before the WebGPU device exists. See `WebGPUContext.ts:3924`. */
  readonly webgpuPipelineCache?:
    import("./WebGPURenderPipelineCache.js").WebGPURenderPipelineCache | null;
  /** WebGPU-only: lazy-instantiated central compute-pipeline cache.
   *  Compute-pipeline consumers (Weather, VolumetricFog, AutoExposure,
   *  GPUCuller, PointCloudLODProcessor) route their
   *  `device.createComputePipeline()` calls through this cache so
   *  identical (name, layout, entryPoint) tuples dedupe across renderer
   *  instances. `null` on WebGL and before the WebGPU device exists. */
  readonly webgpuComputePipelineCache?:
    import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache | null;
  /** WebGPU-only: attach opt-in GPU timestamp queries to a render-pass
   *  descriptor. Returns the EXACT descriptor object (no allocation) unless
   *  `CesiumDebug.gpuPassCost(true)` armed the profiler for this frame, so
   *  wrapping a pass descriptor is free in production. Feature renderers that
   *  open their own render passes should route them through this so their cost
   *  appears in `context.timestampProfiler.getResults().passes`, keyed by the
   *  descriptor's `label`. Absent on WebGL. See `WebGPUContext.ts:2308`. */
  withRenderPassTimestamps?(
    descriptor: GPURenderPassDescriptor,
    fallbackName?: string,
  ): GPURenderPassDescriptor;
  /** Compute-pass counterpart to {@link withRenderPassTimestamps}. */
  withComputePassTimestamps?(
    descriptor: GPUComputePassDescriptor,
    fallbackName?: string,
  ): GPUComputePassDescriptor;
  getFeatureRenderer(key: number): CesiumFeatureRenderer | undefined;
  registerFeatureRenderer(key: number, renderer: CesiumFeatureRenderer): void;
  createPickId(
    object: import("../GraphicsContext.js").PickTarget,
    kind?: import("../GraphicsContext.js").PickKind,
  ): CesiumPickId;
  getObjectByPickColor(
    color: CesiumColor | number,
  ): import("../GraphicsContext.js").PickTarget | undefined;
  getPickResult(
    color: CesiumColor | number,
  ): import("../GraphicsContext.js").PickResult | undefined;
  log(level: string, message: string): void;
}

// ─── FeatureRenderer ────────────────────────────────────────────────────

interface CesiumFeatureRenderer {
  releaseView?(view: object): void;
  update?(...args: unknown[]): void;
  execute?(...args: unknown[]): void;
  render?(...args: unknown[]): void;
  composite?(...args: unknown[]): void;
  destroy?(): void;
  isDestroyed?(): boolean;
  /** ComputeInstanceCollection pickPosition:
   *  reconstruct a picked instance's world position. WebGPU reads it back from
   *  the GPU record buffer (one-frame-stale sync cache); WebGL2 re-runs the
   *  cpuKernel. Returns a Cartesian3 or undefined while cold/unavailable. */
  getInstanceWorldPosition?(...args: unknown[]): unknown;
  /** Lazy-construction pattern: some feature renderers register a
   *  `RendererClass` constructor that gets instantiated on first touch
   *  (or via `_warmUpPipelines`) and cached on `_instance`. */
  RendererClass?: new (ctx: CesiumGraphicsContext) => CesiumOpaqueObject;
  _instance?: CesiumOpaqueObject;
}

// ─── PickId ─────────────────────────────────────────────────────────────

interface CesiumPickId {
  object: import("../GraphicsContext.js").PickTarget;
  key: number;
  color: CesiumColor;
  destroy(): void;
}

// ─── DrawCommand ─────────────────────────────────────────────────────────

interface CesiumDrawCommand {
  boundingVolume: CesiumBoundingSphere | undefined;
  orientedBoundingBox: CesiumBoundingSphere | undefined;
  modelMatrix: CesiumMatrix4 | undefined;
  primitiveType: number;
  vertexArray: CesiumOpaqueVertexArray | undefined;
  count: number | undefined;
  offset: number;
  instanceCount: number;
  shaderProgram: CesiumOpaqueShaderProgram | undefined;
  uniformMap: Record<string, () => unknown> | undefined;
  renderState: CesiumOpaqueRenderState | undefined;
  framebuffer: CesiumOpaqueFramebuffer | undefined;
  pass: number | undefined;
  owner: import("./WebGPUDrawCommand.js").WebGPUCommandOwner | undefined;
  castShadows: boolean;
  receiveShadows: boolean;
  cull: boolean;
  occlude: boolean;
  sortKey: number;
  sortLayer: number;
  sortPriority: number;
  materialSortId: number;
  dirty: boolean;
  derivedCommands: Record<string, CesiumDrawCommand>;
  pickId: string | undefined;
  indexCount?: number;
  vertexCount?: number;
  // WebGL path: (context, passState). WebGPU path: (passEncoder). The
  // overload set covers both so WebGPUSceneRenderer / WebGPUContext can
  // forward the current `GPURenderPassEncoder` without a cast.
  execute(context: CesiumGraphicsContext, passState?: CesiumPassState): void;
  execute(passEncoder: GPURenderPassEncoder): void;
}

// ─── PassState ───────────────────────────────────────────────────────────

interface CesiumPassState {
  context: CesiumGraphicsContext;
  framebuffer: CesiumOpaqueFramebuffer | undefined;
  blendingEnabled: boolean | undefined;
  scissorTest:
    { enabled: boolean; rectangle: CesiumBoundingRectangle } | undefined;
  viewport: CesiumBoundingRectangle | undefined;
}

// ─── GlobeSurfaceTile ────────────────────────────────────────────────────

interface CesiumTerrainMesh {
  center: CesiumCartesian3;
  vertices: Float32Array | undefined;
  indices: Uint8Array | Uint16Array | Uint32Array | undefined;
  encoding: CesiumTerrainEncoding | undefined;
  indexCountWithoutSkirts: number | undefined;
  vertexCountWithoutSkirts?: number | undefined;
  minimumHeight?: number | undefined;
  maximumHeight?: number | undefined;
  _webgpuGeneration?: number;
}

interface CesiumTerrainEncoding {
  center: CesiumCartesian3;
  matrix: CesiumMatrix4 | undefined;
  minimumHeight: number;
  maximumHeight: number;
  hasVertexNormals: boolean;
  hasWebMercatorT: boolean;
  // True when the terrain tile carries the true WGS84 geodetic
  // surface normal as an extra per-vertex attribute. When set, the
  // WebGPU pipeline adds the attribute at shaderLocation 2 with 12B
  // trailing stride, and the vertex shader consumes it via the
  // `GEODETIC_NORMAL` define. Source: `TerrainEncoding` in upstream
  // Cesium + `createVerticesFromQuantizedTerrainMesh.js:512`.
  hasGeodeticSurfaceNormals: boolean;
  quantization: number;
  stride: number;
}

interface CesiumGlobeSurfaceTile {
  imagery: CesiumTileImagery[];
  boundingSphere3D: CesiumBoundingSphere;
  waterMaskTexture: CesiumOpaqueTexture | undefined;
  waterMaskTranslationAndScale: CesiumCartesian4;
  terrainData: CesiumOpaqueObject;
  vertexArray: CesiumOpaqueVertexArray | undefined;
  tileBoundingRegion:
    | {
        boundingSphere?: CesiumBoundingSphere;
        boundingVolume?: CesiumBoundingSphere;
      }
    | undefined;
  mesh: CesiumTerrainMesh | undefined;
  fill: { mesh: CesiumTerrainMesh | undefined } | undefined;
  center: CesiumCartesian3 | undefined;
  renderedMesh: CesiumTerrainMesh | undefined;
  surfaceShader: CesiumOpaqueShaderProgram | undefined;
  isClipped: boolean;
  clippedByBoundaries: boolean;
  data: CesiumOpaqueObject;
  /**
   * The tile's baked clamped vector-polyline data
   * (`VectorPipeline`'s `VectorTileData`), or undefined when nothing is
   * draped here. Opaque at this boundary: the globe renderer only forwards it
   * to `resolveVectorTileBuffer`, which reads the backend-owned
   * `rendererResources` slot.
   */
  vectorData: CesiumOpaqueObject | undefined;
}

interface CesiumTileImagery {
  readyImagery:
    | {
        imageryLayer:
          | {
              alpha: number;
              brightness: number;
              contrast: number;
              saturation: number;
              split: number;
              nightAlpha: number;
              dayAlpha: number;
              show: boolean;
            }
          | undefined;
        texture: CesiumOpaqueTexture | undefined;
        textureWebGL: CesiumOpaqueTexture | undefined;
        image: HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined;
        rectangle: CesiumRectangle | undefined;
        state: number;
        _webgpuReprojectedTexture: GPUTexture | undefined;
        _webgpuMercatorTexture: GPUTexture | undefined;
      }
    | undefined;
  textureTranslationAndScale: CesiumCartesian4 | undefined;
  textureCoordinateRectangle: CesiumCartesian4 | undefined;
  texCoordsRectangle: CesiumCartesian4 | undefined;
  useWebMercatorT: boolean;
}

// ─── ShadowMap ───────────────────────────────────────────────────────────

interface CesiumShadowMap {
  enabled: boolean;
  softShadows: boolean;
  darkness: number;
  size: number;
  readonly isPointLight: boolean;
  readonly outOfView: boolean;
  /** Shadow map matrix — CesiumMatrix4 in the single-map case, Float32Array
   *  for CSM cascade swapping (which stores cascade VPs as Float32Array). */
  _shadowMapMatrix: CesiumMatrix4 | Float32Array | undefined;
  _textureSize: CesiumCartesian2 | undefined;
  _primitiveBias:
    { depthBias: number; normalShadingSmooth: number } | undefined;
  _terrainBias: { depthBias: number; normalShadingSmooth: number } | undefined;
  _isPointLight: boolean;
  _lightDirectionEC: CesiumCartesian3;
  passes: CesiumShadowPass[];
  _webgpuCache: CesiumShadowMapWebGPUCache | undefined;
}

/** Minimal shape of a ShadowPass inside ShadowMap. */
interface CesiumShadowPass {
  commandList: CesiumAnyDrawCommand[];
}

/** Shape of the WebGPU sidecar cache on a ShadowMap. */
interface CesiumShadowMapWebGPUCache {
  depthTextureView?: GPUTextureView;
  [key: string]: unknown;
}

// ─── ImageBasedLighting ─────────────────────────────────────────────────

interface CesiumImageBasedLighting {
  imageBasedLightingFactor: CesiumCartesian2;
  sphericalHarmonicCoefficients: CesiumCartesian3[] | undefined;
  // Either the WebGL SpecularEnvironmentCubeMap instance, or the lightweight
  // WebGPU stand-in published by
  // `WebGPUImageBasedLighting.ensureWebGPUSpecularSource`. All fields optional
  // so both shapes assign without casts.
  _specularEnvironmentCubeMap:
    | {
        ready?: boolean;
        texture?: CesiumOpaqueTexture | undefined;
        maximumMipmapLevel?: number;
        _texture?: { _webgpuTexture?: { view?: GPUTextureView } };
        _version?: number;
        _maximumMipmapLevel?: number;
        url?: string;
        isDestroyed?: () => boolean;
        destroy?: () => void;
      }
    | undefined;
  _previousFrameNumber: number;
  _previousFrameContext: CesiumGraphicsContext | undefined;
  // WebGPU sidecar fields (set by WebGPUImageBasedLighting)
  _webgpuCache?: CesiumOpaqueObject;
  _webgpuSpecularView?: GPUTextureView;
  _webgpuDiffuseView?: GPUTextureView;
  _webgpuSampler?: GPUSampler;
  _webgpuSHBuffer?: GPUBuffer;
  _webgpuHasSH?: boolean;
  _webgpuMaxMipLevel?: number;
  _webgpuIBLFactor?: Float32Array | number;
  // Authored-KTX2 specular env-map sidecar state
  _specularEnvironmentMaps?: string;
  _webgpuSpecularKTX2Buffers?: unknown;
  _webgpuSpecularKTX2Loading?: boolean;
  _webgpuSpecularKTX2Failed?: boolean;
  _webgpuSpecularKTX2Url?: string;
  _webgpuSpecularKTX2RequestKey?: string;
  _webgpuSpecularVersion?: number;
  _webgpuSpecularCube?: {
    destroy(): void;
    maximumMipmapLevel: number;
    _webgpuTexture: { view: GPUTextureView };
  };
}

// ─── Imagery (readyImagery sub-object) ──────────────────────────────────

interface CesiumReadyImagery {
  imageryLayer:
    | {
        alpha: number;
        brightness: number;
        contrast: number;
        saturation: number;
        split: number;
        nightAlpha: number;
        dayAlpha: number;
        show: boolean;
      }
    | undefined;
  texture: CesiumOpaqueTexture | undefined;
  textureWebGL: CesiumOpaqueTexture | undefined;
  image: HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined;
  rectangle: CesiumRectangle | undefined;
  state: number;
  key?: string;
  x?: number;
  y?: number;
  level?: number;
  _webgpuReprojectedTexture?: GPUTexture;
  _webgpuMercatorTexture?: GPUTexture;
  // Renderer-registered cleanup that drops this imagery's WebGPU
  // texture-cache entries on eviction (Imagery.releaseReference) so a
  // re-created same-key imagery never serves a cached view of a freed
  // GPUTexture. Set by WebGPUGlobeSurfaceTextures.getOrCreateImageryTexture.
  _webgpuTextureCacheCleanup?: () => void;
  _source?: CesiumOpaqueObject;
}

// ─── BrdfLutGenerator / DynamicEnvironmentMapManager ────────────────────

interface CesiumObjectWithWebGPUCache {
  _webgpuCache?: CesiumOpaqueObject;
  [key: string]: unknown;
}

// ─── Scene ───────────────────────────────────────────────────────────────

interface CesiumScene {
  // Scene.js sets this debug switch and WebGL gates its depth plane on it; the
  // WebGPU environment-state path reads it for the same gate.
  debugSkipDepthPlane?: boolean;
  /**
   * User-set opt-in: make the god-ray effect cloud-aware, so the volumetric
   * cloud pass publishes a transmittance mask for it. Read once per frame by
   * `WebGPUSceneRendererPostFrustumChain` (`cloudAwareRequested`), alongside
   * `godRayEffect.enabled`; absent or false, the chain never asks for the mask
   * and the frame is unchanged.
   *
   * The producer is the application: no engine code writes this by design, the
   * way an opt-in is meant to work. `scene.godRayCloudAware` is a published
   * name, and `webgpu-cloud-godray-current-mask-order.spec.mjs` pins the
   * ordering. Declared here — rather than reached through a local structural
   * cast — so the chain's read is typed. A public `@property` on `Scene.js`,
   * which is what a user-facing opt-in really wants, is still owed.
   */
  godRayCloudAware?: boolean;
  /**
   * Scene#requestRender. Optional here because the many partial scene fakes in
   * the specs would otherwise all have to grow it; every real Scene has it.
   */
  requestRender?: () => void;
  readonly frameState: CesiumFrameState;
  readonly context: CesiumGraphicsContext;
  readonly camera: CesiumCamera;
  readonly globe: CesiumGlobe | undefined;
  /**
   * Scene#ellipsoid getter (`options.ellipsoid ?? Ellipsoid.default`).
   * Threaded into the CSM ground-clamp so non-WGS84 globes solve against
   * their own radii.
   */
  readonly ellipsoid?: {
    readonly radii: CesiumCartesian3;
  };
  readonly mode: number;
  readonly postProcessStages: CesiumPostProcessStageCollection;
  readonly highDynamicRange: boolean;
  readonly taaEnabled: boolean;
  readonly useCascadedShadowMaps: boolean;
  /**
   * Optional user-tunable resolution (per side) for the cascaded shadow
   * atlas. Read lazily at CSM init time; changes after init require a
   * dispose + reinit to take effect.
   */
  readonly cascadedShadowMapResolution?: number;
  /**
   * Whether the CSM receive shaders soften cascade edges with a 3x3 PCF
   * box kernel. Read lazily at CSM init time.
   * Defaults to true when omitted.
   */
  readonly cascadedShadowMapSoftShadows?: boolean;
  /**
   * Whether the far cascades may reuse their last depth layer while this
   * frame's cascade box lies inside the one it was drawn with. Read every
   * frame through the frame state. Defaults to false when omitted.
   */
  readonly cascadedShadowMapAmortizeFarCascades?: boolean;
  readonly weather: CesiumWeatherConfig | undefined;
  readonly snapshotMode:
    | {
        enabled: boolean;
        isFrozen: boolean;
        registerFreezable(
          name: string,
          freezable: { freeze(): void; thaw(): void },
        ): void;
        unregisterFreezable(name: string): void;
      }
    | undefined;
  readonly debugCommandFilter:
    ((cmd: CesiumDrawCommand | CesiumAnyDrawCommand) => boolean) | undefined;
  _frameState: CesiumFrameState;
  _view: { frustumCommandsList?: CesiumFrustumCommands[] };
  _picking: {
    pick?(
      scene: CesiumScene,
      windowPosition: CesiumCartesian2,
    ): CesiumOpaqueObject | undefined;
    getPickDepth?(
      scene: CesiumScene,
      index: number,
    ): {
      getDepth?(x: number, y: number): number;
      update?(
        context: CesiumGraphicsContext,
        texture: CesiumOpaqueTexture,
      ): void;
    };
  };
  _context: CesiumGraphicsContext;
  _globe: CesiumGlobe | undefined;
  _alternateSceneRenderer: CesiumFeatureRenderer | undefined;
  _clearColorCommand: {
    color: CesiumColor;
    execute(context: CesiumGraphicsContext, passState: CesiumPassState): void;
  };
  _useOIT: boolean;
  _useWebVR: boolean;
  _globeTranslucencyState: CesiumGlobeTranslucencyState;
  _environmentState: CesiumEnvironmentState;
  _enableWeather: boolean;
  // Flat weather-particle config fields. The `atmosphericConditions.weather`
  // facade and the auto-master both write these; the environmental-effects
  // dispatch reads them to build the renderer's `CesiumWeatherConfig`.
  // `weatherType` is an index: 0 is rain through 3 for hail.
  enableWeather: boolean;
  weatherType: number;
  weatherIntensity: number;
  weatherWindSpeed: number;
  weatherWindDirection: { x: number; y: number; z?: number };
  // Data-driven precipitation extras pushed by
  // `applyAtmosphericConditions` when `effects.precipitation.dataDriven` is
  // set. Undefined on the manual and auto paths; the environmental-effects
  // dispatch reads them as `?? 0` and `?? 1`.
  weatherSnowCover?: number;
  weatherDensityScale?: number;
  weatherCloudBaseMeters?: number;
  _enableSSR: boolean;
  invertClassification: boolean;
  opaqueFrustumNearOffset: number;
  mapProjection: CesiumOpaqueMapProjection;
  ssrMaxDistance: number;
  ssrThickness: number;
  ssrMaxSteps: number;
  ssrStride: number;
  ssrReflectionStrength: number;
  ssrFresnelPower?: number;
}

// ─── Globe ───────────────────────────────────────────────────────────────

interface CesiumGlobe {
  show: boolean;
  depthTestAgainstTerrain: boolean;
  tileCacheSize: number;
  maximumScreenSpaceError: number;
  enableLighting: boolean;
  showWaterEffect: boolean;
  oceanNormalMapUrl: string;
  terrainProvider: CesiumOpaqueTerrainProvider;
  _surface: {
    _tileProvider?: CesiumGlobeTileProvider;
    _tilesToRender?: unknown[];
  };
  _ellipsoid: {
    maximumRadius: number;
    oneOverRadii: CesiumCartesian3;
    radii: CesiumCartesian3;
  };
  ellipsoid?: {
    maximumRadius: number;
    oneOverRadii: CesiumCartesian3;
    radii: CesiumCartesian3;
  };
  showGroundAtmosphere?: boolean;
  atmosphereRayleighScaleHeight?: number;
  atmosphereMieScaleHeight?: number;
  atmosphereRayleighCoefficient?: CesiumCartesian3;
  atmosphereMieCoefficient?: CesiumCartesian3;
  atmosphereMieAnisotropy?: number;
  atmosphereLightIntensity?: number;
  dynamicAtmosphereLighting?: boolean;
  // Cloud-unification epic slice 4B — the historical `globe.showProceduralClouds`
  // + ~49 `globe.cloud*` fields + `globe.weatherProvider` were REMOVED. The
  // WebGPU volumetric cloud deck is driven exclusively through the Scene/Globe
  // managed default {@link CloudCollection} (`globe.defaultCloudCollection`) — its
  // `.volumetric` {@link CloudVolumetrics} carries every former `cloud*` dial and
  // its exclusive `renderMode` (VOLUMETRIC === 1) is the single activation gate.
  // Consumers read it via local structural casts; not declared here to keep this
  // interface decoupled from Scene/CloudCollection.
}

// ─── CloudVolumetricsConfig ──────────────────────────────────────────────
//
// Structural config carrier for the WebGPU procedural and volumetric cloud
// renderer.
//
// `executeProceduralClouds` and `publishCloudIblCoverage` read config through
// this interface rather than off a `CesiumGlobe`, so the renderer can be driven
// by any object with the same field names and carries no `CesiumGlobe` type
// dependency. Field names are identical to those in
// `Scene/CloudVolumetrics.js`, which keeps the 136-float `CloudUniforms` packer
// and its roughly 50 read sites byte-locked to the source. Every field is
// optional because every read site applies a `?? default`. Expanded knobs —
// `cloudMultiDeck`, `cloudHighPrecision`, `cloudSpecies*`, the mammatus,
// feature and special groups, and the quality presets — are reached through
// local `config as unknown as {…}` casts inside the renderer.
//
// The config source is a `CloudCollection`-owned `CloudVolumetrics` snapshot,
// resolved by `_resolveVolumetricConfig()`.
interface CloudVolumetricsConfig {
  showProceduralClouds?: boolean;
  cloudContributesIBL?: boolean;
  cloudProgressiveStartup?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDistantDensityMoments?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSampledShape?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudReusePrimaryIntegral?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSingleDeckSpecialization?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; live GPU synoptic weather evolution. */
  cloudSynopticEvolution?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; synoptic evolution clock multiplier. */
  cloudSynopticTimeScale?: number;
  /** @experimental From `CloudVolumetrics#experimental`; orbital wind-tensor debug overlay mode (0..4). */
  cloudDebugWindTensor?: number;
  /** Internal flag forwarded by `CloudCollection._resolveVolumetricConfig`. */
  ownsSynopticWeatherSource?: boolean;
  cloudWeatherSeed?: string | number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialHlod?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialImpostor?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyJointDecks?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyWidth?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyHeightSamples?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyRowsPerFrame?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyHlodSteps?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyMinDistance?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialProxyImpostorRatio?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialOccupancy?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudSpatialOccupancyRefreshPages?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudWeatherVolumeBounds?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDensityCache?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDensityCacheSize?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDensityCacheCellSize?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDensityCacheUpdateSlices?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDensityCacheWindTolerance?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudPrimaryDensityCache?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudPrimaryDensityMinDistance?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudPrimaryDensityStrength?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDirectionalLighting?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowCache?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowSize?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowHalfExtent?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowRowsPerFrame?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowNearDistance?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudDeepShadowWindTolerance?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudContributionLighting?: boolean;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudLightingContributionThreshold?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudLightingMinSamples?: number;
  /** @experimental From `CloudVolumetrics#experimental`; may change without notice. */
  cloudLightingThinOpticalDepth?: number;
  cloudCoverage?: number;
  cloudDensity?: number;
  cloudLayerBottom?: number;
  cloudLayerTop?: number;
  cloudWindDirection?: { x?: number; y?: number };
  cloudWindSpeed?: number;
  cloudNoiseMorphology?: string;
  atmosphereLightIntensity?: number;
  cloudSilverLiningIntensity?: number;
  cloudWeatherMap?: boolean;
  cloudWeatherSeed?: string | number;
  cloudWeatherWorkers?: boolean;
  cloudWeatherInterpolation?: boolean;
  cloudWeatherTransitionSeconds?: number;
  cloudGeographicWind?: boolean;
  cloudWeatherChannelStrength?: number;
  cloudVerticalWeather?: boolean;
  cloudIndependentWeatherLayers?: boolean;
  cloudWeatherMaterials?: boolean;
  /** @experimental Use scene-time wrapped density phases for the managed synoptic material. */
  cloudOwnedMaterialClock?: boolean;
  /** @experimental Compile the measured low-tier march quality combination. */
  cloudFixedQualityMarch?: boolean;
  cloudRegionalVolume?: boolean;
  cloudPhaseForwardG?: number;
  cloudPhaseBackG?: number;
  cloudPhaseBlend?: number;
  cloudAmbientIntensity?: number;
  cloudErosionStrength?: number;
  cloudCurlAmplitude?: number;
  cloudCurlFrequency?: number;
  cloudAerialStrength?: number;
  cloudPuffSize?: number;
  cloudExposure?: number;
  cloudMsDecayScatter?: number;
  cloudMsDecayExtinction?: number;
  cloudMsDecayPhase?: number;
  cloudType?: number;
  cloudCastShadows?: boolean;
  cloudShadowCascades?: boolean;
  /** Material-clock request is backed by the collection-owned synoptic source. */
  ownedSynopticMaterial?: boolean;
  /** Current scene-time slice from the collection's bound, self-owned provider. */
  currentManagedWeatherPublication?: import("../../Scene/Weather/WeatherProvider.js").PackedWeatherPublication;
  prefetchManagedWeather?(
    width: number,
    height: number,
    isCurrent: () => boolean,
  ): void;
  weatherProvider?: {
    getPackedTexture(texW: number, texH: number): Uint8Array | null;
    readonly version: number;
    getSource?: import("../../Scene/Weather/WeatherProvider.js").default["getSource"];
    cloudTopRelief?: boolean;
    getRegionalFormation?: import("../../Scene/Weather/WeatherProvider.js").default["getRegionalFormation"];
    releaseRegionalFormation?: import("../../Scene/Weather/WeatherProvider.js").default["releaseRegionalFormation"];
    getRegionalCondensate?: import("../../Scene/Weather/WeatherProvider.js").default["getRegionalCondensate"];
    releaseRegionalCondensate?: import("../../Scene/Weather/WeatherProvider.js").default["releaseRegionalCondensate"];
    getRegionalCoverage?: import("../../Scene/Weather/WeatherProvider.js").default["getRegionalCoverage"];
    releaseRegionalCoverage?: import("../../Scene/Weather/WeatherProvider.js").default["releaseRegionalCoverage"];
    getPackedPublication?(
      texW: number,
      texH: number,
    ):
      | import("../../Scene/Weather/WeatherProvider.js").PackedWeatherPublication
      | null;
    getFlowField?():
      | import("../../Scene/Weather/CloudMaterialFlow.js").CloudMaterialFlowField
      | undefined;
    readonly isPreparing?: boolean;
    readonly lastError?: string | null;
  };
}

// ─── FrustumCommands ─────────────────────────────────────────────────────

interface CesiumFrustumCommands {
  commands: CesiumAnyDrawCommand[][];
  indices: number[];
  near: number;
  far: number;
}

// ─── GlobeSurfaceTileProvider ────────────────────────────────────────────

interface CesiumGlobeTileProvider {
  cartographicLimitRectangle: CesiumRectangle;
  clippingPlanes:
    | { enabled: boolean; length: number; unionClippingRegions?: boolean }
    | undefined;
  clippingPolygons: { enabled: boolean; length: number } | undefined;
  showWaterEffect: boolean;
  /**
   * Mirrored from `Globe.enableEnhancedOcean` each frame. Gates the enhanced
   * ocean styling branch of `computeEnhancedOcean`, through
   * `ShaderDefineHi.ENHANCED_OCEAN`; the default false selects the classic
   * WebGL-parity water. It does not gate the waves.
   */
  enableEnhancedOcean?: boolean;
  oceanNormalMap: CesiumOpaqueTexture | undefined;
  /**
   * Elapsed SCENE seconds the water-mask ocean's wave phase advances on,
   * resolved once per rendered frame by `Globe.beginFrame` and read by both
   * backends: WebGL as the `u_oceanWaveSeconds` uniform, WebGPU through the
   * tile uniform buffer's time slot (wrapped) and, unwrapped, the camera
   * buffer's `oceanWaveSeconds` lane the opt-in WATER_PROVIDER_PARITY classic
   * waves read.
   */
  oceanWaveSeconds?: number;
  /**
   * Set by `Globe.beginFrame` while a water classification provider (global,
   * lake, river or their composite) feeds the tile water masks; undefined at
   * defaults. Its presence selects the opt-in WATER_PROVIDER_PARITY ocean.
   */
  waterClassificationProvider?: unknown;
  /**
   * Mirrored raw from `Globe`, never pre-gated. `enableEnhancedOcean`
   * carries the enable; `WebGPUGlobeSurfaceTileUB` owns the encoding of "off"
   * and "unset" (`resolveGlobeTunable` / `GLOBE_UB_UNSET`). Optional because a
   * frame can be packed before `Globe.update()` has populated the provider.
   */
  oceanDeepColor?: CesiumColor;
  oceanFresnelPower?: number;
  /**
   * CLT-B2 — mirrored RAW from `Globe.enableNightLights`, and now actually READ
   * (by `WebGPUGlobeSurfaceTileUB`). It was write-only before this row, which
   * is why the off state had to be smuggled through `nightIntensity = 0.0` and
   * collided with the shader's "0 means use the default" sentinel.
   */
  enableNightLights?: boolean;
  /** CLT-B2 — mirrored RAW from `Globe.nightIntensity`; `0` means no emission. */
  nightIntensity?: number;
  oceanReflectivity?: number;
  oceanFoamThreshold?: number;
  oceanDarkening?: number;
  /**
   * Mirrored raw from `Globe.oceanCelestialReflection` and its three dials.
   * The enable travels separately from the values, as everywhere else on this
   * provider; `WebGPUGlobeSurfaceCameraUB` hands all four to the shared
   * resolver in `Scene/CelestialWaterReflection`, which owns what off means
   * (exact zeros across the whole tail).
   */
  oceanCelestialReflection?: boolean;
  oceanCelestialRoughness?: number;
  oceanCelestialSunIntensity?: number;
  oceanCelestialMoonIntensity?: number;
  oceanTideEnabled?: boolean;
  oceanTideExaggeration?: number;
  oceanTideCallback?: (
    positionWC: CesiumCartesian3,
    time: CesiumJulianDate,
  ) => number;
  oceanMeanSeaLevelPressure?: number;
  oceanVerticalDatum?: string;
  terrainProvider?: unknown;
  /**
   * The eight `water*` fields below are mirrored raw from `Globe.water` each
   * frame by `Globe.render` (`GlobeWater`'s quality preset, ROV lamp, relief
   * boost, emergence wetness, vessel wake, near-surface transparency and dive
   * depth). Optional because a frame can be packed before the first mirror, and
   * because `Globe` without a `water` facade never sets them.
   */
  waterQualityPreset?: string;
  waterSubmersibleLightEnabled?: boolean;
  waterSubmersibleLightIntensity?: number;
  waterBathymetricReliefBoost?: number;
  waterEmergenceWetness?: number;
  waterVesselWakeIntensity?: number;
  waterVesselWakeEmittersWired?: boolean;
  waterVesselWakeEmitters?: ReadonlyArray<{
    position?: CesiumCartesian3;
    positionWC?: CesiumCartesian3;
    headingRadians?: number;
    directionWC?: CesiumCartesian3;
    speedMps?: number;
    speed?: number;
    hullLengthM?: number;
    hullLength?: number;
    beamM?: number;
    beam?: number;
    intensity?: number;
    enabled?: boolean;
  }>;
  waterNearSurfaceTransparency?: number;
  waterDiveDepthMeters?: number;
  toroidalHydroClipmap?: {
    readonly isActive: boolean;
    readonly ringCount: number;
    readonly ringSizeTexels: number;
    readonly anyRingReady: boolean;
    readonly oceanOnly?: boolean;
    _gpuUploadActive?: boolean;
    drainPendingUploads(maxUploads?: number): ReadonlyArray<{
      ringIndex: number;
      dstX: number;
      dstY: number;
      width: number;
      height: number;
      hydroRgba: Uint8Array;
      bathyRgba: Uint8Array;
    }>;
    packUniformFloats(outFloats?: Float32Array, offset?: number): Float32Array;
  };
  flowAdvectionEnabled?: boolean;
  hydroFlowClipmap?: {
    readonly enabled: boolean;
    readonly version: number;
    readonly gpuByteLength: number;
    readonly anchorCurrentEastMps: number;
    readonly anchorCurrentNorthMps: number;
    readonly anchorTurbulence: number;
    readonly anchorSurfaceShiftM: number;
    isDestroyed(): boolean;
    getGpuBufferBytes(): Uint8Array;
    sampleAt(
      lonRad: number,
      latRad: number,
      result?: {
        uMps: number;
        vMps: number;
        surfaceShiftM: number;
        turbulence: number;
      },
    ): {
      uMps: number;
      vMps: number;
      surfaceShiftM: number;
      turbulence: number;
    };
  };
  oceanTideAtlas?: unknown;
  oceanHarmonicTideModel?: {
    evaluateHeight?: (
      time: CesiumJulianDate,
      lonRad: number,
      latRad: number,
    ) => number;
    equilibriumHeight?: (
      time: CesiumJulianDate,
      lonRad: number,
      gcLatRad: number,
    ) => number;
  };
  oceanTideModel?: {
    evaluateHeight?: (
      time: CesiumJulianDate,
      lonRad: number,
      latRad: number,
    ) => number;
  };
  _oceanPrimitive?: unknown;
  waterWakeSource?: unknown;
  oceanPrimitiveEnabled?: boolean;
  nightFadeOutDistance: number;
  nightFadeInDistance: number;
  hasWaterMask: boolean;
  enableLighting: boolean;
  /**
   * Sanitized per-frame mirror of `Globe.terminatorGlowStrength`. Zero is the
   * natural/parity identity and skips the optional shader work.
   */
  terminatorGlowStrength?: number;
  /**
   * Sanitized per-frame mirror of `Globe.nightDarkness`. One is the
   * multiplicative identity and leaves the surface color untouched.
   */
  nightDarkness?: number;
  translucencyEnabled: boolean;
  /**
   * HSB shift fields mirrored from `Globe.atmosphere{Hue,Saturation,
   * Brightness}Shift`. `Globe.update()` copies these onto the tile
   * provider each frame. Read by the terrain tile UB writer.
   */
  hueShift?: number;
  saturationShift?: number;
  brightnessShift?: number;
  /**
   * `Globe.baseColor` — the color rendered where no imagery is available
   * (WebGL `u_initialColor` / `_firstPassInitialColor`). Read by the
   * terrain tile UB writer.
   */
  baseColor?: CesiumColor;
  /**
   * The `VectorProvider` that bakes clamped vector geometry for this globe.
   * Only `antialias` is read here, and only to resolve the draped-polyline
   * coverage radius — the same field `GlobeSurfaceTileProviderRendering` reads
   * to select WebGL's `VECTOR_ANTIALIAS` shader define. Optional because a
   * frame can be packed before `Globe.update()` has populated the provider.
   */
  vectorProvider?: { antialias?: boolean };
  [key: string]: unknown;
}

// ─── ReadState (pick readback) ───────────────────────────────────────────

interface CesiumReadState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  framebuffer?: CesiumOpaqueFramebuffer;
}

// ─── Sidecar pattern ─────────────────────────────────────────────────────

interface CesiumObjectWithWebGPUCache {
  _webgpuCache?: CesiumOpaqueObject;
  show?: boolean;
  length?: number;
  modelMatrix?: CesiumMatrix4;
  // InvertClassification-specific fields
  _highlightColor?: CesiumColor;
  _enabled?: boolean;
  // GlobeTranslucencyState-specific fields
  _derivedCommandTypesToUpdate?: number[];
  _derivedCommandTypesToUpdateLength?: number;
  // PointCloud-specific fields
  _parsedContent?: { positions?: Float32Array; colors?: Float32Array } | null;
  _pointCloud?: {
    _parsedContent?: { positions?: Float32Array; colors?: Float32Array } | null;
  } | null;
  _pointsLength?: number;
  // GaussianSplat-specific fields
  _splatData?: ArrayBufferView | null;
  _renderResources?: { splatBuffer?: ArrayBufferView | null } | null;
  _splatCount?: number;
  // Cloud collection-specific fields
  _clouds?: Array<{
    position?: CesiumCartesian3;
    scale?: CesiumCartesian2;
    brightness?: number;
    slice?: number;
    color?: CesiumColor;
  }>;
  get?(index: number): CesiumObjectWithWebGPUCache | null;
  // Phase 0 dirty-consume — CloudCollection (and other collections) expose
  // `_consumeDirtyState()` so the WebGPU feature renderer can clear per-frame
  // dirty bookkeeping after capturing instance data.
  _consumeDirtyState?(): void;
  // Post-process stage collection fields
  bloom?: CesiumPostProcessStage;
  ambientOcclusion?: CesiumPostProcessStage;
  fxaa?: CesiumPostProcessStage;
  _tonemapping?: CesiumPostProcessStage;
  _tonemappingType?: number;
  _depthOfField?: CesiumPostProcessStage;
  _activeStagesChanged?: boolean;
  // Ellipsoid primitive-specific fields
  radii?: CesiumCartesian3;
  _oneOverEllipsoidRadiiSquared?: CesiumCartesian3;
  material?: {
    uniforms?: { color?: CesiumColor };
    isTranslucent?(): boolean;
  };
  // World transform (modelMatrix * translate(center)) + collection bounding
  // sphere, both computed by Scene/EllipsoidPrimitive.js BEFORE the WebGPU
  // feature-renderer branch (Scene Logic Extractor). The WebGPU renderer reads
  // `_boundingSphere` to set the command's per-frustum bounding volume so a
  // translucent shell isn't binned into (and blended once per) every frustum.
  _computedModelMatrix?: CesiumMatrix4;
  _boundingSphere?: {
    center: CesiumCartesian3;
    radius: number;
  };
}

// ─── Duck-typed command dispatch ─────────────────────────────────────────

interface CesiumAnyDrawCommand {
  /** Per-bind-group dynamic offsets from the camera arena; index = group,
   *  value = the offsets array passed to setBindGroup, undefined = none. */
  bindGroupDynamicOffsets?: Array<number[] | undefined>;
  /** Bounding sphere — typed loosely because JS-sourced DrawCommand
   *  instances have their `boundingVolume` inferred as `{}` from the
   *  untyped `options.boundingVolume` field. All sphere fields are
   *  optional here so both well-typed CesiumBoundingSphere values and
   *  loosely-typed JS values assign without casts; WebGPU readers check
   *  `bv.center` before dereferencing (see WebGPUSceneRenderer GPU
   *  culling path).
   *
   *  `distanceSquaredTo` is a method on Cesium's real `BoundingSphere`
   *  class — declaring it here as optional lets the WebGPU sort path
   *  call `bv.distanceSquaredTo(eye)` (with a null-guard first) without
   *  needing a cast. JS-sourced values that happen not to carry the
   *  method land in the null-guard branch. */
  boundingVolume?: {
    center?: CesiumCartesian3;
    radius?: number;
    boundingSphere?: { radius?: number };
    distanceSquaredTo?: (cartesian: {
      x: number;
      y: number;
      z: number;
    }) => number;
  };
  /** World transform the command was built with. On WebGL DrawCommand it
   *  drives uniform derivation; on WebGPU commands it is binning/sort
   *  metadata (the Gaussian-splat renderer's per-frame parity refresh
   *  writes it). */
  modelMatrix?: CesiumMatrix4;
  pass?: number;
  castShadows?: boolean;
  receiveShadows?: boolean;
  cull?: boolean;
  occlude?: boolean;
  /** Canonical backend-neutral command ordering fields. */
  sortLayer?: number;
  sortPriority?: number;
  materialSortId?: number;
  owner?: import("./WebGPUDrawCommand.js").WebGPUCommandOwner;
  execute?(...args: unknown[]): void;
  // WebGPU-specific rendering fields
  pipeline?: GPURenderPipeline;
  _pipeline?: GPURenderPipeline;
  _webgpuShaderType?: string;
  isWebGPUDrawCommand?: boolean;
  bindGroups?: GPUBindGroup[];
  vertexBuffers?: Array<GPUBuffer | { buffer: GPUBuffer; size: number }>;
  indexBuffer?: GPUBuffer | { buffer: GPUBuffer; size: number };
  indexCount?: number;
  indexFormat?: GPUIndexFormat;
  vertexCount?: number;
  instanceCount?: number;
  _blendEnabled?: boolean;
  _oitPipeline?: GPURenderPipeline;
  // Depth-write variant of the color pipeline. The
  // dispatcher (`WebGPUDrawCommand.execute`) swaps to it when
  // `depthForTranslucentClassification` is set on the command (flipped
  // by `Cesium3DTile.update` for translucent + Gaussian-Splat passes).
  // Lets the classifier sample the splat / translucent surface depth
  // instead of the geometry behind it.
  depthForTranslucentClassification?: boolean;
  classificationDepthPipeline?: GPURenderPipeline;
  clone?(): CesiumAnyDrawCommand;
  // Derived command override flags
  _depthOnly?: boolean;
  _colorWriteMask?: number;
  _depthWriteEnabled?: boolean;
  _logDepth?: boolean;
  _pickMode?: boolean;
  _pickColor?: number[];
  _hdrMode?: boolean;
  _colorTargetFormat?: GPUTextureFormat;
  _shadowMode?: boolean;
  _cullMode?: GPUCullMode;
  _depthBias?: number;
  _depthBiasSlopeScale?: number;
  _shaderCode?: string;
  _pipelineConfig?: import("./WebGPUDrawCommand.js").WebGPUPipelineConfig;
  // Globe translucency derived command fields
  _webgpuTranslucencyDerived?: Array<{
    blendEnabled?: boolean;
    depthWriteEnabled?: boolean;
    cullMode?: GPUCullMode;
    type?: number;
    depthTestEnabled?: boolean;
    cullFront?: boolean;
    cullBack?: boolean;
    colorWriteEnabled?: boolean;
  }>;
  _webgpuTranslucencyDerivedCount?: number;
  _webgpuDerivedTranslucent?: boolean;
  /**
   * Optional WebGL-style `renderState` forwarded to
   * `WebGPUDrawCommand.execute()` so `applyPerEncoderState()` runs
   * stencilRef / blendConstant / viewport / scissor before the draw.
   * Typed loose (opaque object) at the ambient boundary because
   * CesiumJS's real `RenderState` is a JS class populated from many
   * sources; `RenderStateToPipelineVariant.ts` defines the structural
   * `CesiumRenderStateLike` shape that readers actually use.
   */
  renderState?: CesiumOpaqueRenderState;
  /**
   * Backend-agnostic command variants — mirrors WebGL's DerivedCommand
   * shape so the WebGPU dispatcher can use the same selection logic as
   * {@link Scene/SceneRenderer.js#executeCommand}. Populated by feature
   * renderers that precompute variants (Model/Globe/Ground primitives,
   * glTF two-pass materials). Empty for feature renderers that emit
   * single commands per frame (Billboard, Label, Cloud, Point) — those
   * either don't need variants or handle them through an internal path.
   */
  derivedCommands?: {
    logDepth?: { command?: CesiumAnyDrawCommand };
    hdr?: { command?: CesiumAnyDrawCommand };
    picking?: {
      pickCommand?: CesiumAnyDrawCommand;
      // Translucent-model pick variants.
      pickHoverCommand?: CesiumAnyDrawCommand;
      pickPrecisePass1Command?: CesiumAnyDrawCommand;
      pickPrecisePass2Command?: CesiumAnyDrawCommand;
      // Per-cell voxel pick variant, dispatched only
      // during `passes.pickVoxel` (mirrors WebGL's _drawCommandPickVoxel).
      pickVoxelCommand?: CesiumAnyDrawCommand;
    };
    pickingMetadata?: { pickMetadataCommand?: CesiumAnyDrawCommand };
    // Snapping-pass variant. Same slot name and
    // shape as WebGL's `DerivedCommand.createSnapDerivedCommand` result, so
    // `SceneRenderer.executeCommand` (WebGL) and `selectCommandVariant`
    // (WebGPU) read the same key. Populated only for commands that carry a
    // snap payload, and only once an app has called `Scene.snap`.
    snapping?: { snapCommand?: CesiumAnyDrawCommand };
    shadows?: { receiveCommand?: CesiumAnyDrawCommand };
    depth?: { depthOnlyCommand?: CesiumAnyDrawCommand };
  };
}

// ─── SceneGlobalCache ─────────────────────────────────────────────────

/**
 * Entry stored by {@link ImageryLayerHelpers} under
 * `cache.imageryLayer_reproject`. Pass-through from TS, the individual
 * fields come from the JS-side legacy renderer.
 */
interface ImageryLayerReprojectCache {
  framebuffer?: CesiumOpaqueFramebuffer;
  vertexArray?: CesiumOpaqueVertexArray;
  shaderProgram?: CesiumOpaqueShaderProgram;
  sampler?: CesiumOpaqueSampler;
  renderState?: CesiumOpaqueRenderState;
  indicesBuffer?: CesiumOpaqueObject;
}

/**
 * The cross-subsystem cache hung off every {@link CesiumGraphicsContext}.
 * Keys are namespaced by Scene subsystem (e.g., `billboardCollection_*`,
 * `cloudCollection_*`, `imageryLayer*`). Values are the derived GPU
 * resource of that subsystem. Stable known keys are enumerated so callers
 * get real types; the index-signature fallback keeps the bag extensible
 * without touching this declaration whenever a subsystem adds a new key.
 *
 * Adoption rule: when a Scene file adds a new persistent cache entry,
 * register it here with a precise value type. The fallback is for
 * genuinely-dynamic keys (rare in practice).
 */
interface SceneGlobalCache {
  // BillboardCollection
  billboardCollection_indexBufferInstanced?: CesiumOpaqueObject;
  billboardCollection_vertexBufferInstanced?: CesiumOpaqueObject;

  // CloudCollection
  cloudCollection_indexBufferBatched?: CesiumOpaqueObject;
  cloudCollection_indexBufferInstanced?: CesiumOpaqueObject;
  cloudCollection_vertexBufferInstanced?: CesiumOpaqueObject;

  // EllipsoidPrimitive
  ellipsoidPrimitive_vertexArray?: CesiumOpaqueVertexArray;

  // GlobeSurfaceTile water mask
  tile_waterMaskData?: CesiumOpaqueObject;

  // ImageryLayer
  imageryLayerMipmapSamplers?: CesiumOpaqueSampler[];
  imageryLayerNonMipmapSamplers?: CesiumOpaqueSampler[];
  imageryLayer_reproject?: ImageryLayerReprojectCache;

  // Model outline generator (internal lookup map)
  modelOutliningCache?: { [key: string]: CesiumOpaqueObject };

  // Extensibility fallback — values are CesiumOpaqueObjects so callers get
  // a non-primitive cache slot without using `unknown` / `any`. Narrowing
  // to a specific subsystem type is done at the call site.
  [key: string]: CesiumOpaqueObject | undefined;
}

// ─── WebGPURenderTarget (minimal) ────────────────────────────────────

/** Minimal interface for WebGPURenderTarget used across render passes. */
interface WebGPURenderTargetLike {
  getColorTexture?(index?: number): GPUTexture | undefined;
  getColorTextureView?(index?: number): GPUTextureView | undefined;
  colorTextureView?: GPUTextureView;
  resolveTextureView?: GPUTextureView;
  getDepthTexture?(): GPUTexture | undefined;
  getDepthTextureView?(): GPUTextureView | undefined;
  getDepthStencilTextureView?(): GPUTextureView | undefined;
  depthStencilTextureView?: GPUTextureView;
  resize?(width: number, height: number): void;
  destroy?(): void;
}

// ─── WebGPU Compute Command ─────────────────────────────────────────

/**
 * Minimal discriminator shared by legacy and native compute commands.
 * Native execution is narrowed to WebGPUComputeCommand before encoding; a
 * generic `execute(context)` signature would hide the pass-encoder mismatch
 * this boundary is meant to prevent.
 */
interface CesiumComputeCommand {
  isWebGPUComputeCommand?: boolean;
  [key: string]: unknown;
}

// ─── GPU cull results ───────────────────────────────────────────────

/** Shape of the cull results returned by GPUCuller.readResults(). */
interface GPUCullResults {
  visibilityFlags: Uint32Array;
  visibleCount: number;
  objectCount: number;
}

// ─── CesiumJS Texture with source ───────────────────────────────────

/**
 * Raw luminance texel payload retained on globe water-mask Textures
 * (GlobeSurfaceTile.js `createWaterMaskTextureIfNeeded`) so the WebGPU
 * renderer can re-upload the mask into its own GPUTexture cache.
 * Mirrors the WebGL `Texture` typed-array source shape.
 */
interface CesiumLuminanceTexelSource {
  width: number;
  height: number;
  arrayBufferView: Uint8Array;
  rgbaArrayBufferView?: Uint8Array;
  /**
   * True for a mask a water classification provider built (generated,
   * augmented or composited over an ancestor), false or absent for a
   * terrain's own mask. The WebGPU renderer gives such a mask its own
   * labelled texture (water round 5, FND-7).
   */
  waterProviderMask?: boolean;
}

/** CesiumJS Texture accessed to extract the underlying image source. */
interface CesiumTextureWithSource extends CesiumOpaqueObject {
  _source?: HTMLImageElement | HTMLCanvasElement | ImageBitmap;
  image?: HTMLImageElement | HTMLCanvasElement | ImageBitmap;
  _id?: string | number;
  texture?: GPUTexture;
  _texture?: GPUTexture;
  /**
   * Water-mask source retained by
   * GlobeSurfaceTile.js at texture-creation time (the WebGL Texture class
   * does not keep its source after upload). ImageBitmap for bitmap masks;
   * `{width, height, arrayBufferView}` for typed-array LUMINANCE masks
   * (including the shared 1×1 all-water texture).
   */
  _webgpuSource?:
    | HTMLImageElement
    | HTMLCanvasElement
    | ImageBitmap
    | CesiumLuminanceTexelSource;
  /**
   * Registered by the WebGPU water-mask
   * uploader; invoked by GlobeSurfaceTile.freeResources when the WebGL
   * texture's refcount hits zero, releasing the cached GPU copy.
   */
  _webgpuTextureCacheCleanup?: () => void;
}

// ─── Compressed texture extension stubs ─────────────────────────────

/** Compressed texture extension type — WebGL: extension object or null;
 *  WebGPU: boolean (true = supported via device features). */
type CesiumCompressedTextureExtension = object | boolean | null;

// ─── ShaderCache ─────────────────────────────────────────────────────────

interface CesiumShaderCache {
  readonly numberOfShaders: number;
  getShaderProgram(options: {
    vertexShaderSource: string | CesiumOpaqueShaderSource;
    fragmentShaderSource: string | CesiumOpaqueShaderSource;
    attributeLocations?: Record<string, number> | object;
  }): CesiumOpaqueShaderProgram;
  replaceShaderProgram(options: {
    shaderProgram?: CesiumOpaqueShaderProgram;
    vertexShaderSource: string | CesiumOpaqueShaderSource;
    fragmentShaderSource: string | CesiumOpaqueShaderSource;
    attributeLocations?: Record<string, number> | object;
  }): CesiumOpaqueShaderProgram;
  getDerivedShaderProgram(
    shaderProgram: CesiumOpaqueShaderProgram,
    keyword: string,
  ): CesiumOpaqueShaderProgram | undefined;
  scheduleShaderProgramCompilation(program: CesiumOpaqueShaderProgram): boolean;
  scheduleShaderProgramPreparation(
    prepareShaderProgram: () => CesiumOpaqueShaderProgram | undefined,
    owner?: object,
  ): boolean;
  cancelShaderProgramPreparations(owner: object): number;
  destroyReleasedShaderPrograms(): void;
  releaseShaderProgram(program: CesiumOpaqueShaderProgram): void;
  isDestroyed(): boolean;
  destroy(): void;
}
