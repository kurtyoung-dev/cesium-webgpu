import {
  Cartesian3,
  Check,
  DeveloperError,
  Frozen,
  defined,
  destroyObject,
  oneTimeWarning,
} from "@cesium/core";
import CloudRenderMode from "./CloudRenderMode.js";
import CloudType from "./CloudType.js";
import CloudVolumetrics from "./CloudVolumetrics.js";
import CloudWeatherState from "./CloudWeatherState.js";
import CloudCollectionFS from "../Shaders/CloudCollectionFS.js";
import CloudCollectionVS from "../Shaders/CloudCollectionVS.js";
import CloudNoiseFS from "../Shaders/CloudNoiseFS.js";
import CloudNoiseVS from "../Shaders/CloudNoiseVS.js";
import CumulusCloud from "./CumulusCloud.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import CloudOctreeIndex from "./CloudOctreeIndex.js";
import {
  applyWeatherColumnCoupling,
  clearWeatherColumnCoupling,
} from "./AtmosphericEffects.js";
import {
  attributeLocationsBatched,
  attributeLocationsInstanced,
  createDrawCommands,
  createNoiseTexture,
  createShaderProgram,
  createVertexArray,
  destroyClouds,
  getIndexBufferBatched,
  getIndexBufferInstanced,
  removeClouds,
  updateClouds,
} from "./CloudCollectionHelpers.js";

let attributeLocations;
const scratchTextureDimensions = new Cartesian3();

const SHOW_INDEX = CumulusCloud.SHOW_INDEX;
const POSITION_INDEX = CumulusCloud.POSITION_INDEX;
const SCALE_INDEX = CumulusCloud.SCALE_INDEX;
const MAXIMUM_SIZE_INDEX = CumulusCloud.MAXIMUM_SIZE_INDEX;
const NUMBER_OF_PROPERTIES = CumulusCloud.NUMBER_OF_PROPERTIES;

/**
 * A renderable collection of clouds in the 3D scene.
 * <br /><br />
 * <div align='center'>
 * <img src='Images/CumulusCloud.png' width='400' height='300' /><br />
 * Example cumulus clouds
 * </div>
 * <br /><br />
 * Clouds are added and removed from the collection using {@link CloudCollection#add}
 * and {@link CloudCollection#remove}.
 * @alias CloudCollection
 *
 * @param {object} [options] Object with the following properties:
 * @param {boolean} [options.show=true] Whether to display the clouds.
 * @param {number} [options.noiseDetail=16.0] Desired amount of detail in the noise texture.
 * @param {Cartesian3} [options.noiseOffset=Cartesian3.ZERO] Desired translation of data in noise texture.
 * @param {boolean} [options.debugBillboards=false] For debugging only. Determines if the billboards are rendered with an opaque color.
 * @param {boolean} [options.debugEllipsoids=false] For debugging only. Determines if the clouds will be rendered as opaque ellipsoids.
 * @param {CloudRenderMode} [options.renderMode=CloudRenderMode.BILLBOARD] The exclusive render mode. <code>VOLUMETRIC</code> drives the WebGPU volumetric deck and suppresses this collection's billboards (WebGPU only; documented no-op on WebGL).
 * @param {boolean} [options.enableVolumetric=false] Convenience alias — when <code>true</code> sets <code>renderMode</code> to <code>VOLUMETRIC</code> and marks <code>volumetric.enabled</code>. WebGPU only.
 * @param {CloudType} [options.cloudType=CloudType.CUMULUS] Collection-level WMO genus for the volumetric deck. WebGPU volumetric only.
 * @param {object} [options.volumetric] Overrides for the collection's {@link CloudVolumetrics} config. WebGPU volumetric only.
 * @see CloudCollection#add
 * @see CloudCollection#remove
 * @see CumulusCloud
 *
 * @demo {@link https://sandcastle.cesium.com/index.html?id=clouds|Cesium Sandcastle Clouds Demo}
 * @demo {@link https://sandcastle.cesium.com/index.html?id=cloud-parameters|Cesium Sandcastle Cloud Parameters Demo}
 *
 * @example
 * // Create a cloud collection with two cumulus clouds
 * const clouds = scene.primitives.add(new Cesium.CloudCollection());
 * clouds.add({
 *   position : new Cesium.Cartesian3(1.0, 2.0, 3.0),
 *   maximumSize: new Cesium.Cartesian3(20.0, 12.0, 8.0)
 * });
 * clouds.add({
 *   position : new Cesium.Cartesian3(4.0, 5.0, 6.0),
 *   maximumSize: new Cesium.Cartesian3(15.0, 9.0, 9.0),
 *   slice: 0.5
 * });
 *
 */
