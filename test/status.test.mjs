import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { until } from "./fakes.mjs";
import { accessIn, MINUTE, only, other, setup } from "./setup.mjs";

const LEASES = /^\/v1\/leases$/;
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;
const RENEW = /\/renew$/;
const EXEC = /\/exec$/;

/** Everything that would change something at the gateway. */
const changes = (gateway) => gateway.calls.filter((c) => c.method !== "GET").length;

describe("emulator_status", () => {
  test("with neither an emulator nor a request it says so and asks the gateway nothing", async (t) => {
    const { say, gateway } = await setup(t);
    assert.match(await say("emulator_status"), /You have no emulator and wait for none/);
    assert.equal(gateway.calls.length, 0);
  });

  test("an emulator: the time to the next command and the time in all, and nothing changes", async (t) => {
    const { say, gateway, clock, jobs } = await setup(t);
    const access = accessIn(await say("emulator_open", { android: "35" }));
    await clock.advance(4 * MINUTE);
    const before = changes(gateway);
    const answer = await say("emulator_status");
    assert.match(answer, /You have an Android 35 emulator/);
    assert.match(answer, /in 6 minutes/);
    assert.match(answer, /in 56 minutes at the latest/);
    assert.ok(answer.includes(access.until));
    assert.equal(changes(gateway), before);
    assert.equal(only(gateway.leases).expiresAt, clock.now() + 6 * MINUTE);
    assert.deepEqual(jobs().at(-1), ["emulators: lease 35", "running"]);
  });

  test("it sees what the connector renewed", async (t) => {
    const { say, gateway } = await setup(t);
    const { url, lease, key } = accessIn(await say("emulator_open"));
    await fetch(`${url}/v1/leases/${lease}/renew`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttlMs: 90_000 }),
    });
    assert.equal(only(gateway.leases).ttlMs, 90_000);
    assert.match(await say("emulator_status"), /in 1 minute\b/);
  });

  test("an emulator that has ended is reported as gone, and its job is over", async (t) => {
    const { say, gateway, jobs } = await setup(t);
    await say("emulator_open");
    gateway.endLease(only(gateway.leases).id);
    assert.match(await say("emulator_status"), /has gone back to the pool/);
    assert.deepEqual(jobs().at(-1), ["emulators: lease 34", "succeeded"]);
    assert.match(await say("emulator_status"), /You have no emulator/);
  });

  test("in the queue: the place, without leaving it", async (t) => {
    const { say, gateway, running, jobs } = await setup(t);
    gateway.occupy();
    await running(say("emulator_open"), 5000);
    await running(say("emulator_open", {}, other), 5000);
    assert.match(await say("emulator_status"), /Android 34 emulator is not ready yet\. Your place in the queue: 1\.\n/);
    assert.match(await say("emulator_status", {}, other), /Your place in the queue: 2 or later\./);
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"], ["emulators: queue 34", "running"]]);
  });

  test("another agent's emulator is not shown", async (t) => {
    const { say } = await setup(t);
    await say("emulator_open");
    for (const by of [other, { workspace: "team-b" }]) assert.match(await say("emulator_status", {}, by), /You have no emulator/);
  });

  test("a gateway that does not answer: an error, and the emulator stays the agent's", async (t) => {
    const { say, gateway, jobs } = await setup(t);
    await say("emulator_open");
    await until(() => gateway.calls.filter((c) => c.method === "GET" && ONE_LEASE.test(c.path)).length >= 2);
    gateway.fault("GET", ONE_LEASE, "drop");
    await assert.rejects(say("emulator_status"), /cannot be reached\. .*Android 34 emulator.*again/);
    assert.deepEqual(jobs().at(-1), ["emulators: lease 34", "running"]);
    assert.match(await say("emulator_status"), /You have an Android 34/);
  });

  test("right after a restart, before the gateway has said what is left", async (t) => {
    const { say, gateway, reload } = await setup(t);
    await say("emulator_open");
    const { promise, resolve } = Promise.withResolvers();
    gateway.fault("GET", LEASES, { until: promise });
    await reload();
    assert.match(await say("emulator_status"), /restarted and is looking for your Android 34 emulator/);
    await assert.rejects(say("emulator_rotate"), /restarted and is looking for your Android 34 emulator/);
    resolve();
    await until(async () => /You have an Android 34/.test(await say("emulator_status")));
  });
});

