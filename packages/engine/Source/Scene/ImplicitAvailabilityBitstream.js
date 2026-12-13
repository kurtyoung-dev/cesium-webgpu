import { Check, DeveloperError, RuntimeError, defined } from "@cesium/core";
import {
  getSharedWasmImplicitTilesBridge,
  POPCNT_U8,
} from "./WasmImplicitTilesBridge.js";
import { isCesiumWasmAccelerationEnabled } from "./WasmLoader.js";

/**
 * An availability bitstream for use in an {@link ImplicitSubtree}. This handles
 * both Uint8Array bitstreams and constant values.
 *
 * @alias ImplicitAvailabilityBitstream
 * @constructor
 *
 * @param {object} options An object with the following properties:
 * @param {number} options.lengthBits The length of the bitstream in bits
 * @param {boolean} [options.constant] A single boolean value indicating the value of all the bits in the bitstream if they are all the same
 * @param {Uint8Array} [options.bitstream] An array of bytes storing the bitstream in binary
 * @param {number} [options.availableCount] A number indicating how many 1 bits are found in the bitstream
 * @param {boolean} [options.computeAvailableCountEnabled=false] If true, and options.availableCount is undefined, the availableCount will be computed from the bitstream.
 * @private
 * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
 */
class ImplicitAvailabilityBitstream {
  constructor(options) {
    const lengthBits = options.lengthBits;
    let availableCount = options.availableCount;

    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number("options.lengthBits", lengthBits);
    //>>includeEnd('debug');

    const constant = options.constant;
    const bitstream = options.bitstream;

    if (defined(constant)) {
      // if defined, constant must be 1 which means all tiles are available
      availableCount = lengthBits;
    } else {
      const expectedLength = Math.ceil(lengthBits / 8);
      if (bitstream.length !== expectedLength) {
        throw new RuntimeError(
          `Availability bitstream must be exactly ${expectedLength} bytes long to store ${lengthBits} bits. Actual bitstream was ${bitstream.length} bytes long.`,
        );
      }

      // Only compute the available count if requested, as this involves looping
      // over the bitstream.
      const computeAvailableCountEnabled =
        options.computeAvailableCountEnabled ?? false;
      if (
        !defined(availableCount) &&
        computeAvailableCountEnabled &&
        !isCesiumWasmAccelerationEnabled()
      ) {
        availableCount = count1BitsLinear(bitstream, lengthBits);
      } else if (!defined(availableCount) && computeAvailableCountEnabled) {
        const numRankBlocks =
          expectedLength >= 64 ? Math.ceil(expectedLength / 64) : 0;
        if (numRankBlocks > 0) {
          this._rankBlocks = new Uint32Array(numRankBlocks);
        }
        availableCount = count1Bits(bitstream, lengthBits, this._rankBlocks);
      }
    }

    this._lengthBits = lengthBits;
    this._availableCount = availableCount;
    this._constant = constant;
    this._bitstream = bitstream;
  }

  /**
   * Compute `rank1(bitEnd)`: the number of 1-bits in `[0..bitEnd)` in `O(1)` time
   * using 512-bit (`64`-byte) cumulative rank checkpoints built lazily on first query.
   *
   * @param {number} bitEnd Exclusive upper bit bound in `[0..lengthBits]`.
   * @returns {number}
   * @private
   */
  getRank1(bitEnd) {
    //>>includeStart('debug', pragmas.debug);
    if (bitEnd < 0 || bitEnd > this._lengthBits) {
      throw new DeveloperError("Bit index out of bounds.");
    }
    //>>includeEnd('debug');

    if (bitEnd === 0) {
      return 0;
    }
    if (defined(this._constant)) {
      return this._constant ? bitEnd : 0;
    }
    if (!defined(this._rankBlocks)) {
      const byteLen = this._bitstream.length;
      const numBlocks = Math.max(1, Math.ceil(byteLen / 64));
      this._rankBlocks = new Uint32Array(numBlocks);
      const total = count1Bits(
        this._bitstream,
        this._lengthBits,
        this._rankBlocks,
      );
      if (!defined(this._availableCount)) {
        this._availableCount = total;
      }
    }
    const fullBytes = bitEnd >> 3;
    const remBits = bitEnd & 7;
    // At the end of a bitstream whose byte length is a multiple of 64 the
    // block index is one past the last block; count from the last block.
    const blockIdx = Math.min(fullBytes >> 6, this._rankBlocks.length - 1);
    let count = this._rankBlocks[blockIdx] ?? 0;
    const blockStartByte = blockIdx << 6;
    for (let i = blockStartByte; i < fullBytes; i++) {
      count += POPCNT_U8[this._bitstream[i]];
    }
    if (remBits > 0) {
      count += POPCNT_U8[this._bitstream[fullBytes] & ((1 << remBits) - 1)];
    }
    return count;
  }

  /**
   * Get a bit from the availability bitstream as a Boolean. If the bitstream
   * is a constant, the constant value is returned instead.
   *
   * @param {number} index The integer index of the bit.
   * @returns {boolean} The value of the bit
   * @private
   */
  getBit(index) {
    //>>includeStart('debug', pragmas.debug);
    if (index < 0 || index >= this._lengthBits) {
      throw new DeveloperError("Bit index out of bounds.");
    }
    //>>includeEnd('debug');

    if (defined(this._constant)) {
      return this._constant;
    }

    // byteIndex is floor(index / 8)
    const byteIndex = index >> 3;
    const bitIndex = index % 8;

    return ((this._bitstream[byteIndex] >> bitIndex) & 1) === 1;
  }

  /**
   * The length of the bitstream in bits.
   *
   *
   * @type {number}
   * @readonly
   * @private
   */
  get lengthBits() {
    return this._lengthBits;
  }

  /**
   * The number of bits in the bitstream with value <code>1</code>.
   *
   *
   * @type {number}
   * @readonly
   * @private
   */
  get availableCount() {
    return this._availableCount;
  }
}

/**
 * Count the number of bits with value 1 in the bitstream. This is used for
 * computing availableCount if not precomputed
 *
 * @param {Uint8Array} bitstream The bitstream typed array
 * @param {number} lengthBits How many bits are in the bitstream
 * @private
 */
function count1Bits(bitstream, lengthBits, outRankBlocks) {
  if (!isCesiumWasmAccelerationEnabled()) {
    return getSharedWasmImplicitTilesBridge()._count1BitsJS(
      bitstream,
      lengthBits,
      outRankBlocks,
    );
  }
  return getSharedWasmImplicitTilesBridge().count1Bits(
    bitstream,
    lengthBits,
    outRankBlocks,
  );
}

/**
 * Count the number of bits with value 1 in the bitstream one bit at a time.
 *
 * @param {Uint8Array} bitstream The bitstream typed array
 * @param {number} lengthBits How many bits are in the bitstream
 * @private
 */
function count1BitsLinear(bitstream, lengthBits) {
  let count = 0;
  for (let i = 0; i < lengthBits; i++) {
    const byteIndex = i >> 3;
    const bitIndex = i % 8;
    count += (bitstream[byteIndex] >> bitIndex) & 1;
  }
  return count;
}

export default ImplicitAvailabilityBitstream;
