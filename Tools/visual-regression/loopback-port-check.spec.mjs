// loopback-port-check.spec.mjs — behaviour of the both-families port check (Brownlands, water-kit round 3).
// Pure Node: no socket, no browser, no build, no network. Every connector here is a fake.
//
// @purpose Pins lib/loopback-port-check.mjs: a port is free only when a connect is refused on 127.0.0.1 AND ::1; a listener on ::1 alone (the server.js case) or on 127.0.0.1 alone is in use and named; a family the host lacks never frees a port by itself; any other connector outcome is unknown, never free; the entry returns 0 / 1 / 2.
// @status ACTIVE
//
// The cases assert what the check ANSWERS for a given set of per-family
// outcomes, never how the check is written. The inertness mutants live in the
// hand-back (the deciding branch made unreachable in the module, then this spec
// run alone): the `::1` dial skipped, and the in-use branch of the decision.
//
// Run: node --test Tools/visual-regression/loopback-port-check.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  LOOPBACK_ADDRESSES,
  checkLoopbackPort,
  classifyConnectError,
  decideLoopbackPort,
  isLoopbackEntry,
  main,
  parsePorts,
} from "./lib/loopback-port-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(HERE, "lib", "loopback-port-check.mjs");

/**
 * A connector that answers per host and records every host it was asked.
 *
 * @param {Record<string, object|Error>} byHost Answer (or an error to throw) per host.
 * @returns {{connect: Function, asked: Array<string>}} The fake and its log.
 */
