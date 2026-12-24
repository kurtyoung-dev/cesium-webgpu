/**
 * Decides which files of a package directory npm puts in the published tarball.
 * @purpose Answers whether `npm pack` carries one path, from a manifest's `files` list or an `.npmignore`, without running npm.
 * @status ACTIVE
 */

/** Paths npm puts in the tarball whatever the filter says. */
const ALWAYS_PUBLISHED = new Set(["package.json"]);

/**
 * Translate the glob subset these manifests use into a regular-expression body.
 *
 * @param {string} pattern One pattern with its anchors and negation removed.
 * @returns {string|null} The body, or null when the pattern is outside the subset.
 */
function compileGlobBody(pattern) {
  if (/[[\]{}()\\]/.test(pattern)) {
    return null;
  }
  let body = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        body += ".*";
        index += 1;
      } else {
        body += "[^/]*";
      }
    } else if (character === "?") {
      body += "[^/]";
    } else {
      body += character.replace(/[.+^$|]/g, "\\$&");
    }
  }
  return body;
}

/**
 * Parse one `.npmignore` line or one `files` entry.
 *
 * The supported subset is the one these manifests use: blank lines, `#`
 * comments, `!` negation, a leading `/` anchor, a trailing `/` directory, and
 * `*` / `?` / `**` globs. Anything else parses as `unsupported`, so an undecided
 * path gets reported rather than waved through.
 *
 * @param {string} line The raw line.
 * @returns {{kind: string, negated?: boolean, matches?: (relPath: string) => boolean, source?: string}} The parsed entry.
 */
function parsePublishPattern(line) {
  const trimmed = line.replace(/\r$/, "").trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    return { kind: "skip" };
  }
  let body = trimmed;
  let negated = false;
  if (body.startsWith("!")) {
    negated = true;
    body = body.slice(1);
  }
  let directoryOnly = false;
  if (body.endsWith("/")) {
    directoryOnly = true;
    body = body.slice(0, -1);
  }
  let anchored = false;
  if (body.startsWith("/")) {
    anchored = true;
    body = body.slice(1);
  } else if (body.includes("/")) {
    anchored = true;
  }
  const glob = body === "" ? null : compileGlobBody(body);
  if (glob === null) {
    return { kind: "unsupported", source: trimmed };
  }
  const head = anchored ? "^" : "(?:^|/)";
  const tail = directoryOnly ? "/.+$" : "(?:/.+)?$";
  const expression = new RegExp(head + glob + tail);
  return {
    kind: "pattern",
    negated,
    matches: (relPath) => expression.test(relPath),
  };
}

/**
 * The filter npm applies when it packs this manifest's directory.
 *
 * A `files` array is an allow list and takes precedence; without one npm falls
 * back to `.npmignore` as a deny list.
 *
 * @param {{files?: string[], npmignore?: string}} input The manifest's `files` and the directory's `.npmignore`.
 * @returns {{kind: string, entries: object[]}} The compiled filter.
 */
export function publishFilter({ files, npmignore }) {
  if (Array.isArray(files)) {
    return { kind: "files", entries: files.map(parsePublishPattern) };
  }
  return {
    kind: "npmignore",
    entries: (npmignore ?? "").split("\n").map(parsePublishPattern),
  };
}

/**
 * Whether the packed tarball carries one repo-relative path.
 *
 * @param {string} relPath A path relative to the package directory.
 * @param {{kind: string, entries: object[]}} filter From {@link publishFilter}.
 * @returns {string} `INCLUDED`, `EXCLUDED`, or `UNDECIDABLE`.
 */
export function classifyPublishedPath(relPath, filter) {
  const normalized = relPath.replace(/^\.\//, "");
  if (ALWAYS_PUBLISHED.has(normalized)) {
    return "INCLUDED";
  }
  if (filter.entries.some((entry) => entry.kind === "unsupported")) {
    return "UNDECIDABLE";
  }
  let selected = false;
  for (const entry of filter.entries) {
    if (entry.kind !== "pattern" || !entry.matches(normalized)) {
      continue;
    }
    selected = !entry.negated;
  }
  if (filter.kind === "files") {
    return selected ? "INCLUDED" : "EXCLUDED";
  }
  return selected ? "EXCLUDED" : "INCLUDED";
}