class CloudCollection {
  constructor(options) {
    options = options ?? Frozen.EMPTY_OBJECT;

    this._clouds = [];
    this._cloudsToUpdate = [];
    this._cloudsToUpdateIndex = 0;
    this._cloudsRemoved = false;
    this._createVertexArray = false;

    this._propertiesChanged = new Uint32Array(NUMBER_OF_PROPERTIES);

    this._noiseTexture = undefined;
    this._textureSliceWidth = 128;
    this._noiseTextureRows = 4;

    /**
     * <p>
     * Controls the amount of detail captured in the precomputed noise texture
     * used to render the cumulus clouds. In order for the texture to be tileable,
     * this must be a power of two. For best results, set this to be a power of two
     * between <code>8.0</code> and <code>32.0</code> (inclusive).
     * </p>
     *
     * @type {number}
     *
     * @default 16.0
     */
    this.noiseDetail = options.noiseDetail ?? 16.0;

    /**
     * <p>
     * Applies a translation to noise texture coordinates to generate different data.
     * This can be modified if the default noise does not generate good-looking clouds.
     * </p>
     *
     * @type {Cartesian3}
     *
     * @default Cartesian3.ZERO
     */
    this.noiseOffset = Cartesian3.clone(options.noiseOffset ?? Cartesian3.ZERO);

    this._loading = false;
    this._ready = false;

    const that = this;
    this._uniforms = {
      u_noiseTexture: function () {
        return that._noiseTexture;
      },
      u_noiseTextureDimensions: getNoiseTextureDimensions(that),
      u_noiseDetail: function () {
        return that.noiseDetail;
      },
    };

    this._vaNoise = undefined;
    this._spNoise = undefined;

    this._spCreated = false;
    this._sp = undefined;
    this._rs = undefined;

    /**
     * Determines if billboards in this collection will be shown.
     *
     * @type {boolean}
     * @default true
     */
    this.show = options.show ?? true;

    this._colorCommands = [];

    /**
     * This property is for debugging only; it is not for production use nor is it optimized.
     * <p>
     * Renders the billboards with one opaque color for the sake of debugging.
     * </p>
     *
     * @type {boolean}
     *
     * @default false
     */
    this.debugBillboards = options.debugBillboards ?? false;
    this._compiledDebugBillboards = false;

    /**
     * This property is for debugging only; it is not for production use nor is it optimized.
     * <p>
     * Draws the clouds as opaque, monochrome ellipsoids for the sake of debugging.
     * If <code>debugBillboards</code> is also true, then the ellipsoids will draw on top of the billboards.
     * </p>
     *
     * @type {boolean}
     *
     * @default false
     */
    this.debugEllipsoids = options.debugEllipsoids ?? false;
    this._compiledDebugEllipsoids = false;

    // The three volumetric additions below are opt-in, default-off, and inert on
    // the WebGL renderer and whenever `renderMode` is `BILLBOARD`.

    // Exclusive render mode. BILLBOARD (default) keeps the classic behavior on
    // both backends; VOLUMETRIC drives the WebGPU volumetric deck and suppresses
    // this collection's billboards (WebGPU only; documented no-op on WebGL).
    this._renderMode =
      options.renderMode ??
      (options.enableVolumetric === true
        ? CloudRenderMode.VOLUMETRIC
        : CloudRenderMode.BILLBOARD);
    //>>includeStart('debug', pragmas.debug);
    if (!CloudRenderMode.validate(this._renderMode)) {
      throw new DeveloperError("invalid CloudCollection renderMode");
    }
    //>>includeEnd('debug');

    // Collection-level WMO genus selecting the volumetric altitude deck +
    // CloudTypeProfile (WebGPU volumetric only).
    this._cloudType = options.cloudType ?? CloudType.CUMULUS;
    //>>includeStart('debug', pragmas.debug);
    if (!CloudType.validate(this._cloudType)) {
      throw new DeveloperError("invalid CloudCollection cloudType");
    }
    //>>includeEnd('debug');

    // Lazily-created volumetric config carrier (see `volumetric` getter). Seeded
    // from options.volumetric on first access so a config bag passed at
    // construction is honored.
    this._volumetric = undefined;
    this._weatherState = undefined;
    this._volumetricOptions = options.volumetric;
    if (options.enableVolumetric === true) {
      this._volumetricOptions = { ...this._volumetricOptions, enabled: true };
    }
  }

