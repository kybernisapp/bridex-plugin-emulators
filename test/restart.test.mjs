import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { until } from "./fakes.mjs";
import { accessIn, MINUTE, only, other, setup } from "./setup.mjs";

const REQUESTS = /^\/v1\/lease-requests$/;
const ONE_REQUEST = /^\/v1\/lease-requests\/[^/]+$/;
const LEASES = /^\/v1\/leases$/;
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;
const third = { agent: "third", sessionKey: "agent:third:chat:1" };

async function env(t, options) {
  const it = await setup(t, options);
  const { gateway, clock, say, jobs, calls, running } = it;
  return {
    ...it,
    /** Let time pass while the plugin works, until the check holds. */
    passing: (check, what) => until(async () => (await clock.advance(1000), check()), { what }),
    /** Let a long time pass in steps the plugin can keep up with. */
    async live(ms) {
      for (const end = clock.now() + ms; clock.now() < end; ) {
        await clock.advance(Math.min(MINUTE, end - clock.now()));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    /** What the connector does while a command runs. */
    renew: ({ url, lease, key }, ttlMs) =>
      fetch(`${url}/v1/leases/${lease}/renew`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttlMs }),
      }),
    leaveWaiting: (by = {}, args = {}) => running(say("emulator_open", args, by), 5000),
    open: () => jobs().filter(([, status]) => status === "running").map(([label]) => label),
    ids: (agent) => new Set(calls("POST", REQUESTS).filter((c) => c.body.label === `team-a/${agent}`).map((c) => c.body.runId)),
    leaseOf: (agent) => [...gateway.leases.values()].find((l) => l.label === `team-a/${agent}`),
  };
}

