/**
 * The connector: runs next to the agent, brings `adb` to its emulator and runs
 * its command. The connect command (command.mjs) downloads this one file, so it
 * may import `node:` modules only.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as modes, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Time as the parts below use it; the tests pass their own. */
const SYSTEM_CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  clearInterval: (id) => clearInterval(id),
};

// -- the lease at the gateway -----------------------------------------------

const leaseAddress = ({ url, lease }) => `${url.replace(/\/+$/, "")}/v1/leases/${encodeURIComponent(lease)}`;

/** One call about the lease with its key; gives the HTTP status, or 0 without an answer. */
async function askLease(access, { clock, limitMs, signal, method = "GET", path = "", body }) {
  const late = new AbortController();
  const timer = clock.setTimeout(() => late.abort(), limitMs);
  try {
    const answer = await fetch(leaseAddress(access) + path, {
      method,
      headers: { Authorization: `Bearer ${access.key}`, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "manual",
      signal: signal ? AbortSignal.any([late.signal, signal]) : late.signal,
    });
    await answer.body?.cancel();
    return answer.status;
  } catch {
    return 0;
  } finally {
    clock.clearTimeout(timer);
  }
}

/**
 * The gateway does not know the lease or its key. For a lease that was alive
 * before, this is no proof of its end: for up to a minute after its own start
 * the gateway answers so, until the emulator's computer has reported to it.
 */
const isUnknown = (status) => status === 401 || status === 404;
const NOT_ALLOWED_STATUS = 403;
const GONE = "The emulator has gone back to the pool.";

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
  /** sent bytes that are not confirmed, and no frame at all: the connection is dead */
  silentMs: 60_000,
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
  const { giveUpMs, attemptMs, checkMs, silentMs, pauseMs, maxPauseMs } = { ...TUNNEL_TIMES, ...times };
  const access = { url, lease, key };

  /** The WebSocket in use: `{ socket, up, timer, silence }`; `up` after READY. */
  let link = null;
  /** The local connection: `{ socket, id, sendCredit, window, unsent }`; `id` is 0 until it is open at the worker. */
  let local = null;
  let lastId = 0;
  let over = false;
  /** there was a tunnel, so the lease was alive */
  let wasUp = false;
  /** the gateway's last word about the lease was that it does not know it */
  let unknown = false;
  let pause = pauseMs;
  let pauseTimer;
  let giveUpTimer;
  const check = new AbortController();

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
    stopListening();
    send(OPEN, local.id, json(ADB_PORT));
    pump();
  }

  /** Send what the local side gave, as far as the worker's credit goes. */
  function pump() {
    while (local.unsent && local.sendCredit > 0) {
      const count = Math.min(local.unsent.length, DATA_BYTES, local.sendCredit);
      send(DATA, local.id, local.unsent.subarray(0, count));
      local.sendCredit -= count;
      link.silence ??= listen(link);
      local.unsent = count < local.unsent.length ? local.unsent.subarray(count) : null;
    }
    if (!local.unsent) local.socket.resume();
  }

  // -- the worker's side

  /**
   * WebSocket tells nothing of a connection that died without a word. But the
   * worker confirms every DATA with CREDIT as soon as the device has taken it.
   */
  function listen(which) {
    return clock.setTimeout(() => {
      if (link === which && local?.id && local.sendCredit < WINDOW_BYTES) dropped(which);
    }, silentMs);
  }

  function stopListening() {
    clock.clearTimeout(link.silence);
    link.silence = undefined;
  }

  function heard() {
    stopListening();
    if (local?.id && local.sendCredit < WINDOW_BYTES) link.silence = listen(link);
  }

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
    wasUp = true;
    unknown = false;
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
    giveUpTimer ??= clock.setTimeout(() => {
      if (unknown) leaseOver();
      else finish("UNREACHABLE", `There was no connection to the emulator for ${Math.round(giveUpMs / 1000)} seconds.`);
    }, giveUpMs);
  }

  function connect() {
    limitOutage();
    const socket = new WebSocket(`${leaseAddress(access).replace(/^http/, "ws")}/tunnel`, { headers: { Authorization: `Bearer ${key}` } });
    const mine = { socket, up: false, timer: clock.setTimeout(() => dropped(mine), attemptMs) };
    link = mine;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (link === mine) socket.send(frame(HELLO, 0, json({ tunnels: [ADB_PORT] })));
    });
    socket.addEventListener("message", ({ data }) => {
      if (link !== mine) return;
      if (!receive(data)) finish("PROTOCOL", "The emulator pool sent something this connector does not understand.");
      else if (link === mine) heard();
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
    askLease(access, { clock, limitMs: checkMs, signal: check.signal }).then((status) => {
      if (over) return;
      unknown = isUnknown(status);
      if (status === NOT_ALLOWED_STATUS || (unknown && !wasUp)) leaseOver();
      else again();
    });
  }

  function hangUp() {
    if (!link) return;
    const { socket, timer, silence } = link;
    link = null;
    clock.clearTimeout(timer);
    clock.clearTimeout(silence);
    socket.close();
  }

  function again() {
    limitOutage();
    pauseTimer = clock.setTimeout(connect, pause);
    pause = Math.min(pause * 2, maxPauseMs);
  }

  const leaseOver = () => finish("LEASE_ENDED", GONE);

  function finish(code, message) {
    if (over) return;
    over = true;
    clock.clearTimeout(pauseTimer);
    clock.clearTimeout(giveUpTimer);
    check.abort();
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

// -- adb --------------------------------------------------------------------

const DEBIAN = "https://snapshot.debian.org/archive/debian/20261215T000000Z/";

/** Debian packages: `adb` and the libraries a plain image lacks. */
const debian = (triplet, files) => ({
  files: files.map(([path, sha256]) => ({ url: DEBIAN + path.replaceAll("+", "%2B"), sha256 })),
  tool: "dpkg-deb",
  unpack: (archive, dir) => ["-x", archive, dir],
  adb: "usr/lib/android-sdk/platform-tools/adb",
  libraries: [`usr/lib/${triplet}/android`, `usr/lib/${triplet}`],
});

const MACOS = {
  files: [
    {
      url: "https://dl.google.com/android/repository/platform-tools_r37.0.4-darwin.zip",
      sha256: "afc79bd65189cd57bbd55ee86cecbf5ceac7df986eb44c089fe20b2797112045",
    },
  ],
  tool: "unzip",
  unpack: (archive, dir) => ["-q", archive, "platform-tools/adb", "-d", dir],
  adb: "platform-tools/adb",
  libraries: [],
};

/** What to download where `PATH` has no `adb` that runs, by platform and processor. */
export const ADB_PINS = {
  "linux-arm64": debian("aarch64-linux-gnu", [
    ["pool/main/a/android-platform-tools/adb_29.0.6-28_arm64.deb", "878e7c045cc921acefb7634fda4d6042eec5c7a69b7fb62cb89d23979030daf1"],
    ["pool/main/a/android-platform-tools/android-liblog_29.0.6-28_arm64.deb", "d21c4868a3118dd24feb5b7f82b7e1eaaf3c85544a1f26cd94fb0f9d9def9108"],
    ["pool/main/a/android-platform-tools/android-libbase_29.0.6-28_arm64.deb", "cae49d095f25ab9fbadf2c062123885e87ac5bf861e2ab415510e5b60575decd"],
    ["pool/main/a/android-platform-tools/android-libcutils_29.0.6-28_arm64.deb", "ac1565d9f4b4c1c8a3e50d577e785086856c8928089e0bb857adb9a5c52e4839"],
    ["pool/main/a/android-platform-external-boringssl/android-libboringssl_13.0.0+r24-2_arm64.deb", "b7604d234939abbd7bf4eecd3f857dfbe018bf62c60c50690fb09abb762503fc"],
    ["pool/main/libb/libbsd/libbsd0_0.11.7-2_arm64.deb", "ef00f132ddd268ee67d756998723ee18543db27ab34930c0a9f1cff75cf55382"],
    ["pool/main/libm/libmd/libmd0_1.0.4-2_arm64.deb", "99a8c7dd591fae9fb37d8bf8dfdffa850e207fa405b3198c5b24711a5f972381"],
    ["pool/main/libu/libusb-1.0/libusb-1.0-0_1.0.26-1_arm64.deb", "e0648086b231c9204514d31480d517cb1b51e301ac39e69335a67d01ec785608"],
  ]),
  "linux-x64": debian("x86_64-linux-gnu", [
    ["pool/main/a/android-platform-tools/adb_29.0.6-28_amd64.deb", "a12693b0fab2edd8389017ce4589f59d11770dcdb585f090f3eff26f4a7d2dbc"],
    ["pool/main/a/android-platform-tools/android-liblog_29.0.6-28_amd64.deb", "d495761ec2dc87070f6ac75c771d221d05e2be387cbaeab7e7c7fcd740ce4ce2"],
    ["pool/main/a/android-platform-tools/android-libbase_29.0.6-28_amd64.deb", "c651582c9beb229b6a4581eef5d03796293aa2da3b602eafc5427b198060819f"],
    ["pool/main/a/android-platform-tools/android-libcutils_29.0.6-28_amd64.deb", "12ac0a99beb683269d77af09bf80ddd7b8c428fda442c05070ea3ff50429718c"],
    ["pool/main/a/android-platform-external-boringssl/android-libboringssl_13.0.0+r24-2_amd64.deb", "638b90834022a5dfe46c13778481d1d22b9b54eabee26a7bddf83253c14c009b"],
    ["pool/main/libb/libbsd/libbsd0_0.11.7-2_amd64.deb", "bb31cc8b40f962a85b2cec970f7f79cc704a1ae4bad24257a822055404b2c60b"],
    ["pool/main/libm/libmd/libmd0_1.0.4-2_amd64.deb", "03539fd30c509e27101d13a56e52eda9062bdf1aefe337c07ab56def25a13eab"],
    ["pool/main/libu/libusb-1.0/libusb-1.0-0_1.0.26-1_amd64.deb", "0a8a6c4a7d944538f2820cbde2a313f2fe6f94c21ffece9e6f372fc2ab8072e1"],
  ]),
  "darwin-arm64": MACOS,
  "darwin-x64": MACOS,
};

export const ADB_TIMES = {
  /** until `adb version` has answered */
  answerMs: 5_000,
  /** one attempt at one file */
  downloadMs: 120_000,
  /** before a failed download is tried again */
  pauseMs: 1_000,
  /** one archive */
  unpackMs: 60_000,
  /** a temporary folder this old was left behind by a run that was killed */
  leftoverMs: 60 * 60_000,
};
const DOWNLOAD_ATTEMPTS = 3;
const UNFINISHED = "adb-new-";
const USE_PATH = "Put adb (Android platform-tools) into PATH.";

/** Run a program; gives its output, or null when it fails or takes too long. */
const output = (file, args, { env, timeout, signal }) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { env, timeout, signal, killSignal: "SIGKILL" }, (error, stdout) => resolve(error ? null : stdout));
    } catch {
      resolve(null); // Node throws some errors of the start, such as ENOEXEC for a program of another processor
    }
  });

