import { RuntimeError, defined } from "@cesium/core";
import FeatureDetection from "../Core/FeatureDetection.js";
import TaskProcessor from "../Core/TaskProcessor.js";

/**
 * @private
 */
class DracoLoader {
  static _getDecoderTaskProcessor() {
    if (!defined(DracoLoader._decoderTaskProcessor)) {
      const processor = new TaskProcessor(
        "decodeDraco",
        DracoLoader._maxDecodingConcurrency,
        Math.min(DracoLoader._maxDecodingConcurrency, 4),
      );
      processor
        .initWebAssemblyModule({
          wasmBinaryFile: "ThirdParty/draco_decoder.wasm",
          compileOnMainThread: true,
        })
        .then(function (result) {
          if (result) {
            DracoLoader._taskProcessorReady = true;
          } else {
            DracoLoader._error = new RuntimeError(
              "Draco decoder could not be initialized.",
            );
          }
        })
        .catch((error) => {
          DracoLoader._error = error;
        });
      DracoLoader._decoderTaskProcessor = processor;
    }

    return DracoLoader._decoderTaskProcessor;
  }

  /**
   * Decodes a compressed point cloud. Returns undefined if the task cannot be scheduled.
   * @private
   *
   * @exception {RuntimeError} Draco decoder could not be initialized.
   */
  static decodePointCloud(parameters) {
    const decoderTaskProcessor = DracoLoader._getDecoderTaskProcessor();
    if (defined(DracoLoader._error)) {
      throw DracoLoader._error;
    }

    if (!DracoLoader._taskProcessorReady) {
      // The task processor is not ready to schedule tasks
      return;
    }
    return decoderTaskProcessor.scheduleTask(parameters, [
      parameters.buffer.buffer,
    ]);
  }

  /**
   * Returns true when the Draco worker pool is initialized and has capacity to
   * accept another decode task this frame. Callers can check this before
   * copying compressed buffer views to avoid per-frame allocations while the
   * worker pool is saturated or initializing.
   *
   * @returns {boolean} True when a decode task can be scheduled immediately.
   * @private
   */
  static canScheduleDecode() {
    const decoderTaskProcessor = DracoLoader._getDecoderTaskProcessor();
    if (defined(DracoLoader._error)) {
      throw DracoLoader._error;
    }
    if (!DracoLoader._taskProcessorReady) {
      return false;
    }
    return (
      decoderTaskProcessor._activeTasks <
      decoderTaskProcessor._maximumActiveTasks
    );
  }

  /**
   * Decodes a buffer view. Returns undefined if the task cannot be scheduled.
   *
   * @param {object} options Object with the following properties:
   * @param {Uint8Array} options.array The typed array containing the buffer view data.
   * @param {object} options.bufferView The glTF buffer view object.
   * @param {Object<string, number>} options.compressedAttributes The compressed attributes.
   * @param {boolean} options.dequantizeInShader Whether POSITION and NORMAL attributes should be dequantized on the GPU.
   *
   * @returns {Promise} A promise that resolves to the decoded indices and attributes.
   * @private
   *
   * @exception {RuntimeError} Draco decoder could not be initialized.
   */
  static decodeBufferView(options) {
    const decoderTaskProcessor = DracoLoader._getDecoderTaskProcessor();

    if (defined(DracoLoader._error)) {
      throw DracoLoader._error;
    }

    if (!DracoLoader._taskProcessorReady) {
      // The task processor is not ready to schedule tasks
      return;
    }

    return decoderTaskProcessor.scheduleTask(options, [options.array.buffer]);
  }
}

// Maximum concurrency to use when decoding draco models
DracoLoader._maxDecodingConcurrency = Math.max(
  FeatureDetection.hardwareConcurrency - 1,
  1,
);

// Exposed for testing purposes
DracoLoader._decoderTaskProcessor = undefined;
DracoLoader._taskProcessorReady = false;
DracoLoader._error = undefined;

/**
 * When true, a glTF Draco primitive does not prepare a decode (it does not copy
 * its compressed buffer view) while {@link DracoLoader.canScheduleDecode}
 * reports that the decoder pool is still initializing or has no free worker.
 * When false, every waiting primitive copies its buffer view and offers the
 * decode to the pool on every frame until the pool accepts it.
 *
 * @type {boolean}
 * @default false
 * @private
 */
DracoLoader.waitForFreeDecoder = false;

/**
 * When true, on a context that keeps vertex typed arrays on the CPU
 * (<code>context.requiresVertexTypedArrayRetention</code>), the decoder workers
 * dequantize every Draco attribute to floating point and no quantization is
 * handed to the model. When false, quantized attributes stay quantized, as they
 * do on every other context. The two paths round differently, so vertex values
 * are close but not bit-identical.
 *
 * @type {boolean}
 * @default false
 * @private
 */
DracoLoader.dequantizeInWorker = false;

export default DracoLoader;
