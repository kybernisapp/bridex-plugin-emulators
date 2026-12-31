import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureAdb, openSession, runSession, SESSION_TIMES } from "../connect.mjs";
import { createFakeGateway, createGuard, until } from "./fakes.mjs";

const FILE = fileURLToPath(new URL("../connect.mjs", import.meta.url));
const FAKE_ADB = fileURLToPath(new URL("fake-adb.mjs", import.meta.url));
const PROBE = "settings put secure immersive_mode_confirmations confirmed && echo bridex-ready";
const TIMES = { pauseMs: 20 };

/** `process.kill(pid, 0)`, and false for one that ended. */
function lives(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const portIsClosed = (port) =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => resolve(false) || socket.destroy());
    socket.on("error", () => resolve(true));
  });

/** A lease with its key, and a computer whose `adb` is the made-up one. */
async function setup(t) {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard });
  const lease = gateway.occupy({ runId: "bx-1", label: "team-a/tester" });
  const res = await fetch(`${gateway.url}/v1/leases/${lease.id}/handovers`, { method: "POST", headers: { Authorization: `Bearer ${gateway.token}` } });
  const { secret: key } = await res.json();
  const access = { url: gateway.url, lease: lease.id, key, until: new Date(Date.now() + 3_600_000).toISOString() };
  const packed = Buffer.from(JSON.stringify(access)).toString("base64url");

  const root = mkdtempSync(join(tmpdir(), "emulators-"));
  guard.cleanup(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, tmp, state] = ["bin", "home", "tmp", "state"].map((name) => join(root, name));
  for (const dir of [bin, home, tmp, state]) mkdirSync(dir);
  writeFileSync(join(bin, "adb"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ADB}" "${state}" "$@"\n`);
  chmodSync(join(bin, "adb"), 0o755);
  const env = { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: home, TMPDIR: tmp };

  const calls = () =>
    existsSync(join(state, "calls"))
      ? readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
  const serverCall = () => calls().find(({ args }) => args.includes("nodaemon"));
  const released = () => gateway.calls.some(({ method, path, as }) => method === "DELETE" && path === `/v1/leases/${lease.id}` && as === "key");

  /** Start the connector as the connect command does. */
  const start = (args, more = {}) => {
    const child = spawn(process.execPath, [FILE, ...args], { env: { ...env, EMULATOR_ACCESS: packed, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    guard.cleanup(() => child.kill("SIGKILL"));
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
    const ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...out })));
    return { child, out, ended };
  };
  const run = (args, more) => start(args, more).ended;
  /** In this process, for what needs shorter times; the reason goes to `errors`. */
  const inside = async (options = {}) => {
    const errors = [];
    const { error } = console;
    console.error = (text) => errors.push(text);
    try {
      const code = await runSession({ args: ["--", "true"], env: { ...env, EMULATOR_ACCESS: packed }, times: TIMES, ...options });
      return { code, errors };
    } finally {
      console.error = error;
    }
  };
  /** No process of the session, no port and no file is left. */
  const nothingLeft = async () => {
    const server = serverCall();
    if (server) {
      await until(() => !lives(server.pid), { what: "the adb server to end" });
      assert.ok(await portIsClosed(server.args[1]));
    }
    await until(() => readdirSync(tmp).length === 0, { what: "the folder to go" });
    await until(() => gateway.tunnels.every(({ ws }) => ws.readyState === 3), { what: "the tunnel to close" });
  };
  return { guard, gateway, access, packed, root, bin, tmp, state, env, calls, serverCall, released, start, run, inside, nothingLeft };
}