function fakeConnector(byHost) {
  const asked = [];
  return {
    asked,
    async connect({ host, port }) {
      asked.push(`${host}:${port}`);
      const answer = byHost[host];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
}

const REFUSED = { status: "refused", code: "ECONNREFUSED" };
const ACCEPTED = { status: "accepted" };

/** A writable that keeps what it was given. */
function sink() {
  const chunks = [];
  return { write: (text) => chunks.push(text), text: () => chunks.join("") };
}

test("P1 a port is free only when both families refuse", async (t) => {
  await t.test(
    "refused on 127.0.0.1 and on ::1 is free, and both were asked",
    async () => {
      const fake = fakeConnector({ "127.0.0.1": REFUSED, "::1": REFUSED });
      const decision = await checkLoopbackPort(8095, { connect: fake.connect });
      assert.equal(decision.free, true);
      assert.equal(decision.state, "free");
      assert.deepEqual(fake.asked, ["127.0.0.1:8095", "::1:8095"]);
    },
  );

  await t.test(
    "refused on 127.0.0.1 but accepted on ::1 (the server.js case) is IN USE and names ::1",
    async () => {
      const fake = fakeConnector({ "127.0.0.1": REFUSED, "::1": ACCEPTED });
      const decision = await checkLoopbackPort(8094, { connect: fake.connect });
      assert.equal(decision.free, false);
      assert.equal(decision.state, "in-use");
      assert.deepEqual(decision.inUseOn, ["::1"]);
      assert.match(decision.reason, /in use on ::1/);
      assert.deepEqual(
        fake.asked,
        ["127.0.0.1:8094", "::1:8094"],
        "the second family is asked even when the first one said nothing listens",
      );
    },
  );

  await t.test(
    "accepted on 127.0.0.1 only is in use and names 127.0.0.1",
    async () => {
      const fake = fakeConnector({ "127.0.0.1": ACCEPTED, "::1": REFUSED });
      const decision = await checkLoopbackPort(8094, { connect: fake.connect });
      assert.equal(decision.free, false);
      assert.deepEqual(decision.inUseOn, ["127.0.0.1"]);
    },
  );

  await t.test("accepted on both names both", async () => {
    const fake = fakeConnector({ "127.0.0.1": ACCEPTED, "::1": ACCEPTED });
    const decision = await checkLoopbackPort(8094, { connect: fake.connect });
    assert.deepEqual(decision.inUseOn, ["127.0.0.1", "::1"]);
  });

  await t.test(
    "a connector error other than refused is unknown, never free",
    async () => {
      for (const answer of [
        { status: "error", code: "ETIMEDOUT", message: "no answer" },
        new Error("socket exploded"),
        undefined,
      ]) {
        const fake = fakeConnector({ "127.0.0.1": REFUSED, "::1": answer });
        const decision = await checkLoopbackPort(8094, {
          connect: fake.connect,
        });
        assert.equal(decision.free, false, String(answer));
        assert.equal(decision.state, "unknown", String(answer));
        assert.deepEqual(decision.unknownOn, ["::1"]);
        assert.match(decision.reason, /never counted as free/);
      }
    },
  );

  await t.test(
    "an error on one family does not hide a listener on the other",
    async () => {
      const fake = fakeConnector({
        "127.0.0.1": { status: "error", code: "ETIMEDOUT" },
        "::1": ACCEPTED,
      });
      const decision = await checkLoopbackPort(8094, { connect: fake.connect });
      assert.equal(decision.state, "in-use");
      assert.deepEqual(decision.unknownOn, ["127.0.0.1"]);
    },
  );

  await t.test(
    "a family the host lacks does not free a port by itself, and does not block a refused one",
    async () => {
      const lacksV6 = fakeConnector({
        "127.0.0.1": REFUSED,
        "::1": { status: "unavailable", code: "EADDRNOTAVAIL" },
      });
      assert.equal(
        (await checkLoopbackPort(8094, { connect: lacksV6.connect })).free,
        true,
      );
      const lacksBoth = fakeConnector({
        "127.0.0.1": { status: "unavailable", code: "EAFNOSUPPORT" },
        "::1": { status: "unavailable", code: "EADDRNOTAVAIL" },
      });
      const none = await checkLoopbackPort(8094, {
        connect: lacksBoth.connect,
      });
      assert.equal(none.free, false);
      assert.equal(none.state, "unknown");
    },
  );

  await t.test(
    "the real error codes classify as the decision reads them",
    () => {
      assert.equal(
        classifyConnectError({ code: "ECONNREFUSED" }).status,
        "refused",
      );
      assert.equal(
        classifyConnectError({ code: "EADDRNOTAVAIL" }).status,
        "unavailable",
      );
      assert.equal(
        classifyConnectError({ code: "EAFNOSUPPORT" }).status,
        "unavailable",
      );
      assert.equal(
        classifyConnectError({ code: "ECONNRESET" }).status,
        "error",
      );
      assert.equal(classifyConnectError(null).status, "error");
    },
  );

  await t.test(
    "the two families are the ones the brief names, in order",
    () => {
      assert.deepEqual(
        LOOPBACK_ADDRESSES.map((a) => a.host),
        ["127.0.0.1", "::1"],
      );
    },
  );

  await t.test(
    "the decision is pure: the same outcomes give the same answer",
    () => {
      const outcomes = [
        { host: "127.0.0.1", family: 4, ...REFUSED },
        { host: "::1", family: 6, ...ACCEPTED },
      ];
      assert.deepEqual(
        decideLoopbackPort(8094, outcomes),
        decideLoopbackPort(8094, outcomes),
      );
    },
  );
});

test("P1 the entry exits 0 when every port is free, 1 when any is not, 2 on bad input", async (t) => {
  await t.test("0: every port free on both families", async () => {
    const fake = fakeConnector({ "127.0.0.1": REFUSED, "::1": REFUSED });
    const out = sink();
    const err = sink();
    const code = await main(["8095", "8096"], {
      connect: fake.connect,
      stdout: out,
      stderr: err,
    });
    assert.equal(code, 0);
    assert.equal(fake.asked.length, 4, "both ports on both families");
    assert.equal(out.text().split("\n").filter(Boolean).length, 2);
    assert.match(out.text(), /^FREE port 8095/);
    assert.equal(err.text(), "");
  });

  await t.test(
    "1: one port in use on ::1 among free ones, and the line names the family",
    async () => {
      const fake = {
        asked: [],
        async connect({ host, port }) {
          return port === 8094 && host === "::1" ? ACCEPTED : REFUSED;
        },
      };
      const out = sink();
      const code = await main(["8095", "8094"], {
        connect: fake.connect,
        stdout: out,
        stderr: sink(),
      });
      assert.equal(code, 1);
      assert.match(out.text(), /FREE port 8095/);
      assert.match(out.text(), /IN USE port 8094 is in use on ::1/);
    },
  );

  await t.test("1: a port that could not be read is not free", async () => {
    const fake = fakeConnector({
      "127.0.0.1": REFUSED,
      "::1": { status: "error", code: "ETIMEDOUT" },
    });
    const out = sink();
    const code = await main(["8094"], {
      connect: fake.connect,
      stdout: out,
      stderr: sink(),
    });
    assert.equal(code, 1);
    assert.match(out.text(), /^UNKNOWN /);
  });

  await t.test(
    "2: no port, a non-integer, zero and above 65535 are bad input and dial nothing",
    async () => {
      for (const argv of [
        [],
        ["abc"],
        ["0"],
        ["65536"],
        ["80.5"],
        ["8095", "-1"],
        ["1e3"],
      ]) {
        const fake = fakeConnector({ "127.0.0.1": REFUSED, "::1": REFUSED });
        const err = sink();
        const code = await main(argv, {
          connect: fake.connect,
          stdout: sink(),
          stderr: err,
        });
        assert.equal(code, 2, JSON.stringify(argv));
        assert.deepEqual(
          fake.asked,
          [],
          `${JSON.stringify(argv)} dialed nothing`,
        );
        assert.match(err.text(), /loopback-port-check:/);
      }
    },
  );

  await t.test("the boundary ports 1 and 65535 are accepted as input", () => {
    assert.deepEqual(parsePorts(["1", "65535"]), { ports: [1, 65535] });
  });
});

test("the entry guard compares real paths, not spellings", () => {
  const url = pathToFileURL(MODULE_PATH).href;
  assert.equal(isLoopbackEntry(url, MODULE_PATH), true);
  assert.equal(
    isLoopbackEntry(
      url,
      path.join(HERE, "lib", "..", "lib", "loopback-port-check.mjs"),
    ),
    true,
    "a path spelled through a parent segment is the same file",
  );
  assert.equal(isLoopbackEntry(url, fileURLToPath(import.meta.url)), false);
  assert.equal(isLoopbackEntry(url, undefined), false);
  assert.equal(
    isLoopbackEntry(url, path.join(HERE, "lib", "no-such-file.mjs")),
    false,
  );
});
