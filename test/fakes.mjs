/**
 * What the tests run against: a clock they move by hand, a gateway that is a
 * real local HTTP server, the `ctx` of Bridex, and a guard that fails a test
 * when a secret turns up where it must not.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { z } from "zod";

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** Wait in real time until `check` gives something true; for effects that cross the local network. */
export async function until(check, { ms = 5000, what = "the condition" } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

// -- clock ------------------------------------------------------------------

/** Time that stands still until `advance`. Timers run in order, each at its own time. */
export function createClock(start = Date.parse("2030-01-01T00:00:00Z")) {
  let time = start;
  let lastId = 0;
  const timers = new Map();
  const add = (fn, ms, every) => {
    timers.set(++lastId, { fn, at: time + Math.max(0, ms || 0), every });
    return lastId;
  };
  return {
    now: () => time,
    setTimeout: (fn, ms) => add(fn, ms),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, ms || 0)),
    clearTimeout: (id) => void timers.delete(id),
    clearInterval: (id) => void timers.delete(id),
    /** How many timers wait; a plugin that has shut down leaves none. */
    pending: () => timers.size,
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        await turn();
        const [id, next] = [...timers].filter(([, t]) => t.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0] ?? [];
        if (!next) break;
        time = Math.max(time, next.at);
        if (next.every) next.at = time + next.every;
        else timers.delete(id);
        next.fn();
      }
      time = end;
      await turn();
    },
  };
}

// -- guard ------------------------------------------------------------------

/** Every text inside a value: fields, keys, errors with their causes, bytes. */
function* textsIn(value, seen = new Set()) {
  if (typeof value === "string") yield value;
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  if (ArrayBuffer.isView(value)) {
    yield Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1");
    return;
  }
  if (value instanceof Map || value instanceof Set) yield* textsIn([...value], seen);
  // own names, not only enumerable ones: message, stack and cause of an error are hidden
  for (const name of Object.getOwnPropertyNames(value)) {
    yield name;
    yield* textsIn(value[name], seen);
  }
}

/** The text and whatever is base64 in it, because the connect command packs its access data that way. */
function* readings(text) {
  yield text;
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]{16,}/g))
    for (let skip = 0; skip < 4; skip++) yield Buffer.from(run.slice(skip), "base64").toString("latin1");
}

/**
 * Knows the secrets of a test and looks for them in everything the plugin puts
 * out. A leak fails the test at its end, even when the plugin swallowed errors.
 * @param {{ after(fn: () => unknown): void }} t the test's context
 */
export function createGuard(t) {
  const secrets = new Map();
  const leaks = [];
  const mistakes = [];
  const cleanups = [];
  const guard = {
    leaks,
    /** Clean up before the verdict: after a hook that throws, node runs no other hook of the test. */
    cleanup: (fn) => void cleanups.push(fn),
    poolToken: (value) => void secrets.set(value, "the pool's token"),
    deviceKey: (value) => void secrets.set(value, "a one-device key"),
    /** `keyAllowed`: only the answer of emulator_open */
    check(place, value, { keyAllowed = false } = {}) {
      for (const text of textsIn(value))
        for (const reading of readings(text))
          for (const [secret, name] of secrets) {
            if (!reading.includes(secret) || (keyAllowed && name === "a one-device key")) continue;
            const leak = `${name} in ${place}`;
            if (!leaks.includes(leak)) leaks.push(leak);
          }
    },
    /** The connector broke the tunnel's protocol. */
    mistake: (text) => void mistakes.push(text),
    mistakes,
    assertClean() {
      if (mistakes.length) throw new Error(`against the protocol: ${mistakes.join("; ")}`);
      if (leaks.length) throw new Error(`leaked: ${leaks.join("; ")}`);
    },
  };
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    guard.assertClean();
  });
  return guard;
}

// -- ctx --------------------------------------------------------------------

/** The `ctx.jobs` rows and wakes of an instance; they outlive a reload of the plugin. */
export function createInstance() {
  return { jobs: [], wakes: [], wakeCalls: [] };
}

/**
 * The part of Bridex's `ctx` the plugin may use; anything else throws, so the
 * plugin keeps working on older instances.
 * @param {object} options
 * @param {ReturnType<typeof createGuard>} options.guard
 * @param {object} [options.config]
 * @param {ReturnType<typeof createClock>} [options.clock]
 * @param {ReturnType<typeof createInstance>} [options.instance] pass the same one to reload the plugin
 */
