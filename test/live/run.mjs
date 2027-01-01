/**
 * The live test: the plugin and its connector against a real pool. Not part of
 * `npm test`; it takes one or two emulators, one after the other, for about
 * four minutes and gives them back, also when it fails or is interrupted.
 *
 *   EMULATORS_URL=https://pool.example.com EMULATORS_TOKEN=... node test/live/run.mjs app.apk
 *
 * The plugin runs in this process with a made-up `ctx`, the connect command in
 * a shell of its own, and connect.mjs comes from this checkout. No token and no
 * key is printed: everything goes through the guard of the tests first.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGateway } from "../../gateway.mjs";
import activate from "../../index.mjs";
import { createFakeCtx, createGuard } from "../fakes.mjs";
import { localConnector } from "../local-connector.mjs";

const SECOND = 1000;
/** The connector's lease of 90 s, and some time for the gateway. */
const KILLED_MS = 100 * SECOND;
/** For the emulator to be ready when the pool is busy. */
const QUEUE_MS = 15 * 60 * SECOND;
/** One command of the test, with the download of `adb` and a start of the app. */
const COMMAND_MS = 10 * 60 * SECOND;

const INSTALL = `set -euo pipefail
apps() { adb shell pm list packages -3 | tr -d '\\r' | sort; }
apps > before.txt
adb install -r app.apk
apps > after.txt
app=$(comm -13 before.txt after.txt | sed 's/^package://')
[ "$(printf '%s\\n' "$app" | grep -c .)" = 1 ] || { echo "cannot tell which app the APK installed" >&2; exit 1; }
main=$(adb shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER "$app" | tr -d '\\r' | tail -n 1)
adb shell am start -W -n "'$main'" | tee start.txt
grep -q "Status: ok" start.txt
sleep 3
adb shell pidof "$app" > /dev/null
adb exec-out screencap -p > before.png
printf '%s\\n' "$app" > app.txt
`;
const TURNED = `set -euo pipefail
adb shell pidof "$(cat app.txt)" > /dev/null
sleep 2
adb exec-out screencap -p > after.png
`;
const HOLD = `adb shell true
echo "up $$"
sleep 600
`;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function eventually(check, ms, what) {
  for (const end = Date.now() + ms; ; await pause(SECOND)) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what} (waited ${Math.round(ms / SECOND)} s)`);
  }
}

function lives(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Width and height of a PNG. */
function sizeOf(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 24 || bytes.toString("latin1", 1, 4) !== "PNG") throw new Error("The screenshot is no PNG.");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

function settings() {
  const { EMULATORS_URL: url, EMULATORS_TOKEN: token } = process.env;
  const missing = Object.entries({ EMULATORS_URL: url, EMULATORS_TOKEN: token }).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) return { problem: `Set ${missing.join(" and ")} first: the address and an agent token of the emulator pool.` };
  const [apk] = process.argv.slice(2);
  if (!apk || !statSync(apk, { throwIfNoEntry: false })?.isFile()) return { problem: "Give the APK to install: node test/live/run.mjs app.apk" };
  return { url, token, apk: resolve(apk) };
}

async function live({ url, token, apk }) {
  // no program that is started here gets them
  delete process.env.EMULATORS_URL;
  delete process.env.EMULATORS_TOKEN;

  const guard = createGuard({ after() {} });
  guard.poolToken(token);
  const say = (text) => {
    const known = guard.leaks.length;
    guard.check("the output of the live test", text);
    console.log(guard.leaks.length > known ? "(a line with a secret, not shown)" : text);
  };

  const gateway = createGateway({ url, token });
  const connector = await localConnector();
  const work = mkdtempSync(join(tmpdir(), "emulators-live-"));
  const pictures = mkdtempSync(join(tmpdir(), "emulators-pictures-"));
  copyFileSync(apk, join(work, "app.apk"));
  for (const [name, text] of Object.entries({ install: INSTALL, turned: TURNED, hold: HOLD })) writeFileSync(join(work, `${name}.sh`), text);
  // a cache of its own: the downloads belong to the test
  const cache = join(work, "cache");
  mkdirSync(cache);

  const fake = createFakeCtx({ guard, config: { url, token }, clock: { now: () => Date.now() } });
  activate(fake.ctx, { dir: connector.dir });
  if (fake.hint()) throw new Error(fake.hint());

  const taken = new Set();
  const children = new Set();
  let stopping = false;
  const goOn = () => {
    if (stopping) throw new Error("interrupted");
  };

  const tool = async (name) => {
    goOn();
    return (await fake.call(name)).content[0].text;
  };

  /** Take an emulator, or wait in the queue as an agent does; gives the lease and what makes a command. */
  async function open() {
    const end = Date.now() + QUEUE_MS;
    for (;;) {
      const answer = await tool("emulator_open");
      const command = connector.commandIn(answer);
      if (command) {
        const { lease, key } = JSON.parse(Buffer.from(/EMULATOR_ACCESS='([^']+)'/.exec(command)[1], "base64url"));
        taken.add(lease);
        guard.deviceKey(key);
        return { lease, command: (...own) => connector.commandIn(answer, ...own) };
      }
      say("  no emulator is free, waiting in the queue");
      await eventually(() => goOn() ?? fake.instance.wakes.length > 0, end - Date.now(), "No emulator became free");
    }
  }

  /** Start a connect command in a process group of its own. */
  function start(command) {
    goOn();
    const child = spawn("/bin/sh", ["-c", command], { cwd: work, env: { ...process.env, XDG_CACHE_HOME: cache }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const one = { child, stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (one[name] += text));
    one.signal = (name) => {
      try {
        process.kill(-child.pid, name);
      } catch {} // it has ended
    };
    one.ended = new Promise((done) => {
      child.on("error", () => done(127));
      child.on("close", (code) => done(code));
    }).finally(() => children.delete(one));
    children.add(one);
    return one;
  }

  async function run(command) {
    const one = start(command);
    const limit = setTimeout(() => one.signal("SIGTERM"), COMMAND_MS);
    const code = await one.ended;
    clearTimeout(limit);
    const output = `${one.stdout}${one.stderr}`.trim();
    if (output) say(output.replace(/^/gm, "    "));
    goOn();
    if (code !== 0) throw new Error(`The command ended with exit code ${code}.`);
  }

  const isGone = (lease) =>
    gateway.lease(lease).then(
      () => false,
      ({ status, code }) => status === 404 && code !== "BAD_ANSWER",
    );

  async function steps() {
    const first = await open();
    say("ok: an emulator was opened");
    await run(first.command("bash install.sh"));
    say("ok: the app was installed and started");
    await tool("emulator_rotate");
    await run(first.command("bash turned.sh", { close: true }));
    const sizes = ["before", "after"].map((name) => {
      const size = sizeOf(join(work, `${name}.png`));
      copyFileSync(join(work, `${name}.png`), join(pictures, `${name}.png`));
      return size;
    });
    say(`ok: the app still ran in a second command; screenshots in ${pictures}`);
    const [before, after] = sizes.map(([width, height]) => width > height);
    say(before === after ? "look: the screenshots have the same orientation, the app may lock it" : "ok: the screen was turned");
    await eventually(() => goOn() ?? isGone(first.lease), 30 * SECOND, "--close did not give the emulator back");
    say("ok: --close gave the emulator back");

    const second = await open();
    const held = start(second.command("bash hold.sh"));
    const over = held.ended.then((code) => {
      throw new Error(`The command that was to be killed ended by itself with exit code ${code}. ${held.stderr.trim()}`);
    });
    over.catch(() => {});
    const pid = Number(await Promise.race([over, eventually(() => goOn() ?? /^up (\d+)$/m.exec(held.stdout)?.[1], COMMAND_MS, "The command did not start")]));
    held.signal("SIGKILL");
    const killed = Date.now();
    say("  the connector was killed, waiting for the end of its lease");
    await eventually(() => goOn() ?? !lives(pid), 10 * SECOND, "The command outlived its connector");
    await eventually(() => goOn() ?? isGone(second.lease), KILLED_MS - (Date.now() - killed), "The lease outlived its connector");
    say(`ok: the lease of the killed connector ended after ${Math.round((Date.now() - killed) / SECOND)} s`);
  }

  /** Give back whatever was taken; tells what could not be. */
  async function giveBack() {
    stopping = true;
    for (const one of children) one.signal("SIGTERM");
    await Promise.race([Promise.all([...children].map((one) => one.ended)), pause(20 * SECOND)]);
    for (const one of children) one.signal("SIGKILL");
    // also a request that waits, and an emulator whose key never arrived
    await fake.call("emulator_close").catch((e) => say(`emulator_close: ${e.message}`));
    const left = [];
    for (const lease of taken) {
      await gateway.release(lease).catch((e) => {
        if (e.status !== 404) left.push(lease);
      });
    }
    // a request whose device was being prepared is given back by the plugin
    await eventually(() => fake.ctx.jobs.pending().length === 0, 180 * SECOND, "The plugin still has a request at the pool").catch((e) => left.push(e.message));
    await fake.shutdown();
    await connector.close();
    rmSync(work, { recursive: true, force: true });
    if (left.length) throw new Error(`Not given back, it ends by itself within 10 minutes: ${left.join(", ")}`);
  }

  const interrupted = new Promise((_, reject) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => reject(new Error(`interrupted by ${signal}`)));
  });
  let failed = false;
  const failure = (e) => {
    failed = true;
    say(`FAILED: ${e.message}`);
  };
  await Promise.race([steps(), interrupted]).catch(failure);
  await giveBack().then(() => say("everything was given back"), failure);
  try {
    guard.assertClean();
  } catch (e) {
    failure(e);
  }
  if (!failed) say("PASSED");
  return failed ? 1 : 0;
}

const given = settings();
if (given.problem) {
  console.error(given.problem);
  process.exitCode = 64;
} else {
  // a step that was interrupted may still hang on a call
  process.exit(await live(given).catch((e) => console.error(`FAILED: ${e.message}`) ?? 1));
}
