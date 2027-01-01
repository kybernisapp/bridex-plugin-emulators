import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { connectCommand } from "../command.mjs";
import { createGuard, until } from "./fakes.mjs";

/** Stands in for connect.mjs: says how it was started. */
const CONNECTOR = `
const access = JSON.parse(Buffer.from(process.env.EMULATOR_ACCESS, "base64url"));
console.log(JSON.stringify({ access, args: process.argv.slice(2), umask: process.umask() }));
process.exitCode = 7;
`;
const ACCESS = { url: "https://pool.example.com", lease: "wrk_1.lse_1", key: "slk_test", until: "2030-01-01T01:00:00.000Z" };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const mode = (path) => statSync(path).mode & 0o777;

/** A file server, a home folder and the command for them. */
async function setup(t, { home: homeName = "home", content = CONNECTOR } = {}) {
  const guard = createGuard(t);
  const root = mkdtempSync(join(tmpdir(), "emulators-"));
  const home = join(root, homeName);
  mkdirSync(home);
  const files = { requests: 0, content, status: 200, held: null };
  const server = createServer((req, res) => {
    files.requests++;
    const send = () => res.writeHead(files.status).end(files.content);
    if (files.held) files.held.push(send);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  guard.cleanup(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const options = { sourceUrl: `http://127.0.0.1:${server.address().port}/connect.mjs`, sha256: sha(CONNECTOR), access: ACCESS };
  const cache = join(home, ".cache", "bridex-emulators");
  const file = join(cache, `connect-${sha(CONNECTOR).slice(0, 12)}.mjs`);
  const run = (command = connectCommand(options), { shell = "sh", env = {} } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(shell, ["-c", command], { cwd: root, env: { PATH: process.env.PATH, HOME: home, ...env } });
      const out = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, ...out }));
    });
  /** The connector ran and its exit code came back. */
  const started = (result) => {
    assert.deepEqual({ code: result.code, stderr: result.stderr }, { code: 7, stderr: "" });
    return JSON.parse(result.stdout);
  };
  /** Nothing ran, and one line says why. */
  const stopped = (result, why) => {
    assert.deepEqual({ code: result.code, stdout: result.stdout }, { code: 75, stdout: "" });
    assert.match(result.stderr, why);
  };
  return { root, home, cache, file, files, options, run, started, stopped };
}

describe("the connect command", () => {
  test("is one line that ends in the command to replace", () => {
    const command = connectCommand({ sourceUrl: "https://example.com/connect.mjs", sha256: sha(""), access: ACCESS });
    assert.ok(!command.includes("\n"));
    assert.ok(command.endsWith(" -- bash check.sh"), command);
  });

  test("deletes nothing: the safety checks of some agents refuse such a command", () => {
    const command = connectCommand({ sourceUrl: "https://example.com/connect.mjs", sha256: sha(""), access: ACCESS });
    assert.doesNotMatch(command, /\b(rm|unlink|unlinkSync|rmSync|rmdir)\b/);
  });

  test("the first run downloads the connector and starts it", async (t) => {
    const { run, started, files, cache, file } = await setup(t);
    assert.deepEqual(started(await run()), { access: ACCESS, args: ["--", "bash", "check.sh"], umask: process.umask() });
    assert.equal(files.requests, 1);
    assert.deepEqual([mode(cache), mode(file)], [0o700, 0o600]);
    assert.deepEqual(readdirSync(cache), [file.split("/").pop()]);
  });

  test("the second run takes it from the cache", async (t) => {
    const { run, started, files } = await setup(t);
    started(await run());
    files.status = 500;
    started(await run());
    assert.equal(files.requests, 1);
  });

  test("two at once both start", async (t) => {
    const { run, started, files, cache } = await setup(t);
    files.held = [];
    const both = Promise.all([run(), run()]);
    await until(() => files.held.length === 2);
    for (const send of files.held) send();
    for (const result of await both) started(result);
    assert.equal(readdirSync(cache).length, 1);
  });

  test("options and arguments of the agent arrive as written", async (t) => {
    const { run, started, options } = await setup(t);
    const command = connectCommand(options).replace(/-- bash check\.sh$/, `--close -- printf '%s' "a  b" '$HOME'`);
    assert.deepEqual(started(await run(command)).args, ["--close", "--", "printf", "%s", "a  b", "$HOME"]);
  });

  for (const shell of ["bash", "zsh", "dash"])
    test(`works in ${shell}`, async (t) => {
      if (!process.env.PATH.split(":").some((dir) => existsSync(join(dir, shell)))) return t.skip(`no ${shell} here`);
      const { run, started } = await setup(t);
      started(await run(undefined, { shell }));
    });

  test("the inner sh is dash too, as in Debian", async (t) => {
    if (!existsSync("/bin/dash")) return t.skip("no dash here");
    const { run, started, root, options } = await setup(t);
    symlinkSync("/bin/dash", join(root, "sh"));
    started(await run(connectCommand(options), { shell: "/bin/dash", env: { PATH: `${root}:${process.env.PATH}` } }));
  });

  test("a home folder with a space and shell characters", async (t) => {
    const { run, started, file } = await setup(t, { home: "my $(touch home) 'folder'" });
    started(await run());
    started(await run());
    assert.ok(existsSync(file));
  });

  test("XDG_CACHE_HOME goes before the home folder", async (t) => {
    const { run, started, root, cache } = await setup(t);
    started(await run(undefined, { env: { XDG_CACHE_HOME: join(root, "x cache") } }));
    assert.ok(!existsSync(cache));
    assert.equal(readdirSync(join(root, "x cache", "bridex-emulators")).length, 1);
  });

  test("an open cache folder is closed for others", async (t) => {
    const { run, started, cache } = await setup(t);
    mkdirSync(cache, { recursive: true, mode: 0o755 });
    started(await run());
    assert.equal(mode(cache), 0o700);
  });

  test("the download does not see the key", async (t) => {
    const { run, root, started } = await setup(t);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nenv > "${root}/seen"\necho "$@" >> "${root}/seen"\nexec /usr/bin/curl "$@"\n`, { mode: 0o755 });
    // a variable that comes from the environment stays exported whatever is put into it
    const names = Object.fromEntries("kusmtdf".split("").map((name) => [`_${name}`, "x"]));
    started(await run(undefined, { env: { ...names, PATH: `${bin}:${process.env.PATH}` } }));
    const seen = readFileSync(join(root, "seen"), "utf8");
    assert.match(seen, /--max-time/);
    assert.ok(!seen.includes("EMULATOR_ACCESS") && !seen.includes(Buffer.from(JSON.stringify(ACCESS)).toString("base64url")), seen);
  });

  test("shell characters in the values stay text", async (t) => {
    const { run, stopped, root, options } = await setup(t);
    const nasty = `'; touch ${root}/ran; echo '$(touch ${root}/ran)\`touch ${root}/ran\``;
    stopped(await run(connectCommand({ ...options, sourceUrl: options.sourceUrl + nasty, sha256: nasty })), /emulator: /);
    assert.ok(!existsSync(join(root, "ran")));
  });
});