export function createFakeCtx({ guard, config = {}, clock = createClock(), instance = createInstance() }) {
  const tools = new Map();
  const logs = [];
  const shutdownHooks = [];
  let check = null;
  let hint = null;
  let alive = true;

  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (...args) => {
        guard.check("a log line", args);
        logs.push({ level, text: args.map(String).join(" ") });
      },
    ]),
  );
  const sameWake = (a, b) => a.workspace === b.workspace && a.agent === b.agent && a.key === b.key;

  const members = {
    config,
    log,
    z,
    registerTool(tool) {
      guard.check("a tool description", [tool.name, tool.description]);
      tools.set(tool.name, tool);
    },
    registerCheck: (fn) => void (check = fn),
    needsConfig(text) {
      guard.check("the setup hint", text);
      hint = text;
    },
    onShutdown: (fn) => void shutdownHooks.push(fn),
    /** Merges into a wake with the same key only while that one has not started. */
    wakeAgent(wake) {
      guard.check("a wake prompt", wake);
      if (!alive) return;
      instance.wakeCalls.push({ ...wake });
      const waiting = instance.wakes.find((w) => sameWake(w, wake));
      if (waiting) waiting.prompt += `\n\n${wake.prompt}`;
      else instance.wakes.push({ ...wake });
    },
    withdrawWake(wake) {
      if (!alive) return false;
      const at = instance.wakes.findIndex((w) => sameWake(w, wake));
      if (at >= 0) instance.wakes.splice(at, 1);
      return at >= 0;
    },
    jobs: {
      track(job) {
        guard.check("a job", job);
        if (!alive) return null;
        const { workspace, agent, taskId, sessionKey, runId, externalId, model = "", label = "" } = job;
        const id = `xj_${instance.jobs.length + 1}`;
        const createdAt = new Date(clock.now()).toISOString();
        instance.jobs.push({ id, workspace, agent, taskId, sessionKey, runId, externalId, model, label, createdAt, status: "running" });
        return id;
      },
      settle(id, outcome) {
        guard.check("a job", outcome);
        const job = alive && instance.jobs.find((j) => j.id === id);
        if (job) Object.assign(job, { result: undefined, error: undefined }, outcome);
      },
      pending: () => instance.jobs.filter((j) => j.status === "running").map(({ status, result, error, ...row }) => row),
    },
  };
  const ctx = new Proxy(members, {
    get(target, name) {
      if (typeof name === "string" && !Object.hasOwn(target, name)) throw new Error(`the plugin may not use ctx.${name}`);
      return target[name];
    },
  });

  return {
    ctx,
    clock,
    instance,
    tools,
    logs,
    hint: () => hint,
    /** Call a tool as an agent does. */
    async call(name, args = {}, by = {}) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`no such tool: ${name}`);
      const call = { workspace: "team-a", agent: "tester", runId: "run_1", sessionKey: "agent:tester:chat:1", taskId: null, ...by };
      try {
        const answer = await tool.handler(z.object(tool.schema).strict().parse(args), call);
        guard.check(`the answer of ${name}`, answer, { keyAllowed: name === "emulator_open" });
        return answer;
      } catch (e) {
        guard.check(`an error of ${name}`, e);
        throw e;
      }
    },
    /** The check a person starts from the settings. */
    async check() {
      try {
        const result = await check();
        guard.check("the check's answer", result);
        return result;
      } catch (e) {
        guard.check("an error of the check", e);
        throw e;
      }
    },
    async shutdown() {
      for (const hook of shutdownHooks) await hook();
    },
    /** The server dies here: nothing the plugin still does reaches the instance. */
    crash() {
      alive = false;
      // only ends the loops of the dead plugin, which a real crash ends by itself
      for (const hook of shutdownHooks) hook();
    },
  };
}

// -- tunnel -----------------------------------------------------------------

const WINDOW = 262144;
const HELLO_BYTES = Buffer.concat([
  Buffer.from([0x01, 0, 0, 0, 0]),
  Buffer.from('{"tunnels":[{"kind":"emulator","emulatorPort":"adb"}]}'),
]);
const OPEN_TEXT = '{"kind":"emulator","emulatorPort":"adb"}';

/** A frame as the documentation writes it down; the connector has code of its own for this. */
export function tunnelFrame(tag, connection, payload = "") {
  const head = Buffer.alloc(5);
  head.writeUInt8(tag, 0);
  head.writeUInt32BE(connection, 1);
  return Buffer.concat([head, Buffer.from(payload)]);
}

