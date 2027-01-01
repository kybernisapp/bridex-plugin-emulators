import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { until } from "./fakes.mjs";
import { accessIn, MINUTE, only, other, setup } from "./setup.mjs";

const REQUESTS = /^\/v1\/lease-requests$/;
const ONE_REQUEST = /^\/v1\/lease-requests\/[^/]+$/;
const HTML = "<html>sign in</html>";
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;
const third = { agent: "third", sessionKey: "agent:third:chat:1" };

/** A pool whose only emulator another agent of the instance has. */
async function busyPool(t, options) {
  const env = await setup(t, options);
  const busy = env.gateway.occupy();
  return {
    ...env,
    free: () => env.gateway.endLease(busy.id),
    /** Open, wait in vain and be sent away. */
    leaveWaiting: (by = {}, args = {}) => env.running(env.say("emulator_open", args, by), 5000),
    /** Let time pass while the plugin works, until the check holds. */
    passing: (check, what) => until(async () => (await env.clock.advance(1000), check()), { what, ms: 30_000 }),
    requestOf: (agent) => [...env.gateway.requests.values()].findLast((r) => r.label === `team-a/${agent}`),
    leaseOf: (agent) => [...env.gateway.leases.values()].find((l) => l.label === `team-a/${agent}`),
  };
}

