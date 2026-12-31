import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import activate from "../index.mjs";
import { labelOf } from "../pool.mjs";
import { createClock, createFakeCtx, createFakeGateway, createGuard, until } from "./fakes.mjs";

const MINUTE = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REQUESTS = /^\/v1\/lease-requests$/;
const RENEW = /\/renew$/;
const HANDOVERS = /\/handovers$/;
const ONE_LEASE = /^\/v1\/leases\/[^/]+$/;

async function setup(t, options = {}) {
  const guard = createGuard(t);
  const clock = createClock();
  const gateway = await createFakeGateway({ guard, clock, ...options });
  const dir = mkdtempSync(join(tmpdir(), "emulators-"));
  guard.cleanup(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "connect.mjs"), "// the connector\n");
  writeFileSync(join(dir, ".bridex-install.yaml"), `commit: ${COMMIT}\nrepo: https://github.com/example/plugin\n`);
  const fake = createFakeCtx({ guard, clock, config: { url: gateway.url, token: gateway.token } });
  guard.cleanup(() => fake.shutdown());
  activate(fake.ctx, { dir, clock });

  const say = async (...args) => (await fake.call(...args)).content[0].text;
  const jobs = () => fake.instance.jobs.map((j) => [j.label, j.status]);
  const calls = (method, path) => gateway.calls.filter((c) => c.method === method && path.test(c.path));
  /** Let time run in steps until the promise ends: the plugin pauses between its attempts. */
  const running = async (promise, step = 1000) => {
    let over = false;
    const end = () => (over = true);
    promise.then(end, end);
    await until(async () => over || (await clock.advance(step), over), { what: "the call to end" });
    return promise;
  };
  return { ...fake, guard, clock, gateway, say, jobs, calls, running };
}

/** What the connect command hands to the connector. */
function accessIn(answer) {
  const packed = /EMULATOR_ACCESS='([^']+)'/.exec(answer)?.[1];
  assert.ok(packed, answer);
  return JSON.parse(Buffer.from(packed, "base64url").toString());
}
const only = (map) => {
  assert.equal(map.size, 1);
  return [...map.values()][0];
};
const other = { agent: "second", sessionKey: "agent:second:chat:1" };

