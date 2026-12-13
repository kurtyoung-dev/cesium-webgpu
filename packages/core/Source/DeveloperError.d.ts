/**
 * Type declarations for DeveloperError.js.
 */
declare class DeveloperError extends Error {
  constructor(message?: string);
  static throwInstantiationError(): never;
}

export default DeveloperError;
