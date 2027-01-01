/** The connector on the fakes: a lease with its key, and a computer whose `adb` is the made-up one. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSession } from "../connect.mjs";
import { createFakeGateway, createGuard, until } from "./fakes.mjs";

const FILE = fileURLToPath(new URL("../connect.mjs", import.meta.url));
export const FAKE_ADB = fileURLToPath(new URL("fake-adb.mjs", import.meta.url));
export const TIMES = { pauseMs: 20 };

/** `process.kill(pid, 0)`, and false for one that ended. */
export function lives(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const portIsClosed = (port) =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => resolve(false) || socket.destroy());
    socket.on("error", () => resolve(true));
  });

/** Folders of its own, and an environment with nothing else in it; its `adb` is the made-up one. */
export function createComputer(guard) {
  const root = mkdtempSync(join(tmpdir(), "emulators-"));
  guard.cleanup(() => rmSync(root, { recursive: true, force: true }));
  // the made-up adb writes to its state folder, also where only HOME and TMPDIR may be written
  const [bin, home, tmp, state] = ["bin", "home", "tmp", "home/state"].map((name) => join(root, name));
  for (const dir of [bin, home, tmp, state]) mkdirSync(dir);
  writeFileSync(join(bin, "adb"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ADB}" "${state}" "$@"\n`);
  chmodSync(join(bin, "adb"), 0o755);
  const env = { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: home, TMPDIR: tmp };

  const calls = () =>
    existsSync(join(state, "calls"))
      ? readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
  return { root, bin, home, tmp, state, env, calls };
}

/** A lease with its key, and a computer whose `adb` is the made-up one. */
export async function setup(t, { leftMs = 3_600_000 } = {}) {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard });
  const lease = gateway.occupy({ runId: "bx-1", label: "team-a/tester", ttlMs: 600_000 });
  const res = await fetch(`${gateway.url}/v1/leases/${lease.id}/handovers`, { method: "POST", headers: { Authorization: `Bearer ${gateway.token}` } });
  const { secret: key } = await res.json();
  const access = { url: gateway.url, lease: lease.id, key, until: new Date(Date.now() + leftMs).toISOString() };
  const packed = Buffer.from(JSON.stringify(access)).toString("base64url");

  const { root, bin, home, tmp, state, env, calls } = createComputer(guard);
  const serverCall = () => calls().find(({ args }) => args.includes("nodaemon"));
  const released = () => gateway.calls.some(({ method, path, as }) => method === "DELETE" && path === `/v1/leases/${lease.id}` && as === "key");

  /** How long each renewal so far was asked to last. */
  const renewals = () => gateway.calls.filter(({ method, path }) => method === "POST" && path === `/v1/leases/${lease.id}/renew`).map(({ body }) => body.ttlMs);
  /** For how long the gateway keeps the lease from now on; its clock stands still. */
  const keptFor = () => (gateway.leases.has(lease.id) ? gateway.leases.get(lease.id).expiresAt - gateway.clock.now() : 0);

  /** Start the connector as the connect command does; `under` is a program that starts it. */
  const start = (args, more = {}, under = []) => {
    const [file, ...all] = [...under, process.execPath, FILE, ...args];
    const child = spawn(file, all, { env: { ...env, EMULATOR_ACCESS: packed, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    guard.cleanup(() => child.kill("SIGKILL"));
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
    const ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...out })));
    return { child, out, ended };
  };
  const run = (...how) => start(...how).ended;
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
  return { guard, gateway, access, packed, root, bin, tmp, state, env, calls, serverCall, released, renewals, keptFor, home, start, run, inside, nothingLeft };
}
