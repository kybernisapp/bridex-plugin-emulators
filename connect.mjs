/**
 * The connector: runs next to the agent, brings `adb` to its emulator and runs
 * its command. The connect command (command.mjs) downloads this one file, so it
 * may import `node:` modules only.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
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
const output = (file, args, { env, timeout }) =>
  new Promise((resolve) => {
    execFile(file, args, { env, timeout, killSignal: "SIGKILL" }, (error, stdout) => resolve(error ? null : stdout));
  });

/** The programs of that name in `PATH`, in its order. */
function inPath(name, env) {
  const files = (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, name));
  return files.filter((file) => {
    try {
      accessSync(file, constants.X_OK);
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
 * @returns {Promise<{ path: string, env: Record<string, string> }>} `env`: what
 *   this `adb` needs in its environment; not for the agent's command
 */
export async function ensureAdb({
  env = process.env,
  system = `${process.platform}-${process.arch}`,
  pins = ADB_PINS,
  clock = SYSTEM_CLOCK,
  times = {},
} = {}) {
  const { answerMs, downloadMs, pauseMs, unpackMs, leftoverMs } = { ...ADB_TIMES, ...times };
  const answers = async (adb) => {
    const text = await output(adb.path, ["version"], { env: { ...env, ...adb.env }, timeout: answerMs });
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
    const contents = await Promise.all(pin.files.map((file) => download(file, { signal: stop.signal, clock, downloadMs, pauseMs })));
    for (const [i, bytes] of contents.entries()) {
      const archive = join(temporary, `archive-${i}`);
      await writeFile(archive, bytes);
      if ((await output(tool, pin.unpack(archive, fresh), { env, timeout: unpackMs })) === null) {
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

// -- the session ------------------------------------------------------------

const NOT_YET = "The emulator connector is not part of this version of the plugin yet.";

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