/** The programs of that name in `PATH`, in its order. */
function inPath(name, env) {
  const files = (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, name));
  return files.filter((file) => {
    try {
      accessSync(file, modes.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/** One pinned file, or an error with a text of its own. */
async function download({ url, sha256 }, { signal, clock, downloadMs, pauseMs }) {
  const name = basename(new URL(url).pathname);
  let bytes;
  for (let attempt = 1; !bytes; attempt++) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(downloadMs)]) });
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      bytes = Buffer.from(await answer.arrayBuffer());
    } catch {
      if (signal.aborted || attempt === DOWNLOAD_ATTEMPTS) throw new Error(`Cannot download adb (${name}). ${USE_PATH}`);
      await new Promise((resolve) => clock.setTimeout(resolve, pauseMs));
    }
  }
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`The downloaded ${name} has a wrong SHA-256. ${USE_PATH}`);
  }
  return bytes;
}

/** The connector's folder in the user's cache; for this user only. */
async function cacheFolder(env) {
  const dir = join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "bridex-emulators");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error("not a folder");
    await chmod(dir, 0o700);
  } catch {
    throw new Error(`Cannot use the folder ${dir}. ${USE_PATH}`);
  }
  return dir;
}

async function removeLeftovers(cache, before) {
  for (const name of await readdir(cache)) {
    if (!name.startsWith(UNFINISHED)) continue;
    const path = join(cache, name);
    const info = await lstat(path).catch(() => null); // another run may have removed it
    if (info && info.mtimeMs < before) await rm(path, { recursive: true, force: true });
  }
}

