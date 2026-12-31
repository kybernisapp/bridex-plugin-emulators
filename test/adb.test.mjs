import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import { ADB_PINS, ADB_TIMES, ensureAdb } from "../connect.mjs";
import { createGuard, until } from "./fakes.mjs";

const VERSION = "Android Debug Bridge version 1.0.41";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function program(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
}

/**
 * A computer without `adb`, and a file server with one in two archives. They are
 * tar files, and `dpkg-deb` is a script that unpacks them. The made-up `adb`
 * answers only when its library path leads to the file of the second archive.
 */
async function setup(t, { adb = `[ -f "\${LD_LIBRARY_PATH%%:*}/lib.so" ] && echo "${VERSION}"`, tool = true } = {}) {
  const guard = createGuard(t);
  const root = mkdtempSync(join(tmpdir(), "emulators-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(home);
  mkdirSync(bin);
  if (tool) program(join(bin, "dpkg-deb"), `echo x >> "${root}/unpacked"; exec tar -xf "$2" -C "$3"`);

  const real = ADB_PINS["linux-arm64"];
  const archive = (name, fill) => {
    const dir = join(root, name);
    fill(dir);
    execFileSync("tar", ["-cf", `${dir}.tar`, "-C", dir, "usr"]);
    return readFileSync(`${dir}.tar`);
  };
  const files = {
    "/adb.deb": archive("one", (dir) => program(join(dir, real.adb), adb)),
    "/lib.deb": archive("two", (dir) => program(join(dir, real.libraries[0], "lib.so"), "")),
  };
  const served = { requests: [], answer: (path, res) => res.end(files[path]) };
  const server = createServer((req, res) => {
    served.requests.push(req.url);
    served.answer(req.url, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  guard.cleanup(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const pins = { "test-cpu": { ...real, files: Object.entries(files).map(([path, bytes]) => ({ url: base + path, sha256: sha(bytes) })) } };
  const env = { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: home };
  const cache = join(home, ".cache", "bridex-emulators");
  const options = { env, system: "test-cpu", pins, times: { pauseMs: 1 } };
  const run = (more = {}) => ensureAdb({ ...options, ...more });
  const cached = () => (existsSync(cache) ? readdirSync(cache) : []);
  const unpacked = () => (existsSync(join(root, "unpacked")) ? readFileSync(join(root, "unpacked"), "utf8").length / 2 : 0);
  /** It fails with one line that says what to do, and leaves nothing. */
  const stops = async (why, more) => {
    await assert.rejects(run(more), (e) => {
      assert.match(e.message, why);
      assert.match(e.message, /Put adb .*into PATH\.$/);
      assert.ok(!e.message.includes("\n"));
      return true;
    });
    assert.deepEqual(cached(), []);
  };
  return { root, bin, home, env, cache, files, served, pins, options, run, cached, unpacked, stops };
}

describe("the adb of PATH", () => {
  test("is used when it answers", async (t) => {
    const { bin, run, served, cached } = await setup(t);
    program(join(bin, "adb"), `echo "${VERSION}"`);
    assert.deepEqual(await run(), { path: join(bin, "adb"), env: {} });
    assert.deepEqual([served.requests, cached()], [[], []]);
  });

  test("is passed over when it fails, says something else or never answers", async (t) => {
    const { bin, root, env, run, served } = await setup(t);
    program(join(bin, "adb"), "exit 126");
    program(join(root, "bin2", "adb"), "echo hello");
    // its child keeps the output open after the program itself was killed
    program(join(root, "bin3", "adb"), "sleep 20 & wait");
    const PATH = [bin, join(root, "bin2"), join(root, "bin3"), "/usr/bin", "/bin"].join(delimiter);
    const adb = await run({ env: { ...env, PATH }, times: { answerMs: 1000 } });
    assert.match(adb.path, /bridex-emulators\/adb-/);
    assert.equal(served.requests.length, 2);
  });

  test("a second one is used when the first does not run", async (t) => {
    const { bin, root, env, run } = await setup(t);
    program(join(bin, "adb"), "exit 126");
    program(join(root, "bin2", "adb"), `echo "${VERSION}"`);
    const adb = await run({ env: { ...env, PATH: [bin, join(root, "bin2")].join(delimiter) } });
    assert.equal(adb.path, join(root, "bin2", "adb"));
  });

  test("is passed over when the system cannot start it at all", async (t) => {
    const { bin, run, served } = await setup(t);
    writeFileSync(join(bin, "adb"), "", { mode: 0o755 });
    assert.match((await run()).path, /bridex-emulators\/adb-/);
    assert.equal(served.requests.length, 2);
  });

  test("has 5 s to answer", () => assert.equal(ADB_TIMES.answerMs, 5000));
});

describe("the pinned adb", () => {
  test("is downloaded, checked and unpacked, and then comes from the cache", async (t) => {
    const { run, served, cache, cached } = await setup(t);
    const adb = await run();
    assert.deepEqual(served.requests.toSorted(), ["/adb.deb", "/lib.deb"]);
    const [name, ...rest] = cached();
    assert.deepEqual(rest, []);
    assert.match(name, /^adb-[0-9a-f]{12}$/);
    const dir = join(cache, name);
    assert.deepEqual(adb, {
      path: join(dir, "usr/lib/android-sdk/platform-tools/adb"),
      env: { LD_LIBRARY_PATH: `${dir}/usr/lib/aarch64-linux-gnu/android:${dir}/usr/lib/aarch64-linux-gnu` },
    });
    assert.equal(statSync(cache).mode & 0o777, 0o700);

    assert.deepEqual(await run(), adb);
    assert.equal(served.requests.length, 2);
  });

  test("goes to XDG_CACHE_HOME when that is set", async (t) => {
    const { root, env, run, cached } = await setup(t);
    const adb = await run({ env: { ...env, XDG_CACHE_HOME: join(root, "xdg") } });
    assert.ok(adb.path.startsWith(join(root, "xdg", "bridex-emulators", "adb-")));
    assert.deepEqual(cached(), []);
  });

  test("two at once: both get the same whole one", async (t) => {
    const { run, served, cached, files } = await setup(t);
    const held = [];
    served.answer = (path, res) => held.push(() => res.end(files[path]));
    const both = Promise.all([run(), run()]);
    await until(() => held.length === 4, { what: "both to download" });
    for (const send of held) send();
    const [one, two] = await both;
    assert.deepEqual(one, two);
    assert.equal(cached().length, 1);
    assert.deepEqual(await run(), one);
  });

  test("a broken one in the cache is replaced", async (t) => {
    const { run, cached } = await setup(t);
    const adb = await run();
    rmSync(adb.path);
    assert.deepEqual(await run(), adb);
    assert.ok(existsSync(adb.path));
    assert.equal(cached().length, 1);
  });

  test("an empty one in the cache is replaced", async (t) => {
    const { run, cached } = await setup(t);
    const adb = await run();
    writeFileSync(adb.path, "");
    assert.deepEqual(await run(), adb);
    assert.ok(statSync(adb.path).size > 0);
    assert.equal(cached().length, 1);
  });

  test("a wrong hash is refused before anything is unpacked", async (t) => {
    const { files, stops, unpacked } = await setup(t);
    files["/lib.deb"] = Buffer.concat([files["/lib.deb"], Buffer.from("x")]);
    await stops(/lib\.deb has a wrong SHA-256/);
    assert.equal(unpacked(), 0);
  });

  test("an interrupted download is tried again", async (t) => {
    const { files, served, run, cached } = await setup(t);
    let broken = 0;
    served.answer = (path, res) => {
      if (path !== "/adb.deb" || broken === 2) return res.end(files[path]);
      broken++;
      res.writeHead(200, { "Content-Length": files[path].length });
      res.write(files[path].subarray(0, 100), () => res.destroy());
    };
    await run();
    assert.equal(broken, 2);
    assert.equal(cached().length, 1);
  });

  test("a download that keeps failing or hangs ends with the reason", async (t) => {
    const { served, files, stops } = await setup(t);
    served.answer = (path, res) => (path === "/adb.deb" ? res.writeHead(503).end("busy") : res.end(files[path]));
    await stops(/^Cannot download adb \(adb\.deb\)/);
    assert.equal(served.requests.filter((path) => path === "/adb.deb").length, 3);
    served.answer = () => {};
    await stops(/^Cannot download adb/, { times: { pauseMs: 1, downloadMs: 50 } });
  });

  test("a run that was killed while it downloads is no obstacle, and its folder goes later", async (t) => {
    const { served, files, options, cache, cached, run } = await setup(t);
    served.answer = () => {};
    const { env, system, pins } = options;
    // the functions of the pin do not travel as JSON
    const code = `
      const { ADB_PINS, ensureAdb } = await import(process.argv[1]);
      const { env, system, files } = JSON.parse(process.argv[2]);
      await ensureAdb({ env, system, pins: { [system]: { ...ADB_PINS["linux-arm64"], files } } });`;
    const data = JSON.stringify({ env, system, files: pins[system].files });
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, new URL("../connect.mjs", import.meta.url).href, data]);
    t.after(() => child.kill("SIGKILL"));
    const ended = new Promise((resolve) => child.once("close", resolve));
    await until(() => served.requests.length === 2, { what: "the downloads", ms: 10_000 });
    child.kill("SIGKILL");
    await ended;
    const [left] = cached();
    assert.match(left, /^adb-new-/);

    served.answer = (path, res) => res.end(files[path]);
    const adb = await run();
    assert.ok(cached().includes(left), "it could belong to a run that is still busy");
    rmSync(adb.path);
    const old = new Date(Date.now() - ADB_TIMES.leftoverMs - 60_000);
    utimesSync(join(cache, left), old, old);
    await run();
    assert.ok(!cached().includes(left));
    assert.equal(cached().length, 1);
  });

  test("an unsupported system is told to bring its own", async (t) => {
    const { stops, served } = await setup(t);
    await stops(/no adb for this system \(sunos-mips\)/, { system: "sunos-mips" });
    assert.deepEqual(served.requests, []);
  });

  test("without the unpacking tool nothing is downloaded", async (t) => {
    // only the made-up bin folder: a Debian computer has a dpkg-deb of its own
    const { bin, env, stops, served } = await setup(t, { tool: false });
    await stops(/no dpkg-deb to unpack/, { env: { ...env, PATH: bin } });
    assert.deepEqual(served.requests, []);
  });

  test("a tool that fails, and an adb that does not run here, are reported", async (t) => {
    const { bin, stops } = await setup(t, { adb: "exit 126" });
    await stops(/does not run on this system/);
    program(join(bin, "dpkg-deb"), "exit 2");
    await stops(/dpkg-deb cannot unpack/);
  });

  test("a link in place of the cache folder is refused", async (t) => {
    const { root, home, cache, run, served } = await setup(t);
    mkdirSync(join(root, "elsewhere"));
    mkdirSync(join(home, ".cache"));
    symlinkSync(join(root, "elsewhere"), cache);
    await assert.rejects(run(), /^Error: Cannot use the folder .*into PATH\.$/);
    assert.deepEqual(served.requests, []);
  });
});

describe("the pins", () => {
  test("every file has an https address with a fixed version or date and a hash", () => {
    assert.deepEqual(Object.keys(ADB_PINS).toSorted(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    for (const [system, { files }] of Object.entries(ADB_PINS)) {
      assert.equal(files.length, system.startsWith("linux") ? 8 : 1);
      assert.equal(new Set(files.map((file) => file.sha256)).size, files.length);
      for (const { url, sha256 } of files) {
        assert.match(url, /^https:\/\/(snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z\/|dl\.google\.com\/.*_r\d+\.\d+\.\d+-)/);
        assert.match(sha256, /^[0-9a-f]{64}$/);
        if (system.startsWith("linux")) assert.ok(url.endsWith(system === "linux-x64" ? "_amd64.deb" : "_arm64.deb"), url);
      }
    }
  });

  test("the macOS archive is unpacked with unzip", { skip: !hasZip() && "needs zip and unzip" }, async (t) => {
    const { root, options, run, served } = await setup(t);
    const { files: _, ...macos } = ADB_PINS["darwin-arm64"];
    program(join(root, "platform-tools", "adb"), `echo "${VERSION}"`);
    execFileSync("zip", ["-qr", "tools.zip", "platform-tools"], { cwd: root });
    const bytes = readFileSync(join(root, "tools.zip"));
    served.answer = (path, res) => res.end(bytes);
    const url = options.pins["test-cpu"].files[0].url;
    const adb = await run({ pins: { "test-cpu": { ...macos, files: [{ url, sha256: sha(bytes) }] } } });
    assert.match(adb.path, /\/adb-[0-9a-f]{12}\/platform-tools\/adb$/);
    assert.deepEqual(adb.env, {});
  });
});

function hasZip() {
  try {
    for (const tool of ["zip", "unzip"]) execFileSync(tool, ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