describe("emulator_rotate", () => {
  test("one quarter turn per call, on the agent's own emulator, with the pool's token", async (t) => {
    const { say, gateway, calls } = await setup(t, { devices: 2 });
    await say("emulator_open", {}, other);
    const { lease } = accessIn(await say("emulator_open"));
    const seen = [];
    gateway.onExec = ({ tool, args, lease: on }) => {
      seen.push([tool, args, on.id]);
      return { exitCode: 0, output: [["stdout", "OK\n"]] };
    };
    const answer = await say("emulator_rotate");
    assert.deepEqual(seen, [["adb", ["emu", "rotate"], lease]]);
    assert.equal(calls("POST", EXEC)[0].as, "pool");
    assert.match(answer, /quarter turn/);
    assert.match(answer, /lock/);
    await say("emulator_rotate");
    assert.equal(seen.length, 2);
  });

  test("without an emulator, or while waiting for one, nothing is run", async (t) => {
    const { say, gateway, running, calls } = await setup(t);
    await assert.rejects(say("emulator_rotate"), /You have no emulator.*emulator_open/);
    gateway.occupy();
    await running(say("emulator_open"), 5000);
    await assert.rejects(say("emulator_rotate"), /not ready yet/);
    assert.equal(calls("POST", EXEC).length, 0);
  });

  test("an emulator that has ended", async (t) => {
    const { say, gateway, jobs, calls } = await setup(t);
    await say("emulator_open");
    gateway.endLease(only(gateway.leases).id);
    await assert.rejects(say("emulator_rotate"), /has gone back to the pool.*emulator_open/);
    assert.equal(calls("POST", EXEC).length, 0);
    assert.deepEqual(jobs().at(-1), ["emulators: lease 34", "succeeded"]);
  });

  test("a refused exec: our text, not the gateway's", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    const refuse = (status, code) => gateway.fault("POST", EXEC, { status, body: { error: { code, message: "see lease wrk_9.lse_9" } } });
    for (const [status, code, text] of [
      [403, "FORBIDDEN", /does not allow this\. The screen was not turned\.$/],
      [422, "PASSTHROUGH_REFUSED", /does not allow this command\. The screen was not turned\.$/],
      [503, "WORKER_UNREACHABLE", /does not answer now\..* The screen was not turned\. Try again/],
      [409, "EXEC_LEASE_ENDED", /went back to the pool.*emulator_open/],
      [404, "UNKNOWN_LEASE", /it has ended.*emulator_open/],
    ]) {
      refuse(status, code);
      await assert.rejects(say("emulator_rotate"), (e) => text.test(e.message) && !e.message.includes("lse_9"), code);
    }
  });

  test("a stream without an exit event, or a lost connection: nobody knows if it turned", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    gateway.onExec = () => ({ chunks: ['event: output\ndata: {"chunk":"OK","stream":"stdout"}\n\n'] });
    await assert.rejects(say("emulator_rotate"), /without saying how the command ended\. The screen may have turned.*screenshot/);
    gateway.fault("POST", EXEC, "lose");
    await assert.rejects(say("emulator_rotate"), /cannot be reached\. The screen may have turned.*screenshot/);
  });

  test("a command that fails: its exit code, not its output", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    gateway.onExec = () => ({ exitCode: 7, output: [["stderr", "error at host-9"]] });
    await assert.rejects(say("emulator_rotate"), (e) => /was not turned.*exit code 7/.test(e.message) && !e.message.includes("host-9"));
  });

  test("the emulator's console says no with exit code 0", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    gateway.onExec = () => ({ exitCode: 0, output: [["stdout", "KO: unknown command\n"]] });
    await assert.rejects(say("emulator_rotate"), /The screen was not turned/);
  });

  test("a close does not wait for a turn that hangs, and a restart ends it", async (t) => {
    const { say, gateway, calls, shutdown } = await setup(t);
    await say("emulator_open");
    gateway.fault("POST", EXEC, "hang");
    const turning = assert.rejects(say("emulator_rotate"), /being restarted/);
    await until(() => calls("POST", EXEC).length === 1);
    assert.match(await say("emulator_close"), /Closed/);
    await shutdown();
    await turning;
  });

  test("it does not keep the emulator longer", async (t) => {
    const { say, calls } = await setup(t);
    await say("emulator_open");
    const before = calls("POST", RENEW).length;
    await say("emulator_rotate");
    assert.equal(calls("POST", RENEW).length, before);
  });
});
