import {
  Cartesian3,
  Check,
  DeveloperError,
  Frozen,
  Matrix4,
  Quaternion,
  TranslationRotationScale,
  defined,
} from "@cesium/core";
import InstancingPipelineStage from "./InstancingPipelineStage.js";
import ModelMatrixUpdateStage from "./ModelMatrixUpdateStage.js";
import NodeStatisticsPipelineStage from "./NodeStatisticsPipelineStage.js";
import WasmMatrixBridge from "../WasmMatrixBridge.js";
import { isCesiumWasmAccelerationEnabled } from "../WasmLoader.js";

const scratchNodeWorldTransform = new Matrix4();
const scratchInverseNodeWorldTransform = new Matrix4();
const scratchLeftMatrixF32 = new Float32Array(16);
let _jointMatrixBridge;
let _jointRightScratch;
let _jointOutScratch;

function getJointMatrixBridge() {
  if (!defined(_jointMatrixBridge)) {
    _jointMatrixBridge = new WasmMatrixBridge();
    _jointMatrixBridge.threshold = 32;
  }
  return _jointMatrixBridge;
}

/**
 * An in-memory representation of a node as part of the {@link ModelSceneGraph}.
 *
 * @param {object} options An object containing the following options:
 * @param {ModelComponents.Node} options.node The corresponding node components from the 3D model.
 * @param {Matrix4} options.transform The transform of this node, excluding transforms from the node's ancestors or children.
 * @param {Matrix4} options.transformToRoot The product of the transforms of all the node's ancestors, excluding the node's own transform.
 * @param {ModelSceneGraph} options.sceneGraph The scene graph this node belongs to.
 * @param {number[]} options.children The indices of the children of this node in the runtime nodes array of the scene graph.
 *
 * @alias ModelRuntimeNode
 * @constructor
 *
 * @private
 */
class ModelRuntimeNode {
  constructor(options) {
    options = options ?? Frozen.EMPTY_OBJECT;

    const node = options.node;
    const transform = options.transform;
    const transformToRoot = options.transformToRoot;
    const sceneGraph = options.sceneGraph;
    const children = options.children;

    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("options.node", node);
    Check.typeOf.object("options.transform", transform);
    Check.typeOf.object("options.transformToRoot", transformToRoot);
    Check.typeOf.object("options.sceneGraph", sceneGraph);
    Check.typeOf.object("options.children", children);
    //>>includeEnd('debug');

    this._node = node;
    this._name = node.name;
    this._id = node.index;
    this._sceneGraph = sceneGraph;
    this._children = children;

    this._originalTransform = Matrix4.clone(transform, this._originalTransform);
    this._transform = Matrix4.clone(transform, this._transform);
    this._transformToRoot = Matrix4.clone(
      transformToRoot,
      this._transformToRoot,
    );

    this._computedTransform = new Matrix4(); // Computed in initialize()
    this._transformDirty = false;

    // Used for animation
    this._transformParameters = undefined;
    this._morphWeights = [];

    // Will be set by the scene graph after the skins have been created
    this._runtimeSkin = undefined;
    this._computedJointMatrices = [];

    // Set the 'show' flag of the runtime node based on the 'visible'
    // property of the KHR_node_visibility extension.
    // The 'show' flag should only be set to 'false' when the 'visible'
    // flag is set to 'false' EXPLICITLY. Everything else (particularly,
    // 'undefined') should default to 'show=true'.
    let doShow = true;
    const nodeVisibility = node.nodeVisibility;
    if (defined(nodeVisibility)) {
      doShow = nodeVisibility.visible !== false;
    }

    /**
     * Whether or not to show this node and its children. This can be toggled
     * by the user through {@link ModelNode}.
     *
     * @type {boolean}
     * @private
     */
    this.show = doShow;

    /**
     * Whether or not this node is animated by the user. This is set by the
     * corresponding {@link ModelNode} when the user supplies their
     * own transform. If this is true, the node will ignore animations in the
     * model's asset.
     *
     * @type {boolean}
     *
     * @private
     */
    this.userAnimated = false;

    /**
     * Pipeline stages to apply across all the mesh primitives of this node.
     * This is an array of classes, each with a static method called
     * <code>process()</code>.
     *
     * @type {object[]}
     * @readonly
     *
     * @private
     */
    this.pipelineStages = [];

    /**
     * The mesh primitives that belong to this node.
     *
     * @type {ModelRuntimePrimitive[]}
     * @readonly
     *
     * @private
     */
    this.runtimePrimitives = [];

    /**
     * Update stages to apply to this node.
     *
     * @type {object[]}
     * @readonly
     *
     * @private
     */
    this.updateStages = [];

    /**
     * The component-wise minimum value of the translations of the instances.
     * This value is set by InstancingPipelineStage.
     *
     * @type {Cartesian3}
     *
     * @private
     */
    this.instancingTranslationMin = undefined;

    /**
     * The component-wise maximum value of the translations of the instances.
     * This value is set by InstancingPipelineStage.
     *
     * @type {Cartesian3}
     *
     * @private
     */
    this.instancingTranslationMax = undefined;

    /**
     * A buffer containing the instanced transforms. The memory is managed
     * by Model; this is just a reference.
     *
     * @type {Buffer}
     *
     * @private
     */
    this.instancingTransformsBuffer = undefined;

    /**
     * A buffer containing the instanced transforms projected to 2D world
     * coordinates. Used for rendering in 2D / CV mode. The memory is managed
     * by Model; this is just a reference.
     *
     * @type {Buffer}
     *
     * @private
     */
    this.instancingTransformsBuffer2D = undefined;

    /**
     * A buffer containing the instanced translation values for the node if
     * it is instanced. Used for rendering in 2D / CV mode. The memory is
     * managed by Model; this is just a reference.
     *
     * @type {Buffer}
     *
     * @private
     */
    this.instancingTranslationBuffer2D = undefined;

    /**
     * If the model is instanced and projected to 2D, the reference point is the
     * average of the instancing translation max and min. The 2D translations are
     * defined relative to this point to avoid precision issues on the GPU.
     * <p>
     * This value is set by InstancingPipelineStage.
     * </p>
     *
     * @type {Cartesian3}
     *
     * @private
     */
    this.instancingReferencePoint2D = undefined;

    initialize(this);
  }

