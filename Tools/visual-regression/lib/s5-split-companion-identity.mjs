// s5-split-companion-identity.mjs
// @purpose The S5 probes' verdict on the build-source identity of a split host's companion modules: an identity that is not exact gives reasons for the provenance snapshot, so the run refuses as it does for an inexact host; an exact one gives none.
// @status ACTIVE

const NOT_EXACT = "split companion build source identity is not exact";

/**
 * Reasons for a provenance snapshot from the companions' build-source identity
 * (the result of `inspectBuildSourceIdentity` over the companion files). An
 * exact identity gives no reason; any other value gives at least one.
 *
 * @param {unknown} identity
 * @returns {string[]}
 */
export function splitCompanionIdentityReasons(identity) {
  if (identity?.ok === true) {
    return [];
  }
  const reasons = Array.isArray(identity?.reasons)
    ? identity.reasons.filter(
        (reason) => typeof reason === "string" && reason.length > 0,
      )
    : [];
  return reasons.length > 0
    ? reasons.map((reason) => `split companion: ${reason}`)
    : [NOT_EXACT];
}

/**
 * The reason for a companion identity that could not be inspected at all.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function splitCompanionIdentityErrorReason(error) {
  return `split companion build source identity: ${error?.message ?? String(error)}`;
}