/**
 * An `adb` that runs here: the one of `PATH`, else the pinned one from the
 * cache, which is filled first when needed.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] for `PATH`, the cache folder and the programs started here
 * @param {string} [options.system] `<platform>-<processor>` as Node names them
 * @param {typeof ADB_PINS} [options.pins]
 * @param {typeof SYSTEM_CLOCK} [options.clock]
 * @param {Partial<typeof ADB_TIMES>} [options.times]
 * @param {AbortSignal} [options.signal] ends the search early, with some error
 * @returns {Promise<{ path: string, env: Record<string, string> }>} `env`: what
 *   this `adb` needs in its environment; not for the agent's command
 */
export async function ensureAdb({
  env = process.env,
  system = `${process.platform}-${process.arch}`,
  pins = ADB_PINS,
  clock = SYSTEM_CLOCK,
  times = {},
  signal = new AbortController().signal,
} = {}) {
  const { answerMs, downloadMs, pauseMs, unpackMs, leftoverMs } = { ...ADB_TIMES, ...times };
  const answers = async (adb) => {
    const text = await output(adb.path, ["version"], { env: { ...env, ...adb.env }, timeout: answerMs, signal });
    return text?.includes("Android Debug Bridge") ?? false;
  };

  for (const path of inPath("adb", env)) {
    const adb = { path, env: {} };
    if (await answers(adb)) return adb;
  }

  const pin = Object.hasOwn(pins, system) ? pins[system] : null;
  if (!pin) throw new Error(`There is no adb for this system (${system}) to download. ${USE_PATH}`);

  const at = (dir) => ({
    path: join(dir, pin.adb),
    env: pin.libraries.length ? { LD_LIBRARY_PATH: pin.libraries.map((path) => join(dir, path)).join(delimiter) } : {},
  });
  const cache = await cacheFolder(env);
  const id = createHash("sha256").update(pin.files.map((file) => file.sha256).join()).digest("hex").slice(0, 12);
  const home = join(cache, `adb-${id}`);
  if (await answers(at(home))) return at(home);

  const [tool] = inPath(pin.tool, env);
  if (!tool) throw new Error(`There is no adb here, and no ${pin.tool} to unpack one. ${USE_PATH}`);

  const stop = new AbortController();
  let temporary;
  try {
    await removeLeftovers(cache, clock.now() - leftoverMs);
    temporary = await mkdtemp(join(cache, UNFINISHED));
    const fresh = join(temporary, "adb");
    await mkdir(fresh);
    const contents = await Promise.all(pin.files.map((file) => download(file, { signal: AbortSignal.any([stop.signal, signal]), clock, downloadMs, pauseMs })));
    for (const [i, bytes] of contents.entries()) {
      const archive = join(temporary, `archive-${i}`);
      await writeFile(archive, bytes);
      if ((await output(tool, pin.unpack(archive, fresh), { env, timeout: unpackMs, signal })) === null) {
        throw new Error(`${pin.tool} cannot unpack the downloaded adb. ${USE_PATH}`);
      }
    }
    if (!(await answers(at(fresh)))) throw new Error(`The downloaded adb does not run on this system. ${USE_PATH}`);

    // a folder with something in it is never replaced by a rename
    const moved = () => rename(fresh, home).then(() => true, () => false);
    if (!(await moved()) && !(await answers(at(home)))) {
      await rename(home, join(temporary, "broken")).catch(() => {}); // another run may have done it
      if (!(await moved()) && !(await answers(at(home)))) throw new Error(`Cannot write to ${home}. ${USE_PATH}`);
    }
    return at(home);
  } catch (e) {
    if (e.code) throw new Error(`Cannot write to ${cache} (${e.code}). ${USE_PATH}`);
    throw e;
  } finally {
    stop.abort(); // the other downloads, when one has failed
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

// -- the supervisor ---------------------------------------------------------

const SUPERVISE = "--supervise";
/** A process group gets this long to end by itself, then it is killed. */
const GRACE_MS = 2_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {boolean} false when the group has no process any more */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function endGroup(pid) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!signalGroup(pid, signal)) return;
    for (const end = Date.now() + GRACE_MS; Date.now() < end; await sleep(20)) if (!signalGroup(pid, 0)) return;
  }
}