  /**
   * Returns the number of clouds in this collection.
   * @type {number}
   */
  get length() {
    removeClouds(this);
    return this._clouds.length;
  }

  /**
   * The exclusive render mode of this collection (see {@link CloudRenderMode}).
   * <p><code>BILLBOARD</code> (default) renders the classic billboards on both
   * backends. <code>VOLUMETRIC</code> drives the WebGPU volumetric ray-marched
   * deck from {@link CloudCollection#volumetric} and suppresses this
   * collection's billboards. <b>WebGPU only</b>; on the WebGL renderer a
   * <code>VOLUMETRIC</code> collection stores the mode but renders nothing
   * extra (documented graceful no-op).</p>
   * @type {CloudRenderMode}
   * @default CloudRenderMode.BILLBOARD
   */
  get renderMode() {
    return this._renderMode;
  }

  set renderMode(value) {
    //>>includeStart('debug', pragmas.debug);
    if (!CloudRenderMode.validate(value)) {
      throw new DeveloperError("invalid CloudCollection renderMode");
    }
    //>>includeEnd('debug');
    this._renderMode = value;
  }

  /**
   * Convenience master gate for the WebGPU volumetric cloud deck. Reading returns
   * <code>true</code> when {@link CloudCollection#renderMode} is
   * <code>VOLUMETRIC</code> AND {@link CloudVolumetrics#enabled} is set. Setting
   * <code>true</code> flips <code>renderMode</code> to <code>VOLUMETRIC</code> and
   * marks <code>volumetric.enabled</code>; setting <code>false</code> returns to
   * <code>BILLBOARD</code> and clears it. <b>WebGPU only</b>; a documented no-op on
   * the WebGL renderer (stores the state, renders nothing extra).
   * @type {boolean}
   * @default false
   */
  get enableVolumetric() {
    return (
      this._renderMode === CloudRenderMode.VOLUMETRIC &&
      this.volumetric.enabled === true
    );
  }

  set enableVolumetric(value) {
    const on = value === true;
    this.volumetric.enabled = on;
    this._renderMode = on
      ? CloudRenderMode.VOLUMETRIC
      : CloudRenderMode.BILLBOARD;
  }

  /**
   * The collection-level WMO genus (see {@link CloudType}) selecting the
   * volumetric altitude deck + density/lighting profile. <b>WebGPU volumetric
   * only</b>; no effect on the WebGL renderer or the billboard path.
   * @type {CloudType}
   * @default CloudType.CUMULUS
   */
  get cloudType() {
    return this._cloudType;
  }