describe("emulator_open", () => {
  test("a free emulator: the answer has the command, a key that works and the deadline", async (t) => {
    const { say, gateway, clock, jobs, instance, calls } = await setup(t);
    const answer = await say("emulator_open", { android: "34" });
    const lease = only(gateway.leases);
    const access = accessIn(answer);
    assert.equal(access.url, gateway.url);
    assert.equal(access.lease, lease.id);
    assert.equal(access.until, new Date(clock.now() + 60 * MINUTE).toISOString());
    const res = await fetch(`${gateway.url}/v1/leases/${access.lease}`, { headers: { Authorization: `Bearer ${access.key}` } });
    assert.equal(res.status, 200);

    assert.match(answer, /You have an Android 34 emulator/);
    assert.match(answer, /-- bash check\.sh\n/);
    assert.match(answer, /within 10 minutes/);
    assert.match(answer, /in 60 minutes at the latest/);

    const [{ body }] = calls("POST", REQUESTS);
    assert.match(body.runId, /^bx-[0-9a-f-]{36}$/);
    assert.deepEqual(body, { platform: "android", os: "34", ttlMs: 10 * MINUTE, runId: body.runId, label: "team-a/tester" });
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: lease 34", "running"]]);
    for (const job of instance.jobs)
      assert.deepEqual([job.externalId, job.workspace, job.agent, job.sessionKey, job.runId], [body.runId, "team-a", "tester", "agent:tester:chat:1", "run_1"]);
  });

  test("the job is there before the request is sent", async (t) => {
    const { call, gateway, jobs, instance } = await setup(t);
    gateway.fault("POST", REQUESTS, "hang");
    call("emulator_open", { android: "34" }).catch(() => {});
    await until(() => gateway.calls.length === 1);
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    assert.equal(instance.jobs[0].externalId, gateway.calls[0].body.runId);
  });

  test("without a version, or with a blank one, it takes the pool's default", async (t) => {
    const { say, gateway } = await setup(t, { versions: ["35", "34"] });
    assert.match(await say("emulator_open", { android: " " }), /Android 35/);
    assert.equal(only(gateway.leases).os, "35");
  });

  test("an unknown version: the answer lists the ones there are", async (t) => {
    const { say, jobs, gateway } = await setup(t);
    await assert.rejects(say("emulator_open", { android: "12" }), { message: "The emulator pool has no Android 12. It has: 34, 35." });
    assert.deepEqual(jobs(), [["emulators: queue 12", "failed"]]);
    assert.match(await say("emulator_open", { android: "34" }), /You have an Android 34/);
    assert.equal(gateway.leases.size, 1);
  });

  test("two opens at once share one emulator", async (t) => {
    const { say, gateway, calls } = await setup(t, { devices: 2 });
    const answers = await Promise.all([say("emulator_open"), say("emulator_open")]);
    const lease = only(gateway.leases);
    assert.deepEqual(answers.map((a) => accessIn(a).lease), [lease.id, lease.id]);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("two agents, and agents of the same name in two workspaces, get their own", async (t) => {
    const { say, gateway } = await setup(t, { devices: 3 });
    const leases = [];
    for (const by of [{}, other, { workspace: "team-b" }]) leases.push(accessIn(await say("emulator_open", {}, by)).lease);
    assert.equal(new Set(leases).size, 3);
    assert.deepEqual([...gateway.leases.values()].map((l) => l.label), ["team-a/tester", "team-a/second", "team-b/tester"]);
    await say("emulator_close", {}, { workspace: "team-b" });
    assert.deepEqual([...gateway.leases.keys()], leases.slice(0, 2));
  });

  test("the limit of the instance is reported without the other agent's lease", async (t) => {
    const { say, gateway, jobs } = await setup(t, { devices: 2, maxPerRequester: 1 });
    gateway.occupy();
    await assert.rejects(say("emulator_open"), (e) => /reached its limit/.test(e.message) && !e.message.includes("lse_"));
    assert.deepEqual(jobs(), [["emulators: queue 34", "failed"]]);
  });
});

describe("reopening", () => {
  test("5 s before the end it gets ten more minutes and a fresh key", async (t) => {
    const { say, gateway, clock, jobs } = await setup(t);
    const first = accessIn(await say("emulator_open"));
    await clock.advance(10 * MINUTE - 5000);
    const answer = await say("emulator_open");
    const second = accessIn(answer);
    assert.equal(second.lease, first.lease);
    assert.notEqual(second.key, first.key);
    assert.equal(second.until, first.until);
    assert.equal(only(gateway.leases).expiresAt, clock.now() + 10 * MINUTE);
    assert.match(answer, /in 50 minutes at the latest/);
    assert.equal(jobs().length, 2);
  });

  test("never past the 60 minutes, and a new emulator after them", async (t) => {
    const { say, gateway, clock } = await setup(t);
    const first = accessIn(await say("emulator_open"));
    for (let i = 0; i < 6; i++) {
      await clock.advance(9 * MINUTE + 30_000);
      await say("emulator_open");
    }
    assert.equal(clock.now(), Date.parse(first.until) - 3 * MINUTE);
    assert.equal(only(gateway.leases).expiresAt, Date.parse(first.until));
    await clock.advance(3 * MINUTE);
    assert.notEqual(accessIn(await say("emulator_open")).lease, first.lease);
  });

  test("a lease renewed past the deadline is given back, not renewed again", async (t) => {
    const { say, gateway, clock } = await setup(t);
    const first = accessIn(await say("emulator_open"));
    await fetch(`${gateway.url}/v1/leases/${first.lease}/renew`, {
      method: "POST",
      headers: { Authorization: `Bearer ${first.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttlMs: 120 * MINUTE }),
    });
    await clock.advance(61 * MINUTE);
    assert.notEqual(accessIn(await say("emulator_open")).lease, first.lease);
    assert.equal(gateway.leases.size, 1);
  });

  test("a lease that has ended is replaced in the same call, with the same version", async (t) => {
    const { say, gateway, clock, jobs } = await setup(t);
    const first = accessIn(await say("emulator_open", { android: "35" }));
    await clock.advance(11 * MINUTE);
    const answer = await say("emulator_open");
    assert.match(answer, /Android 35/);
    assert.notEqual(accessIn(answer).lease, first.lease);
    assert.equal(only(gateway.leases).os, "35");
    assert.deepEqual(jobs().map(([, status]) => status), ["succeeded", "succeeded", "succeeded", "running"]);
  });

  test("another version is refused while the emulator is there, and given once it is gone", async (t) => {
    const { say, gateway } = await setup(t);
    const { lease } = accessIn(await say("emulator_open", { android: "34" }));
    await assert.rejects(say("emulator_open", { android: "35" }), /already have an Android 34 emulator\. Call emulator_close first/);
    assert.equal(only(gateway.leases).id, lease);
    gateway.endLease(lease);
    assert.match(await say("emulator_open", { android: "35" }), /You have an Android 35/);
  });

  test("a failed key does not take away an emulator that is in use", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    gateway.fault("POST", HANDOVERS, { status: 500, body: {} });
    await assert.rejects(say("emulator_open"));
    assert.equal(gateway.leases.size, 1);
    await say("emulator_open");
  });
});

describe("waiting", () => {
  test("a second open joins the wait, and both get the emulator", async (t) => {
    const { say, gateway, calls } = await setup(t);
    const busy = gateway.occupy();
    const both = [say("emulator_open"), say("emulator_open")];
    await until(() => calls("GET", /lease-requests/).length === 1);
    gateway.endLease(busy.id);
    const [a, b] = (await Promise.all(both)).map((x) => accessIn(x).lease);
    assert.equal(a, b);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("the call ends in time, the request keeps its place and the next open finds it", async (t) => {
    const { say, gateway, clock, jobs, calls, running } = await setup(t);
    const busy = gateway.occupy();
    const start = clock.now();
    assert.match(await running(say("emulator_open"), 5000), /no free emulator yet/);
    assert.ok(clock.now() - start <= 150_000, `${clock.now() - start} ms`);
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    await assert.rejects(say("emulator_open", { android: "35" }), /already wait for an Android 34/);
    const next = say("emulator_open");
    gateway.endLease(busy.id);
    assert.match(await next, /You have an Android 34/);
    assert.equal(calls("POST", REQUESTS).length, 1);
  });

  test("a close interrupts it and withdraws the request", async (t) => {
    const { say, gateway, jobs, calls } = await setup(t);
    gateway.occupy();
    const open = assert.rejects(say("emulator_open"), /emulator_close withdrew/);
    await until(() => calls("GET", /lease-requests/).length === 1);
    assert.match(await say("emulator_close"), /^Closed\. The emulator pool has no emulator and no request/);
    await open;
    assert.equal(only(gateway.requests).state, "cancelled");
    assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"]]);
  });

  test("closed while the emulator is prepared: it goes back as soon as it is there", async (t) => {
    const { say, gateway, jobs, calls } = await setup(t);
    gateway.holdBoots = true;
    const open = assert.rejects(say("emulator_open"), /emulator_close withdrew/);
    await until(() => calls("GET", /lease-requests/).length === 1);
    assert.match(await say("emulator_close"), /goes straight back/);
    await open;
    gateway.finishBoots();
    await until(() => jobs()[0][1] === "succeeded");
    assert.equal(gateway.leases.size, 0);
    assert.equal(jobs().length, 1);
  });

  test("a request that fails says why", async (t) => {
    const { say, gateway, jobs, calls } = await setup(t);
    gateway.occupy();
    const open = assert.rejects(say("emulator_open"), { message: "The emulator pool could not prepare the emulator." });
    await until(() => calls("GET", /lease-requests/).length === 1);
    gateway.failRequest(only(gateway.requests).id, "PROVISION_FAILED", "secret text");
    await open;
    assert.deepEqual(jobs(), [["emulators: queue 34", "failed"]]);
  });

  test("a shutdown ends the wait, keeps the job and the request, and leaves no timer", async (t) => {
    const { say, gateway, jobs, calls, clock, shutdown } = await setup(t);
    gateway.occupy();
    const open = assert.rejects(say("emulator_open"), /being restarted/);
    await until(() => calls("GET", /lease-requests/).length === 1);
    await shutdown();
    await open;
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    assert.equal(only(gateway.requests).state, "queued");
    // what is left is the end of the other agent's lease; the fake drops its own wait timer when it sees the caller go
    await until(() => clock.pending() === 1);
  });
});

describe("trouble at the gateway", () => {
  test("a lost answer: the same request is found again", async (t) => {
    const { say, gateway, calls, running } = await setup(t, { devices: 2 });
    gateway.fault("POST", REQUESTS, "lose");
    const { lease } = accessIn(await running(say("emulator_open")));
    assert.equal(only(gateway.leases).id, lease);
    const ids = calls("POST", REQUESTS).map((c) => c.body.runId);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
  });

  test("a gateway that is down is reported soon; the request goes out when it is back", async (t) => {
    const { say, gateway, clock, jobs, running } = await setup(t);
    gateway.fault("POST", REQUESTS, "drop", 3);
    const start = clock.now();
    await assert.rejects(running(say("emulator_open", { android: "34" })), /cannot be reached\. Your request is kept/);
    assert.ok(clock.now() - start < 30_000);
    assert.deepEqual(jobs(), [["emulators: queue 34", "running"]]);
    assert.match(await running(say("emulator_open")), /You have an Android 34/);
  });

  test("a request that never got through can be given up", async (t) => {
    const { say, gateway, jobs, clock, running } = await setup(t);
    gateway.fault("POST", REQUESTS, "drop", 4);
    await assert.rejects(running(say("emulator_open", { android: "34" })), /cannot be reached/);
    assert.match(await running(say("emulator_close")), /^Closed/);
    await until(async () => (await clock.advance(5000), jobs()[0][1] === "succeeded"));
    assert.equal(gateway.leases.size, 0);
    assert.match(await say("emulator_close"), /nothing to close/);
  });

  test("a grant whose key cannot be made goes back to the pool", async (t) => {
    const { say, gateway, jobs } = await setup(t);
    gateway.fault("POST", HANDOVERS, { status: 500, body: { error: { code: "INTERNAL", message: "x" } } });
    await assert.rejects(say("emulator_open"), /No key could be made .* went back to the pool/);
    assert.equal(gateway.leases.size, 0);
    assert.deepEqual(jobs().map(([, status]) => status), ["succeeded", "failed"]);
    assert.match(await say("emulator_open"), /You have an Android 34/);
  });

  test("when it cannot go back either, the next open uses it", async (t) => {
    const { say, gateway } = await setup(t);
    gateway.fault("POST", RENEW, "drop");
    gateway.fault("DELETE", ONE_LEASE, "drop");
    await assert.rejects(say("emulator_open"), /cannot be reached\. Call emulator_open again/);
    const { id } = only(gateway.leases);
    assert.equal(accessIn(await say("emulator_open")).lease, id);
  });

  test("a gateway that hangs does not hold the call beyond its deadline", async (t) => {
    const { say, gateway, clock, calls } = await setup(t);
    await say("emulator_open");
    gateway.fault("POST", RENEW, "hang");
    const open = assert.rejects(say("emulator_open"), /did not answer in time/);
    await until(() => calls("POST", RENEW).length === 2);
    await clock.advance(150_000);
    await open;
  });
});

describe("emulator_close", () => {
  test("gives the emulator back and ends the job; a second close has nothing to do", async (t) => {
    const { say, gateway, jobs } = await setup(t);
    await say("emulator_open");
    assert.match(await say("emulator_close"), /^Closed/);
    assert.equal(gateway.leases.size, 0);
    assert.deepEqual(jobs().map(([, status]) => status), ["succeeded", "succeeded"]);
    assert.match(await say("emulator_close"), /nothing to close/);
  });

  test("an agent without an emulator cannot close another's", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    assert.match(await say("emulator_close", {}, other), /nothing to close/);
    assert.equal(gateway.leases.size, 1);
  });

  test("a lease that had ended", async (t) => {
    const { say, clock } = await setup(t);
    await say("emulator_open");
    await clock.advance(11 * MINUTE);
    assert.match(await say("emulator_close"), /already gone back/);
    assert.match(await say("emulator_close"), /nothing to close/);
  });

  test("a gateway that is down: the emulator stays the agent's and can be closed later", async (t) => {
    const { say, gateway } = await setup(t);
    await say("emulator_open");
    gateway.fault("DELETE", ONE_LEASE, "drop");
    await assert.rejects(say("emulator_close"), /still yours: call emulator_close again/);
    assert.match(await say("emulator_close"), /^Closed/);
    assert.equal(gateway.leases.size, 0);
  });
});

describe("what goes to the gateway and the agent", () => {
  test("the label is at most 64 characters without control characters", () => {
    assert.equal(labelOf({ workspace: "team\n-a", agent: "tes\u2028ter" }), "team-a/tester");
    assert.equal(labelOf({ workspace: "w".repeat(40), agent: "a".repeat(40) }).length, 64);
    assert.equal(labelOf({ workspace: "w".repeat(62), agent: "😀" }), `${"w".repeat(62)}/`);
  });

  test("the descriptions tell the agent how to work", async (t) => {
    const { tools } = await setup(t);
    assert.deepEqual([...tools.keys()], ["emulator_open", "emulator_close"]);
    const { description } = tools.get("emulator_open");
    for (const part of [/one script/, /one such command at a time/, /--close/, /installed apps/, /do not write it into files/, /60 minutes in all/, /emulator_close/]) assert.match(description, part);
  });
});
