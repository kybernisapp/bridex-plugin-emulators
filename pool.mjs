/**
 * Which agent has which emulator, and how it gets and returns it.
 *
 * An agent has at most one "hold": a request that waits at the gateway, later
 * the lease it was granted. A hold's id is ours (`bx-…`); it ties together the
 * job in Bridex, the request and the lease.
 *
 * A request is followed by a loop of its own (`follow`), whoever waits for it:
 * calls of the agent join it, leave it when their time is up, and find it again.
 * When the outcome comes and no call waits for it, the agent is woken.
 *
 * To the gateway the whole instance is one requester, and it lets a requester
 * have one waiting request. So the requests of the other agents stand in a line
 * here (`line`) and are sent one after the other.
 *
 * There is no state file. After a restart the running jobs say who had or wanted
 * what (`adopt`), and the gateway knows the leases by our ids.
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
/** How often a lease is looked at: nobody tells us when it ends. */
const LOOK_MS = MINUTE;
/** For so long after its own start the gateway may not know a lease that is alive: its computer has not reported yet. */
const REBUILD_MS = MINUTE;
/** A request this old is given up after a restart. */
const STALE_MS = 120 * MINUTE;
/** After so many failed attempts to send a request the agent is told. */
const TELL_AFTER = 3;
const LONGEST_PAUSE_MS = 30_000;

/** Every job of ours starts with it: `queue <android>`, `lease <android>` or `closing`. */
const LABEL = "emulators: ";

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
 * @param {AbortSignal} options.shutdown stops every loop and wait; emulators and requests stay
 */