  set cloudType(value) {
    //>>includeStart('debug', pragmas.debug);
    if (!CloudType.validate(value)) {
      throw new DeveloperError("invalid CloudCollection cloudType");
    }
    //>>includeEnd('debug');
    this._cloudType = value;
  }

  /**
   * The lazily-created {@link CloudVolumetrics} configuration for this
   * collection's WebGPU volumetric cloud deck. Mutating it has no effect unless
   * {@link CloudCollection#renderMode} is <code>VOLUMETRIC</code> and the WebGPU
   * renderer is active — on WebGL every field is an inert store (documented
   * graceful no-op).
   * @type {CloudVolumetrics}
   * @readonly
   */
  get volumetric() {
    if (!defined(this._volumetric)) {
      this._volumetric = new CloudVolumetrics(this._volumetricOptions);
    }
    return this._volumetric;
  }

  /**
   * Resolve this collection's {@link CloudVolumetrics} into the backend-neutral
   * config snapshot published to the context each frame via
   * {@link GraphicsContext#requestVolumetricClouds}. The env-effects phase feeds
   * it to the procedural-cloud renderer and to <code>publishCloudIblCoverage</code>.
   *
   * The volumetric renderer (and its IBL-coverage publish) gate on the historical
   * globe master flag <code>showProceduralClouds</code>; this maps the
   * collection's <code>volumetric.enabled</code> onto that field so the same
   * byte-locked code path the globe drove runs unchanged. Every other field is
   * carried through verbatim (identical names to <code>globe.cloud*</code>), so
   * the 136-float <code>CloudUniforms</code> packer stays byte-locked. A fresh
   * object is produced each frame — only on the opt-in volumetric-active path.
   *
   * The collection-level <code>cloudType</code> (WMO genus) is folded into the
   * snapshot as <code>config.cloudType</code> — the volumetric raymarcher reads
   * <code>config.cloudType ?? CloudType.CUMULUS</code>, so the default
   * <code>CUMULUS</code> resolves identically to the historical
   * <code>undefined</code> globe path (byte-locked). An explicit
   * <code>volumetric.cloudType</code> override still wins.
   *
   * @returns {object} A {@link CloudVolumetrics}-shaped request snapshot.
   * @private
   */
  _resolveVolumetricConfig() {
    const experimental = this.volumetric.experimental;
    const managed = !defined(this.volumetric.weatherProvider);
    const ownedSynopticMaterial =
      managed &&
      experimental?.cloudOwnedMaterialClock === true &&
      this.volumetric.cloudWeatherMap === true &&
      this._weatherState?.ownsSynopticWeatherSource === true;
    return {
      ...this.volumetric,
      // The experimental namespace is not enumerable on the instance, so the
      // spread above skips it; its own enumerable dials join the configuration
      // flat, under the names the renderer reads.
      ...this.volumetric.experimental,
      weatherProvider:
        this.volumetric.weatherProvider ?? this._weatherState?.provider,
      currentManagedWeatherPublication:
        managed &&
        (experimental?.cloudFixedQualityMarch === true || ownedSynopticMaterial)
          ? this._weatherState?.currentOwnedPublication
          : undefined,
      ownedSynopticMaterial,
      ownsSynopticWeatherSource:
        managed && this._weatherState?.ownsSynopticWeatherSource === true,
      prefetchManagedWeather: defined(this.volumetric.weatherProvider)
        ? undefined
        : this._weatherState?.prefetchPublication,
      showProceduralClouds: true,
      cloudType: this.volumetric.cloudType ?? this._cloudType,
      cloudStorms: this.volumetric.storms,
    };
  }

