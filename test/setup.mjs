/** The whole plugin on the fakes, as the tests of the tools start it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import activate from "../index.mjs";
import { createClock, createFakeCtx, createFakeGateway, createGuard, createInstance, until } from "./fakes.mjs";

export const MINUTE = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

export async function setup(t, { clock = createClock(), ...options } = {}) {
  const guard = createGuard(t);
  const gateway = await createFakeGateway({ guard, clock, ...options });
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "emulators-"));
  if (!options.dir) {
    guard.cleanup(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "connect.mjs"), "// the connector\n");
    writeFileSync(join(dir, ".bridex-install.yaml"), `commit: ${COMMIT}\nrepo: https://github.com/example/plugin\n`);
  }
  const instance = createInstance();
  let fake;
  /** Start the plugin, or start it again on the same instance; `prepare` may change its ctx first. */
  const start = (prepare = () => {}) => {
    const next = createFakeCtx({ guard, clock, instance, config: { url: gateway.url, token: gateway.token } });
    prepare(next);
    fake = next;
    guard.cleanup(() => next.shutdown());
    activate(next.ctx, { dir, clock });
    return next;
  };
  const first = start(options.prepare);

  const say = async (...args) => (await fake.call(...args)).content[0].text;
  /** The settings were saved, or the server was updated: an orderly end and a new start. */
  const reload = async () => {
    await fake.shutdown();
    start();
  };
  /** The label of a lease job ends with the lease, which is another one in every test. */
  const jobs = () => fake.instance.jobs.map((j) => [j.label.replace(/ wrk_\S+$/, ""), j.status]);
  const calls = (method, path) => gateway.calls.filter((c) => c.method === method && path.test(c.path));
  /** Let time run in steps until the promise ends: the plugin pauses between its attempts. */
  const running = async (promise, step = 1000) => {
    let over = false;
    const end = () => (over = true);
    promise.then(end, end);
    await until(async () => over || (await clock.advance(step), over), { what: "the call to end" });
    return promise;
  };
  return { ...first, guard, clock, gateway, say, jobs, calls, running, start, reload, shutdown: () => fake.shutdown(), crash: () => fake.crash() };
}

/** What the connect command hands to the connector. */
export function accessIn(answer) {
  const packed = /EMULATOR_ACCESS='([^']+)'/.exec(answer)?.[1];
  assert.ok(packed, answer);
  return JSON.parse(Buffer.from(packed, "base64url").toString());
}
export const only = (map) => {
  assert.equal(map.size, 1);
  return [...map.values()][0];
};
export const other = { agent: "second", sessionKey: "agent:second:chat:1" };
