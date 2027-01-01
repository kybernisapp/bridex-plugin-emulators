import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTunnel, TUNNEL_TIMES } from "../connect.mjs";
import { createClock, createFakeGateway, createGuard, tunnelFrame, until } from "./fakes.mjs";

const WINDOW = 262_144;
const MB = 1_048_576;
const FILE = fileURLToPath(new URL("../connect.mjs", import.meta.url));
const TUNNEL = /\/tunnel$/;
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;
/** Real time, only shorter, for the tests that need several attempts. */
const QUICK = { giveUpMs: 5000, pauseMs: 5, maxPauseMs: 20 };

async function setup(t) {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard });
  const lease = gateway.occupy({ runId: "bx-1", label: "team-a/tester" });
  const res = await fetch(`${gateway.url}/v1/leases/${lease.id}/handovers`, { method: "POST", headers: { Authorization: `Bearer ${gateway.token}` } });
  const { secret: key } = await res.json();
  const start = async (options = {}) => {
    const tunnel = await createTunnel({ url: gateway.url, lease: lease.id, key, times: QUICK, ...options });
    guard.cleanup(() => tunnel.close());
    return tunnel;
  };
  /** A connection as an `adb` server makes it. */
  const dial = async ({ port }) => {
    const socket = connect(port, "127.0.0.1");
    guard.cleanup(() => socket.destroy());
    socket.on("error", () => {});
    socket.gone = new Promise((resolve) => socket.once("close", resolve));
    await once(socket, "connect");
    return socket;
  };
  const connections = () => gateway.tunnels.flatMap((one) => one.connections);
  const attempts = () => gateway.calls.filter((c) => TUNNEL.test(c.path)).length;
  const reasonOf = async (tunnel) => {
    const reason = await tunnel.ended;
    guard.check("the reason of the end", reason);
    guard.poolToken(lease.id);
    guard.check("the reason of the end", reason);
    return reason;
  };
  return { guard, gateway, lease, key, start, dial, connections, attempts, reasonOf };
}

async function answered(socket, text) {
  socket.write(text);
  let got = "";
  while (got.length < text.length) got += (await once(socket, "data"))[0];
  assert.equal(got, text);
}

const refusedPort = (port) =>
  new Promise((resolve) => connect(port, "127.0.0.1").once("connect", () => resolve(false)).once("error", () => resolve(true)));

describe("frames", () => {
  test("HELLO, OPEN, DATA, CREDIT and RESET have the documented bytes", async (t) => {
    const { gateway, start, dial } = await setup(t);
    const tunnel = await start();
    assert.equal(await tunnel.ready, true);
    const socket = await dial(tunnel);
    await answered(socket, "hi");
    socket.destroy();
    const [{ frames }] = gateway.tunnels;
    await until(() => frames.length === 5, { what: "RESET" });
    assert.deepEqual(frames.map((f) => f.toString("latin1")), [
      '\x01\0\0\0\0{"tunnels":[{"kind":"emulator","emulatorPort":"adb"}]}',
      '\x02\0\0\0\x02{"kind":"emulator","emulatorPort":"adb"}',
      "\x03\0\0\0\x02hi",
      "\x04\0\0\0\x02\0\0\0\x02",
      "\x06\0\0\0\x02",
    ]);
  });

  test("the one-device key opens the tunnel, on 127.0.0.1 only", async (t) => {
    const { gateway, start } = await setup(t);
    const tunnel = await start({ url: `${gateway.url}/` });
    await tunnel.ready;
    assert.equal(gateway.calls.at(-1).as, "key");
    assert.ok(tunnel.port > 0);
    const outside = connect(tunnel.port, "::1");
    await assert.rejects(once(outside, "connect"));
  });

  test("a frame at the size limit passes both ways", async (t) => {
    const { gateway, start, dial, connections } = await setup(t);
    const sizes = [];
    gateway.onOpen = (c) => {
      c.onData = (bytes) => sizes.push(bytes.length);
      c.send(Buffer.alloc(65_536, 7));
    };
    const tunnel = await start();
    const socket = await dial(tunnel);
    let got = 0;
    socket.on("data", (bytes) => (got += bytes.length));
    socket.write(Buffer.alloc(200_000));
    await until(() => got === 65_536 && connections()[0]?.received === 200_000, { what: "all bytes" });
    assert.ok(Math.max(...sizes) <= 65_536);
  });
});

