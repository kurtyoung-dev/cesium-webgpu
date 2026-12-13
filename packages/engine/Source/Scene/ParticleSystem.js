import {
  Cartesian2,
  Cartesian3,
  Check,
  Color,
  Event,
  Frozen,
  JulianDate,
  Math as CesiumMath,
  Matrix4,
  defined,
  destroyObject,
} from "@cesium/core";
import Resource from "../Core/Resource.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import BillboardCollection from "./BillboardCollection.js";
import BoxEmitter from "./BoxEmitter.js";
import CircleEmitter from "./CircleEmitter.js";
import ConeEmitter from "./ConeEmitter.js";
import Particle from "./Particle.js";
import SceneMode from "./SceneMode.js";
import SphereEmitter from "./SphereEmitter.js";

const defaultImageSize = new Cartesian2(1.0, 1.0);

/**
 * A ParticleSystem manages the updating and display of a collection of particles.
 *
 * @alias ParticleSystem
 * @constructor
 *
 * @param {object} [options] Object with the following properties:
 * @param {boolean} [options.show=true] Whether to display the particle system.
 * @param {ParticleSystem.updateCallback} [options.updateCallback] The callback function to be called each frame to update a particle.
 * @param {ParticleEmitter} [options.emitter=new CircleEmitter(0.5)] The particle emitter for this system.
 * @param {Matrix4} [options.modelMatrix=Matrix4.IDENTITY] The 4x4 transformation matrix that transforms the particle system from model to world coordinates.
 * @param {Matrix4} [options.emitterModelMatrix=Matrix4.IDENTITY] The 4x4 transformation matrix that transforms the particle system emitter within the particle systems local coordinate system.
 * @param {number} [options.emissionRate=5] The number of particles to emit per second.
 * @param {ParticleBurst[]} [options.bursts] An array of {@link ParticleBurst}, emitting bursts of particles at periodic times.
 * @param {boolean} [options.loop=true] Whether the particle system should loop its bursts when it is complete.
 * @param {number} [options.scale=1.0] Sets the scale to apply to the image of the particle for the duration of its particleLife.
 * @param {number} [options.startScale] The initial scale to apply to the image of the particle at the beginning of its life.
 * @param {number} [options.endScale] The final scale to apply to the image of the particle at the end of its life.
 * @param {Color} [options.color=Color.WHITE] Sets the color of a particle for the duration of its particleLife.
 * @param {Color} [options.startColor] The color of the particle at the beginning of its life.
 * @param {Color} [options.endColor] The color of the particle at the end of its life.
 * @param {object} [options.image] The URI, HTMLImageElement, or HTMLCanvasElement to use for the billboard.
 * @param {Cartesian2} [options.imageSize=new Cartesian2(1.0, 1.0)] If set, overrides the minimumImageSize and maximumImageSize inputs that scale the particle image's dimensions in pixels.
 * @param {Cartesian2} [options.minimumImageSize] Sets the minimum bound, width by height, above which to randomly scale the particle image's dimensions in pixels.
 * @param {Cartesian2} [options.maximumImageSize] Sets the maximum bound, width by height, below which to randomly scale the particle image's dimensions in pixels.
 * @param {boolean} [options.sizeInMeters] Sets if the size of particles is in meters or pixels. <code>true</code> to size the particles in meters; otherwise, the size is in pixels.
 * @param {number} [options.speed=1.0] If set, overrides the minimumSpeed and maximumSpeed inputs with this value.
 * @param {number} [options.minimumSpeed] Sets the minimum bound in meters per second above which a particle's actual speed will be randomly chosen.
 * @param {number} [options.maximumSpeed] Sets the maximum bound in meters per second below which a particle's actual speed will be randomly chosen.
 * @param {number} [options.lifetime=Number.MAX_VALUE] How long the particle system will emit particles, in seconds.
 * @param {number} [options.particleLife=5.0] If set, overrides the minimumParticleLife and maximumParticleLife inputs with this value.
 * @param {number} [options.minimumParticleLife] Sets the minimum bound in seconds for the possible duration of a particle's life above which a particle's actual life will be randomly chosen.
 * @param {number} [options.maximumParticleLife] Sets the maximum bound in seconds for the possible duration of a particle's life below which a particle's actual life will be randomly chosen.
 * @param {number} [options.mass=1.0] Sets the minimum and maximum mass of particles in kilograms.
 * @param {number} [options.minimumMass] Sets the minimum bound for the mass of a particle in kilograms. A particle's actual mass will be chosen as a random amount above this value.
 * @param {number} [options.maximumMass] Sets the maximum mass of particles in kilograms. A particle's actual mass will be chosen as a random amount below this value.
 * @param {boolean} [options.enableGpuCompute=false] <code>true</code> to simulate and draw the particles on the GPU when the renderer supports it, the scene is 3D, the emitter is a sphere, circle, cone or box emitter and no <code>updateCallback</code> is set. This option is experimental.
 * @demo {@link https://cesium.com/learn/cesiumjs-learn/cesiumjs-particle-systems/|Particle Systems Tutorial}
 * @demo {@link https://sandcastle.cesium.com/?id=particle-system|Particle Systems Tutorial Demo}
 * @demo {@link https://sandcastle.cesium.com/?id=particle-system-fireworks|Particle Systems Fireworks Demo}
 */
