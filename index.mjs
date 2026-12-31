/**
 * emulators: Android emulators from a shared Simlock pool for Bridex agents.
 *
 * The plugin runs in the Bridex server and keeps the pool's token. An agent gets
 * a key to one emulator and a shell command that starts the connector
 * (connect.mjs) next to the agent, maybe on another computer than the server.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectorUrl, installedSource } from "./command.mjs";
import { createGateway } from "./gateway.mjs";
import { createPool } from "./pool.mjs";
import { registerTools } from "./tools.mjs";

// Bridex gives a check 15 s; ours must end first to say what is wrong
const CHECK_MS = 10_000;

/** Bridex keeps a secret setting as a `${NAME}` reference and gives it to the plugin as it is. */
const setting = (value) => String(value ?? "").replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => process.env[name] ?? "").trim();

/**
 * @param {object} ctx the plugin context of Bridex, which passes nothing else
 * @param {object} [options] for tests
 * @param {string} [options.dir] the folder the plugin is installed in
 * @param {{ now, setTimeout, clearTimeout }} [options.clock]
 */
export default function activate(ctx, { dir = dirname(fileURLToPath(import.meta.url)), clock } = {}) {
  const url = setting(ctx.config?.url);
  const token = setting(ctx.config?.token);
  if (!url || !token) return ctx.needsConfig("Set the address and the token of the emulator pool.");

  const source = installedSource(dir);
  if (!source)
    return ctx.needsConfig(
      "Install this plugin from the catalog or from its public https://github.com/<owner>/<repo> address: agents download the connector from there, at the installed commit.",
    );

  let checker;
  let gateway;
  try {
    gateway = createGateway({ url, token });
    checker = createGateway({ url, token, callMs: CHECK_MS });
  } catch (e) {
    return ctx.needsConfig(e.message);
  }

  const connector = {
    sourceUrl: connectorUrl(source),
    sha256: createHash("sha256").update(readFileSync(join(dir, "connect.mjs"))).digest("hex"),
  };
  ctx.log.info(`emulators: agents get the connector ${connector.sha256.slice(0, 12)} from ${connector.sourceUrl}`);

  const running = new AbortController();
  ctx.onShutdown(() => running.abort());

  registerTools(ctx, { pool: createPool({ ctx, gateway, clock, shutdown: running.signal }), connector });

  ctx.registerCheck(async () => {
    try {
      const { signal } = running;
      const [, { versions }] = await Promise.all([checker.identity({ signal }), checker.catalog({ signal })]);
      if (!versions.length) return { ok: false, message: "The emulator pool answers, but it has no Android version." };
      return { ok: true, message: `The emulator pool answers. Android versions: ${versions.join(", ")}.` };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });
}