/**
 * The other process of the connector. It starts the programs, each in a process
 * group of its own, and holds a private pipe to the connector. When the pipe
 * closes, for whatever reason, it ends the groups, the last one first, and
 * removes the session's folder: so a connector that was killed leaves nothing.
 */
function supervise() {
  /** The first process of every group that may still have one, in the order of their start. */
  const groups = new Set();
  /** The first process of the program that was started last. */
  let last;
  let folder;
  let ending = false;

  const tell = (message) => {
    if (process.connected) process.send(message, () => {}); // the connector may go at any time
  };
  const end = async () => {
    if (ending) return;
    ending = true;
    for (const pid of [...groups].reverse()) await endGroup(pid);
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
    process.exit();
  };

  process.on("message", ({ id, file, args, env, quiet, ...rest }) => {
    if (ending) return;
    if (rest.folder) return void (folder = rest.folder);
    if (rest.signal) return void (groups.has(last) && signalGroup(last, rest.signal));
    const failed = ({ code }) => tell({ id, end: { error: code ?? "UNKNOWN" } });
    last = undefined;
    let child;
    try {
      child = spawn(file, args, { env, detached: true, stdio: quiet ? "ignore" : "inherit" });
    } catch (e) {
      return failed(e); // ENOENT and a few others come as an event, the rest is thrown
    }
    last = child.pid;
    if (child.pid) {
      groups.add(child.pid);
      tell({ id, pid: child.pid });
    }
    child.on("error", failed);
    child.on("exit", (code, signal) => {
      if (!signalGroup(child.pid, 0)) groups.delete(child.pid); // the number may be used again
      tell({ id, end: { code, signal } });
    });
  });
  process.on("disconnect", end);
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(signal, end);
  if (!process.connected) end();
}