class ParticleSystem {
  constructor(options) {
    options = options ?? Frozen.EMPTY_OBJECT;

    /**
     * Whether to display the particle system.
     * @type {boolean}
     * @default true
     */
    this.show = options.show ?? true;

    /**
     * An array of force callbacks. The callback is passed a {@link Particle} and the difference from the last time
     * @type {ParticleSystem.updateCallback}
     * @default undefined
     */
    this.updateCallback = options.updateCallback;

    /**
     * Whether the particle system should loop it's bursts when it is complete.
     * @type {boolean}
     * @default true
     */
    this.loop = options.loop ?? true;

    /**
     * The URI, HTMLImageElement, or HTMLCanvasElement to use for the billboard.
     * @type {object}
     * @default undefined
     */
    this.image = options.image ?? undefined;

    let emitter = options.emitter;
    if (!defined(emitter)) {
      emitter = new CircleEmitter(0.5);
    }
    this._emitter = emitter;

    this._bursts = options.bursts;

    this._modelMatrix = Matrix4.clone(options.modelMatrix ?? Matrix4.IDENTITY);
    this._emitterModelMatrix = Matrix4.clone(
      options.emitterModelMatrix ?? Matrix4.IDENTITY,
    );
    this._matrixDirty = true;
    this._combinedMatrix = new Matrix4();

    this._startColor = Color.clone(
      options.color ?? options.startColor ?? Color.WHITE,
    );
    this._endColor = Color.clone(
      options.color ?? options.endColor ?? Color.WHITE,
    );

    this._startScale = options.scale ?? options.startScale ?? 1.0;
    this._endScale = options.scale ?? options.endScale ?? 1.0;

    this._emissionRate = options.emissionRate ?? 5.0;

    this._minimumSpeed = options.speed ?? options.minimumSpeed ?? 1.0;
    this._maximumSpeed = options.speed ?? options.maximumSpeed ?? 1.0;

    this._minimumParticleLife =
      options.particleLife ?? options.minimumParticleLife ?? 5.0;
    this._maximumParticleLife =
      options.particleLife ?? options.maximumParticleLife ?? 5.0;

    this._minimumMass = options.mass ?? options.minimumMass ?? 1.0;
    this._maximumMass = options.mass ?? options.maximumMass ?? 1.0;

    this._minimumImageSize = Cartesian2.clone(
      options.imageSize ?? options.minimumImageSize ?? defaultImageSize,
    );
    this._maximumImageSize = Cartesian2.clone(
      options.imageSize ?? options.maximumImageSize ?? defaultImageSize,
    );

    this._sizeInMeters = options.sizeInMeters ?? false;

    this._lifetime = options.lifetime ?? Number.MAX_VALUE;

    this._billboardCollection = undefined;
    this._particles = [];

    // An array of available particles that we can reuse instead of allocating new.
    this._particlePool = [];

    this._previousTime = undefined;
    this._currentTime = 0.0;
    this._carryOver = 0.0;

    this._complete = new Event();
    this._isComplete = false;

    this._updateParticlePool = true;
    this._particleEstimate = 0;
    /**
     * When <code>true</code>, the particles are simulated and drawn on the GPU
     * when the renderer supports it, the scene is 3D, the emitter is a
     * {@link SphereEmitter}, {@link CircleEmitter}, {@link ConeEmitter} or
     * {@link BoxEmitter}, and no <code>updateCallback</code> is set. Otherwise
     * the particles are simulated on the CPU and drawn as billboards.
     *
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    this.enableGpuCompute = options.enableGpuCompute ?? false;
    this._lastContext = undefined;
    this._loadedImageSourceKey = undefined;
    this._loadedImageElement = undefined;
    this._imageLoadInFlight = false;
    this._imageLoadFailed = false;
  }

  /**
   * @private
   */
  _resolveGpuEmitterDescriptor() {
    const emitter = this._emitter;
    if (!defined(emitter)) {
      return undefined;
    }
    if (emitter instanceof SphereEmitter) {
      return {
        type: 0,
        dimensions: { x: emitter.radius, y: emitter.radius, z: emitter.radius },
      };
    }
    if (emitter instanceof CircleEmitter) {
      return {
        type: 1,
        dimensions: { x: emitter.radius, y: emitter.radius, z: 0.0 },
      };
    }
    if (emitter instanceof ConeEmitter) {
      return {
        type: 2,
        dimensions: { x: Math.tan(emitter.angle), y: 0.0, z: 0.0 },
      };
    }
    if (emitter instanceof BoxEmitter) {
      const d = emitter.dimensions;
      return {
        type: 3,
        dimensions: { x: d.x, y: d.y, z: d.z },
      };
    }
    return undefined;
  }

  /**
   * @private
   */
  _ensureGpuImageLoaded() {
    const img = this.image;
    if (!defined(img)) {
      this._loadedImageElement = undefined;
      this._loadedImageSourceKey = undefined;
      this._imageLoadInFlight = false;
      this._imageLoadFailed = false;
      return true;
    }
    if (typeof img === "string" || img instanceof Resource) {
      const key = typeof img === "string" ? img : img.url;
      if (this._loadedImageSourceKey !== key) {
        this._loadedImageSourceKey = key;
        this._loadedImageElement = undefined;
        this._imageLoadFailed = false;
        this._imageLoadInFlight = true;
        const reqKey = key;
        const imgRes =
          img instanceof Resource ? img : Resource.createIfNeeded(img);
        new Promise((resolve) => resolve(imgRes.fetchImage()))
          .then((resolved) => {
            if (this._loadedImageSourceKey === reqKey) {
              this._loadedImageElement = resolved;
              this._imageLoadInFlight = false;
            }
          })
          .catch(() => {
            if (this._loadedImageSourceKey === reqKey) {
              this._imageLoadFailed = true;
              this._imageLoadInFlight = false;
            }
          });
      }
      if (this._imageLoadFailed) {
        return false;
      }
      return defined(this._loadedImageElement);
    }
    this._loadedImageElement = img;
    this._loadedImageSourceKey = undefined;
    this._imageLoadInFlight = false;
    this._imageLoadFailed = false;
    return true;
  }

  /**
   * @private
   */
  update(frameState) {
    if (!this.show) {
      return;
    }

    const context = frameState.context;
    const fr =
      defined(context) && typeof context.getFeatureRenderer === "function"
        ? context.getFeatureRenderer(FeatureRendererKey.PARTICLE_SYSTEM)
        : undefined;
    const is3DMode =
      !defined(frameState.mode) || frameState.mode === SceneMode.SCENE3D;
    const gpuEmitter = this._resolveGpuEmitterDescriptor();
    if (
      defined(fr) &&
      is3DMode &&
      this.enableGpuCompute === true &&
      !defined(this.updateCallback) &&
      defined(gpuEmitter)
    ) {
      this._gpuEmitterDescriptor = gpuEmitter;
      const imageReady = this._ensureGpuImageLoaded();
      if (!imageReady) {
        if (this._imageLoadInFlight) {
          return;
        }
      } else {
        this._lastContext = context;
        if (fr.update(this, frameState)) {
          return;
        }
      }
    }

    if (!defined(this._billboardCollection)) {
      this._billboardCollection = new BillboardCollection();
    }

    if (this._updateParticlePool) {
      updateParticlePool(this);
      this._updateParticlePool = false;
    }

    // Compute the frame time
    let dt = 0.0;
    if (this._previousTime) {
      dt = JulianDate.secondsDifference(frameState.time, this._previousTime);
    }

    if (dt < 0.0) {
      dt = 0.0;
    }

    const particles = this._particles;
    const emitter = this._emitter;
    const updateCallback = this.updateCallback;

    let i;
    let particle;

    // update particles and remove dead particles
    let length = particles.length;
    for (i = 0; i < length; ++i) {
      particle = particles[i];
      if (!particle.update(dt, updateCallback)) {
        removeBillboard(particle);
        // Add the particle back to the pool so it can be reused.
        addParticleToPool(this, particle);
        particles[i] = particles[length - 1];
        --i;
        --length;
      } else {
        updateBillboard(this, particle);
      }
    }
    particles.length = length;

    const numToEmit = calculateNumberToEmit(this, dt);

    if (numToEmit > 0 && defined(emitter)) {
      // Compute the final model matrix by combining the particle systems model matrix and the emitter matrix.
      if (this._matrixDirty) {
        this._combinedMatrix = Matrix4.multiply(
          this.modelMatrix,
          this.emitterModelMatrix,
          this._combinedMatrix,
        );
        this._matrixDirty = false;
      }

      const combinedMatrix = this._combinedMatrix;

      for (i = 0; i < numToEmit; i++) {
        // Create a new particle.
        particle = getOrCreateParticle(this);

        // Let the emitter initialize the particle.
        this._emitter.emit(particle);

        //For the velocity we need to add it to the original position and then multiply by point.
        Cartesian3.add(
          particle.position,
          particle.velocity,
          rotatedVelocityScratch,
        );
        Matrix4.multiplyByPoint(
          combinedMatrix,
          rotatedVelocityScratch,
          rotatedVelocityScratch,
        );

        // Change the position to be in world coordinates
        particle.position = Matrix4.multiplyByPoint(
          combinedMatrix,
          particle.position,
          particle.position,
        );

        // Orient the velocity in world space as well.
        Cartesian3.subtract(
          rotatedVelocityScratch,
          particle.position,
          particle.velocity,
        );
        Cartesian3.normalize(particle.velocity, particle.velocity);

        // Add the particle to the system.
        addParticle(this, particle);
        updateBillboard(this, particle);
      }
    }

    this._billboardCollection.update(frameState);
    this._previousTime = JulianDate.clone(frameState.time, this._previousTime);
    this._currentTime += dt;

    if (
      this._lifetime !== Number.MAX_VALUE &&
      this._currentTime > this._lifetime
    ) {
      if (this.loop) {
        this._currentTime = CesiumMath.mod(this._currentTime, this._lifetime);
        if (this.bursts) {
          const burstLength = this.bursts.length;
          // Reset any bursts
          for (i = 0; i < burstLength; i++) {
            this.bursts[i]._complete = false;
          }
        }
      } else {
        this._isComplete = true;
        this._complete.raiseEvent(this);
      }
    }

    // free particles in the pool and release billboard GPU memory
    if (frameState.frameNumber % 120 === 0) {
      freeParticlePool(this);
    }
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} <code>true</code> if this object was destroyed; otherwise, <code>false</code>.
   *
   * @see ParticleSystem#destroy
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
   * @see ParticleSystem#isDestroyed
   */
  destroy() {
    if (
      defined(this._lastContext) &&
      typeof this._lastContext.getFeatureRenderer === "function"
    ) {
      const fr = this._lastContext.getFeatureRenderer(
        FeatureRendererKey.PARTICLE_SYSTEM,
      );
      if (defined(fr) && typeof fr.destroy === "function") {
        fr.destroy(this);
      }
    }
    this._lastContext = undefined;
    this._billboardCollection =
      this._billboardCollection && this._billboardCollection.destroy();
    return destroyObject(this);
  }

  /**
   * The particle emitter for this
   * @type {ParticleEmitter}
   * @default CircleEmitter
   */
  get emitter() {
    return this._emitter;
  }

  set emitter(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("value", value);
    //>>includeEnd('debug');
    this._emitter = value;
  }

  /**
   * An array of {@link ParticleBurst}, emitting bursts of particles at periodic times.
   * @type {ParticleBurst[]}
   * @default undefined
   */
  get bursts() {
    return this._bursts;
  }

  set bursts(value) {
    this._bursts = value;
    this._updateParticlePool = true;
  }

  /**
   * The 4x4 transformation matrix that transforms the particle system from model to world coordinates.
   * @type {Matrix4}
   * @default Matrix4.IDENTITY
   */
  get modelMatrix() {
    return this._modelMatrix;
  }

  set modelMatrix(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("value", value);
    //>>includeEnd('debug');
    this._matrixDirty =
      this._matrixDirty || !Matrix4.equals(this._modelMatrix, value);
    Matrix4.clone(value, this._modelMatrix);
  }

  /**
   * The 4x4 transformation matrix that transforms the particle system emitter within the particle systems local coordinate system.
   * @type {Matrix4}
   * @default Matrix4.IDENTITY
   */
  get emitterModelMatrix() {
    return this._emitterModelMatrix;
  }

  set emitterModelMatrix(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("value", value);
    //>>includeEnd('debug');
    this._matrixDirty =
      this._matrixDirty || !Matrix4.equals(this._emitterModelMatrix, value);
    Matrix4.clone(value, this._emitterModelMatrix);
  }

  /**
   * The color of the particle at the beginning of its life.
   * @type {Color}
   * @default Color.WHITE
   */
  get startColor() {
    return this._startColor;
  }

  set startColor(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("value", value);
    //>>includeEnd('debug');
    Color.clone(value, this._startColor);
  }

  /**
   * The color of the particle at the end of its life.
   * @type {Color}
   * @default Color.WHITE
   */
  get endColor() {
    return this._endColor;
  }

  set endColor(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("value", value);
    //>>includeEnd('debug');
    Color.clone(value, this._endColor);
  }

  /**
   * The initial scale to apply to the image of the particle at the beginning of its life.
   * @type {number}
   * @default 1.0
   */
  get startScale() {
    return this._startScale;
  }

  set startScale(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._startScale = value;
  }

  /**
   * The final scale to apply to the image of the particle at the end of its life.
   * @type {number}
   * @default 1.0
   */
  get endScale() {
    return this._endScale;
  }

  set endScale(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._endScale = value;
  }

  /**
   * The number of particles to emit per second.
   * @type {number}
   * @default 5
   */
  get emissionRate() {
    return this._emissionRate;
  }

  set emissionRate(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._emissionRate = value;
    this._updateParticlePool = true;
  }

  /**
   * Sets the minimum bound in meters per second above which a particle's actual speed will be randomly chosen.
   * @type {number}
   * @default 1.0
   */
  get minimumSpeed() {
    return this._minimumSpeed;
  }

  set minimumSpeed(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._minimumSpeed = value;
  }

  /**
   * Sets the maximum bound in meters per second below which a particle's actual speed will be randomly chosen.
   * @type {number}
   * @default 1.0
   */
  get maximumSpeed() {
    return this._maximumSpeed;
  }

  set maximumSpeed(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._maximumSpeed = value;
  }

  /**
   * Sets the minimum bound in seconds for the possible duration of a particle's life above which a particle's actual life will be randomly chosen.
   * @type {number}
   * @default 5.0
   */
  get minimumParticleLife() {
    return this._minimumParticleLife;
  }

  set minimumParticleLife(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._minimumParticleLife = value;
  }

  /**
   * Sets the maximum bound in seconds for the possible duration of a particle's life below which a particle's actual life will be randomly chosen.
   * @type {number}
   * @default 5.0
   */
  get maximumParticleLife() {
    return this._maximumParticleLife;
  }

  set maximumParticleLife(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._maximumParticleLife = value;
    this._updateParticlePool = true;
  }

  /**
   * Sets the minimum mass of particles in kilograms.
   * @type {number}
   * @default 1.0
   */
  get minimumMass() {
    return this._minimumMass;
  }

  set minimumMass(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._minimumMass = value;
  }

  /**
   * Sets the maximum mass of particles in kilograms.
   * @type {number}
   * @default 1.0
   */
  get maximumMass() {
    return this._maximumMass;
  }

  set maximumMass(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._maximumMass = value;
  }

  /**
   * Sets the minimum bound, width by height, above which to randomly scale the particle image's dimensions in pixels.
   * @type {Cartesian2}
   * @default new Cartesian2(1.0, 1.0)
   */
  get minimumImageSize() {
    return this._minimumImageSize;
  }

  set minimumImageSize(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("value", value);
    Check.typeOf.number.greaterThanOrEquals("value.x", value.x, 0.0);
    Check.typeOf.number.greaterThanOrEquals("value.y", value.y, 0.0);
    //>>includeEnd('debug');
    this._minimumImageSize = value;
  }

  /**
   * Sets the maximum bound, width by height, below which to randomly scale the particle image's dimensions in pixels.
   * @type {Cartesian2}
   * @default new Cartesian2(1.0, 1.0)
   */
  get maximumImageSize() {
    return this._maximumImageSize;
  }

  set maximumImageSize(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("value", value);
    Check.typeOf.number.greaterThanOrEquals("value.x", value.x, 0.0);
    Check.typeOf.number.greaterThanOrEquals("value.y", value.y, 0.0);
    //>>includeEnd('debug');
    this._maximumImageSize = value;
  }

  /**
   * Gets or sets if the particle size is in meters or pixels. <code>true</code> to size particles in meters; otherwise, the size is in pixels.
   * @type {boolean}
   * @default false
   */
  get sizeInMeters() {
    return this._sizeInMeters;
  }

  set sizeInMeters(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.bool("value", value);
    //>>includeEnd('debug');
    this._sizeInMeters = value;
  }

  /**
   * How long the particle system will emit particles, in seconds.
   * @type {number}
   * @default Number.MAX_VALUE
   */
  get lifetime() {
    return this._lifetime;
  }

  set lifetime(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0.0);
    //>>includeEnd('debug');
    this._lifetime = value;
  }