export function createPool({ ctx, gateway, clock = systemClock, shutdown }) {
  /** agent → its hold */
  const holds = new Map();
  /** holds without an outcome yet, oldest first; also those their agent has closed */
  const line = new Set();
  let moved = Promise.withResolvers();
  /** agent → its hold that ended by itself: a late wake may bring the agent back for another like it */
  const past = new Map();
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

  /** Resolves after the time, or as soon as the signal says so. */
  function pause(ms, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clock.clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = clock.setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** Ends a wait for this hold; one that is closing goes on until the gateway has let go of it. */
  const waitSignal = (hold) => (hold.closing ? shutdown : AbortSignal.any([hold.nudge.signal, shutdown]));

  const isCurrent = (hold) => holds.get(hold.key) === hold;

  /** The agent has this hold no more; whatever waits for its sake stops waiting. */
  function forget(hold) {
    if (isCurrent(hold)) holds.delete(hold.key);
    hold.nudge.abort();
  }

  // -- the line -------------------------------------------------------------

  function lineMoved() {
    moved.resolve();
    moved = Promise.withResolvers();
  }

  function leaveLine(hold) {
    if (line.delete(hold)) lineMoved();
  }

  /** The other request of this instance that is, or may be, waiting at the gateway. */
  const rivalOf = (hold) => [...line].find((h) => h !== hold && !h.heldBack);
  const heldBack = () => [...line].filter((h) => h.heldBack);

  async function myTurn(hold, signal) {
    while (rivalOf(hold) || heldBack()[0] !== hold) await orAborted(moved.promise, signal);
  }

  /**
   * After a restart nobody knows which request is at the gateway. They are asked
   * about in the order of their age, so the oldest is first in the queue again.
   */
  async function myTurnToAsk(hold, signal) {
    while (!hold.closing && [...line].find((h) => h.unasked && !h.closing) !== hold) await orAborted(moved.promise, signal);
  }

  function asked(hold) {
    if (!hold.unasked) return;
    hold.unasked = false;
    lineMoved();
  }

  /**
   * Where a waiting hold stands.
   * @returns {{ place?: number, orLater?: boolean, preparing?: boolean }} empty when the gateway has not said yet
   */
  function standing(hold) {
    // others may ask the gateway before our next request gets there
    if (hold.heldBack) return { place: (rivalOf(hold)?.position ?? 0) + heldBack().indexOf(hold) + 1, orLater: true };
    if (!hold.request) return {};
    return hold.position ? { place: hold.position } : { preparing: true };
  }

  // -- the request ----------------------------------------------------------

  /** `owner` is what every job of the hold says of it. */
  function createHold(owner, android, job) {
    return {
      key: keyOf(owner),
      owner,
      android,
      // the same after a restart: another wish under the same id is refused
      wish: { runId: owner.externalId, android, ttlMs: IDLE_MS, label: labelOf(owner) },
      job,
      request: null,
      lease: null,
      /** ms; the end of the lease whatever is renewed */
      until: null,
      /** ms; when the lease ends unless it is renewed, as the gateway said last */
      idleUntil: null,
      /** true once the agent has a key, so its command may be running */
      inUse: false,
      /** calls of the agent that wait for the outcome now */
      waiting: 0,
      /** the conversation that asked last, to wake the agent in */
      sessionKey: owner.sessionKey,
      /** waits here until the other requests of this instance are over */
      heldBack: false,
      /** place in the gateway's queue; null when it is not in it */
      position: null,
      closing: false,
      /** the gateway no longer lets the request be cancelled */
      preparing: false,
      /** `job` is the closing job */
      closingJob: false,
      /** from before a restart: there may be a lease already */
      lost: false,
      /** from before a restart: the gateway has not said yet whether it has the request */
      unasked: false,
      /** the grant is still to come; false for one that had its lease before a restart */
      granting: true,
      /** ms; when `job` was tracked, for one from before a restart */
      since: null,
      /** ms; since when the gateway does not list the lease from before a restart */
      missingSince: null,
      /** resolves on the grant, rejects with the reason when there will be none */
      granted: createNews(),
      /** what emulator_close may say */
      closed: createNews(),
      /** ends every wait for the sake of the agent once it has the hold no more */
      nudge: new AbortController(),
    };
  }

  function begin(call, android) {
    const { workspace, agent, taskId = null, sessionKey = null, runId = null } = call;
    const owner = { workspace, agent, taskId, sessionKey, runId, externalId: `bx-${randomUUID()}` };
    // before the request is sent: whatever happens then, the job knows its id
    const hold = createHold(owner, android, track(owner, android, `queue ${android}`));
    hold.heldBack = [...line].some((h) => h.heldBack || h.unasked);
    dropPast(hold.key);
    holds.set(hold.key, hold);
    line.add(hold);
    run(hold);
    return hold;
  }

  /** The agent is here: a wake for its ended emulator has nothing to tell any more. */
  function dropPast(key) {
    if (past.has(key)) ctx.withdrawWake(wakeKey(past.get(key)));
    past.delete(key);
  }

  /** `model` keeps the version: a closing job needs it to name the same request again. */
  const track = (owner, android, what) => ctx.jobs.track({ ...owner, model: android, label: `${LABEL}${what}` });
  /**
   * Bridex takes a running job of a task for something that will wake its agent,
   * and then does not resume a task that was left undone. Only the queue job
   * wakes; so the jobs after it name no task and no run.
   */
  const trackQuiet = (hold, what) => track({ ...hold.owner, taskId: null, runId: null }, hold.android, what);

  function run(hold) {
    follow(hold)
      .finally(() => leaveLine(hold))
      .then(() => watch(hold))
      .catch((e) => ctx.log.error(`emulators: lost track of ${hold.owner.externalId}: ${e.message}`));
  }

  /** Take over what the plugin left when it was stopped or the server crashed. */
  function adopt() {
    const jobs = ctx.jobs.pending().filter((j) => j.label.startsWith(LABEL));
    jobs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const idsOf = (kind) => new Set(jobs.filter((j) => j.label.startsWith(LABEL + kind)).map((j) => j.externalId));
    const queued = idsOf("queue");
    const closing = idsOf("closing");
    const adopted = [];
    for (const { id, workspace, agent, taskId, sessionKey, runId, externalId, model, label, createdAt } of jobs) {
      const kind = label.slice(LABEL.length).split(" ")[0];
      // A crash came between two jobs of one id. The closing job goes first; of
      // the others the queue job, because its agent may not have been woken.
      if ((kind === "queue" && closing.has(externalId)) || (kind === "lease" && queued.has(externalId))) {
        ctx.jobs.settle(id, { status: "succeeded", result: "taken over by the other job of this emulator after a restart" });
        continue;
      }
      const hold = createHold({ workspace, agent, taskId, sessionKey, runId, externalId }, model, id);
      hold.lost = true;
      hold.since = Date.parse(createdAt);
      if (kind === "lease") Object.assign(hold, { granting: false, inUse: true });
      else {
        hold.unasked = true;
        line.add(hold);
      }
      if (kind === "closing") {
        Object.assign(hold, { closing: true, closingJob: true });
        hold.nudge.abort();
      } else holds.set(hold.key, hold);
      adopted.push(hold);
    }
    adopted.forEach(run);
  }

  /** Send the request and stay with it until it is granted, over, or given back. */
  async function follow(hold) {
    for (let misses = 0; !shutdown.aborted; ) {
      let rival;
      try {
        if (hold.lost && (await recover(hold))) return;
        if (hold.closing && hold.lease) {
          await release(hold.lease);
          return withdrawn(hold);
        }
        if (hold.lease) return isCurrent(hold) ? grant(hold) : undefined; // the agent may have closed it meanwhile
        if (hold.unasked) await myTurnToAsk(hold, waitSignal(hold));
        if (hold.heldBack) {
          if (hold.closing) return withdrawn(hold); // the gateway knows nothing of it
          await myTurn(hold, waitSignal(hold));
          hold.heldBack = false;
        }
        rival = rivalOf(hold);
        const request = await nextStep(hold);
        if (shutdown.aborted) return; // the next run of the plugin asks again
        misses = 0;
        asked(hold);
        hold.request = request.id;
        hold.position = request.queuePosition ?? null;
        if (request.state === "granted") {
          hold.lease = request.lease.id;
          leaveLine(hold);
        } else if (request.state === "failed") return await fail(hold, request.error);
        else if (request.state === "cancelled") return await fail(hold, new Error("The emulator pool cancelled the request."));
        else if (hold.preparing) closeLater(hold);
      } catch (e) {
        if (shutdown.aborted) return;
        if (e.code === "ABORTED") continue; // emulator_close ended the wait
        if (hold.lease && !hold.closing) {
          // granted, but Bridex could not note it down
          ctx.log.error(`emulators: could not hand over ${hold.owner.externalId}: ${e.message}`);
          await pause(Math.min(LONGEST_PAUSE_MS, 500 * 2 ** ++misses), waitSignal(hold));
          continue;
        }
        // The rival may be over by now, but it was there when the gateway said no.
        // Without one it is the limit of the instance.
        if (e.code === "REQUESTER_ALREADY_LEASED" && !hold.closing && (rival || rivalOf(hold))) {
          hold.heldBack = true;
          hold.unasked = false;
          lineMoved();
          continue;
        }
        // a lease from before the restart is not given up because we cannot ask for it
        if (!isPassing(e) && (hold.granting || hold.closing)) {
          // refused, so the request may still be there; its lease ends by itself
          if ((hold.request || hold.lost) && !isGone(e)) hold.closed.resolve("later");
          return await fail(hold, e);
        }
        misses++;
        if (hold.closing) closeLater(hold);
        // a lease that is not listed is settled within a minute: worth the wait
        if (misses >= TELL_AFTER && !hold.request && e.code !== "LEASE_NOT_LISTED") {
          const told = hold.granted;
          hold.granted = createNews();
          if (!hold.granting) told.reject(new Error(`${e.message} The plugin was restarted and must find your emulator again. Call emulator_open again in a few minutes.`));
          else told.reject(new Error(`${e.message} Your request is kept and sent again. End your run: you will be woken when there is an emulator, or when there will be none. To give the request up, call emulator_close.`));
        }
        // emulator_close need not wait for the next attempt
        await pause(Math.min(LONGEST_PAUSE_MS, 500 * 2 ** misses), waitSignal(hold));
      }
    }
  }

  /**
   * Find out what became of a hold from before a restart.
   * @returns {Promise<boolean>} is that all; else there is a lease to hand over or give back, or the request is to be sent again
   */
  async function recover(hold) {
    let lease = (await gateway.leases({ signal: shutdown })).find((l) => l.runId === hold.owner.externalId);
    // granted while nobody listened: the agent gets the whole time the wake promises
    if (lease && hold.granting && !hold.closing)
      await gateway.renew(lease.id, IDLE_MS, { signal: shutdown }).catch((e) => {
        if (!isGone(e)) throw e;
        lease = undefined;
      });
    if (shutdown.aborted) return true;
    if (!lease && !hold.granting) {
      hold.missingSince ??= clock.now();
      if (clock.now() - hold.missingSince < REBUILD_MS) throw new GatewayError(0, "LEASE_NOT_LISTED");
    }
    hold.lost = false;
    if (lease) {
      hold.lease = lease.id;
      leaveLine(hold);
      if (hold.closing || hold.granting) return false;
      hold.granted.resolve();
      return true;
    }
    if (!hold.granting) {
      lapsed(hold, "the lease ended");
      return true;
    }
    if (clock.now() - hold.since <= STALE_MS) return false;
    await takeBack(hold);
    await fail(hold, new Error("It is more than 2 hours old and was given up when the plugin was restarted."));
    return true;
  }

  /**
   * End a request whose id is not known any more; the same request sent again
   * gives it. Left alone it would keep the only place of this instance in the
   * queue. Tried once: what is granted all the same ends by itself.
   */
  async function takeBack(hold) {
    try {
      const { id, state, lease } = await gateway.requestLease(hold.wish, { signal: shutdown });
      if (state === "granted") await gateway.release(lease.id);
      else if (state !== "failed" && state !== "cancelled") await gateway.cancelRequest(id);
    } catch (e) {
      if (!shutdown.aborted) ctx.log.warn(`emulators: could not withdraw the old request ${hold.owner.externalId}: ${e.message}`);
    }
  }

  async function nextStep(hold) {
    // the same id gives the same request, so a lost answer is asked for again
    if (!hold.request) return gateway.requestLease(hold.wish, { signal: shutdown });
    if (!hold.closing) return gateway.waitRequest(hold.request, { signal: waitSignal(hold) });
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

  const wakeKey = ({ owner }) => ({ workspace: owner.workspace, agent: owner.agent, key: `emulators:${owner.externalId}` });

  /** Tell the outcome to an agent that ended its run; a call that waits tells it by itself. */
  function wake(hold, prompt) {
    if (hold.waiting) return;
    try {
      ctx.wakeAgent({ ...wakeKey(hold), prompt, ...(hold.sessionKey === null ? {} : { sessionKey: hold.sessionKey }) });
    } catch (e) {
      ctx.log.error(`emulators: could not wake ${labelOf(hold.owner)}: ${e.message}`);
    }
  }

  // The new job first, then the wake, then the end of the old job: a crash in
  // between may repeat a wake, but loses neither the wake nor the emulator.
  function grant(hold) {
    const queued = hold.job;
    hold.job = trackQuiet(hold, `lease ${hold.android}`);
    wake(hold, `Your Android ${hold.android} emulator is ready. Call emulator_open now to get its command and go on with your check. If you do not, the emulator goes back to the pool in 10 minutes. If you no longer need it, call emulator_close.`);
    try {
      ctx.jobs.settle(queued, { status: "succeeded", result: "an emulator was given out" });
    } catch (e) {
      // as after a crash here: the next start of the plugin ends one of the two jobs
      ctx.log.error(`emulators: could not end the queue job of ${hold.owner.externalId}: ${e.message}`);
    }
    hold.granted.resolve();
  }

  /** There will be no emulator; for a hold that is closing this is what it wants. */
  async function fail(hold, error) {
    if (hold.closing) return withdrawn(hold);
    const reason = await explained(hold, error);
    if (shutdown.aborted) return; // the next run of the plugin hears it again
    // the agent may have closed while the versions were read
    if (hold.closing) return withdrawn(hold);
    wake(hold, `Your request for an Android ${hold.android} emulator ended without one. ${reason} You are no longer in the queue. If you still need an emulator, call emulator_open again.`);
    ctx.jobs.settle(hold.job, { status: "failed", error: reason });
    forget(hold);
    hold.granted.reject(new Error(reason));
  }

  /** The gateway cannot end it yet. A job of its own says that whatever is still granted goes back. */
  function closeLater(hold) {
    if (!hold.closingJob) {
      const queued = hold.job;
      hold.job = trackQuiet(hold, "closing");
      hold.closingJob = true;
      ctx.jobs.settle(queued, { status: "succeeded", result: "closed by the agent" });
    }
    hold.closed.resolve("later");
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
    ctx.withdrawWake(wakeKey(hold));
    ctx.jobs.settle(hold.job, outcome);
    forget(hold);
  }

  /** The lease ended by itself. A wake that has not started stays: the agent was promised one, and gets a new emulator. */
  function lapsed(hold, result) {
    ctx.jobs.settle(hold.job, { status: "succeeded", result });
    if (isCurrent(hold)) past.set(hold.key, hold);
    forget(hold);
    hold.granted.resolve();
    hold.closed.resolve("ended");
  }

  /**
   * The lease as the gateway has it; "gone" only when it has really ended. A
   * gateway that has just started finds no lease whose computer has not reported
   * yet. Only the calls that need that computer tell this (503) from an end (404).
   */
  async function readLease(hold, signal) {
    try {
      return await gateway.lease(hold.lease, { signal });
    } catch (e) {
      if (!isGone(e)) throw e;
    }
    const left = hold.until === null ? IDLE_MS : hold.until - clock.now();
    await gateway.renew(hold.lease, Math.max(1000, Math.min(IDLE_MS, left)), { signal });
    throw new GatewayError(503, "WORKER_UNREACHABLE"); // it is there, only not to be read yet
  }

  /** Learn when the time with this emulator is over; the gateway has the time of the grant. */
  async function learnUntil(hold, signal) {
    const { createdAt, expiresAt } = await readLease(hold, signal);
    const until = Date.parse(createdAt) + LIFE_MS;
    const idleUntil = Date.parse(expiresAt);
    if (Number.isNaN(until) || Number.isNaN(idleUntil)) throw new GatewayError(200, "BAD_ANSWER");
    Object.assign(hold, { until, idleUntil });
  }

  /** Why the agent has the emulator no more, or null while it has it. At the time limit it is taken back here. */
  async function endOf(hold) {
    try {
      if (hold.until === null || clock.now() < hold.until) await learnUntil(hold, shutdown);
      if (clock.now() < hold.until) return null;
      return (await release(hold.lease)) ? "the time limit was reached" : "the lease ended";
    } catch (e) {
      if (isGone(e)) return "the lease ended";
      throw e;
    }
  }

  /** Stay with a lease until it ends or the agent closes it. */
  async function watch(hold) {
    for (let misses = 0; hold.lease && isCurrent(hold) && !shutdown.aborted; ) {
      let ms;
      try {
        const end = await endOf(hold);
        if (end)
          return await locked(hold.key, shutdown, () => {
            // a call of the agent may have found out first
            if (isCurrent(hold)) lapsed(hold, end);
          });
        misses = 0;
        ms = Math.min(LOOK_MS, hold.until - clock.now());
      } catch {
        ms = Math.min(LONGEST_PAUSE_MS, 500 * 2 ** ++misses);
      }
      await pause(ms, waitSignal(hold));
    }
  }

  /**
   * A fresh key to the emulator of a hold, and ten more minutes.
   * @returns {Promise<object | null>} null when the lease has ended
   */
  async function access(hold, signal) {
    const { lease } = hold;
    try {
      if (hold.until === null) await learnUntil(hold, signal);
      const left = hold.until - clock.now();
      if (left <= 0) {
        await release(lease);
        return null;
      }
      await gateway.renew(lease, Math.min(IDLE_MS, left), { signal });
      const key = await gateway.handover(lease, { signal });
      hold.inUse = true;
      // it has what the wake would tell
      ctx.withdrawWake(wakeKey(hold));
      return { android: hold.android, leftMs: hold.until - clock.now(), access: { url: gateway.url, lease, key, until: new Date(hold.until).toISOString() } };
    } catch (e) {
      if (isGone(e)) return null;
      // a command of the agent may be at work there, and a restart keeps emulators
      if (hold.inUse || shutdown.aborted) throw e;
      return giveUp(hold, e);
    }
  }

  /**
   * What the agent has now, after a look at the gateway; changes nothing there
   * but takes an emulator back whose time is over.
   * @returns {Promise<{ state: "none" | "ended" | "searching" | "waiting" | "held", hold?: object }>}
   */
  const look = (call, signal) =>
    locked(keyOf(call), signal, async () => {
      const hold = holds.get(keyOf(call));
      if (!hold) return { state: "none" };
      // after a restart the lease of an emulator in use must be found first
      if (!hold.lease) return { state: hold.granting ? "waiting" : "searching", hold };
      const end = await orAborted(endOf(hold), signal).catch((e) => {
        if (e.code === "ABORTED") throw e;
        throw new Error(`${e.message} So it is not known whether you still have your Android ${hold.android} emulator. Try again in a minute.`);
      });
      if (!end) return { state: "held", hold };
      // the lease may have been noticed as gone in the meantime
      if (isCurrent(hold)) lapsed(hold, end);
      return { state: "ended", hold };
    });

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

  adopt();

  // -- the tools ------------------------------------------------------------

  return {
    /**
     * @param {{ workspace: string, agent: string }} call
     * @param {string} [wanted] Android version
     * @returns {Promise<{ android: string, leftMs: number, access: object } | { android: string, waiting: ReturnType<typeof standing> }>}
     */
    open: (call, wanted) =>
      limited(async (signal, waiting) => {
        const key = keyOf(call);
        for (;;) {
          const step = await locked(key, signal, async () => {
            const hold = holds.get(key);
            if (!hold) return { hold: begin(call, wanted ?? past.get(key)?.android ?? (await defaultVersion(signal))) };
            const other = wanted !== undefined && wanted !== hold.android;
            if (!hold.lease) {
              if (other) throw new Error(`You already wait for an Android ${hold.android} emulator. Call emulator_close first, then ask for Android ${wanted}.`);
              return { hold };
            }
            if (other) {
              const there = await readLease(hold, signal).catch((e) => {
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
          const { hold } = step;
          hold.sessionKey = call.sessionKey ?? null;
          hold.waiting++;
          try {
            await orAborted(hold.granted.promise, waiting);
            hold.waiting--;
          } catch (e) {
            hold.waiting--;
            if (e.code !== "ABORTED" || signal.aborted) throw e;
            // the grant may have come in the same moment
            if (!hold.lease) return { android: hold.android, waiting: standing(hold) };
          }
        }
      }),

    /** @returns {Promise<"nothing" | "now" | "later" | "ended">} "later": it goes back as soon as the gateway allows */
    close: (call) =>
      limited((signal) =>
        locked(keyOf(call), signal, async () => {
          const hold = holds.get(keyOf(call));
          if (!hold) {
            dropPast(keyOf(call));
            return "nothing";
          }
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
          return orAborted(hold.closed.promise, signal);
        }),
      ),

    /** @returns {Promise<{ state: string, android?: string, waiting?: ReturnType<typeof standing>, idleMs?: number, leftMs?: number, until?: string }>} */
    status: (call) =>
      limited(async (signal) => {
        const { state, hold } = await look(call, signal);
        if (state === "none") return { state };
        const { android } = hold;
        if (state === "waiting") return { state, android, waiting: standing(hold) };
        if (state !== "held") return { state, android };
        const now = clock.now();
        return { state, android, idleMs: Math.min(hold.idleUntil, hold.until) - now, leftMs: hold.until - now, until: new Date(hold.until).toISOString() };
      }),

    /**
     * Turn the screen by a quarter. The key of the agent may not do that. The
     * lock is not held meanwhile: emulator_close need not wait for it.
     * @returns {Promise<{ state: string, android?: string }>} turned when the state is "held"
     */
    rotate: (call) =>
      limited(async (signal) => {
        const { state, hold } = await look(call, signal);
        if (state !== "held") return { state, android: hold?.android };
        let result;
        try {
          result = await gateway.exec(hold.lease, { tool: "adb", args: ["emu", "rotate"] }, { signal });
        } catch (e) {
          if (e.code === "ABORTED") throw e;
          if (["EXEC_LEASE_ENDED", "UNKNOWN_LEASE"].includes(e.code)) throw new Error(`${e.message} Call emulator_open to get a new one.`);
          // refused before it began, unlike a connection or a stream that broke off
          const refused = e.status >= 400 && e.code !== "BAD_ANSWER";
          if (!refused) throw new Error(`${e.message} The screen may have turned or not: look at a screenshot before you try again.`);
          throw new Error(`${e.message} The screen was not turned.${isPassing(e) ? " Try again in a minute." : ""}`);
        }
        if (result.exitCode !== 0) throw new Error(`The screen was not turned: the command ended with exit code ${result.exitCode}.`);
        // adb succeeds whatever the console of the emulator answers
        if (/^KO\b/m.test(result.stdout)) throw new Error("The screen was not turned: the emulator refused the command.");
        return { state, android: hold.android };
      }),
  };
}
