import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { connectorUrl, installedSource } from "../command.mjs";
import activate from "../index.mjs";
import { createFakeCtx, createFakeGateway, createGuard, until } from "./fakes.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "https://github.com/example/bridex-plugin-emulators";
const own = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

/** The file as the installer of Bridex writes it. */
const installData = ({ repo = REPO, commit = COMMIT } = {}) =>
  `version: 0.1.0\ncommit: ${commit}\nrepo: ${repo}\ninstalled_at: 2030-01-01T00:00:00.000Z\npermissions:\n  network: true\n  llm: false\n`;

/** A folder with an installed plugin; `data: null` for one that was copied by hand. */
function installed(guard, data = installData()) {
  const dir = mkdtempSync(join(tmpdir(), "emulators-"));
  guard.cleanup(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "connect.mjs"), "// the installed connector\n");
  if (data !== null) writeFileSync(join(dir, ".bridex-install.yaml"), data);
  return dir;
}

async function setup(t, { config = {}, data, ...options } = {}) {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard, ...options });
  const fake = createFakeCtx({ guard, config: { url: gateway.url, token: gateway.token, ...config } });
  guard.cleanup(() => fake.shutdown());
  activate(fake.ctx, { dir: installed(guard, data) });
  return { guard, gateway, ...fake };
}

describe("settings", () => {
  for (const [name, config] of Object.entries({ "no address": { url: "" }, "no token": { token: undefined }, "a blank token": { token: "  " } }))
    test(`${name}: the plugin asks for its settings`, async (t) => {
      const { hint, gateway } = await setup(t, { config });
      assert.match(hint(), /address and the token/);
      assert.equal(gateway.calls.length, 0);
    });

  test("no settings at all", (t) => {
    const { ctx, hint } = createFakeCtx({ guard: createGuard(t), config: undefined });
    activate(ctx);
    assert.match(hint(), /address and the token/);
  });

  test("a secret arrives as a reference to the environment, as Bridex keeps it", async (t) => {
    const name = "EMULATORS_TEST_TOKEN";
    const guard = createGuard(t);
    const gateway = await createFakeGateway({ guard });
    process.env[name] = gateway.token;
    guard.cleanup(() => delete process.env[name]);
    const { ctx, check, hint } = createFakeCtx({ guard, config: { url: gateway.url, token: `\${${name}}` } });
    activate(ctx, { dir: installed(guard) });
    assert.equal(hint(), null);
    assert.equal((await check()).ok, true);
  });

  test("a reference to a variable that is not set counts as empty", async (t) => {
    const { hint } = await setup(t, { config: { token: "${EMULATORS_TEST_NOT_SET}" } });
    assert.match(hint(), /address and the token/);
  });

  test("an address without https is refused before anything is sent", async (t) => {
    const { hint } = await setup(t, { config: { url: "http://pool.example.com" } });
    assert.match(hint(), /must be an https: address/);
  });

  test("a copy without install data asks to be installed properly", async (t) => {
    const { hint } = await setup(t, { data: null });
    assert.match(hint(), /Install this plugin from the catalog/);
  });

  test("good settings: no hint, and the log names the connector of the installed commit", async (t) => {
    const { hint, logs } = await setup(t);
    assert.equal(hint(), null);
    const sha256 = createHash("sha256").update("// the installed connector\n").digest("hex");
    assert.ok(logs[0].text.includes(sha256.slice(0, 12)), logs[0].text);
    assert.ok(logs[0].text.includes(`https://raw.githubusercontent.com/example/bridex-plugin-emulators/${COMMIT}/connect.mjs`), logs[0].text);
  });
});

describe("the check", () => {
  test("names the Android versions of the pool", async (t) => {
    const { check } = await setup(t, { versions: ["34", "35"] });
    assert.deepEqual(await check(), { ok: true, message: "The emulator pool answers. Android versions: 34, 35." });
  });

  test("a pool without Android is not good", async (t) => {
    const { check } = await setup(t, { versions: [] });
    assert.deepEqual(await check(), { ok: false, message: "The emulator pool answers, but it has no Android version." });
  });

  test("a wrong token", async (t) => {
    const { check } = await setup(t, { config: { token: "tok_wrong" } });
    assert.deepEqual(await check(), { ok: false, message: "The emulator pool does not accept the token or key." });
  });

  test("a gateway that cannot be reached", async (t) => {
    // port 1 of this computer: nothing listens there
    const { check } = await setup(t, { config: { url: "http://127.0.0.1:1" } });
    assert.deepEqual(await check(), { ok: false, message: "The emulator pool cannot be reached." });
  });

  test("a shutdown ends a running check", async (t) => {
    const { check, gateway, shutdown } = await setup(t);
    gateway.fault("GET", /identity|catalog/, "hang", 2);
    const result = check();
    await until(() => gateway.calls.length === 2);
    await shutdown();
    assert.deepEqual(await result, { ok: false, message: "The call to the emulator pool was stopped." });
  });
});

describe("the install data", () => {
  const read = (t, data) => installedSource(installed(createGuard(t), data));

  test("gives the repository and the commit", (t) => {
    const source = read(t);
    assert.deepEqual(source, { owner: "example", repo: "bridex-plugin-emulators", commit: COMMIT });
    assert.equal(connectorUrl(source), `https://raw.githubusercontent.com/example/bridex-plugin-emulators/${COMMIT}/connect.mjs`);
  });

  test("a clone address with .git and a commit in quotes are the same", (t) => {
    const digits = "1234567890".repeat(4);
    assert.deepEqual(read(t, installData({ repo: `${REPO}.git`, commit: `"${digits}"` })), { owner: "example", repo: "bridex-plugin-emulators", commit: digits });
  });

  const refused = {
    "another host": { repo: "https://git.example.com/example/plugin" },
    "an address that only begins like GitHub": { repo: "https://github.com.example.com/example/plugin" },
    "an ssh address": { repo: "git@github.com:example/plugin.git" },
    "a user in the address": { repo: "https://user@github.com/example/plugin" },
    "a longer path": { repo: "https://github.com/example/plugin/tree/main" },
    "a path that goes up": { repo: "https://github.com/example/.." },
    "a command in the address": { repo: "https://github.com/example/$(id)" },
    "a quote in the address": { repo: "https://github.com/example/a';id;'" },
    "a branch instead of a commit": { commit: "main" },
    "a short commit": { commit: COMMIT.slice(0, 12) },
    "a command after the commit": { commit: `${COMMIT};id` },
  };
  for (const [name, change] of Object.entries(refused)) test(`refuses ${name}`, (t) => assert.equal(read(t, installData(change)), null));

  test("refuses a file without the two fields", (t) => assert.equal(read(t, "version: 0.1.0\n"), null));
});

describe("the files of the plugin", () => {
  test("plugin.yaml and package.json have the same version", () => {
    const version = /^version: (\S+)$/m.exec(own("plugin.yaml"))?.[1];
    assert.equal(version, JSON.parse(own("package.json")).version);
  });

  test("plugin.yaml says what the plugin needs", () => {
    const manifest = own("plugin.yaml");
    assert.match(manifest, /^name: emulators$/m);
    assert.match(manifest, /^kind: integration$/m);
    assert.match(manifest, /^  required: \[url, token\]$/m);
    assert.match(manifest, /^    token:\n(      .*\n)*      secret: true$/m);
  });
});