  /**
   * Fires an event when the particle system has reached the end of its lifetime.
   * @type {Event}
   */
  get complete() {
    return this._complete;
  }

  /**
   * When <code>true</code>, the particle system has reached the end of its lifetime; <code>false</code> otherwise.
   * @type {boolean}
   */
  get isComplete() {
    return this._isComplete;
  }
}

function updateParticlePool(system) {
  const emissionRate = system._emissionRate;
  const life = system._maximumParticleLife;

  let burstAmount = 0;
  const bursts = system._bursts;
  if (defined(bursts)) {
    const length = bursts.length;
    for (let i = 0; i < length; ++i) {
      burstAmount += bursts[i].maximum;
    }
  }

  const billboardCollection = system._billboardCollection;
  const image = system.image;

  const particleEstimate = Math.ceil(emissionRate * life + burstAmount);
  const particles = system._particles;
  const particlePool = system._particlePool;
  const numToAdd = Math.max(
    particleEstimate - particles.length - particlePool.length,
    0,
  );

  for (let j = 0; j < numToAdd; ++j) {
    const particle = new Particle();
    particle._billboard = billboardCollection.add({
      image: image,
      // Make the newly added billboards invisible when updating the particle pool
      // to prevent the billboards from being displayed when the particles
      // are not created. The billboard will always be set visible in
      // updateBillboard function when its corresponding particle update.
      show: false,
    });
    particlePool.push(particle);
  }

  system._particleEstimate = particleEstimate;
}

