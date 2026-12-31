import assert from "node:assert/strict";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { keepLease, LEASE_TIMES } from "../connect.mjs";
import { createClock, until } from "./fakes.mjs";
import { lives, setup } from "./session-setup.mjs";

const RENEW = /\/renew$/;
const GONE = "The emulator has gone back to the pool.";

/** The keeper alone, with a clock of its own that the test moves. */
async function keeping(t, { leftMs = 3_600_000, times } = {}) {
  const made = await setup(t);
  const clock = createClock();
  let reason = null;
  const start = () => {
    const keeper = keepLease({ access: { ...made.access, until: new Date(clock.now() + leftMs).toISOString() }, clock, times });
    keeper.lost.then((message) => (reason = message));
    return keeper;
  };
  /** Until so many renewals were asked for and their answers are here. */
  const asked = async (count) => {
    await until(() => made.renewals().length === count, { what: `renewal ${count}` });
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  return { ...made, clock, start, asked, reason: () => reason };
}

describe("keeping the lease", () => {
  test("the real intervals: 90 s at once, then again every 30 s, 10 minutes at the end", async (t) => {
    const { clock, start, asked, renewals, keptFor } = await keeping(t);
    const keeper = start();
    await keeper.first;
    assert.deepEqual([renewals(), keptFor()], [[90_000], 90_000]);
    await clock.advance(29_999);
    await asked(1);
    await clock.advance(1);
    await asked(2);
    await clock.advance(30_000);
    await asked(3);
    assert.deepEqual(renewals(), [90_000, 90_000, 90_000]);
    assert.equal(await keeper.end(), true);
    assert.equal(renewals().at(-1), 600_000);
    assert.equal(clock.pending(), 0);
    assert.deepEqual([LEASE_TIMES.everyMs, LEASE_TIMES.ttlMs, LEASE_TIMES.keepMs], [30_000, 90_000, 600_000]);
  });

  test("one renewal at a time", async (t) => {
    const { clock, start, asked, gateway, renewals } = await keeping(t, { times: { callMs: 80_000 } });
    const slow = Promise.withResolvers();
    gateway.fault("POST", RENEW, { until: slow.promise });
    const keeper = start();
    await asked(1);
    await clock.advance(60_000);
    await asked(1);
    slow.resolve();
    await keeper.first;
    await clock.advance(30_000);
    await asked(2);
    await keeper.end({ release: true });
    assert.equal(renewals().length, 2);
  });

  test("never past the deadline, and lost when it comes", async (t) => {
    const { clock, start, asked, reason, renewals } = await keeping(t, { leftMs: 100_000 });
    const keeper = start();
    await keeper.first;
    for (const count of [2, 3, 4]) {
      await clock.advance(30_000);
      await asked(count);
    }
    assert.deepEqual([renewals(), reason()], [[90_000, 70_000, 40_000, 10_000], null]);
    await clock.advance(10_000);
    assert.match(reason(), /^Your time with the emulator is over/);
    await keeper.end();
    assert.equal(renewals().length, 4);
  });

  test("a deadline that has passed already", async (t) => {
    const { start, clock, reason, renewals } = await keeping(t, { leftMs: 0 });
    const keeper = start();
    await clock.advance(0);
    assert.match(reason(), /over/);
    await keeper.end();
    assert.deepEqual(renewals(), []);
  });

  test("the last renewal does not pass the deadline either", async (t) => {
    const { start, renewals } = await keeping(t, { leftMs: 200_000 });
    const keeper = start();
    await keeper.first;
    await keeper.end();
    assert.deepEqual(renewals(), [90_000, 200_000]);
  });

  test("lost after 90 s without a renewal, whatever the gateway says meanwhile", async (t) => {
    const { clock, start, asked, reason, gateway } = await keeping(t);
    const keeper = start();
    await keeper.first;
    await clock.advance(30_000);
    await asked(2);
    gateway.fault("POST", RENEW, { status: 503, body: { error: { code: "WORKER_UNREACHABLE" } } });
    gateway.fault("POST", RENEW, "drop", 9);
    await clock.advance(30_000);
    await asked(3);
    await clock.advance(59_999);
    assert.equal(reason(), null);
    await clock.advance(1);
    assert.match(reason(), /90 seconds/);
    await keeper.end();
    assert.equal(clock.pending(), 0);
  });

  test("a renewal that hangs is given up before the next one", async (t) => {
    const { clock, start, asked, reason, gateway } = await keeping(t);
    gateway.fault("POST", RENEW, "hang");
    const keeper = start();
    await asked(1);
    await clock.advance(LEASE_TIMES.callMs);
    await keeper.first;
    await clock.advance(30_000 - LEASE_TIMES.callMs);
    await asked(2);
    await clock.advance(89_000);
    assert.equal(reason(), null);
    await keeper.end();
  });

  test("a gateway that has just started does not know the lease for a while: it is kept", async (t) => {
    const { clock, start, asked, reason, gateway, keptFor } = await keeping(t);
    const keeper = start();
    await keeper.first;
    gateway.rebuilding = true;
    await clock.advance(30_000);
    await asked(2);
    assert.equal(reason(), null);
    gateway.rebuilding = false;
    await clock.advance(30_000);
    await asked(3);
    await clock.advance(80_000);
    assert.equal(reason(), null);
    assert.equal(await keeper.end(), true);
    assert.equal(keptFor(), 600_000);
  });

  test("a lease that stays unknown until it must have ended is gone, not out of reach", async (t) => {
    const { clock, start, asked, reason, gateway, access } = await keeping(t);
    const keeper = start();
    await keeper.first;
    gateway.endLease(access.lease);
    for (const count of [2, 3]) {
      await clock.advance(30_000);
      await asked(count);
    }
    assert.equal(reason(), null);
    await clock.advance(30_000);
    assert.equal(reason(), GONE);
    assert.equal(await keeper.end({ release: true }), false);
    assert.ok(!gateway.calls.some(({ method }) => method === "DELETE"));
  });

  test("a key that may not renew is lost at once", async (t) => {
    const { clock, start, asked, reason, gateway } = await keeping(t);
    const keeper = start();
    await keeper.first;
    gateway.fault("POST", RENEW, { status: 403, body: { error: { code: "FORBIDDEN" } } });
    await clock.advance(30_000);
    await asked(2);
    assert.equal(reason(), GONE);
    await keeper.end();
  });

  test("a redirect to a page that answers 200 is no renewal", async (t) => {
    const { start, gateway } = await keeping(t);
    gateway.fault("POST", RENEW, { status: 302, body: "", headers: { Location: `${gateway.url}/sign-in` } }, 9);
    gateway.fault("GET", /sign-in/, { status: 200, body: "<html>" }, 9);
    const keeper = start();
    await keeper.first;
    assert.equal(await keeper.end(), false);
    assert.ok(!gateway.calls.some(({ path }) => path === "/sign-in"));
  });

  test("a lease that is gone, or a key that is taken back, is lost at once", async (t) => {
    const { start, reason, gateway, access, renewals } = await keeping(t);
    gateway.endLease(access.lease);
    const keeper = start();
    await keeper.first;
    assert.equal(reason(), GONE);
    assert.equal(await keeper.end({ release: true }), false);
    assert.equal(renewals().length, 1);
    assert.ok(!gateway.calls.some(({ method }) => method === "DELETE"));
  });
});

describe("the lease of a command", () => {
  test("it is renewed before anything else, and kept for 10 minutes afterwards", async (t) => {
    const { inside, renewals, keptFor, calls, gateway, nothingLeft } = await setup(t);
    const slow = Promise.withResolvers();
    gateway.fault("POST", RENEW, { until: slow.promise });
    const running = inside();
    await until(() => renewals().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(calls(), []);
    slow.resolve();
    assert.deepEqual(await running, { code: 0, errors: [] });
    assert.deepEqual([renewals(), keptFor()], [[90_000, 600_000], 600_000]);
    await nothingLeft();
  });

  test("the exit code is that of the command, with --close too", async (t) => {
    for (const [script, code] of [["exit 0", 0], ["exit 5", 5], ["kill -9 $$", 137]]) {
      const kept = await setup(t);
      assert.equal((await kept.run(["--", "sh", "-c", script])).code, code);
      assert.deepEqual([kept.released(), kept.keptFor()], [false, 600_000]);
      const closed = await setup(t);
      assert.deepEqual(await closed.run(["--close", "--", "sh", "-c", script]), { code, signal: null, stdout: "", stderr: "" });
      assert.deepEqual([closed.released(), closed.renewals()], [true, [90_000]]);
      await closed.nothingLeft();
    }
  });

  test("no command given: wrong use, and the lease is not touched", async (t) => {
    const { inside, gateway } = await setup(t);
    const before = gateway.calls.length;
    for (const args of [[], ["--"], ["--close"], ["--close", "--"], ["--close", "true"]]) {
      const { code, errors } = await inside({ args });
      assert.equal(code, 64);
      assert.match(errors[0], /^emulator: Usage: .*\[--close\] -- <command>/);
    }
    assert.equal(gateway.calls.length, before);
  });

  test("a failed clean-up does not change the exit code", async (t) => {
    const { start, gateway, renewals, nothingLeft } = await setup(t);
    const { out, ended } = start(["--", "sh", "-c", "echo up; sleep 1; exit 5"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    gateway.fault("POST", RENEW, { status: 503, body: { error: { code: "WORKER_UNREACHABLE", message: "host-9" } } });
    const { code, stderr } = await ended;
    assert.equal(code, 5);
    assert.match(stderr, /^emulator: [^\n]*emulator_open[^\n]*\n$/);
    assert.equal(renewals().length, 2);
    await nothingLeft();

    const closing = await setup(t);
    closing.gateway.fault("DELETE", /leases/, "drop");
    assert.deepEqual(await closing.inside({ args: ["--close", "--", "sh", "-c", "exit 5"] }), { code: 5, errors: [] });
    // nothing to say: it goes back by itself soon
    assert.equal(closing.keptFor(), 90_000);
  });

  test("a gateway that falls silent does not hold the connector after the command", { timeout: 40_000 }, async (t) => {
    const { start, gateway } = await setup(t);
    const { out, ended } = start(["--", "sh", "-c", "echo up; sleep 1; exit 5"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    // the tunnel's other side reads nothing any more, so it does not answer the close either
    gateway.tunnels[0].ws.pause();
    const over = await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 15_000, "still running").unref())]);
    assert.equal(over.code, 5, String(over));
  });

  test("a slow renewal is waited for, so that it cannot undo the last one", async (t) => {
    const { inside, gateway, renewals, keptFor } = await setup(t);
    const slow = Promise.withResolvers();
    let over = false;
    const running = inside({ args: ["--", "sleep", "1"], leaseTimes: { everyMs: 500 } }).finally(() => (over = true));
    await until(() => renewals().length === 1);
    gateway.fault("POST", RENEW, { until: slow.promise });
    await until(() => renewals().length === 2);
    await until(() => gateway.tunnels.length && gateway.tunnels.every(({ ws }) => ws.readyState === 3), { what: "the end of the session", ms: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([over, renewals().length], [false, 2]);
    slow.resolve();
    assert.equal((await running).code, 0);
    assert.deepEqual([renewals(), keptFor()], [[90_000, 90_000, 600_000], 600_000]);
  });

  test("the deadline stops the command with 75", async (t) => {
    const { start, nothingLeft } = await setup(t, { leftMs: 4000 });
    const { out, ended } = start(["--", "sh", "-c", "echo $$; sleep 60"]);
    const { code, stderr } = await ended;
    assert.equal(code, 75);
    assert.match(stderr, /^emulator: Your time with the emulator is over/);
    assert.ok(Number(out.stdout) > 0);
    assert.equal(lives(Number(out.stdout)), false);
    await nothingLeft();
  });

  test("90 s without a renewal stop the command with 75", async (t) => {
    const { inside, gateway, root, nothingLeft } = await setup(t);
    gateway.fault("POST", RENEW, "drop", 99);
    const { code, errors } = await inside({ args: ["--", "sh", "-c", `sleep 60; touch "${join(root, "ran")}"`], leaseTimes: { everyMs: 500, ttlMs: 2000 } });
    assert.equal(code, 75);
    assert.match(errors[0], /^emulator: .* 2 seconds/);
    assert.ok(!existsSync(join(root, "ran")));
    await nothingLeft();
  });

  test("a lease that ends while adb is still sought stops that too", async (t) => {
    const { inside, gateway, access, home } = await setup(t);
    // the download never answers
    const pins = { here: { files: [{ url: `${gateway.url}/adb.zip`, sha256: "0" }], tool: "sh", unpack: () => [], adb: "adb", libraries: [] } };
    gateway.fault("GET", /adb\.zip$/, "hang", 9);
    const running = inside({ leaseTimes: { everyMs: 200, ttlMs: 1500 }, adbOptions: { env: { PATH: "/bin", HOME: home }, system: "here", pins } });
    await until(() => gateway.calls.some(({ path }) => path === "/adb.zip"), { what: "the download" });
    gateway.endLease(access.lease);
    assert.deepEqual(await running, { code: 75, errors: [`emulator: ${GONE}`] });
    assert.deepEqual(readdirSync(join(home, ".cache", "bridex-emulators")), []);
  });

  test("without any adb the lease gets its 10 minutes back, or goes back with --close", async (t) => {
    const { inside, keptFor, released } = await setup(t);
    const adbOptions = { env: { PATH: "/nowhere" }, system: "sunos-mips" };
    assert.equal((await inside({ adbOptions })).code, 75);
    assert.equal(keptFor(), 600_000);
    assert.equal((await inside({ adbOptions, args: ["--close", "--", "true"] })).code, 75);
    assert.ok(released());
  });
});

// a signal that does not arrive would leave the command running for ever
describe("signals", { timeout: 60_000 }, () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]])
    test(`${signal} goes to the whole process group of the command`, { timeout: 15_000 }, async (t) => {
      const { start, keptFor, nothingLeft } = await setup(t);
      // a shell sets SIGINT to "ignore" for what it puts into the background, so the child is node
      const child = `"${process.execPath}" -e 'process.on("${signal}", () => { console.log("child"); process.exit() }); setInterval(() => {}, 1000); console.log("up")'`;
      const { child: connector, out, ended } = start(["--", "sh", "-c", `${child}; kill -${signal.slice(3)} $$`]);
      await until(() => out.stdout, { what: "the command", ms: 15_000 });
      connector.kill(signal);
      const result = await ended;
      assert.deepEqual([result.code, result.stdout, result.stderr], [code, "up\nchild\n", ""]);
      assert.equal(keptFor(), 600_000);
      await nothingLeft();
    });

  test("a command that handles SIGTERM gives its own exit code", async (t) => {
    const { start, released } = await setup(t);
    const { child, out, ended } = start(["--close", "--", "sh", "-c", 'trap "exit 7" TERM; echo up; while :; do sleep 0.1; done']);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    child.kill("SIGTERM");
    assert.equal((await ended).code, 7);
    assert.ok(released());
  });

  test("SIGTERM before the command starts: it never does", async (t) => {
    const { start, gateway, root, keptFor, nothingLeft } = await setup(t);
    gateway.silentTunnels = true;
    const { child, ended } = start(["--", "touch", join(root, "ran")]);
    await until(() => gateway.tunnels.length, { what: "the tunnel", ms: 15_000 });
    child.kill("SIGTERM");
    assert.equal((await ended).code, 143);
    assert.ok(!existsSync(join(root, "ran")));
    assert.equal(keptFor(), 600_000);
    await nothingLeft();
  });

  test("SIGKILL before the first renewal: the lease ends by the time the plugin gave it", async (t) => {
    const { start, gateway, renewals, keptFor, calls } = await setup(t);
    gateway.fault("POST", RENEW, "hang");
    const { child, ended } = start(["--", "true"]);
    await until(() => renewals().length === 1, { what: "the first renewal", ms: 15_000 });
    child.kill("SIGKILL");
    await ended;
    assert.deepEqual([keptFor(), calls()], [600_000, []]);
    await gateway.clock.advance(600_000);
    assert.equal(keptFor(), 0);
  });

  test("SIGKILL after the first renewal: the lease ends within 90 s", async (t) => {
    const { start, gateway, keptFor, nothingLeft } = await setup(t);
    const { child, out, ended } = start(["--", "sh", "-c", "echo up; sleep 60"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    child.kill("SIGKILL");
    await ended;
    await nothingLeft();
    assert.equal(keptFor(), 90_000);
    await gateway.clock.advance(90_000);
    assert.equal(keptFor(), 0);
  });
});

describe("the sandbox of macOS", { skip: process.platform !== "darwin" && "only macOS has sandbox-exec" }, () => {
  test("writes are needed in HOME and TMPDIR only", async (t) => {
    const { run, root, home, tmp, keptFor, nothingLeft } = await setup(t);
    const allowed = [home, tmp].map((dir) => `(subpath ${JSON.stringify(realpathSync(dir))})`).join(" ");
    const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* ${allowed} (literal "/dev/null"))`;
    const script = 'adb shell hello; touch "$HOME/yes" "$TMPDIR/yes" && rm "$TMPDIR/yes"; touch "$1/no" 2>/dev/null || echo denied';
    // "npm run coverage" has every Node write its report to a folder outside; undefined keeps spawn from passing that on
    const { code, stdout, stderr } = await run(["--", "sh", "-c", script, "sh", root], { NODE_V8_COVERAGE: undefined }, ["/usr/bin/sandbox-exec", "-p", profile]);
    assert.deepEqual([code, stdout, stderr], [0, "hello\ndenied\n", ""]);
    assert.ok(existsSync(join(home, "yes")) && !existsSync(join(root, "no")));
    assert.equal(keptFor(), 600_000);
    await nothingLeft();
  });
});