/**
 * Start the supervisor.
 * @param {{ env: NodeJS.ProcessEnv, folder: string }} options `folder` is removed at the end
 * @returns {{
 *   run(program: { file: string, args: string[], env: NodeJS.ProcessEnv, quiet?: boolean }): Promise<{ code?: number | null, signal?: string | null, error?: string }>,
 *   signal(name: string): void,
 *   close(): Promise<void>,
 * }} `run` gives how the program ended and never rejects; `signal` goes to the
 *   process group of the program that was started last
 */
function startSupervisor({ env, folder }) {
  // a group of its own: a signal to the connector's whole group must not reach it
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), SUPERVISE], {
    env,
    detached: true,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  const pids = new Map();
  const waiting = new Map();
  let lastId = 0;
  let gone = false;

  child.on("message", ({ id, pid, end }) => {
    if (pid) pids.set(id, pid);
    if (!end) return;
    waiting.get(id)?.(end);
    waiting.delete(id);
  });
  const closed = new Promise((resolve) => {
    const over = () => {
      if (gone) return;
      gone = true;
      // it was killed itself: what it started is ended from here
      for (const id of waiting.keys()) if (pids.has(id)) signalGroup(pids.get(id), "SIGKILL");
      for (const tell of waiting.values()) tell({ error: "SUPERVISOR" });
      waiting.clear();
      resolve();
    };
    child.on("exit", over);
    child.on("error", over);
  });
  const send = (message) => {
    if (child.connected) child.send(message, () => {});
  };
  send({ folder });

  return {
    run: (program) =>
      new Promise((resolve) => {
        if (gone) return resolve({ error: "SUPERVISOR" });
        waiting.set(++lastId, resolve);
        send({ id: lastId, ...program });
      }),
    signal: (name) => send({ signal: name }),
    async close() {
      if (child.connected) child.disconnect();
      await closed;
    },
  };
}

// -- the adb session --------------------------------------------------------

export const SESSION_TIMES = {
  /** until the tunnel is open and the device answers */
  readyMs: 120_000,
  /** one question to the `adb` server or the device */
  probeMs: 15_000,
  /** between two questions */
  pauseMs: 300,
};

/** Variables that would lead an `adb` past this session. */
const ADB_VARIABLES = ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT", "ANDROID_SERIAL"];
const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * The `adb` of the agent's command, for any POSIX sh. The server's address is
 * given as a number, because with "localhost" or a bare port `adb` starts a
 * server of its own when it finds none, and that one would outlive the session.
 */
const wrapper = ({ adb, socket }) => `#!/bin/sh
_bx_skip= _bx_word= _bx_next=
for _bx_arg do
  if [ -n "$_bx_skip" ]; then _bx_skip=; continue; fi
  if [ -n "$_bx_word" ]; then _bx_next=$_bx_arg; break; fi
  case $_bx_arg in
    -s|-t|-H|-P|-L|--one-device) _bx_skip=1 ;;
    -*) ;;
    *) _bx_word=$_bx_arg ;;
  esac
done
case "$_bx_word $_bx_next" in
  "start-server "*|"kill-server "*|"emu kill") exit 0 ;;
  "emu rotate") echo "adb emu rotate does not work here: call the tool emulator_rotate between two commands." >&2; exit 1 ;;
esac
${Object.entries({ ...adb.env, ADB_SERVER_SOCKET: socket }).map(([name, value]) => `export ${name}=${quote(value)}\n`).join("")}exec ${quote(adb.path)} "$@"
`;

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The emulator was not reached or was lost; the message is for the agent. */
class NoEmulator extends Error {}