describe("flow control", () => {
  test("20 MB up, to a worker that reads slowly", async (t) => {
    const { gateway, start, dial, connections } = await setup(t);
    const sent = randomBytes(20 * MB);
    const hash = createHash("sha256");
    let owed = 0;
    gateway.onOpen = (c) => {
      c.autoCredit = false;
      c.onData = (bytes) => {
        hash.update(bytes);
        owed += bytes.length;
      };
    };
    const tunnel = await start();
    const socket = await dial(tunnel);
    // an odd start, so that the window ends in the middle of a frame
    socket.write(sent.subarray(0, 1001));
    await until(() => owed === 1001, { what: "the first bytes" });
    socket.write(sent.subarray(1001));
    await until(() => owed === WINDOW, { what: "a full window" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(owed, WINDOW, "nothing goes out without credit");
    const [c] = connections();
    await until(
      () => {
        if (owed) c.creditFor(owed);
        owed = 0;
        return c.received === sent.length;
      },
      { ms: 30_000, what: "20 MB" },
    );
    assert.equal(hash.digest("hex"), createHash("sha256").update(sent).digest("hex"));
  });

  test("20 MB down, to an adb that reads slowly", async (t) => {
    const { gateway, start, dial, connections } = await setup(t);
    const sent = randomBytes(20 * MB);
    gateway.onOpen = (c) => c.send(sent);
    const tunnel = await start();
    const socket = await dial(tunnel);
    socket.pause();
    let last = -1;
    // what the worker could send stands still: it is in the window and in the buffers of the system
    await until(
      async () => {
        const now = connections()[0]?.sent ?? 0;
        const still = now > 0 && now === last;
        last = now;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return still;
      },
      { what: "the worker to stop" },
    );
    assert.ok(last < 10 * MB, `the worker sent ${last} bytes to a reader that took none`);
    const hash = createHash("sha256");
    let got = 0;
    socket.on("data", (bytes) => {
      hash.update(bytes);
      got += bytes.length;
      socket.pause();
      setTimeout(() => socket.resume(), 1);
    });
    socket.resume();
    await until(() => got === sent.length, { ms: 30_000, what: "20 MB" });
    assert.equal(hash.digest("hex"), createHash("sha256").update(sent).digest("hex"));
  });
});

describe("one connection at a time", () => {
  test("a second connection replaces the first and gets the next even number", async (t) => {
    const { start, dial, connections } = await setup(t);
    const tunnel = await start();
    const first = await dial(tunnel);
    await answered(first, "one");
    const second = await dial(tunnel);
    await first.gone;
    await answered(second, "two");
    assert.deepEqual(connections().map((c) => [c.id, c.state]), [[2, "reset"], [4, "open"]]);
  });

  test("late frames of the replaced connection reach nobody", async (t) => {
    const { gateway, start, dial, connections } = await setup(t);
    const tunnel = await start();
    await answered(await dial(tunnel), "one");
    const second = await dial(tunnel);
    await answered(second, "two");
    gateway.tunnels[0].raw(tunnelFrame(0x03, 2, "late"));
    gateway.tunnels[0].raw(tunnelFrame(0x05, 2));
    await answered(second, "three");
    assert.equal(connections()[1].state, "open");
  });

  test("END closes the local connection after its last bytes", async (t) => {
    const { gateway, start, dial, connections } = await setup(t);
    gateway.onOpen = (c) => {
      c.send(Buffer.alloc(100_000, 1));
      c.end();
    };
    const socket = await dial(await start());
    let got = 0;
    socket.on("data", (bytes) => (got += bytes.length));
    await socket.gone;
    assert.equal(got, 100_000);
    await until(() => connections()[0].state === "reset", { what: "RESET" });
  });

  test("RESET closes the local connection, and the next one works", async (t) => {
    const { start, dial, connections } = await setup(t);
    const tunnel = await start();
    const first = await dial(tunnel);
    await answered(first, "one");
    connections()[0].reset();
    await first.gone;
    await answered(await dial(tunnel), "two");
  });
});

describe("a socket that drops", () => {
  for (const code of [undefined, 1001, 1011])
    test(`it comes back after ${code ?? "a cut"}`, async (t) => {
      const { gateway, start, dial, attempts } = await setup(t);
      const tunnel = await start();
      const first = await dial(tunnel);
      await answered(first, "one");
      gateway.fault("GET", TUNNEL, { status: 503 }, 2);
      gateway.dropTunnels(code);
      await first.gone;
      // it comes while the tunnel is down and waits for it
      await answered(await dial(tunnel), "two");
      assert.equal(attempts(), 4);
    });

  test("the lease is asked about after a failed upgrade; 503 and a cut answer do not end it", async (t) => {
    const { gateway, start } = await setup(t);
    gateway.fault("GET", TUNNEL, { status: 503 }, 3);
    gateway.fault("GET", ONE_LEASE, { status: 503, body: {} });
    gateway.fault("GET", ONE_LEASE, "drop");
    const tunnel = await start();
    assert.equal(await tunnel.ready, true);
    assert.equal(gateway.calls.filter((c) => c.method === "GET" && ONE_LEASE.test(c.path)).length, 3);
  });

  test("an upgrade or a worker without an answer is given up, and the next attempt works", async (t) => {
    const { gateway, start, attempts } = await setup(t);
    gateway.fault("GET", TUNNEL, "hang");
    gateway.silentTunnels = true;
    const tunnel = await start({ times: { ...QUICK, attemptMs: 200 } });
    await until(() => attempts() >= 3, { what: "the third attempt" });
    gateway.silentTunnels = false;
    assert.equal(await tunnel.ready, true);
  });

  test("a connection that died without a word is replaced once sent bytes stay unconfirmed", async (t) => {
    const { gateway, start, dial, attempts } = await setup(t);
    const tunnel = await start({ times: { ...QUICK, silentMs: 300 } });
    const first = await dial(tunnel);
    await answered(first, "one");
    gateway.tunnels[0].ws.pause();
    first.write("two");
    await first.gone;
    await answered(await dial(tunnel), "three");
    assert.equal(attempts(), 2);
  });

  test("a quiet connection with nothing unconfirmed stays, however long", async (t) => {
    const { start, dial, attempts } = await setup(t);
    const clock = createClock();
    const tunnel = await start({ clock, times: {} });
    const socket = await dial(tunnel);
    await answered(socket, "one");
    await until(() => clock.pending() === 0, { what: "the confirmation" });
    await clock.advance(600_000);
    await answered(socket, "two");
    assert.equal(attempts(), 1);
  });

  test("a device that is slow to take bytes but sends some is alive", async (t) => {
    const { gateway, start, dial, connections, attempts } = await setup(t);
    gateway.onOpen = (c) => (c.autoCredit = false);
    const clock = createClock();
    const tunnel = await start({ clock, times: {} });
    const socket = await dial(tunnel);
    socket.write("one");
    await until(() => connections()[0]?.received === 3, { what: "the bytes" });
    for (let i = 0; i < 3; i++) {
      await clock.advance(50_000);
      const heard = once(socket, "data");
      connections()[0].send("x");
      await heard;
    }
    assert.equal(attempts(), 1);
    await clock.advance(60_000);
    await socket.gone;
  });

  test("the limits: 60 s without a tunnel or a sign of life, pauses that grow to 8 s", () => {
    assert.deepEqual(TUNNEL_TIMES, { giveUpMs: 60_000, attemptMs: 15_000, checkMs: 10_000, silentMs: 60_000, pauseMs: 500, maxPauseMs: 8000 });
  });
});

describe("the end", () => {
  test("REFUSED: the code is named, the gateway's own text is not", async (t) => {
    const { gateway, start, attempts, reasonOf, dial } = await setup(t);
    gateway.refuseTunnels = { code: "TUNNELS_DISABLED", message: "not for wrk_9.lse_9" };
    const tunnel = await start();
    const { code, message } = await reasonOf(tunnel);
    assert.equal(code, "REFUSED");
    assert.match(message, /TUNNELS_DISABLED/);
    assert.doesNotMatch(message, /wrk_9/);
    assert.equal(await tunnel.ready, false);
    assert.equal(attempts(), 1);
    await assert.rejects(dial(tunnel));
  });

  test("tunnels switched off for good while the lease is fine: it ends after 60 s", async (t) => {
    const { gateway, start, reasonOf, attempts } = await setup(t);
    gateway.fault("GET", TUNNEL, { status: 501 }, Infinity);
    const clock = createClock();
    const began = clock.now();
    const tunnel = await start({ clock, times: {} });
    let reason;
    reasonOf(tunnel).then((r) => (reason = r));
    await until(async () => reason || (await clock.advance(100), reason), { ms: 20_000, what: "the end" });
    assert.equal(reason.code, "UNREACHABLE");
    assert.match(reason.message, /60 seconds/);
    assert.ok(clock.now() - began <= 60_100, `${clock.now() - began}`);
    assert.ok(attempts() > 3 && attempts() < 15, `${attempts()} attempts`);
    assert.equal(clock.pending(), 0);
  });

  test("the 60 s begin again after each time the tunnel was up", async (t) => {
    const { gateway, start } = await setup(t);
    const clock = createClock();
    const tunnel = await start({ clock, times: {} });
    await tunnel.ready;
    assert.equal(clock.pending(), 0);
    await clock.advance(600_000);
    gateway.dropTunnels();
    await until(() => clock.pending() === 2, { what: "the drop" });
    await clock.advance(500);
    await until(() => gateway.tunnels[1]?.ready && clock.pending() === 0, { what: "the tunnel to come back" });
  });

  test("a lease that ends closes the tunnel at once", async (t) => {
    const { gateway, lease, start, dial, reasonOf, attempts } = await setup(t);
    const tunnel = await start();
    const socket = await dial(tunnel);
    await answered(socket, "one");
    gateway.endLease(lease.id);
    assert.equal((await reasonOf(tunnel)).code, "LEASE_ENDED");
    await socket.gone;
    assert.equal(attempts(), 1);
    assert.ok(await refusedPort(tunnel.port));
  });

  test("a lease that ended while the tunnel was down", async (t) => {
    const { gateway, lease, start, reasonOf } = await setup(t);
    const tunnel = await start({ times: { ...QUICK, pauseMs: 100, giveUpMs: 800 } });
    await tunnel.ready;
    gateway.dropTunnels();
    await until(() => gateway.tunnels[0].ws.readyState === 3, { what: "the drop" });
    gateway.endLease(lease.id);
    assert.equal((await reasonOf(tunnel)).code, "LEASE_ENDED");
    // not the upgrades: Node 26 repeats one by itself after a 401
    assert.ok(gateway.calls.filter((c) => c.method === "GET" && ONE_LEASE.test(c.path)).length > 1);
  });

  test("a gateway that was restarted and does not know the lease yet: the tunnel comes back", async (t) => {
    const { gateway, start, dial } = await setup(t);
    const tunnel = await start();
    const first = await dial(tunnel);
    await answered(first, "one");
    gateway.rebuilding = true;
    gateway.dropTunnels(1001);
    await first.gone;
    await until(() => gateway.calls.filter((c) => c.method === "GET" && ONE_LEASE.test(c.path)).length >= 3, { what: "the questions" });
    gateway.rebuilding = false;
    await answered(await dial(tunnel), "two");
  });

  test("a redirect says nothing about the lease", async (t) => {
    const { gateway, start } = await setup(t);
    gateway.fault("GET", TUNNEL, { status: 503 });
    gateway.fault("GET", ONE_LEASE, { status: 302, body: "", headers: { Location: `${gateway.url}/no-such-page` } });
    assert.equal(await (await start()).ready, true);
    assert.ok(!gateway.calls.some(({ path }) => path === "/no-such-page"));
  });

  for (const status of [401, 403, 404])
    test(`${status} about the lease ends it`, async (t) => {
      const { gateway, start, reasonOf } = await setup(t);
      gateway.fault("GET", TUNNEL, { status: 503 });
      gateway.fault("GET", ONE_LEASE, { status, body: {} });
      assert.equal((await reasonOf(await start())).code, "LEASE_ENDED");
    });

  test("a revoked key", async (t) => {
    const { gateway, key, start, reasonOf, attempts } = await setup(t);
    const tunnel = await start();
    await tunnel.ready;
    gateway.revokeKey(key);
    assert.equal((await reasonOf(tunnel)).code, "REFUSED");
    assert.equal(attempts(), 1);
  });

  const malformed = {
    "a text message": () => "hello",
    "a frame without a whole head": () => Buffer.from([0x03, 0, 0]),
    "an unknown tag": () => tunnelFrame(0x42, 2),
    "a credit of three bytes": () => tunnelFrame(0x04, 2, "abc"),
    "a frame above the size limit": () => tunnelFrame(0x03, 2, Buffer.alloc(65_537)),
  };
  for (const [name, make] of Object.entries(malformed))
    test(`a malformed frame: ${name}`, async (t) => {
      const { gateway, start, dial, reasonOf } = await setup(t);
      const tunnel = await start();
      const socket = await dial(tunnel);
      await answered(socket, "one");
      gateway.tunnels[0].raw(make());
      assert.equal((await reasonOf(tunnel)).code, "PROTOCOL");
      await socket.gone;
    });

  test("more data than the credit allows", async (t) => {
    const { gateway, start, dial, reasonOf, connections } = await setup(t);
    const tunnel = await start();
    const socket = await dial(tunnel);
    await answered(socket, "one");
    socket.pause();
    // this worker breaks the rules on purpose, so it does not count the credit it gets
    connections()[0].state = "reset";
    // the messages come in one go, faster than a socket that takes nothing gives credit
    for (let i = 0; i < 400; i++) gateway.tunnels[0].raw(tunnelFrame(0x03, 2, Buffer.alloc(65_536)));
    assert.equal((await reasonOf(tunnel)).code, "PROTOCOL");
  });

  test("close: the port is free, no timer is left, a second close is fine", async (t) => {
    const { gateway, start, dial, reasonOf } = await setup(t);
    const clock = createClock();
    const tunnel = await start({ clock });
    const socket = await dial(tunnel);
    await answered(socket, "one");
    await tunnel.close();
    await tunnel.close();
    assert.equal((await reasonOf(tunnel)).code, "CLOSED");
    await socket.gone;
    assert.ok(await refusedPort(tunnel.port));
    assert.equal(clock.pending(), 0);
    await until(() => gateway.tunnels[0].ws.readyState === 3, { what: "the socket to close" });
  });

  test("close while an attempt hangs", async (t) => {
    const { gateway, start, attempts } = await setup(t);
    gateway.fault("GET", TUNNEL, "hang");
    const clock = createClock();
    const tunnel = await start({ clock });
    await until(attempts, { what: "the attempt" });
    await tunnel.close();
    assert.equal(await tunnel.ready, false);
    assert.equal(clock.pending(), 0);
  });
});

describe("the file", () => {
  test("it imports node: modules only", () => {
    const names = [...readFileSync(FILE, "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map(([, name]) => name);
    assert.ok(names.length > 0);
    assert.deepEqual(names.filter((name) => !name.startsWith("node:")), []);
  });

  test("it runs when started itself, also through a link, and not when imported", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "emulators-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const link = join(dir, "link.mjs");
    symlinkSync(FILE, link);
    const run = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });
    for (const file of [FILE, link]) assert.match(run(file).stderr, /^emulator: Usage: /);
    const imported = run("--input-type=module", "-e", `await import(${JSON.stringify(FILE)})`);
    assert.deepEqual([imported.status, imported.stderr], [0, ""]);
  });
});
