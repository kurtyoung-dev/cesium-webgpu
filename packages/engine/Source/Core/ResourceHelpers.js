import clone from "./clone.js";
import combine from "./combine.js";
import defined from "./defined.js";
import DeveloperError from "./DeveloperError.js";
import getAbsoluteUri from "./getAbsoluteUri.js";
import objectToQuery from "./objectToQuery.js";
import queryToObject from "./queryToObject.js";
import RequestState from "./RequestState.js";
import RuntimeError from "./RuntimeError.js";

// The module-private helpers of Resource: url and query parsing, the origin
// key that scopes inherited credentials, the re-entry check of a request and
// the data uri decoder.

// The `<scheme>:` and `//<authority>` prefixes of a url, exactly as they were
// written. A url has to come back out of a Resource the way the caller spelled
// it, and neither `URL` nor `URL.origin` can rebuild one: the parser lower-cases
// the scheme and the host, `origin` drops any userinfo, and `origin` is the
// literal string "null" for every scheme the URL Standard does not treat as
// special (file:, mailto:, any application scheme).
const schemeAndAuthorityRegex = /^([a-zA-Z][a-zA-Z0-9+\-.]*:)?(\/\/[^/?#]*)/;

// A url that stops at its authority; serialising one yields a root path.
const authorityOnlyRegex = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\/[^/?#]*$/;

// A url that carries a scheme of its own.
const schemeRegex = /^[a-zA-Z][a-zA-Z0-9+\-.]*:/;

// The authority a `file:` url was written with.
const fileAuthorityRegex = /^file:\/\/([^/?#]*)/i;

// What `getUrlOrigin` answers for a url the URL parser rejects. No parsed url
// serialises to it (a parsed scheme never contains `<`).
const unfetchableUrlKey = "<unfetchable>";

const xhrBlobSupported = (function () {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "#", true);
    xhr.responseType = "blob";
    return xhr.responseType === "blob";
  } catch (e) {
    return false;
  }
})();

/**
 * Clones a value if it is defined, otherwise returns the default value
 *
 * @param {object} [value] The value to clone.
 * @param {object} [defaultValue] The default value.
 *
 * @returns {object} A clone of value or the defaultValue.
 *
 * @private
 */
function defaultClone(value, defaultValue) {
  return defined(value) ? clone(value) : defaultValue;
}

/**
 * Parses a query string and returns the object equivalent.
 *
 * @param {string} queryString The query string
 * @returns {object}
 *
 * @private
 */
function parseQueryString(queryString) {
  if (queryString.length === 0) {
    return {};
  }

  // Special case where the querystring is just a string, not key/value pairs
  if (!queryString.includes("=")) {
    return { [queryString]: undefined };
  }

  return queryToObject(queryString);
}

/**
 * Resolves the server a url is addressed to, using the document's base uri when the url is
 * relative to it (a url with a special scheme but no `//`, such as `https:host/x`, is relative
 * to a page of that scheme), as a key that is compared for equality. A url that names a
 * server resolves to its scheme and host (`https://host:8443`, `custom-scheme://host`,
 * `file://host` for a UNC share); a url that names none resolves to its scheme alone (`file:`,
 * `data:`, `mailto:`), so it equals only another url of the same scheme that names no server
 * either. A `blob:` url resolves to the http(s) origin embedded in it, and a url the URL parser
 * rejects resolves to a key no server has. Returns undefined only for a relative url outside a
 * browser, which has not been resolved at all. Callers treat undefined as "unknown", never as
 * "different".
 *
 * @param {string} url The url whose origin is wanted.
 * @returns {string|undefined} The key of the server the url is addressed to, or undefined if it
 * cannot be determined.
 *
 * @private
 */
function getUrlOrigin(url) {
  if (!defined(url) || url.length === 0) {
    return undefined;
  }

  const absolute = getAbsoluteUri(url);
  let parsed;
  try {
    // A scheme-bearing url with no `//` is relative to a page of the same
    // special scheme (`https:host/x` from an `https` page is a path on the
    // page's own server), and that is where the request goes.
    parsed =
      typeof document === "undefined"
        ? new URL(absolute)
        : new URL(absolute, document.baseURI ?? document.location.href);
  } catch {
    // Outside a browser a relative url comes back unresolved, and names a
    // server nobody knows yet. Anything else the parser rejects is a url no
    // request can be sent to -- and the engines do not agree on which urls
    // those are (Chromium rejects `custom-scheme://` with a non-ASCII host
    // that Node percent-encodes), so reading it as "unknown" forwarded the
    // parent's credentials in one engine and dropped them in the other.
    return typeof document === "undefined" && !schemeRegex.test(absolute)
      ? undefined
      : unfetchableUrlKey;
  }

  // The key is built from `protocol` and `host`, never from `URL.origin`: the
  // two engines this runs in serialise `origin` differently for the same url.
  // Node gives the literal "null" for every scheme the URL Standard does not
  // call special, while Chromium gives "file://" for EVERY `file:` url, with a
  // host or without one. Keyed on `origin`, `file://parent.invalid/share/a`
  // and `file://evil.invalid/share/x` compared equal in Chromium and the
  // parent's credentials reached the other share. `protocol` and `host` are
  // serialised identically by both.
  if (parsed.protocol === "blob:") {
    // A blob's own origin is the one embedded in it; it is only a server when
    // that is an http(s) origin, whose serialisation both engines agree on.
    const embedded = parsed.origin;
    return embedded.startsWith("http://") || embedded.startsWith("https://")
      ? embedded
      : parsed.protocol;
  }

  // An opaque scheme's host is kept in the case it was written in, so the key
  // folds it; a special scheme's host is already folded and this is a no-op.
  // A url that names no server keys on its scheme alone, which no url that
  // names one can equal.
  let host = parsed.host;
  if (host.length === 0 && parsed.protocol === "file:") {
    // Firefox parses `file://server/share/x` with an empty host, where
    // Chromium and Node keep `server`, so two different shares keyed alike
    // there and the parent's credentials reached the other one. Read the
    // server from the url as written instead; `localhost` names no server, as
    // the URL Standard says.
    const written = fileAuthorityRegex.exec(absolute);
    const authority = defined(written) ? written[1].toLowerCase() : "";
    host = authority === "localhost" ? "" : authority;
  }
  return host.length > 0
    ? `${parsed.protocol}//${host.toLowerCase()}`
    : parsed.protocol;
}

/**
 * This combines a map of query parameters.
 *
 * @param {object} q1 The first map of query parameters. Values in this map will take precedence if preserveQueryParameters is false.
 * @param {object} q2 The second map of query parameters.
 * @param {boolean} preserveQueryParameters If true duplicate parameters will be concatenated into an array. If false, keys in q1 will take precedence.
 *
 * @returns {object} The combined map of query parameters.
 *
 * @example
 * const q1 = {
 *   a: 1,
 *   b: 2
 * };
 * const q2 = {
 *   a: 3,
 *   c: 4
 * };
 * const q3 = {
 *   b: [5, 6],
 *   d: 7
 * }
 *
 * // Returns
 * // {
 * //   a: [1, 3],
 * //   b: 2,
 * //   c: 4
 * // };
 * combineQueryParameters(q1, q2, true);
 *
 * // Returns
 * // {
 * //   a: 1,
 * //   b: 2,
 * //   c: 4
 * // };
 * combineQueryParameters(q1, q2, false);
 *
 * // Returns
 * // {
 * //   a: 1,
 * //   b: [2, 5, 6],
 * //   d: 7
 * // };
 * combineQueryParameters(q1, q3, true);
 *
 * // Returns
 * // {
 * //   a: 1,
 * //   b: 2,
 * //   d: 7
 * // };
 * combineQueryParameters(q1, q3, false);
 *
 * @private
 */
function combineQueryParameters(q1, q2, preserveQueryParameters) {
  if (!preserveQueryParameters) {
    return combine(q1, q2);
  }

  const result = clone(q1, true);
  for (const param in q2) {
    if (q2.hasOwnProperty(param)) {
      let value = result[param];
      const q2Value = q2[param];
      if (defined(value)) {
        if (!Array.isArray(value)) {
          value = result[param] = [value];
        }

        result[param] = value.concat(q2Value);
      } else {
        result[param] = Array.isArray(q2Value) ? q2Value.slice() : q2Value;
      }
    }
  }

  return result;
}

/**
 * Converts a query object into a string.
 *
 * @param {object} queryObject The object with query parameters
 * @returns {string}
 *
 * @private
 */
function stringifyQuery(queryObject) {
  const keys = Object.keys(queryObject);

  if (keys.length === 0) {
    return "";
  }
  if (keys.length === 1 && !defined(queryObject[keys[0]])) {
    // We have 1 key with an undefined value, so this is just a string, not key/value pairs
    return `?${keys[0]}`;
  }

  return `?${objectToQuery(queryObject)}`;
}

/**
 * Checks to make sure the Resource isn't already being requested.
 *
 * @param {Request} request The request to check.
 *
 * @private
 */
function checkAndResetRequest(request) {
  if (
    request.state === RequestState.ISSUED ||
    request.state === RequestState.ACTIVE
  ) {
    throw new RuntimeError("The Resource is already being fetched.");
  }

  request.state = RequestState.UNISSUED;
  request.deferred = undefined;
}

const dataUriRegex = /^data:(.*?)(;base64)?,(.*)$/;

function decodeDataUriText(isBase64, data) {
  const result = decodeURIComponent(data);
  if (isBase64) {
    return atob(result);
  }
  return result;
}

function decodeDataUriArrayBuffer(isBase64, data) {
  const byteString = decodeDataUriText(isBase64, data);
  const buffer = new ArrayBuffer(byteString.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < byteString.length; i++) {
    view[i] = byteString.charCodeAt(i);
  }
  return buffer;
}

function decodeDataUri(dataUriRegexResult, responseType) {
  responseType = responseType ?? "";
  const mimeType = dataUriRegexResult[1];
  const isBase64 = !!dataUriRegexResult[2];
  const data = dataUriRegexResult[3];
  let buffer;
  let parser;

  switch (responseType) {
    case "":
    case "text":
      return decodeDataUriText(isBase64, data);
    case "arraybuffer":
      return decodeDataUriArrayBuffer(isBase64, data);
    case "blob":
      buffer = decodeDataUriArrayBuffer(isBase64, data);
      return new Blob([buffer], {
        type: mimeType,
      });
    case "document":
      parser = new DOMParser();
      return parser.parseFromString(
        decodeDataUriText(isBase64, data),
        mimeType,
      );
    case "json":
      return JSON.parse(decodeDataUriText(isBase64, data));
    default:
      //>>includeStart('debug', pragmas.debug);
      throw new DeveloperError(`Unhandled responseType: ${responseType}`);
    //>>includeEnd('debug');
  }
}

export {
  schemeAndAuthorityRegex,
  authorityOnlyRegex,
  xhrBlobSupported,
  defaultClone,
  parseQueryString,
  getUrlOrigin,
  combineQueryParameters,
  stringifyQuery,
  checkAndResetRequest,
  dataUriRegex,
  decodeDataUri,
};

// Namespace default export for build system barrel compatibility
const ResourceHelpers = Object.freeze({
  schemeAndAuthorityRegex,
  authorityOnlyRegex,
  xhrBlobSupported,
  defaultClone,
  parseQueryString,
  getUrlOrigin,
  combineQueryParameters,
  stringifyQuery,
  checkAndResetRequest,
  dataUriRegex,
  decodeDataUri,
});
export default ResourceHelpers;
