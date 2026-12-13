export interface WasmZstdDiagnostics {
  readonly wasmReady: boolean;
  readonly simdActive: boolean;
  readonly relaxedSimdActive: boolean;
  readonly arenaSlot: number;
  readonly threshold: number;
  readonly lastWasmUsed: boolean;
  readonly decompressCount: number;
  readonly lastDecompressedBytes: number;
}

export declare class WasmZstdBridge {
  threshold: number;
  readonly wasmReady: boolean;
  readonly simdActive: boolean;
  readonly relaxedSimdActive: boolean;
  loadWasm(glueUrlOverride?: string): Promise<boolean>;
  decompressSync(bytes: Uint8Array): Uint8Array | null;
  decompress(bytes: Uint8Array): Promise<Uint8Array>;
  freeBuffer(): void;
  free_buffer(): void;
  getDiagnostics(): WasmZstdDiagnostics;
  isDestroyed(): boolean;
  destroy(): undefined;
}

export declare function getSharedWasmZstdBridge(): WasmZstdBridge;

export default WasmZstdBridge;