/**
 * The worker's end of one tunnel. It checks every frame of the connector and
 * reports what is against the protocol as a mistake of the test's guard.
 * @param {(connection: object) => void} onOpen gets each connection the
 *   connector opens: `{ id, received, onData, autoCredit, creditFor(n), send(bytes), sent, end(), reset(), state }`
 */
function workerTunnel(ws, { guard, onOpen, refusal, silent }) {
  const tunnel = { ws, frames: [], connections: [], ready: false, raw: (bytes) => ws.send(bytes) };
  let lastId = 0;
  const wrong = (text) => {
    guard.mistake(text);
    ws.close(1002);
  };

  function openConnection(id) {
    let credit = WINDOW; // what this side may still send
    let window = WINDOW; // what the connector may still send
    let waiting = [];
    const c = {
      id,
      state: "open",
      received: 0,
      sent: 0,
      autoCredit: true,
      onData: () => {},
      creditFor(count) {
        window += count;
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32BE(count);
        ws.send(tunnelFrame(0x04, id, bytes));
      },
      send(bytes) {
        waiting.push(Buffer.from(bytes));
        c.pump();
      },
      pump() {
        while (waiting.length && credit > 0 && c.state === "open") {
          const [first] = waiting;
          const part = first.subarray(0, Math.min(65536, credit));
          if (part.length === first.length) waiting.shift();
          else waiting[0] = first.subarray(part.length);
          credit -= part.length;
          c.sent += part.length;
          ws.send(tunnelFrame(0x03, id, part));
        }
      },
      end: () => ws.send(tunnelFrame(0x05, id)),
      reset(reason = "gone") {
        c.state = "reset";
        ws.send(tunnelFrame(0x06, id, JSON.stringify({ reason })));
      },
      take(tag, payload) {
        if (tag === 0x03) {
          window -= payload.length;
          if (window < 0) return wrong(`more data than the credit allows on connection ${id}`);
          c.received += payload.length;
          c.onData(payload);
          if (c.autoCredit) c.creditFor(payload.length);
        } else if (tag === 0x04) {
          credit += payload.readUInt32BE();
          if (credit > WINDOW) return wrong(`credit for bytes that were never sent on connection ${id}`);
          c.pump();
        } else {
          c.state = tag === 0x05 ? "ended" : "reset";
        }
      },
    };
    return c;
  }

  ws.on("message", (data, isBinary) => {
    if (!isBinary || data.length < 5) return wrong("a message that is no frame");
    tunnel.frames.push(data.length > 200 ? data.subarray(0, 200) : data);
    if (tunnel.frames.length === 1) {
      if (!data.equals(HELLO_BYTES)) return wrong("the first frame is not HELLO");
      if (refusal) {
        ws.send(tunnelFrame(0x82, 0, JSON.stringify(refusal)));
        return ws.close(4003);
      }
      if (silent) return;
      tunnel.ready = true;
      return ws.send(tunnelFrame(0x81, 0, data.subarray(5)));
    }
    if (!tunnel.ready) return wrong("a frame before READY");
    const tag = data[0];
    const id = data.readUInt32BE(1);
    const payload = data.subarray(5);
    if (payload.length > 65536) return wrong("a frame above the size limit");
    if (tag === 0x02) {
      if (id % 2 !== 0 || id <= lastId) return wrong(`connection number ${id} after ${lastId}`);
      if (payload.toString() !== OPEN_TEXT) return wrong("OPEN for something else");
      lastId = id;
      const c = openConnection(id);
      tunnel.connections.push(c);
      return onOpen(c);
    }
    const c = tunnel.connections.find((one) => one.id === id);
    if (!c || ![0x03, 0x04, 0x05, 0x06].includes(tag)) return wrong(`frame ${tag} for connection ${id}`);
    if (c.state !== "open") {
      // frames that crossed a RESET of this side are fine
      if (c.state === "ended") wrong(`frame ${tag} after the end of connection ${id}`);
      return;
    }
    c.take(tag, payload);
  });
  ws.on("error", () => {});
  return tunnel;
}

// -- gateway ----------------------------------------------------------------

/** An answer other than success; `note` is the gateway's own text, which must not get out. */
class Refusal extends Error {
  constructor(status, code, note = code) {
    super(note);
    this.status = status;
    this.code = code;
  }
}

