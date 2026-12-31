/**
 * The connector: runs next to the agent, brings `adb` to its emulator and runs
 * its command. The connect command (command.mjs) downloads this one file, so it
 * may import `node:` modules only.
 */
import { realpathSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

/** Time as the parts below use it; the tests pass their own. */
const SYSTEM_CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  clearInterval: (id) => clearInterval(id),
};

// -- tunnel -----------------------------------------------------------------

/** One binary WebSocket message per frame: tag, 4-byte connection number, payload. */
const HELLO = 0x01;
const OPEN = 0x02;
const DATA = 0x03;
const CREDIT = 0x04;
const END = 0x05;
const RESET = 0x06;
const READY = 0x81;
const REFUSED = 0x82;

const HEAD_BYTES = 5;
const DATA_BYTES = 65_536;
const WINDOW_BYTES = 262_144;
const ADB_PORT = { kind: "emulator", emulatorPort: "adb" };

const LEASE_OVER = 4001;
const NOT_ALLOWED = 4003;

export const TUNNEL_TIMES = {
  /** without a tunnel for this long, it is given up */
  giveUpMs: 60_000,
  /** one attempt, until the worker says READY */
  attemptMs: 15_000,
  /** one question about the lease */
  checkMs: 10_000,
  /** the first pause between attempts; each next one is twice as long */
  pauseMs: 500,
  maxPauseMs: 8_000,
};

function frame(tag, connection, payload = Buffer.alloc(0)) {
  const bytes = Buffer.allocUnsafe(HEAD_BYTES + payload.length);
  bytes[0] = tag;
  bytes.writeUInt32BE(connection, 1);
  bytes.set(payload, HEAD_BYTES);
  return bytes;
}

const json = (value) => Buffer.from(JSON.stringify(value));

function credit(count) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(count);
  return bytes;
}

/** The code in a REFUSED frame. The text beside it is the gateway's own and is not passed on. */
function refusalCode(payload) {
  try {
    const { code } = JSON.parse(payload.toString());
    return /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : "";
  } catch {
    return "";
  }
}

/**
 * A port on this computer that leads to the `adb` port of the leased emulator.
 *
 * An `adb` server keeps one connection per device, so there is one at a time: a
 * new one takes the place of the one before. One that comes while the tunnel is
 * down waits for it; one that was open when the tunnel dropped is closed,
 * because the worker has forgotten it.
 *
 * @param {object} options
 * @param {string} options.url address of the gateway
 * @param {string} options.lease
 * @param {string} options.key the one-device key
 * @param {typeof SYSTEM_CLOCK} [options.clock]
 * @param {Partial<typeof TUNNEL_TIMES>} [options.times]
 * @returns {Promise<{
 *   port: number,
 *   ready: Promise<boolean>,
 *   ended: Promise<{ code: "LEASE_ENDED" | "REFUSED" | "PROTOCOL" | "UNREACHABLE" | "CLOSED", message: string }>,
 *   close(): Promise<void>,
 * }>} `ready`: true once the tunnel is open for the first time, false when it
 *   ended before. `ended`: why there will be no tunnel any more. Neither rejects.
 */
