/**
 * Which agent has which emulator, and how it gets and returns it.
 *
 * An agent has at most one "hold": a request that waits at the gateway, later
 * the lease it was granted. A hold's id is ours (`bx-…`); it ties together the
 * job in Bridex, the request and the lease.
 *
 * A request is followed by a loop of its own (`follow`), whoever waits for it:
 * calls of the agent join it, leave it when their time is up, and find it again.
 */
import { randomUUID } from "node:crypto";
import { explain, GatewayError } from "./gateway.mjs";

const MINUTE = 60_000;
/** How long an emulator stays with an agent that does nothing. */
const IDLE_MS = 10 * MINUTE;
/** The longest time with one emulator; a constant, not a setting. */
const LIFE_MS = 60 * MINUTE;
/** A tool call may take about 170 s in Bridex. What is left after the wait makes the key. */
const CALL_MS = 150_000;
const WAIT_MS = 120_000;
/** After so many failed attempts to send a request the agent is told. */
const TELL_AFTER = 3;
const LONGEST_PAUSE_MS = 30_000;

const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/** The gateway may do better next time: no answer, a broken one, or its own trouble. */
const isPassing = (e) => e instanceof GatewayError && (e.status === 0 || e.status === 429 || e.status >= 500 || e.code === "BAD_ANSWER");
/** The gateway does not know the lease or request any more. A page of some proxy is no such answer. */
const isGone = (e) => e instanceof GatewayError && e.status === 404 && e.code !== "BAD_ANSWER";