describe("the session", () => {
  test("the command reaches the emulator with plain adb, and nothing is left afterwards", async (t) => {
    const { run, calls, released, nothingLeft } = await setup(t);
    const result = await run(["--", "sh", "-c", 'adb shell "hello $1"; echo "$ANDROID_SERIAL $ANDROID_ADB_SERVER_PORT"; exit 5', "sh", "a  b"]);
    assert.deepEqual([result.code, result.stderr], [5, ""]);
    const [hello, facts] = result.stdout.split("\n");
    assert.equal(hello, "hello a  b");
    const [, serial, port] = /^(127\.0\.0\.1:\d+) (\d+)$/.exec(facts);
    const all = calls();
    assert.ok(all.some(({ args }) => args.join(" ") === `-P ${port} nodaemon server start`));
    assert.ok(all.some(({ args }) => args.join(" ") === `-s ${serial} wait-for-device shell ${PROBE}`));
    assert.equal(released(), false);
    await nothingLeft();
  });

  test("a signal gives 128 + n, a missing program 127, one that may not run 126", async (t) => {
    const { inside } = await setup(t);
    assert.equal((await inside({ args: ["--", "sh", "-c", "kill -9 $$"] })).code, 137);
    const missing = await inside({ args: ["--", "no-such-program"] });
    assert.deepEqual(missing, { code: 127, errors: ["emulator: cannot run no-such-program (ENOENT)"] });
    assert.equal((await inside({ args: ["--", FAKE_ADB] })).code, 126);
  });

  test("variables that lead adb elsewhere do not count", async (t) => {
    const { run } = await setup(t);
    const elsewhere = { ADB_SERVER_SOCKET: "tcp:10.0.0.1:1", ANDROID_ADB_SERVER_ADDRESS: "10.0.0.1", ANDROID_ADB_SERVER_PORT: "1", ANDROID_SERIAL: "other" };
    const result = await run(["--", "sh", "-c", 'adb shell hello; echo "[$ADB_SERVER_SOCKET$ANDROID_ADB_SERVER_ADDRESS]"'], elsewhere);
    assert.deepEqual([result.code, result.stdout], [0, "hello\n[]\n"]);
  });

  test("what the command left in the background ends with it", async (t) => {
    const { run, nothingLeft } = await setup(t);
    const { stdout, code } = await run(["--", "sh", "-c", "sleep 60 >/dev/null 2>&1 & echo $!"]);
    assert.equal(code, 0);
    assert.equal(lives(Number(stdout)), false);
    await nothingLeft();
  });

  test("a lease that ends in the middle stops the command with 75 and the reason", async (t) => {
    const { start, gateway, access, nothingLeft } = await setup(t);
    const { out, ended } = start(["--", "sh", "-c", "echo $$; sleep 60"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    gateway.endLease(access.lease);
    const { code, stderr, stdout } = await ended;
    assert.deepEqual([code, stderr], [75, "emulator: The emulator has gone back to the pool.\n"]);
    assert.equal(lives(Number(stdout)), false);
    await nothingLeft();
  });

  test("an adb server that ends in the middle stops the command with 75", async (t) => {
    const { start, serverCall, nothingLeft } = await setup(t);
    const { out, ended } = start(["--", "sh", "-c", "echo up; sleep 60"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    process.kill(serverCall().pid, "SIGKILL");
    const { code, stderr } = await ended;
    assert.deepEqual([code, stderr], [75, "emulator: The adb server ended (SIGKILL).\n"]);
    await nothingLeft();
  });

  test("damaged or missing access data, and an unknown option, are told apart from a lost emulator", async (t) => {
    const { inside, env, calls } = await setup(t);
    const wrong = { env: { ...env, EMULATOR_ACCESS: "c2VjcmV0" } };
    assert.deepEqual(await inside(wrong), { code: 64, errors: ["emulator: EMULATOR_ACCESS is damaged: copy the command of emulator_open again."] });
    for (const options of [{ env: { ...env } }, { args: ["--what", "--", "true"] }]) {
      const { code, errors } = await inside(options);
      assert.equal(code, 64);
      assert.match(errors[0], /^emulator: Usage: /);
    }
    assert.deepEqual(calls(), []);
  });
});

describe("the key", () => {
  test("no child gets it: not in the environment, not in an argument", async (t) => {
    const { run, calls, access, packed } = await setup(t);
    // the command's parent is the supervisor
    const look = "env; if [ -r /proc/$PPID/environ ]; then tr '\\0' '\\n' </proc/$PPID/environ; tr '\\0' ' ' </proc/$PPID/cmdline; else ps eww -o command= -p $PPID; fi; adb devices";
    const { code, stdout, stderr } = await run(["--", "sh", "-c", look]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /--supervise/);
    assert.match(stdout, /HOME=/);
    const all = calls();
    for (const word of ["version", "nodaemon", "connect", "shell", "devices"]) assert.ok(all.some(({ args }) => args.includes(word)), word);
    const seen = JSON.stringify(all) + stdout + stderr;
    for (const secret of [access.key, packed, "EMULATOR_ACCESS"]) assert.ok(!seen.includes(secret));
  });

  test("it is out of the environment before the first other program starts", async (t) => {
    const { env, packed } = await setup(t);
    const mine = { ...env, EMULATOR_ACCESS: packed };
    const running = runSession({ args: ["--", "true"], env: mine, times: TIMES });
    assert.equal("EMULATOR_ACCESS" in mine, false);
    assert.equal(await running, 0);
  });
});

describe("an emulator that is not reached", () => {
  test("a server that does not start: 75, the reason, and the emulator goes back", async (t) => {
    const { inside, state, released, nothingLeft } = await setup(t);
    writeFileSync(join(state, "server"), "ends");
    assert.deepEqual(await inside(), { code: 75, errors: ["emulator: The adb server did not start (exit code 3)."] });
    assert.ok(released());
    await nothingLeft();
  });

  test("a server that never listens", async (t) => {
    const { inside, state, released, nothingLeft } = await setup(t);
    writeFileSync(join(state, "server"), "mute");
    const result = await inside({ times: { ...TIMES, readyMs: 1000 } });
    assert.deepEqual(result, { code: 75, errors: ["emulator: The adb server did not answer within 1 seconds."] });
    assert.ok(released());
    await nothingLeft();
  });

  test("a device that never answers", async (t) => {
    const { inside, gateway, released, nothingLeft } = await setup(t);
    gateway.onOpen = () => {};
    const result = await inside({ times: { ...TIMES, readyMs: 2500, probeMs: 400 } });
    assert.deepEqual(result, { code: 75, errors: ["emulator: The emulator did not answer within 3 seconds."] });
    assert.ok(gateway.tunnels[0].connections.length > 1, "it dials again");
    assert.ok(released());
    await nothingLeft();
  });

  test("a device that answers later is used", async (t) => {
    const { inside, gateway } = await setup(t);
    const { onOpen } = gateway;
    gateway.onOpen = (c) => {
      if (gateway.tunnels[0].connections.length > 1) onOpen(c);
    };
    assert.deepEqual(await inside({ times: { ...TIMES, probeMs: 1000 } }), { code: 0, errors: [] });
  });

  test("a tunnel that is refused", async (t) => {
    const { inside, gateway, released, nothingLeft } = await setup(t);
    gateway.refuseTunnels = { code: "TUNNELS_OFF", message: "host-9 says no" };
    assert.deepEqual(await inside(), { code: 75, errors: ["emulator: The emulator pool refused the connection to the emulator (TUNNELS_OFF)."] });
    assert.ok(released());
    await nothingLeft();
  });

  test("a tunnel that never opens: the command does not start", async (t) => {
    const { inside, gateway, released, nothingLeft, root } = await setup(t);
    gateway.silentTunnels = true;
    const late = await inside({ args: ["--", "touch", join(root, "ran")], tunnelTimes: { giveUpMs: 1000 } });
    assert.ok(!existsSync(join(root, "ran")));
    assert.equal(late.code, 75);
    assert.match(late.errors[0], /^emulator: There was no connection to the emulator/);
    assert.ok(released());
    // the lease is gone now, and giving it back fails without a word
    const gone = await inside();
    assert.deepEqual(gone, { code: 75, errors: ["emulator: The emulator has gone back to the pool."] });
    await nothingLeft();
  });

  test("without any adb the emulator stays, so the agent can put one into PATH", async (t) => {
    const { inside, released } = await setup(t);
    const { code, errors } = await inside({ adbOptions: { env: { PATH: "/nowhere" }, system: "sunos-mips" } });
    assert.equal(code, 75);
    assert.match(errors[0], /^emulator: There is no adb for this system/);
    assert.equal(released(), false);
  });

  test("there are 120 s for it", () => assert.equal(SESSION_TIMES.readyMs, 120_000));
});

describe("the adb of the command", () => {
  test("start-server, kill-server and emu kill do nothing; emu rotate names the tool; the rest is passed on", async (t) => {
    const { access, env, guard, root, calls } = await setup(t);
    const session = await openSession({ access, adb: await ensureAdb({ env }), env, times: TIMES });
    guard.cleanup(() => session.close());
    const ask = async (line) => {
      const before = calls().length;
      const out = join(root, "out");
      const { code } = await session.run("sh", ["-c", `${line} >"${out}" 2>&1`]);
      return { code, text: readFileSync(out, "utf8"), passed: calls().slice(before).map(({ args }) => args) };
    };
    for (const line of ["adb start-server", "adb kill-server", "adb emu kill", "adb -s x emu kill", "adb -d -P 5037 kill-server"])
      assert.deepEqual(await ask(line), { code: 0, text: "", passed: [] }, line);
    for (const line of ["adb emu rotate", "adb -s x emu rotate"]) {
      const { code, text, passed } = await ask(line);
      assert.deepEqual([code, passed], [1, []]);
      assert.match(text, /emulator_rotate/);
    }
    for (const args of [["emu", "geo", "1"], ["-s", "kill-server", "install", "a  b.apk", "$HOME", ""], ["push", "emu", "kill"], []]) {
      const { code, passed } = await ask(`adb ${args.map((arg) => `'${arg}'`).join(" ")}`);
      assert.deepEqual([code, passed], [4, [args]]);
    }
  });

  test("a library path is for adb only, and quotes in paths do no harm", async (t) => {
    const { access, env, guard, root, bin, calls } = await setup(t);
    const libraries = join(root, "it's lib");
    const session = await openSession({ access, adb: { path: join(bin, "adb"), env: { LD_LIBRARY_PATH: libraries } }, env, times: TIMES });
    guard.cleanup(() => session.close());
    const out = join(root, "out");
    await session.run("sh", ["-c", `adb devices >/dev/null; echo "[$LD_LIBRARY_PATH]" >"${out}"`]);
    assert.equal(readFileSync(out, "utf8"), "[]\n");
    // macOS keeps LD_ variables, only DYLD_ ones are dropped by its own programs
    assert.deepEqual([...new Set(calls().map((call) => call.env.LD_LIBRARY_PATH))], [libraries]);
  });
});

describe("a connector that is killed", () => {
  test("SIGKILL while a command with a child of its own runs: all processes end and the ports close", async (t) => {
    const { start, serverCall, nothingLeft } = await setup(t);
    // both ignore the polite signal
    const { child, out, ended } = start(["--", "sh", "-c", `trap "" TERM; sh -c 'trap "" TERM; echo $$ $PPID; while :; do sleep 1; done' & echo "$ANDROID_SERIAL $PPID"; wait`]);
    await until(() => out.stdout.trim().split("\n").length === 2, { what: "the command", ms: 15_000 });
    const lines = out.stdout.trim().split("\n");
    const [serial, supervisor] = lines.find((line) => line.includes(":")).split(" ");
    const pids = [...lines.find((line) => !line.includes(":")).split(" "), supervisor, serverCall().pid].map(Number);
    assert.ok(pids.every(lives));
    child.kill("SIGKILL");
    assert.equal((await ended).signal, "SIGKILL");
    await until(() => !pids.some(lives), { what: "all processes to end", ms: 8000 });
    assert.ok(await portIsClosed(serial.split(":")[1]));
    await nothingLeft();
  });

  test("SIGKILL to the supervisor: the command and the server end, 75", async (t) => {
    const { start, nothingLeft } = await setup(t);
    const { out, ended } = start(["--", "sh", "-c", "echo $$ $PPID; sleep 60"]);
    await until(() => out.stdout, { what: "the command", ms: 15_000 });
    const [command, supervisor] = out.stdout.trim().split(" ").map(Number);
    process.kill(supervisor, "SIGKILL");
    const { code } = await ended;
    assert.equal(code, 75);
    await until(() => !lives(command), { what: "the command to end" });
    await nothingLeft();
  });
});
