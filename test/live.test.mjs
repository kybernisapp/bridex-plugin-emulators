/** The live script itself, against the fakes: what it says, and that it gives everything back. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClock, createFakeGateway, createGuard, until } from "./fakes.mjs";
import { createComputer } from "./session-setup.mjs";

const SCRIPT = fileURLToPath(new URL("live/run.mjs", import.meta.url));

/** The first bytes of a PNG, as far as its size. */
function png(width, height) {
  const bytes = Buffer.alloc(24);
  bytes.write("\x89PNG\r\n\x1a\n", "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function setup(t, { install = "echo Success", options = {} } = {}) {
  const guard = createGuard(t);
  const clock = createClock(Date.now());
  const gateway = await createFakeGateway({ guard, clock, ...options });
  const computer = createComputer(guard);
  const { bin, state, home, root } = computer;
  // an Android as far as the scripts of the live test ask it
  writeFileSync(join(state, "upright.png"), png(1080, 2400));
  writeFileSync(join(state, "turned.png"), png(2400, 1080));
  writeFileSync(
    join(bin, "adb"),
    `#!/bin/sh
state="${state}"
case "$*" in
  "install -r app.apk") ${install} && touch "$state/installed" ;;
  "shell pm list packages -3") echo package:com.example.old; [ ! -f "$state/installed" ] || echo package:com.example.app ;;
  "shell cmd package resolve-activity "*" com.example.app") echo priority=0; echo com.example.app/.Main ;;
  "shell am start -W -n 'com.example.app/.Main'") echo "Status: ok" ;;
  "shell pidof com.example.app") echo 7 ;;
  "exec-out screencap -p") if [ -f "$state/turn" ]; then cat "$state/turned.png"; else cat "$state/upright.png"; fi ;;
  *) exec "${process.execPath}" "${fileURLToPath(new URL("fake-adb.mjs", import.meta.url))}" "$state" "$@" ;;
esac
`,
  );
  gateway.onExec = () => {
    writeFileSync(join(state, "turn"), "");
    return { exitCode: 0, output: [["stdout", "OK\n"]] };
  };
  writeFileSync(join(bin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const apk = join(root, "some.apk");
  writeFileSync(apk, "an app");

  const start = (args = [apk], more = {}) => {
    const env = { ...computer.env, PATH: [bin, "/usr/bin", "/bin"].join(delimiter), EMULATORS_URL: gateway.url, EMULATORS_TOKEN: gateway.token, ...more };
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    guard.cleanup(() => child.kill("SIGKILL"));
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
    const ended = new Promise((resolve) =>
      child.on("close", (code) => {
        guard.check("the output of the live test", out);
        resolve({ code, ...out });
      }),
    );
    return { child, out, ended };
  };
  /** Only the screenshots stay, and nothing at the gateway. */
  const givenBack = () => {
    assert.equal(gateway.leases.size, 0);
    assert.ok([...gateway.requests.values()].every(({ state }) => ["granted", "cancelled"].includes(state)));
    assert.deepEqual(readdirSync(computer.tmp).filter((name) => !name.startsWith("emulators-pictures-")), []);
  };
  return { ...computer, gateway, clock, apk, start, givenBack };
}

describe("the live test", () => {
  test("stops with one line when its variables are missing", async (t) => {
    const { start, gateway } = await setup(t);
    for (const [more, names] of [
      [{ EMULATORS_URL: "", EMULATORS_TOKEN: "" }, "EMULATORS_URL and EMULATORS_TOKEN"],
      [{ EMULATORS_URL: undefined }, "EMULATORS_URL"],
      [{ EMULATORS_TOKEN: undefined }, "EMULATORS_TOKEN"],
    ]) {
      const { code, stdout, stderr } = await start(undefined, more).ended;
      assert.deepEqual([code, stdout], [64, ""]);
      assert.equal(stderr, `Set ${names} first: the address and an agent token of the emulator pool.\n`);
    }
    assert.equal(gateway.calls.length, 0);
  });

  test("stops with one line without an APK", async (t) => {
    const { start, gateway, home } = await setup(t);
    for (const args of [[], [join(home, "none.apk")], [home]]) {
      const { code, stdout, stderr } = await start(args).ended;
      assert.deepEqual([code, stdout], [64, ""]);
      assert.match(stderr, /^Give the APK [^\n]*\n$/);
    }
    assert.equal(gateway.calls.length, 0);
  });

  test("goes through all steps, and prints no secret", async (t) => {
    const { start, clock, tmp, givenBack } = await setup(t);
    const { out, ended } = start();
    await until(() => out.stdout.includes("the connector was killed") || out.stdout.includes("FAILED"), { ms: 60_000, what: "the kill" });
    // the lease of the killed connector has 90 s left at most
    await clock.advance(90_000);
    const { code, stdout, stderr } = await ended;
    assert.deepEqual([code, stderr], [0, ""], stdout);
    for (const line of ["an emulator was opened", "installed and started", "the screen was turned", "--close gave", "the killed connector ended"]) assert.match(stdout, new RegExp(`^ok: .*${line}`, "m"));
    assert.match(stdout, /\neverything was given back\nPASSED\n$/);
    const [pictures] = readdirSync(tmp);
    assert.deepEqual(readdirSync(join(tmp, pictures)).sort(), ["after.png", "before.png"]);
    givenBack();
  });

  test("a step that fails gives the emulator back", async (t) => {
    const { start, state, givenBack } = await setup(t, { install: "{ echo broken >&2; false; }" });
    const { code, stdout } = await start().ended;
    assert.equal(code, 1);
    assert.match(stdout, /broken\nFAILED: [^\n]*exit code 1\.\neverything was given back\n$/);
    assert.ok(!existsSync(join(state, "installed")));
    givenBack();
  });

  test("interrupted in the middle of a command, it gives the emulator back", async (t) => {
    const { start, state, givenBack } = await setup(t, { install: `{ touch "$state/busy"; sleep 30; }` });
    const { child, ended } = start();
    await until(() => existsSync(join(state, "busy")), { ms: 30_000, what: "the command" });
    child.kill("SIGTERM");
    const { code, stdout } = await ended;
    assert.equal(code, 1);
    assert.match(stdout, /FAILED: interrupted by SIGTERM\n/);
    givenBack();
  });

  test("interrupted in the queue, it withdraws the request", async (t) => {
    const { start, gateway } = await setup(t);
    gateway.occupy();
    const { child, ended } = start();
    await until(() => [...gateway.requests.values()].some(({ state }) => state === "queued"), { ms: 15_000, what: "the request" });
    child.kill("SIGINT");
    assert.equal((await ended).code, 1);
    assert.deepEqual([...gateway.requests.values()].map(({ state }) => state), ["cancelled"]);
    assert.equal(gateway.leases.size, 1);
  });
});