  /**
   * Creates and adds a cloud with the specified initial properties to the collection.
   * The added cloud is returned so it can be modified or removed from the collection later.
   *
   * @param {object}[options] A template describing the cloud's properties as shown in Example 1.
   * @returns {CumulusCloud} The cloud that was added to the collection.
   *
   * @performance Calling <code>add</code> is expected constant time.  However, the collection's vertex buffer
   * is rewritten - an <code>O(n)</code> operation that also incurs CPU to GPU overhead.  For
   * best performance, add as many clouds as possible before calling <code>update</code>.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   *
   * @example
   * // Example 1:  Add a cumulus cloud, specifying all the default values.
   * const c = clouds.add({
   *   show : true,
   *   position : Cesium.Cartesian3.ZERO,
   *   scale : new Cesium.Cartesian2(20.0, 12.0),
   *   maximumSize: new Cesium.Cartesian3(20.0, 12.0, 12.0),
   *   slice: -1.0,
   *   cloudType : CloudType.CUMULUS
   * });
   *
   * @example
   * // Example 2:  Specify only the cloud's cartographic position.
   * const c = clouds.add({
   *   position : Cesium.Cartesian3.fromDegrees(longitude, latitude, height)
   * });
   *
   * @see CloudCollection#remove
   * @see CloudCollection#removeAll
   */
  add(options) {
    options = options ?? Frozen.EMPTY_OBJECT;
    const cloudType = options.cloudType ?? CloudType.CUMULUS;
    //>>includeStart('debug', pragmas.debug);
    if (!CloudType.validate(cloudType)) {
      throw new DeveloperError("invalid cloud type");
    }
    //>>includeEnd('debug');

    // The billboard collection renders every genus as a cumulus-style puff —
    // per-genus billboard geometry is future work, and the WMO genus is consumed
    // by the volumetric raymarcher / weather-map path, not here. `validate`
    // above already rejected out-of-range types, so any validated genus creates
    // a puff (previously only CUMULUS did, silently returning undefined for the
    // rest — now that CloudType spans 11 genera that would be a footgun).
    const cloud = new CumulusCloud(options, this);
    cloud._index = this._clouds.length;
    this._clouds.push(cloud);
    this._createVertexArray = true;

    return cloud;
  }

  /**
   * Removes a cloud from the collection.
   *
   * @param {CumulusCloud} cloud The cloud to remove.
   * @returns {boolean} <code>true</code> if the cloud was removed; <code>false</code> if the cloud was not found in the collection.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   *
   * @example
   * const c = clouds.add(...);
   * clouds.remove(c);  // Returns true
   *
   * @see CloudCollection#add
   * @see CloudCollection#removeAll
   * @see CumulusCloud#show
   */
  remove(cloud) {
    if (this.contains(cloud)) {
      this._clouds[cloud._index] = undefined;
      this._cloudsRemoved = true;
      this._createVertexArray = true;
      cloud._destroy();
      return true;
    }

    return false;
  }

  /**
   * Removes all clouds from the collection.
   *
   * @performance <code>O(n)</code>.  It is more efficient to remove all the clouds
   * from a collection and then add new ones than to create a new collection entirely.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   * @example
   * clouds.add(...);
   * clouds.add(...);
   * clouds.removeAll();
   *
   * @see CloudCollection#add
   * @see CloudCollection#remove
   */
  removeAll() {
    destroyClouds(this._clouds);
    this._clouds = [];
    this._cloudsToUpdate = [];
    this._cloudsToUpdateIndex = 0;
    this._cloudsRemoved = false;

    this._createVertexArray = true;
  }

  _updateCloud(cloud, propertyChanged) {
    if (!cloud._dirty) {
      this._cloudsToUpdate[this._cloudsToUpdateIndex++] = cloud;
    }

    ++this._propertiesChanged[propertyChanged];
  }

