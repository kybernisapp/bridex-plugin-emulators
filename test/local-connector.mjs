/**
 * The plugin as if the installer had put it here, with this checkout's
 * connector. Agents download it from GitHub at the installed commit; here a
 * file server on this computer takes GitHub's place, the rest of the connect
 * command stays as the plugin wrote it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorUrl, installedSource } from "../command.mjs";

const EXAMPLE = "bash check.sh";

export async function localConnector() {
  const content = readFileSync(new URL("../connect.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "emulators-"));
  writeFileSync(join(dir, "connect.mjs"), content);
  writeFileSync(join(dir, ".bridex-install.yaml"), `commit: ${"0123456789".repeat(4)}\nrepo: https://github.com/example/plugin\n`);
  let requests = 0;
  const server = createServer((_, res) => {
    requests++;
    res.end(content);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    /** for `activate` */
    dir,
    requests: () => requests,
    /**
     * The line an agent copies from the answer of emulator_open, with its own
     * command in place of the example; null when the answer has none yet.
     */
    commandIn(answer, own = EXAMPLE, { close = false } = {}) {
      const line = answer.split("\n").find((text) => text.startsWith("EMULATOR_ACCESS="));
      if (!line) return null;
      const from = connectorUrl(installedSource(dir));
      const end = ` -- ${EXAMPLE}`;
      assert.ok(line.includes(from) && line.endsWith(end), "the connect command looks different");
      const start = line.slice(0, -end.length).replace(from, `http://127.0.0.1:${server.address().port}/connect.mjs`);
      return `${start}${close ? " --close" : ""} -- ${own}`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