  /**
   * Returns the child with the given index.
   *
   * @param {number} index The index of the child.
   *
   * @returns {ModelRuntimeNode}
   *
   * @example
   * // Iterate through all children of a runtime node.
   * for (let i = 0; i < runtimeNode.children.length; i++)
   * {
   *   const childNode = runtimeNode.getChild(i);
   * }
   *
   * @private
   */
  getChild(index) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number("index", index);
    if (index < 0 || index >= this.children.length) {
      throw new DeveloperError(
        "index must be greater than or equal to 0 and less than the number of children.",
      );
    }
    //>>includeEnd('debug');

    return this.sceneGraph._runtimeNodes[this.children[index]];
  }

  /**
   * Configure the node pipeline stages. If the pipeline needs to be re-run, call
   * this method again to ensure the correct sequence of pipeline stages are
   * used.
   *
   * @private
   */
  configurePipeline() {
    const node = this.node;
    const pipelineStages = this.pipelineStages;
    pipelineStages.length = 0;
    const updateStages = this.updateStages;
    updateStages.length = 0;

    if (defined(node.instances)) {
      pipelineStages.push(InstancingPipelineStage);
    }

    pipelineStages.push(NodeStatisticsPipelineStage);

    updateStages.push(ModelMatrixUpdateStage);
  }

  /**
   * Updates the computed transform used for rendering and instancing.
   *
   * @private
   */
  updateComputedTransform() {
    this._computedTransform = Matrix4.multiply(
      this._transformToRoot,
      this._transform,
      this._computedTransform,
    );
  }

  /**
   * Updates the joint matrices for this node, where each matrix is computed as
   * computedJointMatrix = nodeWorldTransform^(-1) * skinJointMatrix.
   *
   * @private
   */
  updateJointMatrices() {
    const runtimeSkin = this._runtimeSkin;
    if (!defined(runtimeSkin)) {
      return;
    }

    runtimeSkin.updateJointMatrices();

    const computedJointMatrices = this._computedJointMatrices;
    const skinJointMatrices = runtimeSkin.jointMatrices;
    const length = skinJointMatrices.length;
    if (length === 0) {
      return;
    }

    const nodeWorldTransform = Matrix4.multiplyTransformation(
      this.transformToRoot,
      this.transform,
      scratchNodeWorldTransform,
    );
    const inverseNodeWorldTransform = Matrix4.inverseTransformation(
      nodeWorldTransform,
      scratchInverseNodeWorldTransform,
    );

    if (isCesiumWasmAccelerationEnabled()) {
      const matrixBridge = getJointMatrixBridge();
      const threshold =
        this._wasmJointThresholdOverride ?? matrixBridge.threshold;
      if (length >= threshold) {
        if (!matrixBridge.wasmReady) {
          void matrixBridge.loadWasm();
        } else {
          const totalFloats = length * 16;
          if (
            !defined(_jointRightScratch) ||
            _jointRightScratch.length < totalFloats
          ) {
            _jointRightScratch = new Float32Array(totalFloats);
            _jointOutScratch = new Float32Array(totalFloats);
          }

          Matrix4.toArray(inverseNodeWorldTransform, scratchLeftMatrixF32);
          for (let i = 0; i < length; i++) {
            Matrix4.pack(skinJointMatrices[i], _jointRightScratch, i * 16);
          }

          matrixBridge.batchPreMultiplyMatrices(
            scratchLeftMatrixF32,
            _jointRightScratch,
            length,
            _jointOutScratch,
          );

          for (let i = 0; i < length; i++) {
            if (!defined(computedJointMatrices[i])) {
              computedJointMatrices[i] = new Matrix4();
            }
            Matrix4.unpack(_jointOutScratch, i * 16, computedJointMatrices[i]);
          }
          return;
        }
      }
    }

    for (let i = 0; i < length; i++) {
      if (!defined(computedJointMatrices[i])) {
        computedJointMatrices[i] = new Matrix4();
      }

      computedJointMatrices[i] = Matrix4.multiplyTransformation(
        inverseNodeWorldTransform,
        skinJointMatrices[i],
        computedJointMatrices[i],
      );
    }
  }

  /**
   * The internal node this runtime node represents.
   *
   * @type {ModelComponents.Node}
   * @readonly
   *
   * @private
   */
  get node() {
    return this._node;
  }

  /**
   * The scene graph this node belongs to.
   *
   * @type {ModelSceneGraph}
   * @readonly
   *
   * @private
   */
  get sceneGraph() {
    return this._sceneGraph;
  }

  /**
   * The indices of the children of this node in the scene graph.
   *
   * @type {number[]}
   * @readonly
   *
   * @private
   */
  get children() {
    return this._children;
  }

  /**
   * The node's local space transform. This can be changed externally via
   * the corresponding {@link ModelNode}, such that animation can be
   * driven by another source, not just an animation in the model's asset.
   *
   * @type {Matrix4}
   *
   * @private
   */
  get transform() {
    return this._transform;
  }

  set transform(value) {
    this._transformDirty = true;
    this._transform = Matrix4.clone(value, this._transform);
  }

  /**
   * The transforms of all the node's ancestors, not including this node's
   * transform.
   *
   * @see ModelRuntimeNode#computedTransform
   *
   * @type {Matrix4}
   * @readonly
   *
   * @private
   */
  get transformToRoot() {
    return this._transformToRoot;
  }

  /**
   * A transform from the node's local space to the model's scene graph space.
   * This is the product of transformToRoot * transform.
   *
   * @type {Matrix4}
   * @readonly
   *
   * @private
   */
  get computedTransform() {
    return this._computedTransform;
  }

  /**
   * The node's original transform, as specified in the model.
   * Does not include transformations from the node's ancestors.
   *
   * @type {Matrix4}
   * @readonly
   *
   * @private
   */
  get originalTransform() {
    return this._originalTransform;
  }

  /**
   * The node's local space translation. This is used internally to allow
   * animations in the model's asset to affect the node's properties.
   *
   * If the node's transformation was originally described using a matrix
   * in the model, then this will return undefined.
   *
   * @type {Cartesian3}
   *
   * @exception {DeveloperError} The translation of a node cannot be set if it was defined using a matrix in the model's asset.
   *
   * @private
   */
  get translation() {
    return defined(this._transformParameters)
      ? this._transformParameters.translation
      : undefined;
  }

  set translation(value) {
    const transformParameters = this._transformParameters;
    //>>includeStart('debug', pragmas.debug);
    if (!defined(transformParameters)) {
      throw new DeveloperError(
        "The translation of a node cannot be set if it was defined using a matrix in the model.",
      );
    }
    //>>includeEnd('debug');

    const currentTranslation = transformParameters.translation;
    if (Cartesian3.equals(currentTranslation, value)) {
      return;
    }

    transformParameters.translation = Cartesian3.clone(
      value,
      transformParameters.translation,
    );

    updateTransformFromParameters(this, transformParameters);
  }

  /**
   * The node's local space rotation. This is used internally to allow
   * animations in the model's asset to affect the node's properties.
   *
   * If the node's transformation was originally described using a matrix
   * in the model, then this will return undefined.
   *
   * @type {Quaternion}
   *
   * @exception {DeveloperError} The rotation of a node cannot be set if it was defined using a matrix in the model's asset.
   *
   * @private
   */
  get rotation() {
    return defined(this._transformParameters)
      ? this._transformParameters.rotation
      : undefined;
  }

  set rotation(value) {
    const transformParameters = this._transformParameters;
    //>>includeStart('debug', pragmas.debug);
    if (!defined(transformParameters)) {
      throw new DeveloperError(
        "The rotation of a node cannot be set if it was defined using a matrix in the model.",
      );
    }
    //>>includeEnd('debug');

    const currentRotation = transformParameters.rotation;
    if (Quaternion.equals(currentRotation, value)) {
      return;
    }

    transformParameters.rotation = Quaternion.clone(
      value,
      transformParameters.rotation,
    );

    updateTransformFromParameters(this, transformParameters);
  }

  /**
   * The node's local space scale. This is used internally to allow
   * animations in the model's asset to affect the node's properties.
   *
   * If the node's transformation was originally described using a matrix
   * in the model, then this will return undefined.
   *
   * @type {Cartesian3}
   *
   * @exception {DeveloperError} The scale of a node cannot be set if it was defined using a matrix in the model's asset.
   * @private
   */
  get scale() {
    return defined(this._transformParameters)
      ? this._transformParameters.scale
      : undefined;
  }

  set scale(value) {
    const transformParameters = this._transformParameters;
    //>>includeStart('debug', pragmas.debug);
    if (!defined(transformParameters)) {
      throw new DeveloperError(
        "The scale of a node cannot be set if it was defined using a matrix in the model.",
      );
    }
    //>>includeEnd('debug');
    const currentScale = transformParameters.scale;
    if (Cartesian3.equals(currentScale, value)) {
      return;
    }

    transformParameters.scale = Cartesian3.clone(
      value,
      transformParameters.scale,
    );

    updateTransformFromParameters(this, transformParameters);
  }

  /**
   * The node's morph weights. This is used internally to allow animations
   * in the model's asset to affect the node's properties.
   *
   * @type {number[]}
   *
   * @private
   */
  get morphWeights() {
    return this._morphWeights;
  }

  set morphWeights(value) {
    const valueLength = value.length;
    //>>includeStart('debug', pragmas.debug);
    if (this._morphWeights.length !== valueLength) {
      throw new DeveloperError(
        "value must have the same length as the original weights array.",
      );
    }
    //>>includeEnd('debug');
    for (let i = 0; i < valueLength; i++) {
      this._morphWeights[i] = value[i];
    }
  }

  /**
   * The skin applied to this node, if it exists.
   *
   * @type {ModelSkin}
   * @readonly
   *
   * @private
   */
  get runtimeSkin() {
    return this._runtimeSkin;
  }

  /**
   * The computed joint matrices of this node, derived from its skin.
   *
   * @type {Matrix4[]}
   * @readonly
   *
   * @private
   */
  get computedJointMatrices() {
    return this._computedJointMatrices;
  }
}