/** The promise, or ABORTED as soon as the signal says so. */
function orAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new GatewayError(0, "ABORTED"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** One after the other per key; whoever gives up waiting never starts. */
function createLock() {
  const tails = new Map();
  return async function locked(key, signal, fn) {
    const before = tails.get(key) ?? Promise.resolve();
    const { promise: done, resolve: leave } = Promise.withResolvers();
    const tail = before.then(() => done);
    tails.set(key, tail);
    try {
      await orAborted(before, signal);
      return await fn();
    } finally {
      leave();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/** A promise others wait for; nobody has to. */
function createNews() {
  const news = Promise.withResolvers();
  news.promise.catch(() => {});
  return news;
}

/** `<workspace>/<agent>` as the gateway takes it: 64 characters without control characters. */
export const labelOf = ({ workspace, agent }) => `${workspace}/${agent}`.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").slice(0, 64).replace(/[\uD800-\uDBFF]$/, "");

/**
 * @param {object} options
 * @param {object} options.ctx the plugin context of Bridex
 * @param {ReturnType<import("./gateway.mjs").createGateway>} options.gateway
 * @param {{ now, setTimeout, clearTimeout }} [options.clock]
 * @param {AbortSignal} options.shutdown stops every loop and wait; emulators stay
 */
export function createPool({ ctx, gateway, clock = systemClock, shutdown }) {
  /** agent → its hold */
  const holds = new Map();
  const locked = createLock();
  const keyOf = ({ workspace, agent }) => JSON.stringify([workspace, agent]);

  /** Run one tool call: `fn` gets the signal of its deadline and the one that ends its waiting. */
  async function limited(fn) {
    const call = new AbortController();
    const wait = new AbortController();
    const timers = [clock.setTimeout(() => call.abort(), CALL_MS), clock.setTimeout(() => wait.abort(), WAIT_MS)];
    const signal = AbortSignal.any([call.signal, shutdown]);
    try {
      return await fn(signal, AbortSignal.any([wait.signal, signal]));
    } catch (e) {
      if (shutdown.aborted) throw new Error("The emulators plugin is being restarted. Call this tool again in a minute.");
      if (e.code === "ABORTED") throw new Error(explain("TIMEOUT"));
      throw e;
    } finally {
      timers.forEach(clock.clearTimeout);
    }
  }

  function pause(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clock.clearTimeout(timer);
        shutdown.removeEventListener("abort", done);
        resolve();
      };
      const timer = clock.setTimeout(done, ms);
      shutdown.addEventListener("abort", done, { once: true });
    });
  }

  function forget(hold) {
    if (holds.get(hold.key) === hold) holds.delete(hold.key);
  }

  // -- the request ----------------------------------------------------------

  function begin(call, android) {
    const { workspace, agent, taskId = null, sessionKey = null, runId = null } = call;
    const id = `bx-${randomUUID()}`;
    const owner = { workspace, agent, taskId, sessionKey, runId, externalId: id };
    const hold = {
      key: keyOf(call),
      owner,
      android,
      wish: { runId: id, android, ttlMs: IDLE_MS, label: labelOf(call) },
      // before the request is sent: whatever happens then, the job knows its id
      job: ctx.jobs.track({ ...owner, label: `emulators: queue ${android}` }),
      request: null,
      lease: null,
      /** ms; the end of the lease whatever is renewed */
      until: null,
      /** true once the agent has a key, so its command may be running */
      inUse: false,
      closing: false,
      /** the gateway no longer lets the request be cancelled */
      preparing: false,
      /** resolves on the grant, rejects with the reason when there will be none */
      granted: createNews(),
      /** what emulator_close may say */
      closed: createNews(),
      /** ends the wait at the gateway when the agent closes */
      nudge: new AbortController(),
    };
    holds.set(hold.key, hold);
    follow(hold).catch((e) => ctx.log.error(`emulators: lost track of ${id}: ${e.message}`));
    return hold;
  }

  /** Send the request and stay with it until it is granted, over, or given back. */
  async function follow(hold) {
    for (let misses = 0; !shutdown.aborted; ) {
      try {
        if (hold.closing && hold.lease) {
          await release(hold.lease);
          return withdrawn(hold);
        }
        const request = await nextStep(hold);
        misses = 0;
        hold.request = request.id;
        if (request.state === "granted") {
          hold.lease = request.lease.id;
          if (!hold.closing) return grant(hold);
        } else if (request.state === "failed") return await fail(hold, request.error);
        else if (request.state === "cancelled") return await fail(hold, new Error("The emulator pool cancelled the request."));
        else if (hold.preparing) hold.closed.resolve("later");
      } catch (e) {
        if (shutdown.aborted) return;
        if (e.code === "ABORTED") continue; // emulator_close ended the wait
        if (!isPassing(e)) {
          // refused, so the request may still be there; its lease ends by itself
          if (hold.request && !isGone(e)) hold.closed.resolve("later");
          return await fail(hold, e);
        }
        misses++;
        hold.closed.resolve("later");
        if (misses >= TELL_AFTER && !hold.request) {
          const told = hold.granted;
          hold.granted = createNews();
          told.reject(new Error(`${e.message} Your request is kept and sent again. Call emulator_open again in a few minutes, or emulator_close to give it up.`));
        }
        await pause(Math.min(LONGEST_PAUSE_MS, 500 * 2 ** misses));
      }
    }
  }

  async function nextStep(hold) {
    // the same id gives the same request, so a lost answer is asked for again
    if (!hold.request) return gateway.requestLease(hold.wish, { signal: shutdown });
    if (!hold.closing) return gateway.waitRequest(hold.request, { signal: AbortSignal.any([hold.nudge.signal, shutdown]) });
    if (hold.preparing) return gateway.waitRequest(hold.request, { signal: shutdown });
    try {
      await gateway.cancelRequest(hold.request);
      return { id: hold.request, state: "cancelled" };
    } catch (e) {
      if (e.code !== "REQUEST_NOT_CANCELLABLE") throw e;
      hold.preparing = true;
      return gateway.waitRequest(hold.request, { waitS: 0, signal: shutdown });
    }
  }

  function grant(hold) {
    const queued = hold.job;
    hold.job = ctx.jobs.track({ ...hold.owner, label: `emulators: lease ${hold.android}` });
    ctx.jobs.settle(queued, { status: "succeeded", result: "an emulator was given out" });
    hold.granted.resolve();
  }

  /** There will be no emulator; for a hold that is closing this is what it wants. */
  async function fail(hold, error) {
    if (hold.closing) return withdrawn(hold);
    const reason = await explained(hold, error);
    // the agent may have closed while the versions were read
    if (hold.closing) return withdrawn(hold);
    ctx.jobs.settle(hold.job, { status: "failed", error: reason });
    forget(hold);
    hold.granted.reject(new Error(reason));
  }

  function withdrawn(hold) {
    ctx.jobs.settle(hold.job, { status: "succeeded", result: "closed by the agent" });
    hold.closed.resolve("now");
  }

  async function explained({ android }, { code, message }) {
    if (code === "REQUESTER_ALREADY_LEASED") return `${message} Other agents use them now. Try again in a few minutes.`;
    if (code !== "RUNTIME_MISSING") return message;
    const { versions } = await gateway.catalog({ signal: shutdown }).catch(() => ({ versions: [] }));
    return versions.length ? `The emulator pool has no Android ${android}. It has: ${versions.join(", ")}.` : message;
  }

  async function defaultVersion(signal) {
    const { versions, defaultVersion } = await gateway.catalog({ signal });
    if (!versions.length) throw new Error("The emulator pool has no Android version.");
    return defaultVersion ?? versions.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  }

  // -- the lease ------------------------------------------------------------

  /** Give a lease back; one that has ended is given back already. @returns {Promise<boolean>} was it there */
  async function release(lease) {
    try {
      await gateway.release(lease);
      return true;
    } catch (e) {
      if (isGone(e)) return false;
      throw e;
    }
  }

  function ended(hold, outcome) {
    ctx.jobs.settle(hold.job, outcome);
    forget(hold);
  }

  /**
   * A fresh key to the emulator of a hold, and ten more minutes.
   * @returns {Promise<object | null>} null when the lease has ended
   */
  async function access(hold, signal) {
    const { lease } = hold;
    try {
      if (hold.until === null) {
        const until = Date.parse((await gateway.lease(lease, { signal })).createdAt) + LIFE_MS;
        if (Number.isNaN(until)) throw new GatewayError(200, "BAD_ANSWER");
        hold.until = until;
      }
      const left = hold.until - clock.now();
      if (left <= 0) {
        await release(lease);
        return null;
      }
      await gateway.renew(lease, Math.min(IDLE_MS, left), { signal });
      const key = await gateway.handover(lease, { signal });
      hold.inUse = true;
      return { android: hold.android, leftMs: hold.until - clock.now(), access: { url: gateway.url, lease, key, until: new Date(hold.until).toISOString() } };
    } catch (e) {
      if (isGone(e)) return null;
      // a command of the agent may be at work there, and a restart keeps emulators
      if (hold.inUse || shutdown.aborted) throw e;
      return giveUp(hold, e);
    }
  }

  /** Nobody can use an emulator without a key: back with it. When that fails too, the next call tries again. */
  async function giveUp(hold, { code, message }) {
    try {
      await release(hold.lease);
    } catch {
      throw new Error(`${message} Call emulator_open again.`);
    }
    const error = `No key could be made for the emulator (${code}), so it went back to the pool.`;
    ended(hold, { status: "failed", error });
    throw new Error(`${error} Call emulator_open again.`);
  }

  // -- the tools ------------------------------------------------------------

  return {
    /**
     * @param {{ workspace: string, agent: string }} call
     * @param {string} [wanted] Android version
     * @returns {Promise<{ android: string, leftMs: number, access: object } | { android: string, waiting: true }>}
     */
    open: (call, wanted) =>
      limited(async (signal, waiting) => {
        const key = keyOf(call);
        for (;;) {
          const step = await locked(key, signal, async () => {
            const hold = holds.get(key);
            if (!hold) return { hold: begin(call, wanted ?? (await defaultVersion(signal))) };
            const other = wanted !== undefined && wanted !== hold.android;
            if (!hold.lease) {
              if (other) throw new Error(`You already wait for an Android ${hold.android} emulator. Call emulator_close first, then ask for Android ${wanted}.`);
              return { hold };
            }
            if (other) {
              const there = await gateway.lease(hold.lease, { signal }).catch((e) => {
                if (!isGone(e)) throw e;
              });
              if (there) throw new Error(`You already have an Android ${hold.android} emulator. Call emulator_close first, then ask for Android ${wanted}.`);
            } else {
              const answer = await access(hold, signal);
              if (answer) return { answer };
            }
            ended(hold, { status: "succeeded", result: "the lease ended" });
            return { hold: begin(call, wanted ?? hold.android) };
          });
          if (step.answer) return step.answer;
          try {
            await orAborted(step.hold.granted.promise, waiting);
          } catch (e) {
            if (e.code !== "ABORTED" || signal.aborted) throw e;
            // the grant may have come in the same moment
            if (!step.hold.lease) return { android: step.hold.android, waiting: true };
          }
        }
      }),

    /** @returns {Promise<"nothing" | "now" | "later" | "ended">} "later": it goes back as soon as the gateway allows */
    close: (call) =>
      limited((signal) =>
        locked(keyOf(call), signal, async () => {
          const hold = holds.get(keyOf(call));
          if (!hold) return "nothing";
          if (hold.lease) {
            const there = await release(hold.lease).catch((e) => {
              throw new Error(`${e.message} The emulator is still yours: call emulator_close again.`);
            });
            ended(hold, { status: "succeeded", result: there ? "closed by the agent" : "the lease ended" });
            return there ? "now" : "ended";
          }
          hold.closing = true;
          forget(hold);
          hold.granted.reject(new Error("emulator_close withdrew this request."));
          hold.nudge.abort();
          return orAborted(hold.closed.promise, signal);
        }),
      ),
  };
}
