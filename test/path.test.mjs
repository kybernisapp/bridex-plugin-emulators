/** The whole path: the tools of the plugin, the shell command they give, the connector it downloads, and back. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createClock, until } from "./fakes.mjs";
import { localConnector } from "./local-connector.mjs";
import { createComputer, lives } from "./session-setup.mjs";
import { accessIn, only, setup } from "./setup.mjs";

/** The plugin on its server, and the computer of the agent, which has nothing but `node`, `curl` and an `adb`. */
async function wholePath(t) {
  const connector = await localConnector();
  t.after(connector.close);
  // the connector compares the deadline with the time of its computer
  const plugin = await setup(t, { clock: createClock(Date.now()), dir: connector.dir });
  const { guard, gateway } = plugin;
  const computer = createComputer(guard);
  writeFileSync(join(computer.bin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });

  const run = (command) =>
    new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd: computer.home, env: computer.env, stdio: ["ignore", "pipe", "pipe"] });
      guard.cleanup(() => child.kill("SIGKILL"));
      const out = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
      child.on("error", reject);
      child.on("close", (code) => {
        guard.check("the output of the command", out);
        resolve({ code, ...out });
      });
    });
  /** No process, file or tunnel of the commands is left. */
  const nothingLeft = async () => {
    for (const { pid } of computer.calls()) await until(() => !lives(pid), { what: "an adb to end" });
    await until(() => readdirSync(computer.tmp).length === 0, { what: "the folder to go" });
    await until(() => gateway.tunnels.every(({ ws }) => ws.readyState === 3), { what: "the tunnel to close" });
  };
  const script = (text) => writeFileSync(join(computer.home, "check.sh"), text);
  return { ...plugin, connector, run, script, nothingLeft, home: computer.home };
}

test("open, two commands on the same emulator, a turn between them, close", async (t) => {
  const { say, gateway, connector, run, script, nothingLeft, jobs, home } = await wholePath(t);
  const answer = await say("emulator_open");
  const command = connector.commandIn(answer);
  const { id } = only(gateway.leases);

  script('adb shell hello\nenv > first.txt\necho "$ANDROID_SERIAL"\nexit 5\n');
  const first = await run(command);
  assert.deepEqual([first.code, first.stderr], [5, ""]);
  assert.match(first.stdout, /^hello\n127\.0\.0\.1:\d+\n$/);
  const seen = readFileSync(join(home, "first.txt"), "utf8");
  assert.ok(!seen.includes(accessIn(answer).key) && !seen.includes("EMULATOR_ACCESS"));
  await nothingLeft();

  assert.match(await say("emulator_rotate"), /turned/);
  assert.match(await say("emulator_status"), /^You have an Android 34 emulator/);

  script("adb shell again\n");
  assert.deepEqual(await run(command), { code: 0, stdout: "again\n", stderr: "" });
  assert.equal(only(gateway.leases).id, id);
  assert.deepEqual(gateway.tunnels.map(({ leaseId }) => leaseId), [id, id]);
  assert.equal(connector.requests(), 1);
  await nothingLeft();

  assert.match(await say("emulator_close"), /^Closed/);
  assert.equal(gateway.leases.size, 0);
  assert.deepEqual(jobs(), [["emulators: queue 34", "succeeded"], ["emulators: lease 34", "succeeded"]]);

  const late = await run(command);
  assert.deepEqual([late.code, late.stdout], [75, ""]);
  assert.match(late.stderr, /gone back to the pool/);
  await nothingLeft();
});

test("--close gives the emulator back, and the plugin knows it", async (t) => {
  const { say, gateway, connector, run, nothingLeft } = await wholePath(t);
  const command = connector.commandIn(await say("emulator_open"), "adb shell last", { close: true });
  assert.deepEqual(await run(command), { code: 0, stdout: "last\n", stderr: "" });
  assert.equal(gateway.leases.size, 0);
  assert.match(await say("emulator_status"), /gone back to the pool/);
  await nothingLeft();
});
