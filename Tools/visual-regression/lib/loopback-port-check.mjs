// loopback-port-check.mjs — is a port free on BOTH loopback families? (Brownlands, water-kit round 3)
//
// @purpose Port check that looks at both loopback families: a port is free only when a connect is refused on 127.0.0.1 AND on ::1, a listener on either family makes it in use, and any other connector outcome is reported as unknown, never as free; a pure decision over an injected connector plus a thin command-line entry (exit 0 all free, 1 any not free, 2 bad input).
// @status ACTIVE
//
// WHY A PIECE. `server.js` listens on `[::1]` only on this machine, so a check
// that dials `127.0.0.1` alone sees a refused connect and calls the port free
// while a server owns it. The two probes' own checks (a request to
// `localhost`, which resolves to either family) had the same hole in the other
// direction. The protocol of an Edge job asks "is the origin's port free" before
// it starts a server and "is anything listening" before it measures; this piece
// answers both from one place and names the family that holds the port.
//
// THE DECISION IS PURE. `decideLoopbackPort` takes one outcome per family and
// returns the verdict, so every case (free, in use on one family, in use on
// both, a family the host does not have, a connector error) is reachable
// without a socket. `checkLoopbackPort` runs the connector on both families
// (never stopping at the first) and hands the outcomes to the decision. The
// default connector is the only code here that opens a socket, and it is only
// reached from the command-line entry.
//
// An outcome is one of:
//   accepted     the connect succeeded: something listens on that family.
//   refused      ECONNREFUSED: nothing listens on that family.
//   unavailable  EADDRNOTAVAIL / EAFNOSUPPORT: the host has no such family, so
//                no listener can exist on it. Never enough alone to call a port
//                free: at least one family must have answered "refused".
//   error        anything else (timeout, reset, a connector that threw): the
//                port is UNKNOWN, and unknown is never free.
//
// Command line: node Tools/visual-regression/lib/loopback-port-check.mjs <port>...
//   exit 0  every port is free on both families
//   exit 1  at least one port is in use, or could not be proven free
//   exit 2  bad input (no port, or a port that is not an integer 1..65535)

import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";

/** The two loopback families, in the order they are asked and reported. */
export const LOOPBACK_ADDRESSES = Object.freeze([
  Object.freeze({ family: 4, host: "127.0.0.1" }),
  Object.freeze({ family: 6, host: "::1" }),
]);

/** How long the default connector waits for one family before it reports `error`. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 3000;

/**
 * Classify a socket error the way the decision reads it.
 *
 * @param {{code?: string, message?: string}|null|undefined} error The socket error.
 * @returns {{status: "refused"|"unavailable"|"error", code: string|null, message?: string}} The outcome.
 */
export function classifyConnectError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  if (code === "ECONNREFUSED") {
    return { status: "refused", code };
  }
  if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") {
    return { status: "unavailable", code };
  }
  return {
    status: "error",
    code,
    message: String(error?.message ?? error ?? "connect failed"),
  };
}

/**
 * The one function that opens a socket: dial `host:port` and say what answered.
 *
 * @param {{host: string, port: number, timeoutMs?: number}} target Where to dial.
 * @returns {Promise<{status: string, code?: string|null, message?: string}>} The outcome.
 */
export function connectLoopback({
  host,
  port,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
}) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      finish({
        status: "error",
        code: "ETIMEDOUT",
        message: `no answer from ${host}:${port} within ${timeoutMs} ms`,
      });
    }, timeoutMs);
    function finish(outcome) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    }
    socket.once("connect", () => finish({ status: "accepted" }));
    socket.once("error", (error) => finish(classifyConnectError(error)));
  });
}

/**
 * Decide one port from one outcome per family. Pure.
 *
 * @param {number} port The port (echoed into the reason).
 * @param {Array<{host: string, family: number, status: string, code?: string|null, message?: string}>} outcomes One per family asked.
 * @returns {{port: number, free: boolean, state: "free"|"in-use"|"unknown", inUseOn: string[], unknownOn: string[], reason: string, outcomes: Array<object>}} The decision.
 */
