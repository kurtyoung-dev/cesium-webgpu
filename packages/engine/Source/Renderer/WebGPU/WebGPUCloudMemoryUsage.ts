export type CloudGpuResource = GPUTexture | GPUBuffer;
export type CloudTextureRetirementAcknowledgement = (
  destroyed: boolean,
) => void;
const ignoreRetirementAcknowledgement: CloudTextureRetirementAcknowledgement =
  () => {};
export type CloudGpuResourceVisitor = (
  resource: CloudGpuResource | null | undefined,
  retired?: boolean,
) => void;
type OwnerVisitor = (owner: object, visit: CloudGpuResourceVisitor) => void;
interface Owner {
  reference: WeakRef<object>;
  label: string;
  visit: OwnerVisitor;
}
interface Retirement {
  reference: WeakRef<GPUTexture>;
  failed: boolean;
  acknowledge: CloudTextureRetirementAcknowledgement;
}
interface Registry {
  owners: Set<Owner>;
  identities: WeakMap<object, Owner>;
  retired: Map<number, Retirement>;
  retiredIds: WeakMap<GPUTexture, Retirement>;
  next: number;
  gaps: number;
  lost: boolean;
  sampledPeakBytes: number;
}
const registries = new WeakMap<GPUDevice, Registry>();
const defaultVisitor: OwnerVisitor = (owner, visit) =>
  (
    owner as { visitGpuResources(visitor: CloudGpuResourceVisitor): void }
  ).visitGpuResources(visit);
const formatBytes: Partial<Record<GPUTextureFormat, number>> = {
  r8unorm: 1,
  r8uint: 1,
  r8sint: 1,
  r16float: 2,
  r16uint: 2,
  r16sint: 2,
  rg8unorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  r32float: 4,
  r32uint: 4,
  r32sint: 4,
  rg16float: 4,
  rg16uint: 4,
  rg16sint: 4,
  rgba8unorm: 4,
  "rgba8unorm-srgb": 4,
  bgra8unorm: 4,
  "bgra8unorm-srgb": 4,
  rgba8uint: 4,
  rgba8sint: 4,
  rg11b10ufloat: 4,
  rgba16float: 8,
  rgba16uint: 8,
  rgba16sint: 8,
  rg32float: 8,
  rg32uint: 8,
  rg32sint: 8,
  rgba32float: 16,
  rgba32uint: 16,
  rgba32sint: 16,
};
export function cloudGpuResourceBytes(
  resource: CloudGpuResource,
): number | undefined {
  const texture = resource as GPUTexture;
  if (typeof texture.format !== "string") {
    const size = (resource as GPUBuffer).size;
    return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
  }
  const bytes = formatBytes[texture.format],
    levels = texture.mipLevelCount ?? 1;
  const samples = texture.sampleCount ?? 1,
    depth = texture.depthOrArrayLayers ?? 1;
  if (
    !bytes ||
    ![texture.width, texture.height, depth, levels, samples].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    levels > 32
  ) {
    return undefined;
  }
  let result = 0;
  for (let level = 0; level < levels; level++) {
    result +=
      Math.max(1, Math.floor(texture.width / 2 ** level)) *
      Math.max(1, Math.floor(texture.height / 2 ** level)) *
      (texture.dimension === "3d"
        ? Math.max(1, Math.floor(depth / 2 ** level))
        : depth) *
      samples *
      bytes;
  }
  return Number.isSafeInteger(result) ? result : undefined;
}
function registry(device: GPUDevice): Registry {
  let value = registries.get(device);
  if (!value) {
    value = {
      owners: new Set(),
      identities: new WeakMap(),
      retired: new Map(),
      retiredIds: new WeakMap(),
      next: 0,
      gaps: 0,
      lost: false,
      sampledPeakBytes: 0,
    };
    registries.set(device, value);
    const current = value;
    void device.lost?.then(() => {
      current.lost = true;
      current.owners.clear();
      current.retired.clear();
    });
  }
  return value;
}
export function registerCloudMemoryOwner(
  device: GPUDevice,
  owner: object,
  label: string,
  visit: OwnerVisitor = defaultVisitor,
): void {
  //>>includeStart('debug', pragmas.debug);
  const value = registry(device);
  if (value.lost || value.identities.has(owner)) {
    return;
  }
  if (value.owners.size >= 1024) {
    for (const entry of value.owners) {
      if (!entry.reference.deref()) {
        value.owners.delete(entry);
      }
    }
  }
  if (value.owners.size >= 1024) {
    value.gaps++;
    return;
  }
  const entry = { reference: new WeakRef(owner), label, visit };
  value.identities.set(owner, entry);
  value.owners.add(entry);
  //>>includeEnd('debug');
}
/**
 * Retains diagnostic ownership until the resource owner acknowledges actual
 * destruction. Queuing a resource for later retirement is not an acknowledgement.
 */