function getOrCreateParticle(system) {
  // Try to reuse an existing particle from the pool.
  let particle = system._particlePool.pop();
  if (!defined(particle)) {
    // Create a new one
    particle = new Particle();
  }
  return particle;
}

function addParticleToPool(system, particle) {
  system._particlePool.push(particle);
}

function freeParticlePool(system) {
  const particles = system._particles;
  const particlePool = system._particlePool;
  const billboardCollection = system._billboardCollection;

  const numParticles = particles.length;
  const numInPool = particlePool.length;
  const estimate = system._particleEstimate;

  const start = numInPool - Math.max(estimate - numParticles - numInPool, 0);
  for (let i = start; i < numInPool; ++i) {
    const p = particlePool[i];
    billboardCollection.remove(p._billboard);
  }
  particlePool.length = start;
}

function removeBillboard(particle) {
  if (defined(particle._billboard)) {
    particle._billboard.show = false;
  }
}

const billboardColorScratch = new Color();

function updateBillboard(system, particle) {
  let billboard = particle._billboard;
  if (!defined(billboard)) {
    billboard = particle._billboard = system._billboardCollection.add({
      image: particle.image,
    });
  }
  billboard.width = particle.imageSize.x;
  billboard.height = particle.imageSize.y;
  billboard.position = particle.position;
  billboard.sizeInMeters = system.sizeInMeters;
  billboard.show = true;

  // Interpolate into module-level scratch Color; `Billboard.color` clones the
  // components into `billboard._color`, avoiding per-particle heap allocation.
  billboard.color = Color.lerp(
    particle.startColor,
    particle.endColor,
    particle.normalizedAge,
    billboardColorScratch,
  );

  // Update the scale
  billboard.scale = CesiumMath.lerp(
    particle.startScale,
    particle.endScale,
    particle.normalizedAge,
  );
}