describe("the time limit", () => {
  test("at minute 60 the emulator goes back, whatever was renewed, and nobody is woken", async (t) => {
    const { say, gateway, renew, live, clock, open, jobs, passing, instance, calls } = await env(t);
    const access = accessIn(await say("emulator_open"));
    await renew(access, 120 * MINUTE);
    await live(59 * MINUTE + 59_000);
    assert.equal(only(gateway.leases).id, access.lease);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    await passing(() => open().length === 0, "the release");
    assert.ok(clock.now() - Date.parse(access.until) < 5000);
    assert.equal(gateway.leases.size, 0);
    assert.equal(calls("DELETE", ONE_LEASE).length, 1);
    assert.deepEqual(jobs().at(-1), ["emulators: lease 34", "succeeded"]);
    assert.equal(instance.jobs.at(-1).result, "the time limit was reached");
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("a release that fails at the limit is tried again", async (t) => {
    const { say, gateway, renew, live, passing, open } = await env(t);
    const access = accessIn(await say("emulator_open"));
    await renew(access, 120 * MINUTE);
    gateway.fault("DELETE", ONE_LEASE, "drop", 2);
    await live(60 * MINUTE);
    await passing(() => open().length === 0, "the release");
    assert.equal(gateway.leases.size, 0);
  });

  test("a lease that ended by itself ends its job, wakes nobody, and the next open takes the same version", async (t) => {
    const { say, gateway, passing, open, instance, clock } = await env(t);
    await say("emulator_open", { android: "35" });
    const start = clock.now();
    gateway.endLease(only(gateway.leases).id);
    await passing(() => open().length === 0, "the job to end");
    assert.ok(clock.now() - start <= 2 * MINUTE);
    assert.equal(instance.jobs.at(-1).result, "the lease ended");
    assert.equal(instance.wakeCalls.length, 0);
    assert.match(await say("emulator_open"), /You have an Android 35/);
    await say("emulator_close");
    assert.match(await say("emulator_open"), /You have an Android 34/);
  });

  test("an emulator never picked up goes back after 10 minutes; the wake that has not started stays", async (t) => {
    const { say, gateway, leaveWaiting, passing, open, instance } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    gateway.endLease(busy.id);
    await until(() => instance.wakes.length === 1);
    await passing(() => open().length === 0, "the job to end");
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakes.length, 1);
    assert.equal(instance.wakeCalls.length, 1);
    accessIn(await say("emulator_open"));
    assert.equal(instance.wakes.length, 0);
  });

  test("a close by an agent that never came withdraws the late wake", async (t) => {
    const { say, gateway, leaveWaiting, passing, open, instance } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    gateway.endLease(busy.id);
    await until(() => instance.wakes.length === 1);
    await passing(() => open().length === 0, "the job to end");
    assert.match(await say("emulator_close"), /nothing to close/);
    assert.equal(instance.wakes.length, 0);
  });

  test("an outage does not end the job", async (t) => {
    const { say, gateway, passing, open, calls } = await env(t);
    await say("emulator_open");
    await until(() => calls("GET", ONE_LEASE).length >= 2);
    const before = calls("GET", ONE_LEASE).length;
    gateway.fault("GET", ONE_LEASE, "drop", 2);
    gateway.fault("GET", ONE_LEASE, { status: 404, body: "<html>" }, 1);
    await passing(() => calls("GET", ONE_LEASE).length >= before + 4, "the looks");
    assert.deepEqual(open(), ["emulators: lease 34"]);
  });

  test("a close ends the watch: no timer stays", async (t) => {
    const { say, clock } = await env(t);
    await say("emulator_open");
    await say("emulator_close");
    await until(() => clock.pending() === 0);
  });
});

describe("a restart with an emulator", () => {
  test("at minute 50: the agent keeps it, and the limit stays at minute 60", async (t) => {
    const { say, gateway, renew, live, reload, clock, open, instance, passing } = await env(t);
    const access = accessIn(await say("emulator_open"));
    await renew(access, 120 * MINUTE);
    await live(50 * MINUTE);
    await reload();
    const again = accessIn(await say("emulator_open"));
    assert.equal(again.lease, access.lease);
    assert.equal(again.until, access.until);
    await renew(again, 120 * MINUTE);
    await live(10 * MINUTE - 1000);
    assert.equal(gateway.leases.size, 1);
    await passing(() => open().length === 0, "the release");
    assert.ok(clock.now() - Date.parse(access.until) < 5000);
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("away until minute 70: it is taken back at once", async (t) => {
    const { say, gateway, renew, shutdown, start, clock, open, instance } = await env(t);
    const access = accessIn(await say("emulator_open"));
    await renew(access, 120 * MINUTE);
    await shutdown();
    await clock.advance(70 * MINUTE);
    assert.equal(gateway.leases.size, 1);
    start();
    await until(() => open().length === 0);
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("the lease ended while the server was away: the job ends, and an open at once gets a new one", async (t) => {
    const { say, shutdown, start, clock, open, instance, gateway } = await env(t);
    const first = accessIn(await say("emulator_open", { android: "35" }));
    await shutdown();
    await clock.advance(11 * MINUTE);
    start();
    const answer = await say("emulator_open");
    assert.match(answer, /Android 35/);
    assert.notEqual(accessIn(answer).lease, first.lease);
    assert.deepEqual(open(), ["emulators: lease 35"]);
    assert.equal(gateway.leases.size, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("it can be closed at once", async (t) => {
    const { say, reload, open, gateway } = await env(t);
    await say("emulator_open");
    await reload();
    assert.match(await say("emulator_close"), /^Closed/);
    assert.equal(gateway.leases.size, 0);
    assert.deepEqual(open(), []);
  });

  test("the gateway is away too: the agent is told to come back, a refused token does not end the job", async (t) => {
    const { say, reload, running, open, gateway, instance } = await env(t);
    const { lease } = accessIn(await say("emulator_open"));
    gateway.fault("GET", LEASES, "drop", 2);
    gateway.fault("GET", LEASES, { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "x" } } }, 1);
    await reload();
    await assert.rejects(running(say("emulator_open")), /must find your emulator again\. Call emulator_open again/);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(accessIn(await running(say("emulator_open"))).lease, lease);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("closed while the gateway is away: it goes back when the gateway is there again", async (t) => {
    const { say, reload, running, passing, open, gateway } = await env(t);
    await say("emulator_open");
    gateway.fault("GET", LEASES, "drop", 3);
    await reload();
    assert.match(await running(say("emulator_close")), /goes straight back/);
    assert.deepEqual(open(), ["emulators: closing"]);
    await passing(() => open().length === 0, "the release");
    assert.equal(gateway.leases.size, 0);
  });

  test("a job of another kind is left alone", async (t) => {
    const { instance, reload, clock, jobs, say, calls } = await env(t);
    instance.jobs.push({ id: "xj_x", workspace: "team-a", agent: "tester", externalId: "r1", label: "blender: render", model: "", createdAt: new Date(clock.now()).toISOString(), status: "running" });
    await reload();
    accessIn(await say("emulator_open"));
    assert.deepEqual(jobs()[0], ["blender: render", "running"]);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });
});

describe("a restart with a request", () => {
  for (const seconds of [1, 119])
    test(`a reload ${seconds} s into the wait: the request keeps its place and the agent is woken once`, async (t) => {
      const { say, gateway, calls, clock, reload, instance, jobs, leaseOf } = await env(t);
      const busy = gateway.occupy();
      const open = assert.rejects(say("emulator_open"), /being restarted/);
      await until(() => calls("GET", ONE_REQUEST).length === 1);
      await clock.advance(seconds * 1000);
      await reload();
      await open;
      await until(() => calls("POST", REQUESTS).length === 2);
      assert.equal(only(gateway.requests).state, "queued");
      assert.equal(instance.wakeCalls.length, 0);
      gateway.endLease(busy.id);
      await until(() => instance.wakeCalls.length === 1);
      assert.equal(instance.wakeCalls[0].sessionKey, "agent:tester:chat:1");
      assert.equal(accessIn(await say("emulator_open")).lease, leaseOf("tester").id);
      assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: lease 34", "running"]]);
      await reload();
      await clock.advance(MINUTE);
      assert.equal(instance.wakeCalls.length, 1);
    });

  test("an open after the reload joins the request", async (t) => {
    const { say, gateway, leaveWaiting, reload, calls, instance, ids } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await reload();
    const open = say("emulator_open");
    await until(() => calls("POST", REQUESTS).length === 2);
    gateway.endLease(busy.id);
    accessIn(await open);
    assert.equal(ids("tester").size, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("granted while the server was away: the agent is woken and has 10 whole minutes", async (t) => {
    const { say, gateway, leaveWaiting, shutdown, start, clock, instance, calls } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    await clock.advance(9 * MINUTE);
    const { id } = only(gateway.leases);
    start();
    await until(() => instance.wakeCalls.length === 1);
    assert.equal(only(gateway.leases).expiresAt, clock.now() + 10 * MINUTE);
    assert.equal(calls("POST", REQUESTS).length, 1);
    assert.equal(accessIn(await say("emulator_open")).lease, id);
  });

  test("granted and ended while the server was away: a new one is requested under the same id", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, ids, open } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    await clock.advance(11 * MINUTE);
    assert.equal(gateway.leases.size, 0);
    start();
    await until(() => instance.wakeCalls.length === 1);
    assert.equal(gateway.leases.size, 1);
    assert.equal(ids("tester").size, 1);
    assert.deepEqual(open(), ["emulators: lease 34"]);
  });

  test("the late grant ends just when it is found: the agent is still woken", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, say } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    gateway.fault("POST", /\/renew$/, { status: 404, body: { error: { code: "UNKNOWN_LEASE", message: "x" } } });
    start();
    await until(() => instance.wakeCalls.length === 1);
    assert.match(instance.wakeCalls[0].prompt, /is ready/);
    accessIn(await say("emulator_open"));
  });

  test("older than 2 hours: ended as failed, the agent is told, nothing is sent", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, calls, jobs } = await env(t);
    gateway.occupy({ ttlMs: 300 * MINUTE });
    await leaveWaiting();
    await shutdown();
    await clock.advance(121 * MINUTE);
    start();
    await until(() => instance.wakeCalls.length === 1);
    assert.match(instance.wakeCalls[0].prompt, /ended without one\. It is more than 2 hours old/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "failed"]]);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("three agents keep their order, also when the gateway has forgotten them", async (t) => {
    for (const forgotten of [false, true])
      await t.test(forgotten ? "forgotten" : "known", async (t) => {
        const { say, gateway, leaveWaiting, shutdown, start, instance, passing } = await env(t);
        const busy = gateway.occupy();
        for (const by of [{}, other, third]) await leaveWaiting(by);
        await shutdown();
        if (forgotten) gateway.restart();
        // the instance does not promise an order
        instance.jobs.reverse();
        start();
        await until(() => gateway.calls.filter((c) => c.method === "GET" && ONE_REQUEST.test(c.path)).length > 0);
        const late = { agent: "late", sessionKey: null };
        const open = say("emulator_open", {}, late).catch(() => {});
        gateway.endLease(busy.id);
        for (const [i, by] of [{}, other, third].entries()) {
          await passing(() => instance.wakeCalls.length === i + 1, `wake ${i + 1}`);
          await say("emulator_close", {}, by);
        }
        await open;
        assert.deepEqual(instance.wakeCalls.map((w) => w.agent), ["tester", "second", "third"]);
      });
  });

  test("the one at the gateway is not the oldest: the older one waits and is not taken for over the limit", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, say, passing, jobs } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await leaveWaiting(other);
    await shutdown();
    // as after lost answers: the gateway has the second agent's request and not the first one's
    gateway.restart();
    const { externalId } = instance.jobs[1];
    const res = await fetch(`${gateway.url}/v1/lease-requests`, {
      method: "POST",
      headers: { Authorization: `Bearer ${gateway.token}`, "Content-Type": "application/json", "Idempotency-Key": externalId },
      body: JSON.stringify({ platform: "android", os: "34", ttlMs: 10 * MINUTE, runId: externalId, label: "team-a/second" }),
    });
    assert.equal(res.status, 201);
    start();
    await until(() => gateway.calls.filter((c) => c.method === "GET" && ONE_REQUEST.test(c.path)).length > 0);
    gateway.endLease(busy.id);
    await until(() => instance.wakeCalls.length === 1);
    assert.equal(instance.wakeCalls[0].agent, "second");
    await say("emulator_close", {}, other);
    await passing(() => instance.wakeCalls.length === 2, "the first agent's wake");
    assert.equal(instance.wakeCalls[1].agent, "tester");
    assert.ok(jobs().every(([, status]) => status !== "failed"));
  });

  test("the gateway is away for a while after the restart: the request is sent again later", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, passing, instance, ids } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.fault("GET", LEASES, "drop", 5);
    gateway.fault("POST", REQUESTS, "drop", 2);
    gateway.endLease(busy.id);
    gateway.restart();
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /is ready/);
    assert.equal(ids("tester").size, 1);
  });

  test("the gateway alone is restarted and forgets the request: the agent is told", async (t) => {
    const { gateway, leaveWaiting, passing, instance } = await env(t);
    gateway.occupy();
    await leaveWaiting();
    gateway.restart();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /does not know this request any more/);
  });
});