export function retainCloudTextureUntilDestroy(
  device: GPUDevice,
  texture: GPUTexture,
): CloudTextureRetirementAcknowledgement {
  //>>includeStart('debug', pragmas.debug);
  const value = registry(device);
  if (value.lost) {
    return ignoreRetirementAcknowledgement;
  }
  const existing = value.retiredIds.get(texture);
  if (existing) {
    return existing.acknowledge;
  }
  if (value.retired.size >= 1024) {
    value.gaps++;
    return ignoreRetirementAcknowledgement;
  }
  const id = ++value.next;
  const entry: Retirement = {
    reference: new WeakRef(texture),
    failed: false,
    acknowledge(destroyed) {
      if (destroyed) {
        value.retired.delete(id);
      } else if (value.retired.has(id)) {
        entry.failed = true;
      }
    },
  };
  value.retiredIds.set(texture, entry);
  value.retired.set(id, entry);
  return entry.acknowledge;
  //>>includeEnd('debug');
  return ignoreRetirementAcknowledgement;
}

export function snapshotCloudGpuMemory(device: GPUDevice | null | undefined) {
  //>>includeStart('debug', pragmas.debug);
  const value = device ? registries.get(device) : undefined;
  if (!value) {
    return null;
  }
  const resources = new Map<
    CloudGpuResource,
    { retired: boolean; labels: Set<string> }
  >();
  let owners = 0,
    errors = 0,
    references = 0,
    unknownRetirements = 0;
  const add = (
    label: string,
    resource: CloudGpuResource | null | undefined,
    retired = false,
  ) => {
    if (!resource) {
      return;
    }
    references++;
    const current = resources.get(resource);
    if (current) {
      current.retired &&= retired;
      current.labels.add(label);
    } else {
      resources.set(resource, { retired, labels: new Set([label]) });
    }
  };
  for (const entry of value.owners) {
    const owner = entry.reference.deref();
    if (!owner) {
      value.owners.delete(entry);
      continue;
    }
    owners++;
    try {
      entry.visit(owner, (resource, retired) =>
        add(entry.label, resource, retired),
      );
    } catch {
      errors++;
    }
  }
  for (const entry of value.retired.values()) {
    const texture = entry.reference.deref();
    if (texture) {
      add("deferred textures", texture, true);
    }
    if (!texture || entry.failed) {
      unknownRetirements++;
    }
  }
  let activeBytes = 0,
    retiredBytes = 0,
    bufferBytes = 0,
    textureBytes = 0,
    unknownResources = 0,
    retiredResources = 0,
    multiplyReferencedBytes = 0;
  for (const [resource, entry] of resources) {
    const bytes = cloudGpuResourceBytes(resource);
    if (entry.retired) {
      retiredResources++;
    }
    if (bytes === undefined) {
      unknownResources++;
      continue;
    }
    if (entry.retired) {
      retiredBytes += bytes;
    } else {
      activeBytes += bytes;
    }
    if (typeof (resource as GPUTexture).format === "string") {
      textureBytes += bytes;
    } else {
      bufferBytes += bytes;
    }
    if (entry.labels.size > 1) {
      multiplyReferencedBytes += bytes;
    }
  }
  const bytes = activeBytes + retiredBytes;
  value.sampledPeakBytes = Math.max(value.sampledPeakBytes, bytes);
  return {
    scope: "registered-cloud-owners-on-device",
    deviceScoped: true,
    deviceLost: value.lost,
    bytesAreLogicalAllocationPayload: true,
    physicalVramComplete: false,
    allCloudMemoryComplete: false,
    excluded: [
      "driver allocation padding",
      "pipelines and shaders",
      "samplers and bind groups",
      "borrowed scene and atmosphere targets",
    ],
    activeBytes,
    retiredBytes,
    bytes,
    bufferBytes,
    textureBytes,
    sampledPeakBytes: value.sampledPeakBytes,
    resources: resources.size,
    retiredResources,
    owners,
    references,
    duplicateReferences: references - resources.size,
    multiplyReferencedBytes,
    unknownResources,
    unknownRetirements,
    ownerErrors: errors,
    metadataGaps: value.gaps,
    knownResourceBytesComplete:
      unknownResources === 0 &&
      unknownRetirements === 0 &&
      errors === 0 &&
      value.gaps === 0,
  };
  //>>includeEnd('debug');
  return null;
}