function addParticle(system, particle) {
  particle.startColor = Color.clone(system._startColor, particle.startColor);
  particle.endColor = Color.clone(system._endColor, particle.endColor);
  particle.startScale = system._startScale;
  particle.endScale = system._endScale;
  particle.image = system.image;
  particle.life = CesiumMath.randomBetween(
    system._minimumParticleLife,
    system._maximumParticleLife,
  );
  particle.mass = CesiumMath.randomBetween(
    system._minimumMass,
    system._maximumMass,
  );
  particle.imageSize.x = CesiumMath.randomBetween(
    system._minimumImageSize.x,
    system._maximumImageSize.x,
  );
  particle.imageSize.y = CesiumMath.randomBetween(
    system._minimumImageSize.y,
    system._maximumImageSize.y,
  );

  // Reset the normalizedAge and age in case the particle was reused.
  particle._normalizedAge = 0.0;
  particle._age = 0.0;

  const speed = CesiumMath.randomBetween(
    system._minimumSpeed,
    system._maximumSpeed,
  );
  Cartesian3.multiplyByScalar(particle.velocity, speed, particle.velocity);

  system._particles.push(particle);
}

function calculateNumberToEmit(system, dt) {
  // This emitter is finished if it exceeds it's lifetime.
  if (system._isComplete) {
    return 0;
  }

  dt = CesiumMath.mod(dt, system._lifetime);

  // Compute the number of particles to emit based on the emissionRate.
  const v = dt * system._emissionRate;
  let numToEmit = Math.floor(v);
  system._carryOver += v - numToEmit;
  if (system._carryOver > 1.0) {
    numToEmit++;
    system._carryOver -= 1.0;
  }

  // Apply any bursts
  if (defined(system.bursts)) {
    const length = system.bursts.length;
    for (let i = 0; i < length; i++) {
      const burst = system.bursts[i];
      const currentTime = system._currentTime;
      if (defined(burst) && !burst._complete && currentTime > burst.time) {
        numToEmit += CesiumMath.randomBetween(burst.minimum, burst.maximum);
        burst._complete = true;
      }
    }
  }

  return numToEmit;
}

const rotatedVelocityScratch = new Cartesian3();

/**
 * A function used to modify attributes of the particle at each time step. This can include force modifications,
 * color, sizing, etc.
 *
 * @callback ParticleSystem.updateCallback
 *
 * @param {Particle} particle The particle being updated.
 * @param {number} dt The time in seconds since the last update.
 *
 * @example
 * function applyGravity(particle, dt) {
 *    const position = particle.position;
 *    const gravityVector = Cesium.Cartesian3.normalize(position, new Cesium.Cartesian3());
 *    Cesium.Cartesian3.multiplyByScalar(gravityVector, GRAVITATIONAL_CONSTANT * dt, gravityVector);
 *    particle.velocity = Cesium.Cartesian3.add(particle.velocity, gravityVector, particle.velocity);
 * }
 */
export default ParticleSystem;