  /**
   * Clears the per-frame dirty bookkeeping after a WebGPU feature renderer has
   * captured this collection's instance data. The WebGPU CloudRenderer replaces
   * the WebGL vertex-array build (`createVertexArray` / `updateClouds`), so the
   * per-cloud `_dirty` flags, the `_cloudsToUpdate` queue, `_createVertexArray`,
   * and `_cloudsRemoved` are never cleared on the FR path. Without this consume,
   * `_cloudsToUpdateIndex` grows unbounded and every property setter re-dirties
   * settled clouds each frame.
   *
   * Mirrors the WebGL clears:
   *  - per-cloud `_dirty = false` (`updateClouds`, CloudCollection.js:912/923)
   *  - `_cloudsToUpdateIndex = 0` (`updateClouds`, CloudCollection.js:938)
   *  - `_createVertexArray = false` (`createVertexArray`, CloudCollection.js:855)
   *  - `_cloudsRemoved = false` (`removeClouds`, CloudCollection.js:518)
   *  - zero `_propertiesChanged[]`
   *
   * `WebGPUCloudRenderer`'s rebuild gate reads `_cloudsToUpdateIndex` and
   * `_createVertexArray` before calling this consume, which is what makes a
   * per-cloud property edit trigger an instance-buffer re-upload. Callers must
   * preserve that read-before-consume ordering.
   *
   * @private
   */
  _consumeDirtyState() {
    const clouds = this._clouds;
    const length = clouds.length;
    for (let i = 0; i < length; ++i) {
      const cloud = clouds[i];
      if (defined(cloud)) {
        cloud._dirty = false;
      }
    }

    this._cloudsToUpdateIndex = 0;
    this._createVertexArray = false;
    this._cloudsRemoved = false;

    const propertiesChanged = this._propertiesChanged;
    for (let k = 0; k < NUMBER_OF_PROPERTIES; ++k) {
      propertiesChanged[k] = 0;
    }
  }

  /**
   * Check whether this collection contains a given cloud.
   *
   * @param {CumulusCloud} [cloud] The cloud to check for.
   * @returns {boolean} true if this collection contains the cloud, false otherwise.
   *
   * @see CloudCollection#get
   */
  contains(cloud) {
    return defined(cloud) && cloud._cloudCollection === this;
  }

  /**
   * Returns the cloud in the collection at the specified index. Indices are zero-based
   * and increase as clouds are added. Removing a cloud shifts all clouds after
   * it to the left, changing their indices. This function is commonly used with
   * {@link CloudCollection#length} to iterate over all the clouds in the collection.
   *
   * @param {number} index The zero-based index of the cloud.
   * @returns {CumulusCloud} The cloud at the specified index.
   *
   * @performance Expected constant time. If clouds were removed from the collection and
   * {@link CloudCollection#update} was not called, an implicit <code>O(n)</code>
   * operation is performed.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   *
   * @example
   * // Toggle the show property of every cloud in the collection
   * const len = clouds.length;
   * for (let i = 0; i < len; ++i) {
   *   const c = clouds.get(i);
   *   c.show = !c.show;
   * }
   *
   * @see CloudCollection#length
   */
  get(index) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number("index", index);
    //>>includeEnd('debug');