/** Rejects with the signal's reason, and never when there is no signal. For races only. */
function whenAborted(signal) {
  const stopped = new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  stopped.catch(() => {}); // it may come when nobody waits any more
  return stopped;
}

/**
 * An `adb` server of its own that reaches the leased emulator and nothing else.
 *
 * @param {object} options
 * @param {{ url: string, lease: string, key: string }} options.access
 * @param {{ path: string, env: Record<string, string> }} options.adb from `ensureAdb`
 * @param {NodeJS.ProcessEnv} options.env for all programs; without the key
 * @param {typeof SYSTEM_CLOCK} [options.clock]
 * @param {Partial<typeof SESSION_TIMES>} [options.times]
 * @param {Partial<typeof TUNNEL_TIMES>} [options.tunnelTimes]
 * @param {AbortSignal} [options.signal] ends the wait for the device; rejects with its reason
 * @returns {Promise<{
 *   run(file: string, args: string[]): Promise<{ code?: number | null, signal?: string | null, error?: string }>,
 *   signal(name: string): void,
 *   lost: Promise<string>,
 *   close(): Promise<void>,
 * }>} `lost`: why the emulator is out of reach from now on. Rejects with
 *   `NoEmulator` when the device was not ready in time; then nothing is left.
 */
export async function openSession({ access, adb, env, clock = SYSTEM_CLOCK, times = {}, tunnelTimes, signal }) {
  const stopped = whenAborted(signal);
  const { readyMs, probeMs, pauseMs } = { ...SESSION_TIMES, ...times };
  const plain = { ...env };
  for (const name of ADB_VARIABLES) delete plain[name];

  const undo = [];
  const close = async () => {
    for (const step of undo.splice(0).reverse()) await step();
  };
  try {
    const tunnel = await createTunnel({ ...access, clock, times: tunnelTimes });
    undo.push(() => tunnel.close());
    const folder = await mkdtemp(join(tmpdir(), "bridex-emulator-"));
    undo.push(() => rm(folder, { recursive: true, force: true }).catch(() => {}));
    const port = await freePort();
    const serial = `127.0.0.1:${tunnel.port}`;
    const socket = `tcp:127.0.0.1:${port}`;
    await writeFile(join(folder, "adb"), wrapper({ adb, socket }), { mode: 0o700 });

    const supervisor = startSupervisor({ env: plain, folder });
    undo.push(() => supervisor.close());
    const server = supervisor.run({
      file: adb.path,
      args: ["-P", String(port), "nodaemon", "server", "start"],
      // it must not look for other emulators and devices around it
      env: { ...plain, ...adb.env, ADB_LOCAL_TRANSPORT_MAX_PORT: "5553", ADB_MDNS_AUTO_CONNECT: "0" },
      quiet: true,
    });

    let serverUp = false;
    const lost = Promise.race([
      tunnel.ended.then(({ message }) => message),
      server.then(({ code, signal, error }) => {
        const how = error ?? signal ?? `exit code ${code}`;
        return serverUp ? `The adb server ended (${how}).` : `The adb server did not start (${how}).`;
      }),
    ]);

    // -- wait for the device

    const stop = new AbortController();
    const ask = (...args) => output(adb.path, args, { env: { ...plain, ...adb.env, ADB_SERVER_SOCKET: socket }, timeout: probeMs, signal: stop.signal });
    const pause = () => new Promise((resolve) => clock.setTimeout(resolve, pauseMs));
    const prepare = async () => {
      while (!stop.signal.aborted && (await ask("devices")) === null) await pause();
      if (stop.signal.aborted) return false;
      serverUp = true;
      if (!(await tunnel.ready)) return false;
      while (!stop.signal.aborted) {
        await ask("connect", serial);
        // an old Android does not pass on the exit code, so it says it in words
        const answer = await ask("-s", serial, "wait-for-device", "shell", "settings put secure immersive_mode_confirmations confirmed && echo bridex-ready");
        if (answer?.includes("bridex-ready")) return true;
        await ask("disconnect", serial); // a connection that hangs is never replaced by "connect"
        await pause();
      }
      return false;
    };
    let limit;
    const late = new Promise((resolve) => {
      limit = clock.setTimeout(() => {
        const what = serverUp ? "The emulator" : "The adb server";
        resolve(`${what} did not answer within ${Math.round(readyMs / 1000)} seconds.`);
      }, readyMs);
    });
    const problem = await Promise.race([stopped, lost, late, prepare().then((ready) => (ready ? null : lost))]).finally(() => {
      clock.clearTimeout(limit);
      stop.abort();
    });
    if (problem !== null) throw new NoEmulator(problem);

    const commandEnv = {
      ...plain,
      PATH: [folder, plain.PATH].filter(Boolean).join(delimiter),
      ANDROID_SERIAL: serial,
      ANDROID_ADB_SERVER_PORT: String(port),
    };
    return { run: (file, args) => supervisor.run({ file, args, env: commandEnv }), signal: supervisor.signal, lost, close };
  } catch (e) {
    await close();
    throw e;
  }
}