export function decideLoopbackPort(port, outcomes) {
  const inUseOn = outcomes
    .filter((outcome) => outcome.status === "accepted")
    .map((outcome) => outcome.host);
  const unknownOn = outcomes
    .filter(
      (outcome) =>
        !["accepted", "refused", "unavailable"].includes(outcome.status),
    )
    .map((outcome) => outcome.host);
  const refusedOn = outcomes
    .filter((outcome) => outcome.status === "refused")
    .map((outcome) => outcome.host);
  const detail = outcomes
    .map((outcome) => `${outcome.host} ${outcome.status}`)
    .join(", ");

  if (inUseOn.length > 0) {
    return {
      port,
      free: false,
      state: "in-use",
      inUseOn,
      unknownOn,
      reason: `port ${port} is in use on ${inUseOn.join(" and ")} (${detail}); a listener on either loopback family owns the port`,
      outcomes,
    };
  }
  if (unknownOn.length > 0 || refusedOn.length === 0) {
    const why =
      unknownOn.length > 0
        ? `could not be read on ${unknownOn.join(" and ")}`
        : "had no family that refused a connect";
    return {
      port,
      free: false,
      state: "unknown",
      inUseOn,
      unknownOn,
      reason: `port ${port} is not proven free: it ${why} (${detail}); an unread family is never counted as free`,
      outcomes,
    };
  }
  return {
    port,
    free: true,
    state: "free",
    inUseOn,
    unknownOn,
    reason: `port ${port} is free: no listener on ${LOOPBACK_ADDRESSES.map((a) => a.host).join(" or ")} (${detail})`,
    outcomes,
  };
}

/**
 * Check one port on both families.
 *
 * @param {number} port The port.
 * @param {{connect?: Function, addresses?: ReadonlyArray<{host: string, family: number}>}} [options] `connect({host, port})` resolves an outcome; a connector that throws is an `error` outcome.
 * @returns {Promise<object>} {@link decideLoopbackPort}'s decision.
 */
export async function checkLoopbackPort(
  port,
  { connect = connectLoopback, addresses = LOOPBACK_ADDRESSES } = {},
) {
  const outcomes = [];
  for (const { host, family } of addresses) {
    let answer;
    try {
      answer = await connect({ host, port });
    } catch (error) {
      answer = {
        status: "error",
        code: typeof error?.code === "string" ? error.code : null,
        message: String(error?.message ?? error ?? "connector threw"),
      };
    }
    outcomes.push({
      host,
      family,
      ...(answer ?? { status: "error", message: "connector returned nothing" }),
    });
  }
  return decideLoopbackPort(port, outcomes);
}

/**
 * Parse the ports of a command line.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {{ports: number[]}|{error: string}} The ports, or what was wrong.
 */
export function parsePorts(argv) {
  if (argv.length === 0) {
    return { error: "give at least one port" };
  }
  const ports = [];
  for (const raw of argv) {
    const port = Number(raw);
    if (
      !/^\d+$/.test(raw) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return { error: `not a port (an integer 1..65535): ${raw}` };
    }
    ports.push(port);
  }
  return { ports };
}

/**
 * The command-line entry, with every effect injected.
 *
 * @param {string[]} argv Arguments after the script name.
 * @param {{connect?: Function, stdout?: {write: Function}, stderr?: {write: Function}}} [io] Seams.
 * @returns {Promise<number>} The exit code: 0 all free, 1 any not free, 2 bad input.
 */
export async function main(
  argv,
  {
    connect = connectLoopback,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  const parsed = parsePorts(argv);
  if (parsed.error) {
    stderr.write(`loopback-port-check: ${parsed.error}\n`);
    return 2;
  }
  let code = 0;
  for (const port of parsed.ports) {
    const decision = await checkLoopbackPort(port, { connect });
    stdout.write(
      `${decision.free ? "FREE" : decision.state === "in-use" ? "IN USE" : "UNKNOWN"} ${decision.reason}\n`,
    );
    if (!decision.free) {
      code = 1;
    }
  }
  return code;
}

/**
 * Whether this module is the script Node was started with. Compares real paths:
 * a checkout reached through a junction or a symlink has a different spelling
 * in `argv[1]` than in `import.meta.url`, and a plain string comparison would
 * silently run nothing.
 *
 * @param {string} moduleUrl The module's `import.meta.url`.
 * @param {string|undefined} script `process.argv[1]`.
 * @returns {boolean} Whether the module is the entry point.
 */
export function isLoopbackEntry(moduleUrl, script = process.argv[1]) {
  if (!script) {
    return false;
  }
  try {
    return (
      fs.realpathSync(script) === fs.realpathSync(fileURLToPath(moduleUrl))
    );
  } catch {
    return false;
  }
}

if (isLoopbackEntry(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
