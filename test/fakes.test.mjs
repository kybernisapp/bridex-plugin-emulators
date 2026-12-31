import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClock, createFakeCtx, createFakeGateway, createGuard, createInstance } from "./fakes.mjs";

/** A guard whose verdict the test reads itself. */
function looseGuard() {
  const hooks = [];
  const guard = createGuard({ after: (fn) => hooks.push(fn) });
  guard.poolToken("tok_planted_0123456789");
  guard.deviceKey("slk_planted_0123456789");
  const end = async () => {
    for (const fn of hooks) await fn();
  };
  return { guard, end };
}

const TOKEN = "tok_planted_0123456789";
const KEY = "slk_planted_0123456789";
const text = (value) => ({ content: [{ type: "text", text: value }] });

describe("the guard", () => {
  const places = {
    "a tool answer": async ({ ctx, call }) => {
      ctx.registerTool({ name: "leaky", description: "", schema: {}, handler: async () => text(`use ${TOKEN}`) });
      await call("leaky");
    },
    "an error, in its cause": async ({ ctx, call }) => {
      ctx.registerTool({ name: "leaky", description: "", schema: {}, handler: async () => Promise.reject(new Error("no", { cause: new Error(TOKEN) })) });
      await assert.rejects(call("leaky"));
    },
    "a log line": ({ ctx }) => ctx.log.warn("failed", { headers: { Authorization: `Bearer ${TOKEN}` } }),
    "a job": ({ ctx }) => ctx.jobs.track({ workspace: "team-a", agent: "tester", externalId: "bx-1", label: TOKEN }),
    "the end of a job": ({ ctx }) => ctx.jobs.settle("xj_1", { status: "failed", error: TOKEN }),
    "a wake prompt": ({ ctx }) => ctx.wakeAgent({ workspace: "team-a", agent: "tester", key: "k", prompt: TOKEN }),
    "the check": async ({ ctx, check }) => {
      ctx.registerCheck(async () => ({ ok: false, message: TOKEN }));
      await check();
    },
  };
  for (const [place, leak] of Object.entries(places))
    test(`finds the pool's token in ${place}`, async () => {
      const { guard, end } = looseGuard();
      const fake = createFakeCtx({ guard });
      await end();
      await leak(fake);
      await assert.rejects(end, /leaked: the pool's token/);
    });

  test("a breach of the tunnel's protocol fails the test", async () => {
    const { guard, end } = looseGuard();
    const gateway = await createFakeGateway({ guard });
    const { id } = gateway.occupy();
    const ws = new WebSocket(`${gateway.url.replace("http", "ws")}/v1/leases/${id}/tunnel`, { headers: { Authorization: `Bearer ${gateway.token}` } });
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    ws.send(Buffer.from([0x03, 0, 0, 0, 2, 1]));
    await new Promise((resolve) => ws.addEventListener("close", resolve));
    await assert.rejects(end, /against the protocol: the first frame is not HELLO/);
  });

  test("allows the one-device key in the answer of emulator_open only", async () => {
    const { guard, end } = looseGuard();
    const { ctx, call } = createFakeCtx({ guard });
    for (const name of ["emulator_open", "emulator_status"]) ctx.registerTool({ name, description: "", schema: {}, handler: async () => text(KEY) });
    await call("emulator_open");
    await end();
    await call("emulator_status");
    await assert.rejects(end, /a one-device key in the answer of emulator_status/);
  });

  test("the pool's token is a leak in the answer of emulator_open too, also inside base64", async () => {
    for (const encoding of ["utf8", "base64", "base64url"]) {
      const { guard, end } = looseGuard();
      const { ctx, call } = createFakeCtx({ guard });
      const access = Buffer.from(JSON.stringify({ key: TOKEN })).toString(encoding);
      ctx.registerTool({ name: "emulator_open", description: "", schema: {}, handler: async () => text(`EMULATOR_ACCESS='${access}' node x`) });
      await call("emulator_open");
      await assert.rejects(end, /the pool's token in the answer of emulator_open/, encoding);
    }
  });

  test("a planted leak fails a real test run", () => {
    const run = (plant) => {
      const { NODE_TEST_CONTEXT, PLANT_LEAK, ...env } = process.env;
      return spawnSync(process.execPath, ["--test", fileURLToPath(new URL("fixtures/planted-leak.mjs", import.meta.url))], {
        env: plant ? { ...env, PLANT_LEAK: "1" } : env,
        encoding: "utf8",
        timeout: 30_000,
      });
    };
    const clean = run(false);
    assert.equal(clean.status, 0, clean.stdout);
    const leaky = run(true);
    assert.equal(leaky.status, 1, leaky.stdout);
    assert.match(leaky.stdout, /leaked: the pool's token in a log line/);
  });
});

describe("the fake ctx", () => {
  test("refuses what older instances do not have", (t) => {
    const { ctx } = createFakeCtx({ guard: createGuard(t) });
    assert.throws(() => ctx.paths, /may not use ctx.paths/);
  });

  test("jobs and wakes outlive a reload; a wake merges only while it waits", (t) => {
    const guard = createGuard(t);
    const instance = createInstance();
    const { ctx } = createFakeCtx({ guard, instance });
    const id = ctx.jobs.track({ workspace: "team-a", agent: "tester", taskId: null, sessionKey: null, runId: null, externalId: "bx-1" });
    const wake = { workspace: "team-a", agent: "tester", key: "k", prompt: "one" };
    ctx.wakeAgent(wake);
    ctx.wakeAgent({ ...wake, prompt: "two" });
    assert.deepEqual(instance.wakes.map((w) => w.prompt), ["one\n\ntwo"]);

    const { ctx: next } = createFakeCtx({ guard, instance });
    assert.deepEqual(next.jobs.pending().map((j) => [j.id, j.externalId]), [[id, "bx-1"]]);
    next.jobs.settle(id, { status: "succeeded" });
    assert.deepEqual(next.jobs.pending(), []);
    assert.equal(next.withdrawWake(wake), true);
    assert.equal(next.withdrawWake(wake), false);
  });
});

describe("the fake clock", () => {
  test("runs timers in order, each at its own time", async () => {
    const clock = createClock(0);
    const seen = [];
    const note = (name) => () => seen.push([name, clock.now()]);
    clock.setTimeout(note("late"), 25);
    const every = clock.setInterval(note("every"), 10);
    clock.clearTimeout(clock.setTimeout(note("never"), 5));
    await clock.advance(30);
    clock.clearInterval(every);
    assert.deepEqual(seen, [["every", 10], ["every", 20], ["late", 25], ["every", 30]]);
    assert.deepEqual([clock.now(), clock.pending()], [30, 0]);
  });
});

describe("the fake gateway", () => {
  async function setup(t, options) {
    const guard = createGuard(t);
    const clock = createClock();
    const gateway = await createFakeGateway({ guard, clock, ...options });
    const raw = async (method, path, { body, type = "application/json", token = gateway.token, key } = {}) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": type } : {}), ...(key ? { "Idempotency-Key": key } : {}) };
      const res = await fetch(gateway.url + path, { method, headers, body });
      const answer = await res.text();
      return { status: res.status, body: answer && JSON.parse(answer) };
    };
    return { gateway, clock, raw };
  }
  const wish = JSON.stringify({ platform: "android", os: "34", ttlMs: 60_000 });

  test("a body without the JSON content type gets 415", async (t) => {
    const { raw } = await setup(t);
    const { status, body } = await raw("POST", "/v1/lease-requests", { body: wish, type: "text/plain" });
    assert.deepEqual([status, body.error.code], [415, "UNSUPPORTED_MEDIA_TYPE"]);
  });

  test("a lease ends with its time and the next request gets the emulator", async (t) => {
    const { gateway, clock, raw } = await setup(t);
    const { body } = await raw("POST", "/v1/lease-requests", { body: wish });
    gateway.occupy({ ttlMs: 120_000 });
    const second = await raw("POST", "/v1/lease-requests", { body: wish });
    assert.equal(second.body.request.state, "queued");
    await clock.advance(60_000);
    assert.equal((await raw("GET", `/v1/leases/${body.request.lease.id}`)).status, 404);
    await clock.advance(60_000);
    assert.equal((await raw("GET", `/v1/lease-requests/${second.body.request.id}`)).body.request.state, "granted");
  });

  test("an id is remembered until 10 minutes after its request finished", async (t) => {
    const { clock, raw } = await setup(t, { devices: 2 });
    const ask = async () => (await raw("POST", "/v1/lease-requests", { body: wish, key: "bx-1" })).body.request.id;
    const first = await ask();
    await clock.advance(599_000);
    assert.equal(await ask(), first);
    await clock.advance(1_000);
    assert.notEqual(await ask(), first);
  });

  test("a request whose emulator is being prepared cannot be cancelled", async (t) => {
    const { gateway, raw } = await setup(t);
    gateway.holdBoots = true;
    const { id, state } = (await raw("POST", "/v1/lease-requests", { body: wish })).body.request;
    assert.equal(state, "booting");
    assert.equal((await raw("DELETE", `/v1/lease-requests/${id}`)).status, 409);
    gateway.finishBoots();
    assert.equal((await raw("GET", `/v1/lease-requests/${id}`)).body.request.state, "granted");
  });
});