describe("a restart while closing", () => {
  async function closing(t) {
    const it = await env(t);
    const busy = it.gateway.occupy();
    it.gateway.holdBoots = true;
    it.gateway.endLease(busy.id);
    await it.leaveWaiting({}, { android: "35" });
    await it.say("emulator_close");
    assert.deepEqual(it.open(), ["emulators: closing"]);
    return it;
  }

  test("still being prepared: it goes back when it is there, and a new open makes its own request", async (t) => {
    const { say, gateway, reload, calls, open, instance, ids } = await closing(t);
    await reload();
    await until(() => calls("POST", REQUESTS).length === 2);
    const next = say("emulator_open");
    await until(() => open().length === 2);
    gateway.finishBoots();
    accessIn(await next);
    await until(() => open().length === 1);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(gateway.leases.size, 1);
    assert.equal(ids("tester").size, 2);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("granted while the server was away: it goes back at once", async (t) => {
    const { gateway, shutdown, start, open, instance, calls } = await closing(t);
    await shutdown();
    gateway.finishBoots();
    assert.equal(gateway.leases.size, 1);
    start();
    await until(() => open().length === 0);
    assert.equal(gateway.leases.size, 0);
    assert.equal(calls("POST", REQUESTS).length, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("old: nothing is sent for it", async (t) => {
    const { shutdown, start, clock, open, calls } = await closing(t);
    await shutdown();
    await clock.advance(121 * MINUTE);
    start();
    await until(() => open().length === 0);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });
});

describe("a crash", () => {
  /** Let the server die right after the call of `ctx` that matches. */
  const dieAfter = (name, match) => (fake) => {
    const place = name === "wakeAgent" ? fake.ctx : fake.ctx.jobs;
    const real = place[name];
    place[name] = (...args) => {
      const result = real(...args);
      if (match(...args)) fake.crash();
      return result;
    };
  };
  const always = () => true;

  /** After the crash the agent, woken or not, gets the one emulator there is. */
  async function recovers(it, wakes) {
    const { start, instance, say, gateway, open } = it;
    start();
    await until(() => instance.wakeCalls.length === wakes && open().length === 1, { what: "the wake" });
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(accessIn(await say("emulator_open")).lease, only(gateway.leases).id);
    assert.equal(it.ids("tester").size, 1);
  }

  test("after the job was tracked: the request is sent after the restart", async (t) => {
    const it = await env(t, { prepare: dieAfter("track", always) });
    await assert.rejects(it.say("emulator_open", { android: "34" }));
    assert.deepEqual(it.open(), ["emulators: queue 34"]);
    await recovers(it, 1);
  });

  test("after the request was sent: the grant is found", async (t) => {
    const it = await env(t);
    const late = Promise.withResolvers();
    it.gateway.fault("POST", REQUESTS, { until: late.promise });
    const open = assert.rejects(it.say("emulator_open", { android: "34" }));
    await until(() => it.gateway.leases.size === 1);
    it.crash();
    late.resolve();
    await open;
    await recovers(it, 1);
  });

  for (const [step, prepare, wakes] of [
    ["the lease was tracked", dieAfter("track", (job) => job.label.startsWith("emulators: lease")), 1],
    // nobody can know whether the wake got through, so it is repeated
    ["the agent was woken", dieAfter("wakeAgent", always), 2],
    ["the queue job was ended", dieAfter("settle", always), 1],
  ])
    test(`after ${step}: ${wakes} wake(s), no emulator lost`, async (t) => {
      const it = await env(t, { prepare });
      const busy = it.gateway.occupy();
      await it.leaveWaiting();
      it.gateway.endLease(busy.id);
      await until(() => it.jobs().length === 2);
      await recovers(it, wakes);
    });

  test("between the two jobs of a close: the emulator still goes back, nobody is woken", async (t) => {
    const it = await env(t, { prepare: dieAfter("track", (job) => job.label === "emulators: closing") });
    const { gateway, say, start, open, instance, leaveWaiting } = it;
    const busy = gateway.occupy();
    gateway.holdBoots = true;
    gateway.endLease(busy.id);
    await leaveWaiting();
    await say("emulator_close").catch(() => {});
    assert.deepEqual(open(), ["emulators: queue 34", "emulators: closing"]);
    start();
    assert.deepEqual(open(), ["emulators: closing"]);
    gateway.finishBoots();
    await until(() => open().length === 0);
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });
});