describe("a busy pool", () => {
  test("after 120 s the agent gets its place and is sent away; the job stays as it was", async (t) => {
    const { clock, leaveWaiting, jobs, instance } = await busyPool(t);
    const start = clock.now();
    const answer = await leaveWaiting();
    const waited = clock.now() - start;
    assert.ok(waited >= 120_000 && waited <= 130_000, `${waited} ms`);
    assert.match(answer, /Your place in the queue: 1\.\n/);
    assert.match(answer, /End your run, you will be woken/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("an emulator that is being prepared is told as such", async (t) => {
    const { gateway, leaveWaiting, free } = await busyPool(t);
    gateway.holdBoots = true;
    free();
    assert.match(await leaveWaiting(), /being prepared for you now/);
  });

  test("the grant wakes the agent once, in its conversation, with the lease job there and the queue job over", async (t) => {
    const { leaveWaiting, free, jobs, instance, ctx } = await busyPool(t);
    const states = [];
    const { wakeAgent } = ctx;
    ctx.wakeAgent = (wake) => {
      states.push(jobs());
      wakeAgent(wake);
    };
    await leaveWaiting();
    free();
    await until(() => jobs()[0][1] === "succeeded");
    assert.deepEqual(states, [[["emulators: queue 34", "running"], ["emulators: lease 34", "running"]]]);
    const { prompt, ...wake } = instance.wakeCalls[0];
    assert.deepEqual(wake, { workspace: "team-a", agent: "tester", key: `emulators:${instance.jobs[0].externalId}`, sessionKey: "agent:tester:chat:1" });
    assert.match(prompt, /Android 34 emulator is ready\. Call emulator_open/);
  });

  test("without a conversation the wake names none", async (t) => {
    const { leaveWaiting, free, instance } = await busyPool(t);
    await leaveWaiting({ sessionKey: null });
    free();
    await until(() => instance.wakeCalls.length === 1);
    assert.ok(!("sessionKey" in instance.wakeCalls[0]));
  });

  test("the wake goes to the conversation that asked last", async (t) => {
    const { leaveWaiting, free, instance } = await busyPool(t);
    await leaveWaiting();
    await leaveWaiting({ sessionKey: "agent:tester:chat:2" });
    free();
    await until(() => instance.wakeCalls.length === 1);
    assert.equal(instance.wakeCalls[0].sessionKey, "agent:tester:chat:2");
  });

  test("an outage while the call still waits does not end it", async (t) => {
    const { say, free, gateway, calls, running, instance } = await busyPool(t);
    const open = say("emulator_open");
    await until(() => calls("GET", ONE_REQUEST).length === 1);
    gateway.fault("GET", ONE_REQUEST, "drop", 5);
    const cut = until(() => calls("GET", ONE_REQUEST).length >= 7, { ms: 30_000 }).then(free);
    accessIn(await running(open));
    await cut;
    assert.equal(calls("POST", REQUESTS).length, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("only the job that will wake the agent names its task and run", async (t) => {
    const { leaveWaiting, free, instance, gateway } = await busyPool(t);
    await leaveWaiting({ taskId: "task_1", runId: "run_7" });
    free();
    await until(() => instance.jobs.length === 2);
    assert.deepEqual(instance.jobs.map((j) => [j.label, j.taskId, j.runId]), [["emulators: queue 34", "task_1", "run_7"], [`emulators: lease 34 ${only(gateway.leases).id}`, null, null]]);
  });

  test("Bridex cannot note the grant down at first: it is tried again and the agent is woken once", async (t) => {
    const { leaveWaiting, free, ctx, jobs, logs, instance, passing, say, leaseOf } = await busyPool(t);
    await leaveWaiting();
    const { track } = ctx.jobs;
    let failures = 2;
    ctx.jobs.track = (job) => {
      if (failures-- > 0) throw new Error("SQLITE_BUSY");
      return track(job);
    };
    free();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(logs.at(-1).text, /could not hand over/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: lease 34", "running"]]);
    assert.equal(accessIn(await say("emulator_open")).lease, leaseOf("tester").id);
  });

  test("an agent that opens while the grant cannot be noted down is not woken afterwards", async (t) => {
    const { leaveWaiting, free, ctx, jobs, logs, instance, passing, say } = await busyPool(t);
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    free();
    await until(() => logs.some(({ text }) => /could not hand over/.test(text)));
    accessIn(await say("emulator_open"));
    ctx.jobs.track = track;
    await passing(() => jobs()[0][1] === "succeeded", "the end of the queue job");
    assert.deepEqual(jobs()[1], ["emulators: lease 34", "running"]);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("closed while the grant could not be noted down: no job comes afterwards", async (t) => {
    const { leaveWaiting, free, ctx, jobs, logs, say, gateway, clock } = await busyPool(t);
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    free();
    await until(() => logs.some(({ text }) => /could not hand over/.test(text)));
    ctx.jobs.track = track;
    assert.match(await say("emulator_close"), /^Closed/);
    await clock.advance(MINUTE);
    assert.equal(gateway.leases.size, 0);
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"]]);
  });

  test("a queue job that cannot be ended does not repeat the wake, and is ended later, also after a close", async (t) => {
    const { leaveWaiting, free, ctx, logs, instance, passing, say, jobs } = await busyPool(t);
    await leaveWaiting();
    const { settle } = ctx.jobs;
    ctx.jobs.settle = () => {
      throw new Error("SQLITE_BUSY");
    };
    free();
    await until(() => logs.some(({ text }) => /could not end the job/.test(text)));
    assert.match(await say("emulator_close"), /^Closed/);
    ctx.jobs.settle = settle;
    await passing(() => jobs().every(([, status]) => status === "succeeded"), "the end of both jobs");
    assert.equal(instance.wakeCalls.length, 1);
    assert.equal(instance.jobs.length, 2);
  });

  test("an agent whose call still waits is not woken", async (t) => {
    const { say, free, calls, instance } = await busyPool(t);
    const open = say("emulator_open");
    await until(() => calls("GET", ONE_REQUEST).length === 1);
    free();
    accessIn(await open);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("the woken agent's open returns the command and withdraws a wake that has not started", async (t) => {
    const { say, leaveWaiting, free, instance, leaseOf, calls } = await busyPool(t);
    await leaveWaiting();
    free();
    await until(() => instance.wakes.length === 1);
    assert.equal(accessIn(await say("emulator_open")).lease, leaseOf("tester").id);
    assert.equal(instance.wakes.length, 0);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("a wake that cannot be withdrawn at first does not stop the close, and is withdrawn later", async (t) => {
    const { say, leaveWaiting, free, ctx, gateway, jobs, instance, logs, passing } = await busyPool(t);
    await leaveWaiting();
    free();
    await until(() => instance.wakes.length === 1);
    const { withdrawWake } = ctx;
    ctx.withdrawWake = () => {
      throw new Error("SQLITE_BUSY");
    };
    assert.match(await say("emulator_close"), /^Closed/);
    assert.match(logs.at(-1).text, /could not withdraw the wake/);
    assert.equal(gateway.leases.size, 0);
    assert.ok(jobs().every(([, status]) => status === "succeeded"));
    ctx.withdrawWake = withdrawWake;
    await passing(() => instance.wakes.length === 0, "the withdrawal");
  });

  test("a close after the grant withdraws the wake too", async (t) => {
    const { say, leaveWaiting, free, instance, gateway } = await busyPool(t);
    await leaveWaiting();
    free();
    await until(() => instance.wakes.length === 1);
    assert.match(await say("emulator_close"), /^Closed/);
    assert.equal(instance.wakes.length, 0);
    assert.equal(gateway.leases.size, 0);
  });

  test("a wake that Bridex refuses does not lose the emulator", async (t) => {
    const { say, leaveWaiting, free, ctx, jobs, logs, leaseOf } = await busyPool(t);
    ctx.wakeAgent = () => {
      throw new Error("no such agent");
    };
    await leaveWaiting();
    free();
    await until(() => logs.some(({ text }) => /could not wake team-a\/tester/.test(text)));
    assert.equal(accessIn(await say("emulator_open")).lease, leaseOf("tester").id);
    // the agent is here, so nothing is left to tell
    await until(() => jobs()[0][1] === "succeeded");
  });

  test("a wake that fails at first is repeated, and its job stays until then", async (t) => {
    const { leaveWaiting, free, ctx, jobs, logs, instance, passing } = await busyPool(t);
    const { wakeAgent } = ctx;
    ctx.wakeAgent = () => {
      throw new Error("SQLITE_BUSY");
    };
    await leaveWaiting();
    free();
    await until(() => logs.some(({ text }) => /could not wake/.test(text)));
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"], ["emulators: lease 34", "running"]]);
    ctx.wakeAgent = wakeAgent;
    await passing(() => jobs()[0][1] === "succeeded", "the wake");
    assert.equal(instance.wakeCalls.length, 1);
    assert.match(instance.wakeCalls[0].prompt, /is ready/);
  });

  test("a wake that never gets through is given up", async (t) => {
    const { leaveWaiting, gateway, ctx, jobs, logs, passing, clock } = await busyPool(t);
    ctx.wakeAgent = () => {
      throw new Error("no such agent");
    };
    await leaveWaiting();
    const start = clock.now();
    gateway.failRequest(only(gateway.requests).id, "PROVISION_FAILED");
    await passing(() => jobs()[0][1] === "failed", "the end");
    assert.ok(clock.now() - start >= 10 * MINUTE && clock.now() - start < 12 * MINUTE);
    const { length } = logs;
    await clock.advance(5 * MINUTE);
    assert.equal(logs.length, length);
  });

  test("closed while a call waits for a grant that cannot be noted down: that call ends and asks for no other", { timeout: 20_000 }, async (t) => {
    const { say, free, ctx, logs, gateway, calls, clock } = await busyPool(t);
    const open = assert.rejects(say("emulator_open"), /emulator_close withdrew this request/);
    await until(() => calls("GET", ONE_REQUEST).length === 1);
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    free();
    await until(() => logs.some(({ text }) => /could not hand over/.test(text)));
    ctx.jobs.track = track;
    assert.match(await say("emulator_close"), /^Closed/);
    await open; // at once: the clock stands still
    await clock.advance(3 * MINUTE);
    assert.equal(gateway.leases.size, 0);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });
});

describe("a request that ends without an emulator", () => {
  const endings = {
    "it failed": [(gateway, id) => gateway.failRequest(id, "PROVISION_FAILED", "secret text"), /could not prepare the emulator/],
    "its computer went away": [(gateway, id) => gateway.failRequest(id, "WORKER_UNREACHABLE", "secret text"), /computer that prepared your emulator stopped answering, so you did not get it\. Another computer/],
    "someone else cancelled it": [(gateway, id) => gateway.cancelRequest(id), /cancelled the request/],
    "the gateway does not know it": [
      (gateway, id) => {
        gateway.fault("GET", ONE_REQUEST, { status: 404, body: { error: { code: "UNKNOWN_LEASE_REQUEST", message: "x" } } });
        gateway.requests.get(id).state = "downloading"; // a change ends the wait that runs
        gateway.occupy();
      },
      /does not know this request any more/,
    ],
  };
  for (const [name, [end, reason]] of Object.entries(endings))
    test(`${name}: the agent is woken once with the reason`, async (t) => {
      const { gateway, leaveWaiting, jobs, instance, passing, clock, say } = await busyPool(t);
      await leaveWaiting();
      end(gateway, only(gateway.requests).id);
      await passing(() => jobs()[0][1] === "failed", "the job to fail");
      await clock.advance(5 * MINUTE);
      assert.equal(instance.wakeCalls.length, 1);
      assert.match(instance.wakeCalls[0].prompt, reason);
      assert.doesNotMatch(instance.wakeCalls[0].prompt, /secret text/);
      assert.equal(instance.wakeCalls[0].sessionKey, "agent:tester:chat:1");
      assert.match(await say("emulator_close"), /nothing to close/);
    });

  test("the job of a failure cannot be ended at first: the next open makes a new request", async (t) => {
    const { say, gateway, leaveWaiting, ctx, jobs, logs, free, passing, instance } = await busyPool(t);
    await leaveWaiting();
    const { settle } = ctx.jobs;
    ctx.jobs.settle = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.failRequest(only(gateway.requests).id, "PROVISION_FAILED");
    await until(() => logs.some(({ text }) => /could not end the job/.test(text)));
    ctx.jobs.settle = settle;
    free();
    accessIn(await say("emulator_open"));
    await passing(() => jobs()[0][1] === "failed", "the end of the job");
    assert.equal(instance.wakeCalls.length, 1);
  });

  test("the gateway refuses to say how it is: the agent is told, and the request does not keep its place", async (t) => {
    const { gateway, leaveWaiting, jobs, instance, passing, clock, calls } = await busyPool(t);
    await leaveWaiting();
    const refusal = { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "x" } } };
    gateway.fault("DELETE", ONE_REQUEST, refusal);
    const before = calls("GET", ONE_REQUEST).length;
    gateway.fault("GET", ONE_REQUEST, refusal);
    await passing(() => calls("GET", ONE_REQUEST).length > before && jobs()[0][1] === "failed", "the refusal");
    await passing(() => jobs()[1]?.[1] === "succeeded", "the cancel");
    assert.deepEqual(jobs(), [["emulators: queue 34", "failed"], ["emulators: closing", "succeeded"]]);
    assert.equal(only(gateway.requests).state, "cancelled");
    await clock.advance(MINUTE);
    assert.equal(instance.wakeCalls.length, 1);
    assert.match(instance.wakeCalls[0].prompt, /does not accept the token/);
  });

  for (const closed of [false, true])
    test(`granted without our knowing, and the limit refuses it when it is sent again${closed ? " after a close" : ""}: the emulator goes back`, async (t) => {
      const { say, gateway, running, passing, clock, calls } = await setup(t, { maxPerRequester: 1 }).then((env) => ({
        ...env,
        passing: (check, what) => until(async () => (await env.clock.advance(1000), check()), { what, ms: 30_000 }),
      }));
      gateway.fault("POST", REQUESTS, "lose");
      const open = assert.rejects(say("emulator_open"), closed ? /withdrew this request/ : /reached its limit/);
      await until(() => gateway.leases.size === 1 && calls("POST", REQUESTS).length === 1);
      gateway.restart();
      const start = clock.now();
      if (closed) await running(say("emulator_close"));
      await running(open);
      await passing(() => gateway.leases.size === 0, "the release");
      assert.ok(clock.now() - start <= 2 * MINUTE); // by itself it would end after 10
    });

  test("an outage, a 503, a 429 and the pages of a proxy keep it", async (t) => {
    const { gateway, leaveWaiting, jobs, instance, free, calls, passing } = await busyPool(t);
    await leaveWaiting();
    gateway.fault("GET", ONE_REQUEST, "drop", 3);
    gateway.fault("GET", ONE_REQUEST, { status: 503, body: { error: { code: "NO_CAPACITY", message: "x" } } }, 3);
    gateway.fault("GET", ONE_REQUEST, { status: 429, body: { error: { code: "TOO_MANY", message: "x" } } });
    for (const status of [200, 404]) gateway.fault("GET", ONE_REQUEST, { status, body: HTML });
    const before = calls("GET", ONE_REQUEST).length;
    await passing(() => calls("GET", ONE_REQUEST).length >= before + 10, "the attempts");
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    assert.equal(instance.wakeCalls.length, 0);
    free();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /is ready/);
  });

  test("a request the gateway could not be given at first wakes the agent when it is granted", async (t) => {
    const { say, gateway, running, clock, instance } = await setup(t);
    gateway.fault("POST", REQUESTS, "drop", 4);
    await assert.rejects(running(say("emulator_open")), /End your run: you will be woken/);
    await until(async () => (await clock.advance(1000), instance.wakeCalls.length === 1), { what: "the wake" });
    assert.match(instance.wakeCalls[0].prompt, /is ready/);
  });
});

describe("several agents of one instance", () => {
  test("two: the second is kept here, sent when the first is over, and woken", async (t) => {
    const { say, leaveWaiting, free, gateway, instance, requestOf, leaseOf, passing, calls } = await busyPool(t);
    assert.match(await leaveWaiting(), /queue: 1\./);
    assert.match(await leaveWaiting(other), /queue: 2 or later\./);
    assert.equal(gateway.requests.size, 1);
    // refused once, then kept without asking again and again
    assert.equal(calls("POST", REQUESTS).length, 2);

    free();
    await until(() => requestOf("second"));
    assert.deepEqual(instance.wakeCalls.map((w) => w.agent), ["tester"]);
    await say("emulator_open");
    await say("emulator_close");
    await passing(() => instance.wakeCalls.length === 2, "the second wake");
    assert.equal(instance.wakeCalls[1].agent, "second");
    assert.equal(accessIn(await say("emulator_open", {}, other)).lease, leaseOf("second").id);
    const ids = calls("POST", REQUESTS).filter((c) => c.body.label === "team-a/second").map((c) => c.body.runId);
    assert.equal(new Set(ids).size, 1);
  });

  test("three: in the order they asked, also when the first gives up", async (t) => {
    const { say, leaveWaiting, free, instance, requestOf, passing, calls } = await busyPool(t);
    const sentByThird = () => calls("POST", REQUESTS).filter((c) => c.body.label === "team-a/third").length;
    await leaveWaiting();
    await leaveWaiting(other);
    assert.match(await leaveWaiting(third), /queue: 3 or later\./);
    await say("emulator_close");
    await until(() => requestOf("second"));
    // behind the second, so it does not even try
    assert.equal(sentByThird(), 0);
    free();
    await until(() => requestOf("third"));
    assert.deepEqual(instance.wakeCalls.map((w) => w.agent), ["second"]);
    await say("emulator_close", {}, other);
    await passing(() => instance.wakeCalls.length === 2, "the third wake");
    assert.equal(instance.wakeCalls[1].agent, "third");
  });

  test("three at once with free emulators all get one", async (t) => {
    const { say, gateway } = await setup(t, { devices: 3 });
    gateway.holdBoots = true;
    const opens = [{}, other, third].map((by) => say("emulator_open", {}, by));
    await until(() => gateway.requests.size === 1);
    gateway.finishBoots();
    const leases = (await Promise.all(opens)).map((a) => accessIn(a).lease);
    assert.equal(new Set(leases).size, 3);
  });

  test("one that is kept here can be closed at once; the gateway never hears of it", async (t) => {
    const { say, leaveWaiting, free, gateway, calls, clock } = await busyPool(t);
    await leaveWaiting();
    await leaveWaiting(other);
    assert.match(await say("emulator_close", {}, other), /has no emulator and no request of yours/);
    free();
    await clock.advance(MINUTE);
    assert.equal(gateway.requests.size, 1);
    assert.equal(calls("DELETE", ONE_REQUEST).length, 0);
  });

  test("a refusal that arrives after the request before it is over is not taken for the limit", async (t) => {
    const { say, gateway, leaveWaiting, calls, instance, jobs } = await busyPool(t);
    await leaveWaiting();
    const late = Promise.withResolvers();
    gateway.fault("POST", REQUESTS, { until: late.promise });
    const open = say("emulator_open", {}, other);
    await until(() => calls("POST", REQUESTS).length === 2);
    await say("emulator_close");
    late.resolve();
    await until(() => calls("POST", REQUESTS).length === 3);
    gateway.devices = 2;
    gateway.occupy({ ttlMs: 1 }); // the queue looks at the free places when a lease ends
    gateway.endLease([...gateway.leases.keys()].at(-1));
    accessIn(await open);
    assert.equal(instance.wakeCalls.length, 0);
    assert.deepEqual(jobs()[1], ["emulators: queue 34", "succeeded"]);
  });

  test("an emulator that cannot be given back yet does not hold up the next agent", async (t) => {
    const { say, leaveWaiting, free, gateway, requestOf, jobs } = await busyPool(t);
    gateway.holdBoots = true;
    free();
    await leaveWaiting();
    await say("emulator_close");
    await leaveWaiting(other);
    gateway.fault("DELETE", ONE_LEASE, "drop", 100);
    gateway.finishBoots();
    await until(() => requestOf("second"));
    assert.deepEqual(jobs()[1], ["emulators: closing", "running"]);
  });

  test("the limit, met when its turn comes, is reported by a wake", async (t) => {
    const { leaveWaiting, free, gateway, instance, jobs } = await busyPool(t);
    await leaveWaiting();
    await leaveWaiting(other);
    gateway.maxPerRequester = 1;
    free();
    await until(() => instance.wakeCalls.length === 2);
    assert.match(instance.wakeCalls.find((w) => w.agent === "second").prompt, /reached its limit/);
    assert.deepEqual(jobs()[1], ["emulators: queue 34", "failed"]);
  });
});

describe("closing", () => {
  test("while queued, after the agent was sent away: cancelled, nobody is woken", async (t) => {
    const { say, leaveWaiting, free, gateway, jobs, instance, clock } = await busyPool(t);
    await leaveWaiting();
    assert.match(await say("emulator_close"), /has no emulator and no request of yours/);
    free();
    await clock.advance(MINUTE);
    assert.equal(only(gateway.requests).state, "cancelled");
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"]]);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("while booting: a closing job with the same id, and a new open makes its own request", async (t) => {
    const { say, leaveWaiting, free, gateway, jobs, instance } = await busyPool(t);
    gateway.holdBoots = true;
    free();
    await leaveWaiting();
    assert.match(await say("emulator_close"), /goes straight back/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: closing", "running"]]);
    assert.equal(instance.jobs[1].externalId, instance.jobs[0].externalId);

    const open = say("emulator_open", { android: "35" });
    await until(() => jobs().length === 3);
    gateway.finishBoots();
    const { lease } = accessIn(await open);
    assert.equal(only(gateway.leases).id, lease);
    assert.equal(only(gateway.leases).os, "35");
    assert.deepEqual(jobs()[1], ["emulators: closing", "succeeded"]);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("at the moment of the grant: the lease goes back in the same call", async (t) => {
    const { say, leaveWaiting, free, gateway, jobs, instance, calls } = await busyPool(t);
    await leaveWaiting();
    // the plugin does not hear of the grant before it cancels
    await until(() => calls("GET", ONE_REQUEST).length > 0);
    gateway.fault("DELETE", ONE_REQUEST, { status: 409, body: { error: { code: "REQUEST_NOT_CANCELLABLE", message: "x" } } });
    const close = say("emulator_close");
    free();
    assert.match(await close, /^Closed/);
    await until(() => jobs().every(([, status]) => status === "succeeded"));
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("while the reason of a failure is looked up: nobody is woken", async (t) => {
    const { say, leaveWaiting, gateway, jobs, instance, calls } = await busyPool(t);
    await leaveWaiting();
    const late = Promise.withResolvers();
    const catalogs = calls("GET", /catalog/).length;
    gateway.fault("GET", /catalog/, { until: late.promise });
    gateway.failRequest(only(gateway.requests).id, "RUNTIME_MISSING");
    await until(() => calls("GET", /catalog/).length === catalogs + 1);
    const close = say("emulator_close");
    late.resolve();
    assert.match(await close, /^Closed/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"]]);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("a release that fails at first is tried again until the emulator is back", async (t) => {
    const { say, leaveWaiting, free, gateway, jobs, instance, passing } = await busyPool(t);
    gateway.holdBoots = true;
    free();
    await leaveWaiting();
    await say("emulator_close");
    gateway.fault("DELETE", ONE_LEASE, "drop", 2);
    gateway.finishBoots();
    await until(() => gateway.leases.size === 1);
    assert.deepEqual(jobs()[1], ["emulators: closing", "running"]);
    await passing(() => jobs()[1][1] === "succeeded", "the release");
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("a cancel the gateway refuses: the agent is not told that the request is gone, and it is tried again", async (t) => {
    const { say, leaveWaiting, gateway, instance, jobs, passing } = await busyPool(t);
    await leaveWaiting();
    gateway.fault("DELETE", ONE_REQUEST, { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "x" } } });
    assert.match(await say("emulator_close"), /goes straight back/);
    assert.equal(only(gateway.requests).state, "queued");
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: closing", "running"]]);
    await passing(() => jobs()[1][1] === "succeeded", "the cancel");
    assert.equal(only(gateway.requests).state, "cancelled");
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("a cancel that is refused for 2 hours is given up", async (t) => {
    const { say, leaveWaiting, gateway, jobs, logs, clock } = await busyPool(t);
    await leaveWaiting();
    gateway.fault("DELETE", ONE_REQUEST, { status: 403, body: { error: { code: "FORBIDDEN", message: "x" } } }, Infinity);
    await say("emulator_close");
    const start = clock.now();
    await until(async () => (await clock.advance(15_000), jobs()[1][1] === "succeeded"), { what: "the end", ms: 30_000 });
    assert.ok(clock.now() - start >= 120 * MINUTE);
    assert.match(logs.at(-1).text, /gave up closing/);
  });

  test("a cancel that stays refused does not hold up the next agent once the request is over", async (t) => {
    const { say, leaveWaiting, gateway, free, instance, calls, clock, passing, leaseOf } = await busyPool(t);
    await leaveWaiting();
    gateway.fault("DELETE", ONE_REQUEST, { status: 403, body: { error: { code: "FORBIDDEN", message: "x" } } }, Infinity);
    await say("emulator_close");
    assert.match(await leaveWaiting(other), /End your run, you will be woken/);
    assert.equal(gateway.requests.size, 1);
    // while the first request is there the next one is only tried now and then
    const sent = calls("POST", REQUESTS).length;
    const start = clock.now();
    await passing(() => clock.now() - start >= 5 * MINUTE, "five minutes");
    assert.ok(calls("POST", REQUESTS).length - sent <= 12);
    gateway.cancelRequest(only(gateway.requests).id);
    free();
    const over = clock.now();
    await passing(() => instance.wakeCalls.length === 1, "the wake of the next agent");
    assert.ok(clock.now() - over <= MINUTE);
    assert.equal(accessIn(await say("emulator_open", {}, other)).lease, leaseOf("second").id);
  });

  test("a closing job that cannot be noted down at first: the emulator goes back all the same", async (t) => {
    const { say, leaveWaiting, free, gateway, ctx, jobs, instance, passing } = await busyPool(t);
    gateway.holdBoots = true;
    free();
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    assert.match(await say("emulator_close"), /goes straight back/);
    ctx.jobs.track = track;
    gateway.finishBoots();
    await passing(() => jobs().every(([, status]) => status === "succeeded"), "the release");
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("a cancel that does not get through is tried again", async (t) => {
    const { say, leaveWaiting, gateway, jobs, passing } = await busyPool(t);
    await leaveWaiting();
    gateway.fault("DELETE", ONE_REQUEST, "drop");
    assert.match(await say("emulator_close"), /goes straight back/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: closing", "running"]]);
    await passing(() => jobs()[1][1] === "succeeded", "the cancel");
    assert.equal(only(gateway.requests).state, "cancelled");
  });
});