const FINISHED = ["granted", "failed", "cancelled"];
const REPLAY_MS = 10 * 60_000;
// noWait has no effect here: the plugin sends it only with a version no pool has
const REQUEST_FIELDS = ["platform", "os", "ttlMs", "runId", "label", "noWait"];

/**
 * A Simlock 0.13.0 gateway as far as the plugin sees it. It listens on this
 * computer, and leases end by the test's clock.
 * @param {object} options
 * @param {ReturnType<typeof createGuard>} options.guard closes the server too
 * @param {ReturnType<typeof createClock>} [options.clock]
 * @param {number} [options.devices] emulators in the pool
 * @param {string[]} [options.versions]
 * @param {number} [options.maxPerRequester]
 */
export async function createFakeGateway({ guard, clock = createClock(), devices = 1, versions = ["34", "35"], maxPerRequester = 10 }) {
  const token = `tok_pool_${randomBytes(12).toString("hex")}`;
  guard.poolToken(token);

  const requests = new Map();
  const leases = new Map();
  const keys = new Map();
  const replays = new Map();
  const faults = [];
  const calls = [];
  const waiters = new Set();
  const iso = (ms) => new Date(ms).toISOString();
  let count = 0;

  const gateway = {
    token,
    clock,
    url: "",
    requests,
    leases,
    /** Every call: `{ method, path, body, as }`, `as` being pool, key or nobody. */
    calls,
    maxPerRequester,
    devices,
    /** true: a request stays at `booting` until `finishBoots` */
    holdBoots: false,
    /** Every tunnel that was opened, the closed ones too. */
    tunnels: [],
    /** What the emulator does with a new connection; it sends everything back. */
    onOpen: (c) => void (c.onData = (bytes) => c.send(bytes)),
    /** `{ code, message }`: the worker answers HELLO with REFUSED */
    refuseTunnels: null,
    /** true: the worker never answers HELLO */
    silentTunnels: false,
    dropTunnels(code) {
      for (const { ws } of gateway.tunnels) code ? ws.close(code) : ws.terminate();
    },
    /** Take back a one-device key; the lease stays. */
    revokeKey(key) {
      keys.delete(key);
      for (const tunnel of gateway.tunnels) if (tunnel.key === key) tunnel.ws.close(4003);
    },
    /**
     * true: the gateway has just started and the emulators' computer has not
     * reported yet. Reads and keys find no lease; calls for the computer say 503.
     */
    rebuilding: false,
    /** What exec does: `{ exitCode, output }`, or `{ chunks }` with the raw pieces of the stream. */
    onExec: () => ({ exitCode: 0, output: [["stdout", "OK\n"]] }),
    /**
     * Spoil the next calls that match. `action`: `{ status, body, headers }`,
     * "drop" (close without an answer), "hang", "lose" (do it, then close), or
     * `{ until: promise }` (do it, but answer only then).
     */
    fault(method, path, action, times = 1) {
      faults.push({ method, path, action, times });
    },
    /** It forgets requests and what it could replay; leases stay. */
    restart() {
      requests.clear();
      replays.clear();
      changed();
    },
    finishBoots() {
      gateway.holdBoots = false;
      for (const r of requests.values()) if (r.state === "booting") grant(r);
      changed();
    },
    failRequest(id, code, note = code) {
      Object.assign(requests.get(id), { state: "failed", error: { code, message: note }, finishedAt: clock.now() });
      changed();
    },
    cancelRequest(id) {
      Object.assign(requests.get(id), { state: "cancelled", finishedAt: clock.now() });
      changed();
    },
    endLease(id) {
      clock.clearTimeout(leases.get(id)?.timer);
      leases.delete(id);
      // a key dies with its lease
      for (const [key, leaseId] of keys) if (leaseId === id) keys.delete(key);
      for (const tunnel of gateway.tunnels) if (tunnel.leaseId === id) tunnel.ws.close(4001);
      changed();
    },
    /** A lease of another agent of the same instance. */
    occupy({ runId = "bx-other", label = "team-b/other", os = versions[0], ttlMs = 3_600_000 } = {}) {
      return addLease({ id: `req_${++count}`, runId, label, os, ttlMs });
    },
  };

  const active = () => [...requests.values()].filter((r) => !FINISHED.includes(r.state));
  const queued = () => active().filter((r) => r.state === "queued");

  /** Hand free emulators to the queue, then answer the calls that wait for a change. */
  function changed() {
    for (const r of queued()) {
      if (leases.size + active().length - queued().length >= gateway.devices) break;
      if (gateway.holdBoots) r.state = "booting";
      else grant(r);
    }
    for (const wake of [...waiters]) wake();
  }

  function addLease({ id: requestId, runId, label, os, ttlMs }) {
    // a real id has a dot: worker, then lease
    const lease = { id: `wrk_1.lse_${++count}`, requestId, runId, label, os, ttlMs, createdAt: clock.now() };
    leases.set(lease.id, lease);
    keepFor(lease, ttlMs);
    return lease;
  }

  function grant(r) {
    r.state = "granted";
    r.finishedAt = clock.now();
    r.lease = addLease(r);
  }

  function keepFor(lease, ttlMs) {
    clock.clearTimeout(lease.timer);
    lease.ttlMs = ttlMs;
    lease.expiresAt = clock.now() + ttlMs;
    lease.timer = clock.setTimeout(() => gateway.endLease(lease.id), ttlMs);
  }

  const leaseView = ({ id, requestId, runId, label, os, ttlMs, createdAt, expiresAt }) => ({
    id, requestId, runId, label, os, ttlMs, platform: "android", createdAt: iso(createdAt), expiresAt: iso(expiresAt),
  });

  function requestView(r) {
    const view = { id: r.id, state: r.state, createdAt: iso(r.createdAt) };
    if (r.state === "queued") view.queuePosition = queued().indexOf(r) + 1;
    if (r.state === "booting") view.etaSeconds = 20;
    if (r.state === "granted") view.lease = leaseView(r.lease);
    if (r.state === "failed") view.error = r.error;
    return { request: view };
  }

  function requestLease({ body, headers }) {
    const strange = Object.keys(body).filter((name) => !REQUEST_FIELDS.includes(name));
    if (strange.length || body.platform !== "android") throw new Refusal(400, "BAD_REQUEST");
    if (body.runId !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(body.runId)) throw new Refusal(400, "BAD_REQUEST");
    if (body.label !== undefined && !/^[^\p{Cc}\u2028\u2029]{1,64}$/u.test(body.label)) throw new Refusal(400, "BAD_REQUEST");

    const key = headers["idempotency-key"];
    const wanted = JSON.stringify(body);
    const stored = replays.get(key);
    const fresh = stored && (stored.r.finishedAt === undefined || clock.now() - stored.r.finishedAt < REPLAY_MS);
    if (fresh && stored.wanted !== wanted) throw new Refusal(409, "IDEMPOTENCY_CONFLICT");
    if (fresh) return [201, requestView(stored.r)];

    // the instance is one requester: one waiting request at a time, whatever the limit is
    if (active().length > 0 || leases.size >= gateway.maxPerRequester) {
      const [held] = leases.keys();
      throw new Refusal(409, "REQUESTER_ALREADY_LEASED", `Requester already holds lease ${held ?? "-"}`);
    }

    const { os = versions[0], ttlMs = 600_000, runId, label } = body;
    const r = { id: `req_${++count}`, state: "queued", createdAt: clock.now(), os, ttlMs, runId, label };
    if (key) replays.set(key, { r, wanted });
    // refused only after it was stored, so its id is taken
    if (!versions.includes(os)) {
      const message = `Runtime missing: ${os}`;
      Object.assign(r, { state: "failed", error: { code: "RUNTIME_MISSING", message }, finishedAt: clock.now() });
      throw new Refusal(422, "RUNTIME_MISSING", message);
    }
    requests.set(r.id, r);
    changed();
    return [201, requestView(r)];
  }

  async function waitRequest({ id, query, closed }) {
    const r = requests.get(id);
    if (!r) throw new Refusal(404, "UNKNOWN_LEASE_REQUEST");
    const before = JSON.stringify(requestView(r));
    const waitMs = Math.min(Number(query.get("wait") ?? 0), 60) * 1000;
    if (waitMs > 0 && !FINISHED.includes(r.state))
      await new Promise((resolve) => {
        const done = () => {
          waiters.delete(look);
          clock.clearTimeout(timer);
          resolve();
        };
        const look = () => {
          if (!requests.has(id) || JSON.stringify(requestView(r)) !== before) done();
        };
        const timer = clock.setTimeout(done, waitMs);
        waiters.add(look);
        closed.then(done);
      });
    if (!requests.has(id)) throw new Refusal(404, "UNKNOWN_LEASE_REQUEST");
    return [200, requestView(r)];
  }

  function cancelRequest({ id }) {
    const r = requests.get(id);
    if (!r) throw new Refusal(404, "UNKNOWN_LEASE_REQUEST");
    if (r.state !== "queued") throw new Refusal(409, "REQUEST_NOT_CANCELLABLE", `Request already granted lease ${r.lease?.id ?? "-"}`);
    gateway.cancelRequest(id);
    return [204];
  }

  /** `read`: from what the gateway knows itself, without the emulator's computer */
  function leaseOf(id, { read = false } = {}) {
    if (gateway.rebuilding && !read) throw new Refusal(503, "WORKER_UNREACHABLE");
    const lease = gateway.rebuilding ? undefined : leases.get(id);
    if (!lease) throw new Refusal(404, "UNKNOWN_LEASE", `Unknown lease: ${id}`);
    return lease;
  }

  function renew({ id, body }) {
    const lease = leaseOf(id);
    if (body.ttlMs !== undefined && !(typeof body.ttlMs === "number" && body.ttlMs > 0)) throw new Refusal(400, "BAD_REQUEST");
    keepFor(lease, body.ttlMs ?? lease.ttlMs);
    return [200, { expiresAt: iso(lease.expiresAt), leaseId: id, notices: [] }];
  }

  function release({ id }) {
    leaseOf(id);
    gateway.endLease(id);
    return [202, { device: { id: "dev_1", state: "reclaiming" }, released: true }];
  }

  function handover({ id, scope }) {
    leaseOf(id, { read: true });
    if (scope) throw new Refusal(403, "FORBIDDEN");
    const secret = `slk_${randomBytes(18).toString("base64url")}`;
    guard.deviceKey(secret);
    keys.set(secret, id);
    return [201, { secret, handover: { id: `hnd_${++count}`, leaseId: id, createdAt: clock.now() } }];
  }

  function exec({ id, body, scope }) {
    if (scope) throw new Refusal(403, "FORBIDDEN");
    const lease = leaseOf(id);
    if (typeof body.tool !== "string" || !Array.isArray(body.args)) throw new Refusal(400, "BAD_REQUEST");
    if (["start-server", "kill-server"].includes(body.args[0])) throw new Refusal(422, "PASSTHROUGH_REFUSED");
    const { chunks, output = [], exitCode } = gateway.onExec({ tool: body.tool, args: body.args, lease });
    if (chunks) return ["stream", chunks];
    const message = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    return ["stream", [": open\n\n", ...output.map(([stream, chunk]) => message("output", { chunk, stream })), message("exit", { exitCode })]];
  }

  const ONE_LEASE = /^\/v1\/leases\/([^/]+)$/;
  const routes = [
    ["POST", /^\/v1\/lease-requests$/, requestLease],
    ["GET", /^\/v1\/lease-requests\/([^/]+)$/, waitRequest],
    ["DELETE", /^\/v1\/lease-requests\/([^/]+)$/, cancelRequest],
    ["GET", /^\/v1\/leases$/, ({ scope }) => [200, { leases: [...(gateway.rebuilding ? [] : leases.values())].filter((l) => !scope || l.id === scope).map(({ id, runId, label, ttlMs }) => ({ id, runId, label, ttlMs })) }]],
    ["GET", ONE_LEASE, ({ id }) => [200, { lease: leaseView(leaseOf(id, { read: true })) }]],
    ["DELETE", ONE_LEASE, release],
    ["POST", /^\/v1\/leases\/([^/]+)\/renew$/, renew],
    ["POST", /^\/v1\/leases\/([^/]+)\/handovers$/, handover],
    ["POST", /^\/v1\/leases\/([^/]+)\/exec$/, exec],
    ["GET", /^\/v1\/identity$/, ({ scope }) => [200, { principal: "tok_1", name: "bridex", role: "agent", via: scope ? "handover" : "token" }]],
    ["GET", /^\/v1\/catalog$/, () => [200, { platforms: [{ platform: "android", models: ["pixel"], runtimes: versions, defaultRuntime: versions[0] }] }]],
  ];

  /** Who calls, by its bearer token. */
  function caller(headers) {
    const given = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
    const scope = gateway.rebuilding ? undefined : keys.get(given);
    return { given, scope, as: given === token ? "pool" : scope ? "key" : "nobody" };
  }

  function takeFault(method, pathname) {
    const at = faults.findIndex((f) => f.method === method && f.path.test(pathname));
    const { action } = at >= 0 ? faults[at] : {};
    if (action && --faults[at].times === 0) faults.splice(at, 1);
    return action;
  }

  async function handle(req, res) {
    const { pathname, searchParams: query } = new URL(req.url, "http://gateway");
    const { method, headers } = req;
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const text = Buffer.concat(pieces).toString();
    guard.check("the address of a request", req.url);
    guard.check("the body of a request", text);

    const { scope, as } = caller(headers);
    const isJson = /^application\/json\b/.test(headers["content-type"] ?? "");
    let body = {};
    let broken = false;
    try {
      if (text) body = JSON.parse(text);
    } catch {
      broken = true;
    }
    calls.push({ method, path: pathname, body, as });

    const action = takeFault(method, pathname);
    if (action === "drop") return void req.socket.destroy();
    if (action === "hang") return;
    if (action && action !== "lose" && !action.until) {
      res.writeHead(action.status, action.headers ?? { "Content-Type": "application/json" });
      return void res.end(typeof action.body === "string" ? action.body : JSON.stringify(action.body));
    }

    let answer;
    try {
      if (as === "nobody") throw new Refusal(401, "UNAUTHENTICATED", "Unknown bearer token");
      const [, , route] = routes.find(([m, path]) => m === method && path.test(pathname)) ?? [];
      const id = decodeURIComponent(/^\/v1\/[^/]+\/([^/]+)/.exec(pathname)?.[1] ?? "");
      const inScope = ["/v1/leases", "/v1/identity"].includes(pathname) || (pathname.startsWith("/v1/leases/") && id === scope);
      if (scope && !inScope) throw new Refusal(403, "FORBIDDEN", `A handover credential reaches only lease ${scope}`);
      if (!route) throw new Refusal(404, "NOT_FOUND");
      if (text && !isJson) throw new Refusal(415, "UNSUPPORTED_MEDIA_TYPE");
      if (broken) throw new Refusal(400, "BAD_REQUEST");
      const closed = new Promise((resolve) => res.once("close", resolve));
      answer = await route({ id, body, query, headers, scope, closed });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      answer = [e.status, { error: { code: e.code, message: e.message } }];
    }
    await action?.until;
    if (action === "lose") return void req.socket.destroy();
    const [status, content] = answer;
    if (status === "stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of content) {
        await new Promise((resolve) => res.write(chunk, resolve));
        // a chunk of its own on the wire, not joined with the next one
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      return void res.end();
    }
    res.writeHead(status, content ? { "Content-Type": "application/json" } : {});
    res.end(content && JSON.stringify(content));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e.code === "ECONNRESET") return; // the caller went away
      // a mistake of the fake itself must be seen, not look like an outage
      console.error("fake gateway:", e);
      if (!res.headersSent) res.writeHead(599);
      res.end();
    });
  });
  const upgrades = new WebSocketServer({ noServer: true });
  const upgraded = new Set();
  server.on("upgrade", (req, socket, head) => {
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    socket.on("error", () => {});
    const { pathname } = new URL(req.url, "http://gateway");
    guard.check("the address of a request", req.url);
    const { given, scope, as } = caller(req.headers);
    calls.push({ method: "GET", path: pathname, body: {}, as });
    const refuse = (status) => socket.end(`HTTP/1.1 ${status} No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    const action = takeFault("GET", pathname);
    if (action === "drop") return void socket.destroy();
    if (action === "hang") return;
    if (action) return void refuse(action.status);
    const id = decodeURIComponent(/^\/v1\/leases\/([^/]+)\/tunnel$/.exec(pathname)?.[1] ?? "");
    if (as === "nobody") return void refuse(401);
    if (scope && scope !== id) return void refuse(403);
    if (!leases.has(id)) return void refuse(404);
    upgrades.handleUpgrade(req, socket, head, (ws) => {
      const tunnel = workerTunnel(ws, { guard, onOpen: (c) => gateway.onOpen(c), refusal: gateway.refuseTunnels, silent: gateway.silentTunnels });
      gateway.tunnels.push(Object.assign(tunnel, { key: given, leaseId: id }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  gateway.url = `http://127.0.0.1:${server.address().port}`;
  guard.cleanup(async () => {
    server.closeAllConnections();
    for (const socket of upgraded) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return gateway;
}
