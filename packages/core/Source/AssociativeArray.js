// @ts-check

import defined from "./defined.js";
import DeveloperError from "./DeveloperError.js";

/**
 * A collection of key-value pairs that is stored as a hash for easy
 * lookup but also provides an array for fast iteration.
 *
 * @template T = unknown
 */
class AssociativeArray {
  constructor() {
    /**
     * @type {T[]}
     * @private
     */
    this._array = [];
    /**
     * @type {Map<string, T>}
     * @private
     */
    this._hash = new Map();
  }

  /**
   * Gets the number of items in the collection.
   *
   * @type {number}
   */
  get length() {
    return this._array.length;
  }

  /**
   * Gets an unordered array of all values in the collection.
   * This is a live array that will automatically reflect the values in the collection,
   * it should not be modified directly.
   *
   * @type {Array<T>}
   */
  get values() {
    return this._array;
  }

  /**
   * Determines if the provided key is in the array.
   *
   * @param {string|number} key The key to check.
   * @returns {boolean} <code>true</code> if the key is in the array, <code>false</code> otherwise.
   */
  contains(key) {
    //>>includeStart('debug', pragmas.debug);
    if (typeof key !== "string" && typeof key !== "number") {
      throw new DeveloperError("key is required to be a string or number.");
    }
    //>>includeEnd('debug');
    return defined(this._hash.get(String(key)));
  }

  /**
   * Associates the provided key with the provided value.  If the key already
   * exists, it is overwritten with the new value.
   *
   * @param {string|number} key A unique identifier.
   * @param {T} value The value to associate with the provided key.
   */
  set(key, value) {
    //>>includeStart('debug', pragmas.debug);
    if (typeof key !== "string" && typeof key !== "number") {
      throw new DeveloperError("key is required to be a string or number.");
    }
    //>>includeEnd('debug');

    const k = String(key);
    const oldValue = this._hash.get(k);
    if (value !== oldValue) {
      this.remove(k);
      this._hash.set(k, value);
      this._array.push(value);
    }
  }

  /**
   * Retrieves the value associated with the provided key.
   *
   * @param {string|number} key The key whose value is to be retrieved.
   * @returns {T} The associated value, or undefined if the key does not exist in the collection.
   */
  get(key) {
    //>>includeStart('debug', pragmas.debug);
    if (typeof key !== "string" && typeof key !== "number") {
      throw new DeveloperError("key is required to be a string or number.");
    }
    //>>includeEnd('debug');
    return this._hash.get(String(key));
  }

  /**
   * Removes a key-value pair from the collection.
   *
   * @param {string|number} key The key to be removed.
   * @returns {boolean} True if it was removed, false if the key was not in the collection.
   */
  remove(key) {
    //>>includeStart('debug', pragmas.debug);
    if (defined(key) && typeof key !== "string" && typeof key !== "number") {
      throw new DeveloperError("key is required to be a string or number.");
    }
    //>>includeEnd('debug');

    if (!defined(key)) {
      return false;
    }
    const k = String(key);
    const value = this._hash.get(k);
    const hasValue = defined(value);
    if (hasValue) {
      const array = this._array;
      array.splice(array.indexOf(value), 1);
      this._hash.delete(k);
    }
    return hasValue;
  }

  /**
   * Clears the collection.
   */
  removeAll() {
    const array = this._array;
    if (array.length > 0) {
      this._hash.clear();
      array.length = 0;
    }
  }
}

export default AssociativeArray;
