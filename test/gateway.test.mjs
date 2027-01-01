import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { createGateway, explain, GatewayError } from "../gateway.mjs";
import { createClock, createFakeGateway, createGuard, until } from "./fakes.mjs";

async function setup(t, options = {}) {
  const guard = createGuard(t);
  const clock = createClock();
  const fake = await createFakeGateway({ guard, clock, ...options });
  const client = createGateway({ url: fake.url, token: fake.token });
  const ask = (runId = "bx-1", more = {}) => client.requestLease({ runId, android: "34", ttlMs: 600_000, label: "team-a/tester", ...more });
  /** The call must fail with this status and code, in the plugin's own words. */
  const refused = async (promise, status, code) => {
    const error = await promise.then(() => assert.fail("the call went through"), (e) => e);
    guard.check("an error of the client", error);
    assert.ok(error instanceof GatewayError, String(error.stack));
    assert.deepEqual({ status: error.status, code: error.code }, { status, code });
    assert.equal(error.message, explain(code, status));
    return error;
  };
  return { guard, clock, fake, client, ask, refused };
}

describe("calls that succeed", () => {
  test("a request for a free emulator is granted with the caller's id", async (t) => {
    const { client, ask, fake } = await setup(t);
    const request = await ask();
    assert.equal(request.state, "granted");
    assert.equal(request.lease.runId, "bx-1");
    assert.equal(request.lease.label, "team-a/tester");
    assert.deepEqual(fake.calls[0].body, { platform: "android", os: "34", ttlMs: 600_000, runId: "bx-1", label: "team-a/tester" });
    assert.equal((await client.waitRequest(request.id)).lease.id, request.lease.id);
  });

  test("the same id gives the same request again", async (t) => {
    const { ask, fake } = await setup(t, { devices: 2 });
    const first = await ask();
    assert.deepEqual(await ask(), first);
    assert.equal(fake.leases.size, 1);
  });

  test("a waiting request returns when its emulator is free", async (t) => {
    const { client, ask, fake } = await setup(t);
    const other = fake.occupy();
    const queued = await ask();
    assert.deepEqual({ state: queued.state, place: queued.queuePosition }, { state: "queued", place: 1 });
    const wait = client.waitRequest(queued.id);
    await until(() => fake.calls.length === 2);
    fake.endLease(other.id);
    assert.equal((await wait).state, "granted");
  });

  test("a wait without a change ends with the request as it is", async (t) => {
    const { client, ask, fake, clock } = await setup(t);
    fake.occupy();
    const { id } = await ask();
    const before = clock.pending();
    const wait = client.waitRequest(id, { waitS: 20 });
    await until(() => clock.pending() > before);
    await clock.advance(20_000);
    assert.equal((await wait).state, "queued");
  });

  test("a queued request can be cancelled", async (t) => {
    const { client, ask, fake } = await setup(t);
    fake.occupy();
    const { id } = await ask();
    assert.equal(await client.cancelRequest(id), undefined);
    assert.equal((await client.waitRequest(id)).state, "cancelled");
  });

  test("leases are listed, read, renewed and released", async (t) => {
    const { client, ask, clock, refused } = await setup(t);
    const { lease } = await ask();
    assert.deepEqual((await client.leases()).map((l) => [l.id, l.runId]), [[lease.id, "bx-1"]]);
    const one = await client.lease(lease.id);
    assert.deepEqual([one.os, Date.parse(one.createdAt)], ["34", clock.now()]);
    assert.equal(Date.parse(await client.renew(lease.id, 90_000)), clock.now() + 90_000);
    assert.equal(await client.release(lease.id), undefined);
    await refused(client.lease(lease.id), 404, "UNKNOWN_LEASE");
  });

  test("a handover key works for its own emulator only", async (t) => {
    const { client, ask, fake, clock, refused } = await setup(t, { devices: 2 });
    const { lease } = await ask();
    const other = fake.occupy();
    const byKey = createGateway({ url: fake.url, token: await client.handover(lease.id) });
    assert.equal(Date.parse(await byKey.renew(lease.id, 90_000)), clock.now() + 90_000);
    assert.equal((await byKey.lease(lease.id)).id, lease.id);
    await refused(byKey.lease(other.id), 403, "FORBIDDEN");
    await refused(byKey.requestLease({ runId: "bx-2", android: "34", ttlMs: 1000, label: "x" }), 403, "FORBIDDEN");
    await refused(byKey.exec(lease.id, { tool: "adb", args: ["emu", "rotate"] }), 403, "FORBIDDEN");
    await clock.advance(90_000);
    await refused(byKey.lease(lease.id), 401, "UNAUTHENTICATED");
  });

  test("exec returns the output and the exit code", async (t) => {
    const { client, ask, fake } = await setup(t);
    const { lease } = await ask();
    let seen;
    fake.onExec = (command) => {
      seen = command;
      return { exitCode: 3, output: [["stdout", "one\n"], ["stderr", "bad"], ["stdout", "two"]] };
    };
    const result = await client.exec(lease.id, { tool: "adb", args: ["emu", "rotate"] });
    assert.deepEqual(result, { exitCode: 3, stdout: "one\ntwo", stderr: "bad" });
    assert.deepEqual([seen.tool, seen.args], ["adb", ["emu", "rotate"]]);
  });

  test("an exec stream may be cut anywhere, even inside a letter", async (t) => {
    const { client, ask, fake } = await setup(t);
    const { lease } = await ask();
    const stream = Buffer.from(
      ': open\r\n\r\nevent: output\r\ndata: {"chunk":"поворот €","stream":"stdout"}\r\n\r\n: keepalive\n\nevent:exit\ndata:{"exitCode":0}\n\n',
    );
    for (const size of [1, 7, stream.length]) {
      const chunks = [];
      for (let i = 0; i < stream.length; i += size) chunks.push(stream.subarray(i, i + size));
      fake.onExec = () => ({ chunks });
      assert.deepEqual(await client.exec(lease.id, { tool: "adb", args: [] }), { exitCode: 0, stdout: "поворот €", stderr: "" });
    }
  });

  test("identity and the Android versions", async (t) => {
    const { client } = await setup(t, { versions: ["33", "36"] });
    assert.equal((await client.identity()).role, "agent");
    assert.deepEqual(await client.catalog(), { versions: ["33", "36"], defaultVersion: "33" });
  });

  test("a pool without Android has no versions", async (t) => {
    const { client, fake } = await setup(t);
    fake.fault("GET", /catalog/, { status: 200, body: { platforms: [{ platform: "ios", runtimes: ["26.4"] }] } });
    assert.deepEqual(await client.catalog(), { versions: [] });
  });
});