// -- the lease --------------------------------------------------------------

export const LEASE_TIMES = {
  /** between two renewals */
  everyMs: 30_000,
  /** what a renewal asks for; so a connector that was killed holds the emulator no longer than this */
  ttlMs: 90_000,
  /** what the last renewal asks for: the time until the agent's next command */
  keepMs: 600_000,
  /** one call; less than `everyMs` */
  callMs: 25_000,
};

/**
 * Keeps the lease while the connector runs. It starts at once.
 *
 * A renewal sets the end of the lease to now plus its time, so a late one can
 * shorten what a newer one gave: there is one at a time.
 *
 * @param {object} options
 * @param {{ url: string, lease: string, key: string, until: string }} options.access no renewal goes past `until`
 * @param {typeof SYSTEM_CLOCK} [options.clock]
 * @param {Partial<typeof LEASE_TIMES>} [options.times]
 * @returns {{
 *   first: Promise<void>,
 *   lost: Promise<string>,
 *   end(options?: { release?: boolean }): Promise<boolean>,
 * }} `first`: the first renewal is over, well or not. `lost`: why the emulator
 *   may not be used any more. `end` renews for the last time or gives the
 *   emulator back, and says whether that worked. None of them rejects.
 */
export function keepLease({ access, clock = SYSTEM_CLOCK, times = {} }) {
  const { everyMs, ttlMs, keepMs, callMs } = { ...LEASE_TIMES, ...times };
  const deadline = Date.parse(access.until);
  const lost = Promise.withResolvers();
  let state = "kept"; // or "lost", or "gone": the gateway said so
  /** a renewal has worked, so the lease was alive */
  let wasKept = false;
  /** the last answer was that the gateway does not know the lease */
  let unknown = false;
  let ending = false;
  let running = null;
  let expiry;

  const call = (method, path, body) => askLease(access, { clock, limitMs: callMs, method, path, body });

  function stopTimers() {
    clock.clearInterval(interval);
    clock.clearTimeout(limit);
    clock.clearTimeout(expiry);
  }

  function lose(message, as = "lost") {
    stopTimers();
    state = as;
    lost.resolve(message);
  }

  /** Without another renewal the lease has ended by then. */
  function expectEnd(from) {
    clock.clearTimeout(expiry);
    expiry = clock.setTimeout(() => {
      if (unknown) lose(GONE, "gone");
      else lose(`The emulator pool could not be reached for ${Math.round(ttlMs / 1000)} seconds, so the emulator may be gone.`);
    }, from + ttlMs - clock.now());
  }

  async function renew(ms) {
    const from = clock.now();
    const status = await call("POST", "/renew", { ttlMs: Math.min(ms, deadline - from) });
    unknown = isUnknown(status);
    if (status === NOT_ALLOWED_STATUS || (unknown && !wasKept)) lose(GONE, "gone");
    if (status !== 200) return false;
    wasKept = true;
    if (state === "kept" && !ending) expectEnd(from);
    return true;
  }

  function tick() {
    if (running || clock.now() >= deadline) return;
    running = renew(ttlMs).finally(() => (running = null));
  }

  const interval = clock.setInterval(tick, everyMs);
  const limit = clock.setTimeout(
    () => lose("Your time with the emulator is over. Call emulator_open to get a new one."),
    deadline - clock.now(),
  );
  expectEnd(clock.now());
  tick();

  return {
    first: Promise.resolve(running).then(() => {}),
    lost: lost.promise,
    async end({ release = false } = {}) {
      ending = true;
      stopTimers();
      await running;
      if (state === "gone") return false;
      if (release) return (await call("DELETE")) === 202;
      return state === "kept" && clock.now() < deadline && renew(keepMs);
    },
  };
}

// -- the connector ----------------------------------------------------------