describe("a computer without a fitting Node", () => {
  test("an old one: 75 and what is needed, not the exit code of a check that never ran", async (t) => {
    const { run, stopped, root, files } = await setup(t);
    const bin = join(root, "bin");
    mkdirSync(bin);
    // the real program with an older version number
    writeFileSync(join(bin, "old.cjs"), 'Object.defineProperty(process.versions, "node", { value: "20.19.0" });\n');
    writeFileSync(join(bin, "node"), `#!/bin/sh\nexec "${process.execPath}" -r "${bin}/old.cjs" "$@"\n`, { mode: 0o755 });
    stopped(await run(undefined, { env: { PATH: `${bin}:${process.env.PATH}` } }), /^emulator: Node 22 or newer is needed\n$/);
    assert.equal(files.requests, 0);
  });

  test("none at all", async (t) => {
    if (["/usr/bin/node", "/bin/node"].some(existsSync)) return t.skip("there is a node beside the shell's tools");
    const { run, stopped } = await setup(t);
    stopped(await run(undefined, { env: { PATH: "/usr/bin:/bin" } }), /Node 22 or newer is needed/);
  });
});

describe("a connector that is not the right one", () => {
  test("a download with a wrong hash is not started and not kept", async (t) => {
    const { run, stopped, files, cache } = await setup(t);
    files.content = `${CONNECTOR}// changed`;
    stopped(await run(), /wrong SHA-256/);
    assert.deepEqual(readdirSync(cache), []);
  });

  test("a failed download", async (t) => {
    const { run, stopped, files, cache } = await setup(t);
    files.status = 404;
    stopped(await run(), /cannot download the connector/);
    assert.deepEqual(readdirSync(cache), []);
  });

  test("a cache that cannot be written", async (t) => {
    if (process.getuid() === 0) return t.skip("root may write everywhere");
    const { run, stopped, cache, root } = await setup(t);
    const bin = join(root, "bin");
    mkdirSync(bin);
    // the folder passes the first check, as on a full or read-only disk
    writeFileSync(join(bin, "chmod"), `#!/bin/sh\nexec /bin/chmod 500 "$2"\n`, { mode: 0o755 });
    stopped(await run(undefined, { env: { PATH: `${bin}:${process.env.PATH}` } }), /cannot write to /);
    assert.deepEqual(readdirSync(cache), []);
  });

  test("a changed file in the cache is replaced", async (t) => {
    const { run, started, files, file } = await setup(t);
    started(await run());
    writeFileSync(file, `console.log("changed")`);
    started(await run());
    assert.equal(files.requests, 2);
    assert.equal(readFileSync(file, "utf8"), CONNECTOR);
  });

  test("a link in its place is refused, also one to the right content", async (t) => {
    const { run, stopped, root, cache, file } = await setup(t);
    mkdirSync(cache, { recursive: true });
    const target = join(root, "target.mjs");
    writeFileSync(target, CONNECTOR);
    symlinkSync(target, file);
    stopped(await run(), /not a plain file/);
    assert.ok(lstatSync(file).isSymbolicLink());

    rmSync(target);
    stopped(await run(), /not a plain file/);
    assert.ok(!existsSync(target));
  });

  test("a folder in its place, or a link in place of the cache folder, is refused", async (t) => {
    const { run, stopped, root, cache, file } = await setup(t);
    mkdirSync(file, { recursive: true });
    stopped(await run(), /not a plain file/);
    rmSync(cache, { recursive: true });
    symlinkSync(root, cache);
    stopped(await run(), /cannot use the folder/);
  });
});

test("the connector without its access data says one line and fails", async (t) => {
  const { run } = await setup(t);
  const result = await run(`node '${new URL("../connect.mjs", import.meta.url).pathname}'`);
  assert.deepEqual([result.code, result.stdout, result.stderr.trim().split("\n").length], [64, "", 1]);
});