describe("calls that fail", () => {
  test("a refusal that names another agent's lease gives only our words", async (t) => {
    const { ask, fake, refused } = await setup(t, { devices: 2, maxPerRequester: 1 });
    const other = fake.occupy();
    const error = await refused(ask(), 409, "REQUESTER_ALREADY_LEASED");
    assert.ok(!JSON.stringify([error.message, error.stack, { ...error }]).includes(other.id));
    assert.equal(error.cause, undefined);
  });

  test("a second waiting request of the instance is refused below its limit", async (t) => {
    const { ask, fake, refused } = await setup(t);
    fake.occupy();
    await ask("bx-1");
    await refused(ask("bx-2"), 409, "REQUESTER_ALREADY_LEASED");
  });

  test("a failed request keeps its code and loses the gateway's text", async (t) => {
    const { client, ask, fake } = await setup(t);
    const other = fake.occupy();
    const { id } = await ask();
    fake.failRequest(id, "PROVISION_FAILED", `no room beside ${other.id}`);
    assert.deepEqual((await client.waitRequest(id)).error, { code: "PROVISION_FAILED", message: explain("PROVISION_FAILED") });
  });

  test("other refusals", async (t) => {
    const { client, ask, fake, refused } = await setup(t);
    await refused(ask("bx-1", { android: "99" }), 422, "RUNTIME_MISSING");
    await refused(client.waitRequest("req_none"), 404, "UNKNOWN_LEASE_REQUEST");
    const { id, lease } = await ask("bx-2");
    await refused(client.cancelRequest(id), 409, "REQUEST_NOT_CANCELLABLE");
    await refused(ask("bx-2", { android: "35" }), 409, "IDEMPOTENCY_CONFLICT");
    await refused(client.exec(lease.id, { tool: "adb", args: ["kill-server"] }), 422, "PASSTHROUGH_REFUSED");
    await refused(createGateway({ url: fake.url, token: "wrong" }).identity(), 401, "UNAUTHENTICATED");
  });

  test("whether a request is stored is asked without making one", async (t) => {
    const { client, ask, fake, refused } = await setup(t, { devices: 2 });
    assert.equal(await client.hasRequest("bx-1"), false);
    // its own refusal is stored, and is no request
    assert.equal(await client.hasRequest("bx-1"), false);
    assert.deepEqual([fake.requests.size, fake.leases.size], [0, 0]);
    await ask("bx-2");
    assert.equal(await client.hasRequest("bx-2"), true);
    fake.occupy();
    await ask("bx-3");
    assert.equal(await client.hasRequest("bx-3"), true);
    assert.equal(await client.hasRequest("bx-4"), false); // refused for the limit
    const answers = [[503, "NO_CAPACITY", false], [503, "ADMISSION_FAILED", false], [403, "ADMISSION_DENIED", false], [503, "DAEMON_STOPPING"], [429, "TOO_MANY"], [401, "UNAUTHENTICATED"], [403, "FORBIDDEN"]];
    for (const [status, code, known] of answers) {
      fake.fault("POST", /lease-requests/, { status, body: { error: { code, message: "x" } } });
      if (known === undefined) await refused(client.hasRequest("bx-5"), status, code);
      else assert.equal(await client.hasRequest("bx-5"), known);
    }
    fake.fault("POST", /lease-requests/, { status: 404, body: "<html>no such page</html>" });
    await refused(client.hasRequest("bx-5"), 404, "BAD_ANSWER");
  });

  test("an unknown code gets a general text, and text in place of a code is dropped", async (t) => {
    const { client, fake, refused } = await setup(t);
    fake.fault("GET", /identity/, { status: 418, body: { error: { code: "NEW_CODE", message: "secret note" } } });
    const error = await refused(client.identity(), 418, "NEW_CODE");
    assert.match(error.message, /HTTP 418/);
    fake.fault("GET", /identity/, { status: 500, body: { error: { code: "lease wrk_1.lse_7 is busy" } } });
    await refused(client.identity(), 500, "BAD_ANSWER");
  });

  test("answers that are not JSON or not what was agreed", async (t) => {
    const { client, ask, fake, refused } = await setup(t);
    fake.fault("GET", /identity/, { status: 502, body: "<html>bad gateway</html>" });
    await refused(client.identity(), 502, "BAD_ANSWER");
    fake.fault("GET", /identity/, { status: 200, body: "<html>sign in</html>" });
    await refused(client.identity(), 200, "BAD_ANSWER");
    fake.fault("GET", /leases/, { status: 200, body: { leases: [{}] } });
    await refused(client.leases(), 200, "BAD_ANSWER");
    fake.fault("POST", /lease-requests/, { status: 201, body: { request: { id: "req_1", state: "granted" } } });
    await refused(ask(), 200, "BAD_ANSWER");
  });

  test("a redirect is not followed", async (t) => {
    const { client, fake, refused } = await setup(t);
    let reached = 0;
    const elsewhere = createServer((_, res) => res.end(String(++reached)));
    await new Promise((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
    t.after(() => elsewhere.close());
    fake.fault("GET", /identity/, { status: 302, body: "", headers: { Location: `http://127.0.0.1:${elsewhere.address().port}/` } });
    await refused(client.identity(), 302, "BAD_ANSWER");
    assert.equal(reached, 0);
  });

  test("an exec stream with an error, without an end, or with nonsense", async (t) => {
    const { client, ask, fake, refused } = await setup(t);
    const { lease } = await ask();
    const run = (...chunks) => {
      fake.onExec = () => ({ chunks });
      return client.exec(lease.id, { tool: "adb", args: [] });
    };
    await refused(run('event: error\ndata: {"error":{"code":"EXEC_TIMEOUT","message":"x"}}\n\n'), 200, "EXEC_TIMEOUT");
    await refused(run('event: output\ndata: {"chunk":"OK","stream":"stdout"}\n\n'), 200, "EXEC_INCOMPLETE");
    await refused(run("event: exit\ndata: {\n\n"), 200, "BAD_ANSWER");
    await refused(run("event: exit\ndata: {}\n\n"), 200, "BAD_ANSWER");
  });

  test("a gateway that does not answer in time", async (t) => {
    const { fake, refused } = await setup(t);
    const timed = async (promise) => {
      const start = performance.now();
      await refused(promise, 0, "TIMEOUT");
      return performance.now() - start;
    };
    const client = createGateway({ url: fake.url, token: fake.token, callMs: 50, execMs: 400 });
    fake.fault("GET", /identity/, "hang", 2);
    assert.ok((await timed(client.identity())) < 300);
    assert.ok((await timed(client.identity({ limitMs: 400 }))) >= 390);
    // a command has a limit of its own
    fake.fault("POST", /exec/, "hang");
    assert.ok((await timed(client.exec("wrk_1.lse_1", { tool: "adb", args: [] }))) >= 390);
  });

  test("a wait has its own time on top of the limit of a call", async (t) => {
    const { ask, fake } = await setup(t);
    const client = createGateway({ url: fake.url, token: fake.token, callMs: 50 });
    const other = fake.occupy();
    const { id } = await ask();
    const wait = client.waitRequest(id, { waitS: 5 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    fake.endLease(other.id);
    assert.equal((await wait).state, "granted");
  });

  test("a wait can be stopped by the caller", async (t) => {
    const { client, ask, fake, refused } = await setup(t);
    fake.occupy();
    const { id } = await ask();
    const stop = new AbortController();
    const wait = client.waitRequest(id, { signal: stop.signal });
    await until(() => fake.calls.length === 2);
    stop.abort();
    await refused(wait, 0, "ABORTED");
  });

  test("a refused and a broken connection; a lost answer is found again", async (t) => {
    const { client, ask, fake, refused } = await setup(t);
    fake.fault("GET", /identity/, "drop");
    await refused(client.identity(), 0, "UNREACHABLE");
    fake.fault("POST", /lease-requests/, "lose");
    await refused(ask(), 0, "UNREACHABLE");
    assert.equal((await ask()).state, "granted");
    assert.equal(fake.leases.size, 1);
    // nobody listens on port 1
    await refused(createGateway({ url: "http://127.0.0.1:1", token: fake.token }).identity(), 0, "UNREACHABLE");
  });
});

describe("the address and the token", () => {
  const make = (url, token = "tok_example") => () => createGateway({ url, token });

  test("https anywhere, http only on this computer", () => {
    for (const url of ["https://pool.example.com", "https://pool.example.com/simlock/", "http://localhost:1", "http://127.0.0.1:1", "http://[::1]:1"]) make(url)();
    for (const url of ["http://pool.example.com", "http://127.0.0.1.example.com", "ftp://127.0.0.1", "pool.example.com", "", undefined, "https://user:pass@pool.example.com", "https://pool.example.com/?a=1", "https://pool.example.com/#a"])
      assert.throws(make(url), { name: "GatewayError", code: "BAD_ADDRESS" }, String(url));
  });

  test("a path in the address stays", async (t) => {
    const { fake } = await setup(t);
    await createGateway({ url: `${fake.url}/pool/`, token: fake.token }).identity().catch(() => {});
    assert.equal(fake.calls[0].path, "/pool/v1/identity");
  });

  test("a token that no header can carry is refused without repeating it", () => {
    for (const token of ["", null, "tok_a\nb", "tok_ключ"]) {
      assert.throws(make("https://pool.example.com", token), (e) => e.code === "BAD_TOKEN" && !e.stack.includes("tok_a") && !e.stack.includes("ключ"));
    }
  });
});