const USAGE = "Usage: EMULATOR_ACCESS=... node connect.mjs [--close] -- <command> [arguments]";
const EXIT_USAGE = 64;
const EXIT_NO_EMULATOR = 75;

/** What the connect command hands over; the error does not repeat it. */
function readAccess(packed) {
  try {
    const { url, lease, key, until } = JSON.parse(Buffer.from(packed, "base64url").toString());
    if (![url, lease, key, until].every((value) => value && typeof value === "string")) throw new Error();
    if (!/^https?:$/.test(new URL(url).protocol) || Number.isNaN(Date.parse(until))) throw new Error();
    return { url, lease, key, until };
  } catch {
    return null;
  }
}

/** The exit code as a shell gives it. */
function exitCode({ code, signal, error }, file) {
  if (error === "SUPERVISOR") throw new NoEmulator("The process that runs your command was killed.");
  if (error) {
    console.error(`emulator: cannot run ${file} (${error})`);
    return error === "ENOENT" ? 127 : 126;
  }
  return signal ? 128 + constants.signals[signal] : code;
}

/** SIGINT or SIGTERM came before the command was started. */
class Interrupted extends Error {
  constructor(signal) {
    super(signal);
    this.exitCode = 128 + constants.signals[signal];
  }
}

/**
 * Run the agent's command with its emulator; gives the exit code.
 *
 * @param {object} [options]
 * @param {string[]} [options.args]
 * @param {NodeJS.ProcessEnv} [options.env] `EMULATOR_ACCESS` is taken out of it before anything else happens
 * @param {Partial<Parameters<typeof ensureAdb>[0]>} [options.adbOptions]
 * @param {typeof SYSTEM_CLOCK} [options.clock]
 * @param {Partial<typeof SESSION_TIMES>} [options.times]
 * @param {Partial<typeof TUNNEL_TIMES>} [options.tunnelTimes]
 * @param {Partial<typeof LEASE_TIMES>} [options.leaseTimes]
 */
export async function runSession({ args = process.argv.slice(2), env = process.env, adbOptions, clock = SYSTEM_CLOCK, times, tunnelTimes, leaseTimes } = {}) {
  const packed = env.EMULATOR_ACCESS;
  delete env.EMULATOR_ACCESS;
  const closing = args[0] === "--close";
  const [dashes, file, ...rest] = closing ? args.slice(1) : args;
  const access = packed && readAccess(packed);
  if (!access || dashes !== "--" || !file) {
    console.error(`emulator: ${access || !packed ? USAGE : "EMULATOR_ACCESS is damaged: copy the command of emulator_open again."}`);
    return EXIT_USAGE;
  }

  const stop = new AbortController();
  const stopped = whenAborted(stop.signal);
  let session;
  let release = closing;
  const onSignal = (signal) => (session ? session.signal(signal) : stop.abort(new Interrupted(signal)));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, onSignal);
  const keeper = keepLease({ access, clock, times: leaseTimes });
  keeper.lost.then((message) => stop.abort(new NoEmulator(message)));

  let result;
  try {
    await Promise.race([keeper.first, stopped]);
    const adb = await ensureAdb({ env, clock, signal: stop.signal, ...adbOptions });
    session = await openSession({ access, adb, env, clock, times, tunnelTimes, signal: stop.signal });
    const lost = session.lost.then((message) => {
      throw new NoEmulator(message);
    });
    result = exitCode(await Promise.race([session.run(file, rest), lost, stopped]), file);
  } catch (e) {
    const reason = stop.signal.aborted ? stop.signal.reason : e;
    if (reason instanceof Interrupted) {
      result = reason.exitCode;
    } else {
      // an emulator that does not answer is no use; without an adb the agent can help itself and needs it
      if (!session && reason instanceof NoEmulator) release = true;
      console.error(`emulator: ${reason.message}`);
      result = EXIT_NO_EMULATOR;
    }
  }
  // from here on nothing changes the exit code
  await session?.close().catch(() => {});
  const kept = await keeper.end({ release });
  if (!kept && !release && result !== EXIT_NO_EMULATOR) {
    console.error("emulator: could not keep the emulator for your next command: call emulator_open before it.");
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, onSignal);
  return result;
}

async function main() {
  if (process.argv[2] === SUPERVISE) return supervise();
  let code = 1;
  try {
    code = await runSession();
  } catch (e) {
    console.error(`emulator: ${e.message}`);
  }
  // all is cleaned up; a WebSocket whose other side is silent would hold the process for ever
  process.exit(code);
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
