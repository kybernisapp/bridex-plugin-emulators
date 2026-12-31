import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { until } from "./fakes.mjs";
import { accessIn, MINUTE, only, other, setup } from "./setup.mjs";

const REQUESTS = /^\/v1\/lease-requests$/;
const ONE_REQUEST = /^\/v1\/lease-requests\/[^/]+$/;
const LEASES = /^\/v1\/leases$/;
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;
const RENEW = /\/renew$/;
const HANDOVERS = /\/handovers$/;
const REFUSED = { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "x" } } };
const third = { agent: "third", sessionKey: "agent:third:chat:1" };

async function env(t, options) {
  const it = await setup(t, options);
  const { gateway, clock, say, jobs, calls, running } = it;
  return {
    ...it,
    /** Let time pass while the plugin works, until the check holds. */
    passing: (check, what) => until(async () => (await clock.advance(1000), check()), { what, ms: 30_000 }),
    /** Let a long time pass in steps the plugin can keep up with. */
    async live(ms) {
      for (const end = clock.now() + ms; clock.now() < end; ) {
        await clock.advance(Math.min(MINUTE, end - clock.now()));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    /** Requests that could get an emulator; not the question whether there is one. */
    wishes: () => calls("POST", REQUESTS).filter((c) => !c.body.noWait),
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
    const { say, gateway, leaveWaiting, live, passing, open, instance } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    gateway.endLease(busy.id);
    await until(() => instance.wakes.length === 1);
    await live(9 * MINUTE);
    await passing(() => open().length === 0, "the job to end");
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakes.length, 1);
    assert.equal(instance.wakeCalls.length, 1);
    accessIn(await say("emulator_open"));
    assert.equal(instance.wakes.length, 0);
  });

  test("a close by an agent that never came withdraws the late wake", async (t) => {
    const { say, gateway, leaveWaiting, live, passing, open, instance } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    gateway.endLease(busy.id);
    await until(() => instance.wakes.length === 1);
    await live(9 * MINUTE);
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

  test("a lease without its times is not taken for an ended one", async (t) => {
    const { say, gateway, passing, open, calls } = await env(t);
    const { lease } = accessIn(await say("emulator_open"));
    await until(() => calls("GET", ONE_LEASE).length >= 2);
    const before = calls("GET", ONE_LEASE).length;
    gateway.fault("GET", ONE_LEASE, { status: 200, body: { lease: { id: lease } } }, 2);
    await passing(() => calls("GET", ONE_LEASE).length >= before + 3, "the looks");
    gateway.fault("GET", ONE_LEASE, { status: 200, body: { lease: { id: lease, createdAt: "2030-01-01T00:00:00Z" } } });
    await assert.rejects(say("emulator_status"), /does not understand.*not known whether you still have/);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(only(gateway.leases).id, lease);
  });

  test("a close ends the watch: no timer stays, also when it was just asking", async (t) => {
    const { say, clock, gateway, calls } = await env(t);
    await say("emulator_open");
    await say("emulator_close");
    await until(() => clock.pending() === 0);

    await say("emulator_open");
    await until(() => clock.pending() === 2); // the end of the lease, and the next look
    const late = Promise.withResolvers();
    const before = calls("GET", ONE_LEASE).length;
    gateway.fault("GET", ONE_LEASE, { until: late.promise });
    await clock.advance(MINUTE);
    await until(() => calls("GET", ONE_LEASE).length === before + 1);
    await say("emulator_close");
    late.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(clock.pending(), 0);
  });
});

describe("a gateway that has just started and does not know its leases yet", () => {
  test("the agent keeps its emulator, its job and the limit; nothing new is requested", async (t) => {
    const { say, gateway, passing, calls, open, jobs } = await env(t);
    const { lease, until: end } = accessIn(await say("emulator_open"));
    await until(() => calls("GET", ONE_LEASE).length >= 2);
    gateway.rebuilding = true;
    const before = calls("POST", RENEW).length;
    await passing(() => calls("POST", RENEW).length >= before + 3, "the watch to ask");
    await assert.rejects(say("emulator_status"), /still reserved.*not known whether you still have/);
    await assert.rejects(say("emulator_rotate"), /still reserved/);
    await assert.rejects(say("emulator_open"), /still reserved/);
    await assert.rejects(say("emulator_open", { android: "35" }), /still reserved/);
    await assert.rejects(say("emulator_close"), /still yours/);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    gateway.rebuilding = false;
    const again = accessIn(await say("emulator_open"));
    assert.deepEqual([again.lease, again.until], [lease, end]);
    assert.equal(jobs().length, 2);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("a lease that shows up between the two questions is there", async (t) => {
    const { say, gateway, open } = await env(t);
    await say("emulator_open");
    gateway.fault("GET", ONE_LEASE, { status: 404, body: { error: { code: "UNKNOWN_LEASE", message: "x" } } });
    await assert.rejects(say("emulator_status"), /still reserved/);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.match(await say("emulator_status"), /You have an Android 34 emulator/);
  });

  test("the plugin was restarted too: it waits for the lease to be listed", async (t) => {
    const { say, gateway, reload, clock, calls, running, open } = await env(t);
    const { lease } = accessIn(await say("emulator_open"));
    gateway.rebuilding = true;
    const lists = calls("GET", LEASES).length;
    await reload();
    const answer = say("emulator_open");
    await until(() => calls("GET", LEASES).length > lists);
    await clock.advance(20_000);
    assert.match(await say("emulator_status"), /looking for your Android 34 emulator/);
    gateway.rebuilding = false;
    assert.equal(accessIn(await running(answer)).lease, lease);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("a request was granted while the plugin was away: no second emulator is requested", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, calls, passing, say, wishes } = await env(t, { devices: 2 });
    const busy = [gateway.occupy(), gateway.occupy()];
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy[0].id);
    gateway.endLease(busy[1].id);
    const { id } = only(gateway.leases);
    gateway.restart();
    gateway.rebuilding = true;
    const lists = calls("GET", LEASES).length;
    start();
    await until(() => calls("GET", LEASES).length > lists);
    await clock.advance(20_000);
    gateway.rebuilding = false;
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.equal(accessIn(await say("emulator_open")).lease, id);
    assert.equal(gateway.leases.size, 1);
    assert.equal(wishes().length, 1);
  });

  for (const devices of [2, 1])
    test(`it grants the request and restarts while the plugin looks for the lease, ${devices} emulator(s): only one stays`, async (t) => {
      const { gateway, leaveWaiting, reload, clock, instance, calls, passing, say } = await env(t, { devices });
      const busy = Array.from({ length: devices }, () => gateway.occupy());
      await leaveWaiting();
      const lists = calls("GET", LEASES).length;
      await reload();
      await until(() => calls("GET", LEASES).length > lists);
      await clock.advance(50_000);
      for (const { id } of busy) gateway.endLease(id);
      only(gateway.leases);
      gateway.restart();
      gateway.rebuilding = true;
      await passing(() => calls("POST", REQUESTS).length === 2, "the request");
      await clock.advance(30_000);
      gateway.rebuilding = false;
      const [first] = gateway.leases.keys();
      const back = clock.now();
      await passing(() => !gateway.leases.has(first), "the first emulator to go back");
      assert.ok(clock.now() - back <= 2 * MINUTE); // by itself it would end after 10
      await passing(() => instance.wakeCalls.length === 1, "the wake");
      assert.equal(accessIn(await say("emulator_open")).lease, only(gateway.leases).id);
      await clock.advance(2 * MINUTE);
      assert.equal(gateway.leases.size, 1);
    });

  test("a lost answer left two emulators and the plugin is reloaded: the agent keeps its own, the other goes back", async (t) => {
    const { say, running, gateway, reload, calls, clock, passing, open } = await env(t, { devices: 2 });
    gateway.fault("POST", REQUESTS, "lose");
    const first = say("emulator_open");
    await until(() => gateway.leases.size === 1 && calls("POST", REQUESTS).length === 1);
    gateway.restart();
    const { lease } = accessIn(await running(first));
    assert.equal(gateway.leases.size, 2);
    await reload();
    assert.equal(accessIn(await running(say("emulator_open"))).lease, lease);
    const start = clock.now();
    await passing(() => gateway.leases.size === 1, "the release");
    assert.ok(clock.now() - start <= 2 * MINUTE);
    assert.equal(only(gateway.leases).id, lease);
    assert.match(await say("emulator_close"), /^Closed/);
    assert.deepEqual([gateway.leases.size, open()], [0, []]);
  });

  /** An answer was lost, so there are two emulators; the agent has the later one. */
  async function withStray(t) {
    const it = await env(t, { devices: 2 });
    it.gateway.fault("POST", REQUESTS, "lose");
    const first = it.say("emulator_open");
    await until(() => it.gateway.leases.size === 1 && it.calls("POST", REQUESTS).length === 1);
    const stray = only(it.gateway.leases).id;
    it.gateway.restart();
    const access = accessIn(await it.running(first));
    assert.equal(it.gateway.leases.size, 2);
    return { ...it, stray, access };
  }

  test("the connector gave the agent's emulator back before the reload: the agent does not get the other one", async (t) => {
    const { gateway, reload, clock, passing, open, say, access } = await withStray(t);
    const { status } = await fetch(`${access.url}/v1/leases/${access.lease}`, { method: "DELETE", headers: { Authorization: `Bearer ${access.key}` } });
    assert.equal(status, 202);
    await reload();
    const start = clock.now();
    await passing(() => clock.now() - start >= 5000);
    assert.doesNotMatch(await say("emulator_status"), /You have an Android/);
    await passing(() => open().length === 0, "the end of the job");
    assert.match(await say("emulator_status"), /You have no emulator/);
    await passing(() => gateway.leases.size === 0, "the release of the other one");
    assert.ok(clock.now() - start <= 3 * MINUTE);
  });

  test("only the other emulator is listed after the reload: the agent keeps its own", async (t) => {
    const { gateway, reload, passing, say, running, access, stray } = await withStray(t);
    const own = gateway.leases.get(access.lease);
    gateway.leases.delete(access.lease); // its computer has not reported yet
    await reload();
    const answer = say("emulator_open");
    await passing(() => true);
    gateway.leases.set(access.lease, own);
    assert.equal(accessIn(await running(answer)).lease, access.lease);
    await passing(() => !gateway.leases.has(stray), "the release of the other one");
    assert.equal(only(gateway.leases).id, access.lease);
  });

  for (const [name, spoil] of Object.entries({
    "is not known for a moment": () => ({ status: 404, body: { error: { code: "UNKNOWN_LEASE", message: "x" } } }),
    "has no time of its grant": (lease) => ({ status: 200, body: { lease: { id: lease } } }),
  }))
    test(`the job of the version before does not name the emulator, and the later one ${name}: the agent keeps it`, async (t) => {
      const { gateway, shutdown, start, instance, say, running, passing, access } = await withStray(t);
      await shutdown();
      instance.jobs.at(-1).label = "emulators: lease 34";
      gateway.fault("GET", new RegExp(`/leases/${access.lease}$`), spoil(access.lease));
      start();
      assert.equal(accessIn(await running(say("emulator_open"))).lease, access.lease);
      await passing(() => gateway.leases.size === 1, "the release of the other one");
      assert.equal(only(gateway.leases).id, access.lease);
    });

  test("the question for a request sent again never gets through: the agent is woken all the same, and the emulator is not kept for ever", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, clock, live, passing, open } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    gateway.fault("POST", REQUESTS, "drop", Infinity);
    start();
    const from = clock.now();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.ok(clock.now() - from <= 3 * MINUTE);
    await live(12 * MINUTE);
    assert.deepEqual([gateway.leases.size, open()], [0, []]);
  });

  test("the request sent again is found only after the agent was woken: it is cancelled all the same", async (t) => {
    const { say, gateway, reload, calls, passing, instance, clock } = await env(t);
    gateway.fault("POST", REQUESTS, "lose");
    const first = assert.rejects(say("emulator_open"), /being restarted/);
    await until(() => gateway.leases.size === 1 && calls("POST", REQUESTS).length === 1);
    gateway.restart();
    await passing(() => gateway.requests.size === 1, "the request");
    const again = only(gateway.requests);
    gateway.fault("POST", REQUESTS, "drop", 9);
    await reload();
    await first;
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.equal(again.state, "queued");
    const { lease } = accessIn(await say("emulator_open"));
    await passing(() => again.state === "cancelled", "the cancel");
    await clock.advance(MINUTE);
    assert.equal(only(gateway.leases).id, lease);
  });

  for (const [name, { booting = false, closed = false }] of Object.entries({
    "still waits": {},
    "is being prepared": { booting: true },
    "still waits, and the agent closes": { closed: true },
  }))
    test(`a lost answer left an emulator, the request sent again ${name}, and the plugin is reloaded: nothing is left behind`, async (t) => {
      const { say, running, gateway, reload, calls, clock, passing, open } = await env(t);
      gateway.fault("POST", REQUESTS, "lose");
      const first = assert.rejects(say("emulator_open"), /being restarted/);
      await until(() => gateway.leases.size === 1 && calls("POST", REQUESTS).length === 1);
      const { id } = only(gateway.leases);
      gateway.restart();
      if (booting) Object.assign(gateway, { holdBoots: true, devices: 2 });
      await passing(() => gateway.requests.size === 1, "the request");
      await reload();
      await first;
      if (closed) assert.match(await running(say("emulator_close")), /^Closed/);
      else {
        const answer = say("emulator_open");
        if (booting) {
          await clock.advance(20_000);
          gateway.finishBoots();
        }
        const { lease } = accessIn(await running(answer));
        if (!booting) assert.equal(lease, id);
        await passing(() => gateway.leases.size === 1, "the other emulator to go back");
        assert.equal(only(gateway.leases).id, lease);
        assert.match(await say("emulator_close"), /^Closed/);
      }
      await clock.advance(2 * MINUTE);
      assert.deepEqual([gateway.leases.size, open()], [0, []]);
      assert.ok([...gateway.requests.values()].every((r) => ["cancelled", "granted"].includes(r.state)));
    });

  test("the request sent again is granted while the plugin looks for it: only one emulator stays", async (t) => {
    const { say, running, gateway, reload, calls, passing, clock } = await env(t);
    gateway.fault("POST", REQUESTS, "lose");
    const first = assert.rejects(say("emulator_open"), /being restarted/);
    await until(() => gateway.leases.size === 1 && calls("POST", REQUESTS).length === 1);
    const { id } = only(gateway.leases);
    gateway.restart();
    await passing(() => gateway.requests.size === 1, "the request");
    const late = Promise.withResolvers();
    gateway.fault("GET", LEASES, { until: late.promise });
    const lists = calls("GET", LEASES).length;
    await reload();
    await first;
    await until(() => calls("GET", LEASES).length > lists);
    await new Promise((resolve) => setTimeout(resolve, 20)); // the list is made, but not sent
    gateway.devices = 2;
    gateway.occupy({ ttlMs: 1 });
    await clock.advance(1);
    assert.equal(gateway.leases.size, 2);
    late.resolve();
    assert.equal(accessIn(await running(say("emulator_open"))).lease, id);
    assert.equal(only(gateway.leases).id, id);
  });

  test("the question for a request sent again does not get through: it is asked again before the agent is woken", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, passing, calls } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    gateway.fault("POST", REQUESTS, "drop", 2);
    const sent = calls("POST", REQUESTS).length;
    start();
    await until(() => calls("POST", REQUESTS).length > sent);
    assert.equal(instance.wakeCalls.length, 0);
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.equal(gateway.leases.size, 1);
  });

  test("it starts between the renewal and the key: the emulator is kept", async (t) => {
    const { say, gateway, calls, open } = await env(t, { devices: 2 });
    const { lease } = accessIn(await say("emulator_open"));
    gateway.fault("POST", HANDOVERS, { status: 404, body: { error: { code: "UNKNOWN_LEASE", message: "x" } } });
    await assert.rejects(say("emulator_open"), /still reserved/);
    assert.deepEqual(open(), ["emulators: lease 34"]);
    assert.equal(accessIn(await say("emulator_open")).lease, lease);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("closed while it is not listed: it goes back when it is", async (t) => {
    const { say, gateway, reload, passing, open } = await env(t);
    await say("emulator_open");
    gateway.rebuilding = true;
    await reload();
    assert.match(await say("emulator_close"), /goes straight back/);
    assert.deepEqual(open(), ["emulators: closing"]);
    gateway.rebuilding = false;
    await passing(() => open().length === 0, "the release");
    assert.equal(gateway.leases.size, 0);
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

  test("a failed key right after it does not take away an emulator whose command may be running", async (t) => {
    const { say, reload, gateway, passing } = await env(t);
    const { lease } = accessIn(await say("emulator_open"));
    await reload();
    await passing(async () => /You have an Android 34/.test(await say("emulator_status")), "the emulator to be found");
    gateway.fault("POST", HANDOVERS, { status: 500, body: {} });
    await assert.rejects(say("emulator_open"));
    assert.equal(only(gateway.leases).id, lease);
    assert.equal(accessIn(await say("emulator_open")).lease, lease);
  });

  test("a reload while the first key is made keeps the new emulator", async (t) => {
    const { say, reload, gateway, calls, leaseOf } = await env(t);
    gateway.fault("POST", HANDOVERS, "hang");
    const open = assert.rejects(say("emulator_open"), /being restarted/);
    await until(() => calls("POST", HANDOVERS).length === 1);
    const { id } = leaseOf("tester");
    await reload();
    await open;
    assert.equal(only(gateway.leases).id, id);
    assert.equal(accessIn(await say("emulator_open")).lease, id);
  });

  test("the lease ended while the server was away: the job ends, and an open at once gets a new one", async (t) => {
    const { say, shutdown, start, clock, open, instance, gateway, running } = await env(t);
    const first = accessIn(await say("emulator_open", { android: "35" }));
    await shutdown();
    await clock.advance(11 * MINUTE);
    start();
    // the gateway might have just started, so it is asked for a minute
    const answer = await running(say("emulator_open"));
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
      const { say, gateway, calls, clock, reload, instance, jobs, leaseOf, passing } = await env(t);
      const busy = gateway.occupy();
      const open = assert.rejects(say("emulator_open"), /being restarted/);
      await until(() => calls("GET", ONE_REQUEST).length === 1);
      await clock.advance(seconds * 1000);
      await reload();
      await open;
      await passing(() => calls("POST", REQUESTS).length === 2, "the request");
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
    const { say, gateway, leaveWaiting, reload, calls, instance, ids, passing } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await reload();
    const open = say("emulator_open");
    await passing(() => calls("POST", REQUESTS).length === 2, "the request");
    gateway.endLease(busy.id);
    accessIn(await open);
    assert.equal(ids("tester").size, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("granted while the server was away: the agent is woken and has 10 whole minutes", async (t) => {
    const { say, gateway, leaveWaiting, shutdown, start, clock, instance } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    await clock.advance(9 * MINUTE);
    const { id } = only(gateway.leases);
    start();
    await until(() => instance.wakeCalls.length === 1);
    assert.equal(only(gateway.leases).expiresAt, clock.now() + 10 * MINUTE);
    assert.equal(gateway.requests.size, 1);
    assert.equal(accessIn(await say("emulator_open")).lease, id);
  });

  test("granted and ended while the server was away: a new one is requested under the same id", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, ids, open, passing } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    await clock.advance(11 * MINUTE);
    assert.equal(gateway.leases.size, 0);
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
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

  test("a renewal of the late grant that does not get through does not lose it", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, say, passing } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    await shutdown();
    gateway.endLease(busy.id);
    const { id } = only(gateway.leases);
    gateway.fault("POST", RENEW, "drop");
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.equal(gateway.requests.size, 1);
    assert.equal(accessIn(await say("emulator_open")).lease, id);
  });

  test("a reload while the reason of a failure is looked up: the next run tells it", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, instance, open, calls, passing } = await env(t);
    gateway.occupy();
    await leaveWaiting();
    const catalogs = calls("GET", /catalog/).length;
    gateway.fault("GET", /catalog/, "hang");
    gateway.failRequest(only(gateway.requests).id, "RUNTIME_MISSING");
    await until(() => calls("GET", /catalog/).length === catalogs + 1);
    await shutdown();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([open(), instance.wakeCalls.length], [["emulators: queue 34"], 0]);
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /has no Android 34\. It has: 34, 35/);
  });

  test("older than 2 hours: ended as failed, the agent is told, and its place in the queue is free", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, calls, jobs, passing } = await env(t);
    gateway.occupy({ ttlMs: 300 * MINUTE });
    await leaveWaiting();
    await shutdown();
    await clock.advance(121 * MINUTE);
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /ended without one\. It is more than 2 hours old/);
    assert.deepEqual(jobs(), [["emulators: queue 34", "failed"]]);
    // sent again only to learn its id
    assert.equal(new Set(calls("POST", REQUESTS).map((c) => c.body.runId)).size, 1);
    assert.equal(only(gateway.requests).state, "cancelled");
  });

  test("older than 2 hours and unknown to the gateway: what is granted for it goes back at once", async (t) => {
    const { gateway, leaveWaiting, shutdown, start, clock, instance, open, passing } = await env(t);
    gateway.occupy({ ttlMs: 30 * MINUTE });
    await leaveWaiting();
    await shutdown();
    gateway.restart();
    await clock.advance(121 * MINUTE);
    start();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /more than 2 hours old/);
    assert.deepEqual([gateway.leases.size, open()], [0, []]);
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

  test("its job could not be ended before the reload: that is tried a last time", async (t) => {
    const { say, gateway, leaveWaiting, reload, instance, ctx, logs, open, clock, calls } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    const { settle } = ctx.jobs;
    ctx.jobs.settle = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.endLease(busy.id);
    await until(() => logs.some(({ text }) => /could not end the job/.test(text)));
    await say("emulator_close");
    ctx.jobs.settle = settle;
    await reload();
    assert.deepEqual(open(), []);
    await clock.advance(2 * MINUTE);
    assert.equal(instance.wakeCalls.length, 1);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("its agent has the emulator, but that could not be noted down before the reload: it is tried a last time", async (t) => {
    const { say, gateway, leaveWaiting, reload, instance, ctx, logs, open, clock, passing, calls } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.endLease(busy.id);
    await until(() => logs.some(({ text }) => /could not hand over/.test(text)));
    accessIn(await say("emulator_open"));
    ctx.jobs.track = track;
    gateway.endLease(only(gateway.leases).id);
    gateway.restart();
    await reload();
    assert.deepEqual(open(), ["emulators: lease 34"]);
    await passing(() => open().length === 0, "the end of the job");
    await clock.advance(2 * MINUTE);
    assert.equal(instance.wakeCalls.length, 0);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("nobody has the emulator yet and that could not be noted down before the reload: the agent is woken after it", async (t) => {
    const { say, gateway, leaveWaiting, reload, instance, ctx, logs, open, passing } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.endLease(busy.id);
    await until(() => logs.some(({ text }) => /could not hand over/.test(text)));
    ctx.jobs.track = track;
    await reload();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    accessIn(await say("emulator_open"));
    assert.deepEqual(open(), ["emulators: lease 34"]);
  });

  test("a wake that did not get through before the reload is repeated after it", async (t) => {
    const { gateway, leaveWaiting, reload, instance, ctx, logs, open, say } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    ctx.wakeAgent = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.endLease(busy.id);
    await until(() => logs.some(({ text }) => /could not wake/.test(text)));
    assert.deepEqual(open(), ["emulators: queue 34", "emulators: lease 34"]);
    await reload();
    await until(() => instance.wakeCalls.length === 1);
    accessIn(await say("emulator_open"));
    assert.deepEqual(open(), ["emulators: lease 34"]);
  });

  test("the agent could not be told of a refusal before the reload: it still hears of its request", async (t) => {
    const { gateway, leaveWaiting, reload, instance, ctx, logs, open, passing } = await env(t);
    const busy = gateway.occupy();
    await leaveWaiting();
    ctx.wakeAgent = () => {
      throw new Error("SQLITE_BUSY");
    };
    gateway.fault("GET", ONE_REQUEST, REFUSED);
    await passing(() => logs.some(({ text }) => /could not wake/.test(text)), "the refusal");
    // a closing job would say that nobody waits to be woken
    assert.deepEqual(open(), ["emulators: queue 34"]);
    await reload();
    gateway.endLease(busy.id);
    await passing(() => instance.wakeCalls.length === 1, "the wake");
  });

  test("the request sent again is refused: the agent is told, and it does not keep its place", async (t) => {
    const { gateway, leaveWaiting, reload, instance, open, passing, clock } = await env(t);
    gateway.occupy();
    await leaveWaiting();
    await leaveWaiting(other);
    gateway.fault("POST", REQUESTS, REFUSED);
    await reload();
    await passing(() => instance.wakeCalls.length === 1, "the wake");
    assert.match(instance.wakeCalls[0].prompt, /does not accept the token/);
    const first = [...gateway.requests.values()][0];
    await passing(() => first.state === "cancelled", "the cancel");
    await passing(() => gateway.requests.size === 2, "the request of the next agent");
    await clock.advance(MINUTE);
    assert.deepEqual([instance.wakeCalls.length, open()], [1, ["emulators: queue 34"]]);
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

describe("the gateway grants a request, its answer is lost, and it is restarted", () => {
  for (const closed of [false, true])
    test(`${closed ? "closed meanwhile" : "the agent is told"}: the emulator goes back`, async (t) => {
      const { gateway, leaveWaiting, passing, clock, calls, say, open, instance } = await env(t);
      const busy = gateway.occupy();
      await leaveWaiting();
      const polls = calls("GET", ONE_REQUEST).length;
      gateway.fault("GET", ONE_REQUEST, "lose");
      await passing(() => calls("GET", ONE_REQUEST).length > polls, "the next poll");
      gateway.endLease(busy.id);
      only(gateway.leases);
      gateway.restart();
      const start = clock.now();
      if (closed) assert.match(await say("emulator_close"), /^Closed/);
      else {
        await passing(() => instance.wakeCalls.length === 1, "the wake");
        assert.match(instance.wakeCalls[0].prompt, /does not know this request any more/);
      }
      await passing(() => gateway.leases.size === 0, "the release");
      assert.ok(clock.now() - start <= 2 * MINUTE); // by itself it would end after 10
      assert.deepEqual(open(), []);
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
    const { say, gateway, reload, calls, open, instance, ids, passing } = await closing(t);
    await reload();
    await passing(() => calls("POST", REQUESTS).length === 2, "the request");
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
    const { gateway, shutdown, start, open, instance } = await closing(t);
    await shutdown();
    gateway.finishBoots();
    assert.equal(gateway.leases.size, 1);
    start();
    await until(() => open().length === 0);
    assert.equal(gateway.leases.size, 0);
    assert.equal(gateway.requests.size, 1);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("the request sent again is refused: closing goes on until it is cancelled", async (t) => {
    const { say, gateway, leaveWaiting, reload, passing, open } = await env(t);
    gateway.occupy();
    await leaveWaiting();
    gateway.fault("DELETE", ONE_REQUEST, "drop");
    assert.match(await say("emulator_close"), /goes straight back/);
    gateway.fault("POST", REQUESTS, REFUSED);
    await reload();
    await passing(() => open().length === 0, "the end");
    assert.equal(only(gateway.requests).state, "cancelled");
  });

  test("the closing job could not be noted down before the reload: that is tried a last time", async (t) => {
    const { say, gateway, leaveWaiting, reload, passing, open, ctx, instance } = await env(t);
    const busy = gateway.occupy();
    gateway.holdBoots = true;
    gateway.endLease(busy.id);
    await leaveWaiting();
    const { track } = ctx.jobs;
    ctx.jobs.track = () => {
      throw new Error("SQLITE_BUSY");
    };
    assert.match(await say("emulator_close"), /goes straight back/);
    ctx.jobs.track = track;
    await reload();
    assert.deepEqual(open(), ["emulators: closing"]);
    gateway.finishBoots();
    await passing(() => open().length === 0, "the release");
    assert.equal(gateway.leases.size, 0);
    assert.equal(instance.wakeCalls.length, 0);
  });

  test("old: the job ends, and only the same request is sent for it", async (t) => {
    const { shutdown, start, clock, open, ids, passing } = await closing(t);
    await shutdown();
    await clock.advance(121 * MINUTE);
    start();
    await passing(() => open().length === 0, "the end");
    assert.equal(ids("tester").size, 1);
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
    await it.passing(() => instance.wakeCalls.length === wakes && open().length === 1, "the wake");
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