function initialize(runtimeNode) {
  const transform = runtimeNode.transform;
  const transformToRoot = runtimeNode.transformToRoot;
  const computedTransform = runtimeNode._computedTransform;
  runtimeNode._computedTransform = Matrix4.multiply(
    transformToRoot,
    transform,
    computedTransform,
  );

  const node = runtimeNode.node;
  if (!defined(node.matrix)) {
    runtimeNode._transformParameters = new TranslationRotationScale(
      node.translation,
      node.rotation,
      node.scale,
    );
  }

  if (defined(node.morphWeights)) {
    runtimeNode._morphWeights = node.morphWeights.slice();
  }

  // If this node is affected by an articulation from the AGI_articulations
  // extension, add this node to its list of affected nodes.
  const articulationName = node.articulationName;
  if (defined(articulationName)) {
    const sceneGraph = runtimeNode.sceneGraph;
    const runtimeArticulations = sceneGraph._runtimeArticulations;

    const runtimeArticulation = runtimeArticulations[articulationName];
    if (defined(runtimeArticulation)) {
      runtimeArticulation.runtimeNodes.push(runtimeNode);
    }
  }
}

function updateTransformFromParameters(runtimeNode, transformParameters) {
  runtimeNode._transformDirty = true;

  runtimeNode._transform = Matrix4.fromTranslationRotationScale(
    transformParameters,
    runtimeNode._transform,
  );
}

export default ModelRuntimeNode;