    removeClouds(this);
    return this._clouds[index];
  }

  // Ticks the scene-clock weather this collection publishes with its volumetric
  // configuration. The state exists only while a cloud feature renderer can
  // consume it: the collection is shown, VOLUMETRIC and enabled, and the
  // context carries a CLOUD_COLLECTION feature renderer. A backend without that
  // renderer (WebGL) never creates one, so its frame keeps the base behaviour.
  // `Globe.beginFrame` calls this for the managed deck, which is not a
  // primitive; `update` calls it for a user collection.
  _updateWeather(frameState) {
    const couplingRequested =
      this.volumetric.experimental?.cloudWeatherCoupling === true;
    const eligible =
      this.show &&
      this._renderMode === CloudRenderMode.VOLUMETRIC &&
      this.volumetric.enabled === true;
    if (
      eligible &&
      defined(
        frameState.context?.getFeatureRenderer?.(
          FeatureRendererKey.CLOUD_COLLECTION,
        ),
      )
    ) {
      this._weatherState ??= new CloudWeatherState();
      this._weatherState.update(this.volumetric, frameState);
    } else if (eligible && couplingRequested) {
      this._weatherState ??= new CloudWeatherState();
      this._weatherState.update(this.volumetric, frameState);
    } else if (
      this.volumetric.weatherProvider &&
      frameState.atmosphericConditions?.effects?.precipitation?.dataDriven ===
        true &&
      frameState.atmosphericConditions._globe?.defaultCloudCollection ===
        this &&
      defined(
        frameState.context?.getFeatureRenderer?.(
          FeatureRendererKey.WEATHER_PARTICLES,
        ),
      )
    ) {
      // A managed weather-only view still needs its shared publication listener and scene clock.
      this._weatherState ??= new CloudWeatherState();
      this._weatherState.update(
        { weatherProvider: this.volumetric.weatherProvider },
        frameState,
      );
    } else {
      this._weatherState?.destroy();
      this._weatherState = undefined;
      if (this._coupledSceneTarget) {
        clearWeatherColumnCoupling(this._coupledSceneTarget);
        this._coupledSceneTarget = undefined;
      }
      if (this._coupledWeatherState !== undefined) {
        frameState.coupledWeatherState = undefined;
      }
      this._coupledWeatherState = undefined;
      return;
    }
    if (couplingRequested) {
      const provider =
        this.volumetric.weatherProvider ?? this._weatherState?.provider;
      const bracketOn =
        this.volumetric.experimental?.cloudWeatherTimeBracket !== false;
      const bracket = provider?.getRegionalBracket?.(bracketOn) ?? null;
      const sceneTarget = frameState.atmosphericConditions?._scene;
      const carto = frameState.camera?.positionCartographic;
      const coupled = applyWeatherColumnCoupling(sceneTarget, {
        longitudeRad: carto?.longitude,
        latitudeRad: carto?.latitude,
        altitudeMeters: carto?.height,
        bracket,
      });
      this._coupledSceneTarget = sceneTarget;
      this._coupledWeatherState = coupled;
      frameState.coupledWeatherState = coupled?.active ? coupled : undefined;
    } else {
      if (this._coupledSceneTarget) {
        clearWeatherColumnCoupling(this._coupledSceneTarget);
        this._coupledSceneTarget = undefined;
      }
      if (this._coupledWeatherState !== undefined) {
        frameState.coupledWeatherState = undefined;
      }
      this._coupledWeatherState = undefined;
    }
  }

  /**
   * @private
   */
  update(frameState) {
    removeClouds(this);
    if (
      this._renderMode !== CloudRenderMode.VOLUMETRIC &&
      Array.isArray(this._clouds)
    ) {
      const spatialDirty =
        this._createVertexArray ||
        (this._cloudsToUpdateIndex > 0 &&
          Boolean(
            this._propertiesChanged?.[SHOW_INDEX] ||
            this._propertiesChanged?.[POSITION_INDEX] ||
            this._propertiesChanged?.[SCALE_INDEX] ||
            this._propertiesChanged?.[MAXIMUM_SIZE_INDEX],
          ));
      if (this.show && this._clouds.length > 0) {
        this._octreeIndex ??= new CloudOctreeIndex();
        this._octreeIndex.sync(this._clouds, spatialDirty);
      } else if (this._clouds.length === 0) {
        this._octreeIndex?.sync(this._clouds, true);
      }
    }

    // Route to WebGPU feature renderer if available
    const context = frameState.context;
    const fr = context.getFeatureRenderer(FeatureRendererKey.CLOUD_COLLECTION);
    if (fr) {
      this._updateWeather(frameState);
      if (
        this.show &&
        this._renderMode === CloudRenderMode.VOLUMETRIC &&
        this.volumetric.enabled === true &&
        frameState.passes?.render !== false &&
        !frameState.passes?.pick &&
        !frameState.passes?.pickVoxel &&
        !frameState.passes?.offscreen
      ) {
        context.requestVolumetricClouds(this._resolveVolumetricConfig());
      }
      fr.update(this, frameState);
      this._featureRenderer = fr;
      return;
    }
    if (!this.show) {
      return;
    }

    if (
      this._renderMode === CloudRenderMode.VOLUMETRIC &&
      (this._volumetric?.enabled === true ||
        this._volumetricOptions?.enabled === true)
    ) {
      oneTimeWarning(
        "cloudCollection.volumetric",
        "CloudCollection volumetric rendering requires WebGPU and is ignored in WebGL2.",
      );
    }

    const debugging = this.debugBillboards || this.debugEllipsoids;
    this._ready = debugging ? true : defined(this._noiseTexture);

    if (!this._ready && !this._loading && !debugging) {
      createNoiseTexture(
        this,
        frameState,
        CloudNoiseVS,
        CloudNoiseFS,
        getNoiseTextureDimensions,
      );
    }

    this._instanced = frameState.context.instancedArrays;
    attributeLocations = this._instanced
      ? attributeLocationsInstanced
      : attributeLocationsBatched;
    const getIndexBuffer = this._instanced
      ? getIndexBufferInstanced
      : getIndexBufferBatched;

    const clouds = this._clouds;
    const cloudsLength = clouds.length;
    const cloudsToUpdate = this._cloudsToUpdate;
    const cloudsToUpdateLength = this._cloudsToUpdateIndex;

    if (this._createVertexArray) {
      createVertexArray(this, frameState, attributeLocations, getIndexBuffer);
    } else if (cloudsToUpdateLength > 0) {
      updateClouds(this, frameState, attributeLocations, getIndexBuffer);
    }

    if (cloudsToUpdateLength > cloudsLength * 1.5) {
      cloudsToUpdate.length = cloudsLength;
    }

    if (
      !defined(this._vaf) ||
      !defined(this._vaf.va) ||
      !this._ready & !debugging
    ) {
      return;
    }

    if (
      !this._spCreated ||
      this.debugBillboards !== this._compiledDebugBillboards ||
      this.debugEllipsoids !== this._compiledDebugEllipsoids
    ) {
      createShaderProgram(
        this,
        frameState,
        CloudCollectionVS,
        CloudCollectionFS,
        attributeLocations,
      );
    }

    createDrawCommands(this, frameState);
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} <code>true</code> if this object was destroyed; otherwise, <code>false</code>.
   *
   * @see CloudCollection#destroy
   */
  isDestroyed() {
    return false;
  }

  /**
   * Destroys the WebGL resources held by this object.  Destroying an object allows for deterministic
   * release of WebGL resources, instead of relying on the garbage collector to destroy this object.
   * <br /><br />
   * Once an object is destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.  Therefore,
   * assign the return value (<code>undefined</code>) to the object as done in the example.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   *
   * @example
   * clouds = clouds && clouds.destroy();
   *
   * @see CloudCollection#isDestroyed
   */
  destroy() {
    if (this._coupledSceneTarget) {
      clearWeatherColumnCoupling(this._coupledSceneTarget);
      this._coupledSceneTarget = undefined;
    }
    this._weatherState?.destroy();
    this._weatherState = undefined;
    this._octreeIndex?.destroy();
    this._octreeIndex = undefined;
    this._noiseTexture = this._noiseTexture && this._noiseTexture.destroy();
    this._sp = this._sp && this._sp.destroy();
    this._vaf = this._vaf && this._vaf.destroy();

    destroyClouds(this._clouds);

    if (this._featureRenderer) {
      this._featureRenderer.destroy(this);
    }
    return destroyObject(this);
  }
}

function getNoiseTextureDimensions(collection) {
  return function () {
    scratchTextureDimensions.x = collection._textureSliceWidth;
    scratchTextureDimensions.y = collection._noiseTextureRows;
    scratchTextureDimensions.z = 1.0 / collection._noiseTextureRows;
    return scratchTextureDimensions;
  };
}

export default CloudCollection;