export async function createTunnel({ url, lease, key, clock = SYSTEM_CLOCK, times = {} }) {
  const { giveUpMs, attemptMs, checkMs, pauseMs, maxPauseMs } = { ...TUNNEL_TIMES, ...times };
  const leaseUrl = `${url.replace(/\/+$/, "")}/v1/leases/${encodeURIComponent(lease)}`;
  const headers = { Authorization: `Bearer ${key}` };

  /** The WebSocket in use: `{ socket, up, timer }`; `up` after READY. */
  let link = null;
  /** The local connection: `{ socket, id, sendCredit, window, unsent }`; `id` is 0 until it is open at the worker. */
  let local = null;
  let lastId = 0;
  let over = false;
  let pause = pauseMs;
  let pauseTimer;
  let giveUpTimer;
  let check = null;

  const ready = Promise.withResolvers();
  const ended = Promise.withResolvers();

  const send = (...parts) => {
    if (link?.up) link.socket.send(frame(...parts));
  };

  // -- the local side

  const server = createServer((socket) => {
    if (over) return void socket.destroy();
    if (local) {
      if (local.id) send(RESET, local.id);
      dropLocal();
    }
    const mine = { socket, id: 0, sendCredit: 0, window: 0, unsent: null };
    local = mine;
    socket.setNoDelay(true);
    socket.on("error", () => {}); // "close" follows
    socket.on("close", () => {
      if (local !== mine) return;
      if (mine.id) send(RESET, mine.id);
      local = null;
    });
    socket.on("data", (bytes) => {
      if (local !== mine) return;
      mine.unsent = bytes;
      socket.pause(); // no more until these are gone
      pump();
    });
    if (link?.up) openLocal();
  });

  function dropLocal() {
    const { socket } = local;
    local = null;
    socket.destroy();
  }

  function openLocal() {
    local.id = lastId += 2;
    local.sendCredit = WINDOW_BYTES;
    local.window = WINDOW_BYTES;
    send(OPEN, local.id, json(ADB_PORT));
    pump();
  }

  /** Send what the local side gave, as far as the worker's credit goes. */
  function pump() {
    while (local.unsent && local.sendCredit > 0) {
      const count = Math.min(local.unsent.length, DATA_BYTES, local.sendCredit);
      send(DATA, local.id, local.unsent.subarray(0, count));
      local.sendCredit -= count;
      local.unsent = count < local.unsent.length ? local.unsent.subarray(count) : null;
    }
    if (!local.unsent) local.socket.resume();
  }

  // -- the worker's side

  /** @returns {boolean} false when the frame is not as the protocol says */
  function receive(data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < HEAD_BYTES || data.byteLength > HEAD_BYTES + DATA_BYTES) return false;
    const bytes = Buffer.from(data);
    const tag = bytes[0];
    const id = bytes.readUInt32BE(1);
    const payload = bytes.subarray(HEAD_BYTES);
    if (tag === READY) {
      opened();
      return true;
    }
    if (tag === REFUSED) {
      finish("REFUSED", `The emulator pool refused the connection to the emulator${refusalCode(payload)}.`);
      return true;
    }
    if (![DATA, CREDIT, END, RESET].includes(tag) || (tag === CREDIT && payload.length !== 4)) return false;
    // a late frame of a connection that is closed on this side
    if (!local?.id || id !== local.id) return true;
    const mine = local;
    if (tag === DATA) {
      if (payload.length > mine.window) return false;
      mine.window -= payload.length;
      if (payload.length === 0 || mine.socket.writableEnded) return true;
      mine.socket.write(payload, (error) => {
        if (error || local !== mine) return;
        mine.window += payload.length;
        send(CREDIT, mine.id, credit(payload.length));
      });
    } else if (tag === CREDIT) {
      mine.sendCredit += payload.readUInt32BE();
      pump();
    } else if (tag === END) {
      // what came before it still goes out; the "close" that follows sends RESET
      mine.socket.end(() => mine.socket.destroy());
    } else {
      dropLocal();
    }
    return true;
  }

  function opened() {
    if (link.up) return;
    link.up = true;
    clock.clearTimeout(link.timer);
    clock.clearTimeout(giveUpTimer);
    giveUpTimer = undefined;
    pause = pauseMs;
    ready.resolve(true);
    if (local) openLocal();
  }

  // -- the WebSocket

  /** Runs from the first attempt or the drop until READY, across all attempts. */
  function limitOutage() {
    giveUpTimer ??= clock.setTimeout(
      () => finish("UNREACHABLE", `There was no connection to the emulator for ${Math.round(giveUpMs / 1000)} seconds.`),
      giveUpMs,
    );
  }

  function connect() {
    limitOutage();
    const socket = new WebSocket(`${leaseUrl.replace(/^http/, "ws")}/tunnel`, { headers });
    const mine = { socket, up: false, timer: clock.setTimeout(() => dropped(mine), attemptMs) };
    link = mine;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (link === mine) socket.send(frame(HELLO, 0, json({ tunnels: [ADB_PORT] })));
    });
    socket.addEventListener("message", ({ data }) => {
      if (link !== mine || receive(data)) return;
      finish("PROTOCOL", "The emulator pool sent something this connector does not understand.");
    });
    // some versions of Node send no "close" when the upgrade fails
    socket.addEventListener("error", () => dropped(mine));
    socket.addEventListener("close", ({ code }) => dropped(mine, code));
  }

  function dropped(which, code) {
    if (link !== which) return;
    hangUp();
    if (local?.id) dropLocal();
    if (code === LEASE_OVER) return leaseOver();
    if (code === NOT_ALLOWED) return finish("REFUSED", "The emulator pool no longer allows the connection to the emulator.");
    if (which.up) return again();
    // WebSocket does not tell the HTTP status of a failed upgrade
    leaseIsOver().then((yes) => {
      if (over) return;
      if (yes) leaseOver();
      else again();
    });
  }

  function hangUp() {
    if (!link) return;
    const { socket, timer } = link;
    link = null;
    clock.clearTimeout(timer);
    socket.close();
  }

  function again() {
    limitOutage();
    pauseTimer = clock.setTimeout(connect, pause);
    pause = Math.min(pause * 2, maxPauseMs);
  }

  /** Only a clear answer counts: a gateway that is away or restarts says nothing about the lease. */
  async function leaseIsOver() {
    check = new AbortController();
    const { signal } = check;
    const timer = clock.setTimeout(() => check.abort(), checkMs);
    try {
      const res = await fetch(leaseUrl, { headers, redirect: "manual", signal });
      await res.body?.cancel();
      return [401, 403, 404].includes(res.status);
    } catch {
      return false;
    } finally {
      clock.clearTimeout(timer);
    }
  }

  const leaseOver = () => finish("LEASE_ENDED", "The emulator has gone back to the pool.");

  function finish(code, message) {
    if (over) return;
    over = true;
    clock.clearTimeout(pauseTimer);
    clock.clearTimeout(giveUpTimer);
    check?.abort();
    hangUp();
    if (local) dropLocal();
    server.close();
    ready.resolve(false);
    ended.resolve({ code, message });
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const closed = new Promise((resolve) => server.once("close", resolve));
  connect();

  return {
    port,
    ready: ready.promise,
    ended: ended.promise,
    async close() {
      finish("CLOSED", "The connection to the emulator was closed.");
      await closed;
    },
  };
}

// -- adb and the session ----------------------------------------------------

const NOT_YET = "The emulator connector is not part of this version of the plugin yet.";

/** Path of an `adb` that runs here. */
export async function ensureAdb() {
  throw new Error(NOT_YET);
}

/** Run the agent's command with its emulator; gives the exit code. */
export async function runSession() {
  throw new Error(NOT_YET);
}

async function main() {
  try {
    process.exitCode = await runSession();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}

/** Started itself, maybe through a link, and not imported. */
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) await main();
