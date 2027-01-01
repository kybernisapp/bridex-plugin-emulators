/**
 * The shell command that starts the connector next to the agent, and where the
 * connector comes from: this plugin's own repository at the installed commit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What the Bridex installer wrote down about this copy of the plugin.
 * @returns {{ owner: string, repo: string, commit: string } | null} null when it was
 *   not installed by the installer, or not from a public GitHub address
 */
export function installedSource(dir) {
  let text;
  try {
    text = readFileSync(join(dir, ".bridex-install.yaml"), "utf8");
  } catch {
    return null;
  }
  // YAML puts quotes around a commit that looks like a number
  const field = (name) => new RegExp(`^${name}: (["']?)(\\S+)\\1\\r?$`, "m").exec(text)?.[2] ?? "";
  const [, owner, name] = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(field("repo")) ?? [];
  const repo = name?.replace(/\.git$/, "");
  const commit = field("commit");
  if (!repo || repo === "." || repo === ".." || !/^[0-9a-f]{40}$/.test(commit)) return null;
  return { owner, repo, commit };
}

export const connectorUrl = ({ owner, repo, commit }) => `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/connect.mjs`;

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * Reads the connector from stdin into the file $1 if its SHA-256 is $2. The exit
 * code says what went wrong. It checks before it writes, so there is nothing to
 * delete afterwards.
 */
const KEEP = [
  `const fs = require("fs"), { createHash, randomUUID } = require("crypto"), [file, sum] = process.argv.slice(1)`,
  `const data = fs.readFileSync(0)`,
  `if (!data.length) process.exit(3)`,
  `if (createHash("sha256").update(data).digest("hex") !== sum) process.exit(4)`,
  `const fresh = file + "." + randomUUID()`,
  `try { fs.writeFileSync(fresh, data, { flag: "wx", mode: 0o600 }); fs.renameSync(fresh, file) } catch { process.exit(5) }`,
].join("; ");

/**
 * Gets the connector ($1: address, $2: SHA-256) and becomes it with the other
 * arguments. A fixed text for any POSIX sh: values come as arguments only.
 *
 * - The file is checked before every start: the agent can write to the cache.
 * - A download gets a name of its own and is moved into place, so two commands
 *   at once never see half a file.
 * - It deletes nothing: Claude Code refuses a command with an `rm` of a variable,
 *   and then the agent is left without its emulator.
 * - The key is out of the environment while other programs run. A variable that
 *   came from the environment stays exported when it is set, hence the first line.
 * - Exit code 75: the emulator was not reached, the agent's command did not run.
 */
const SCRIPT = [
  `unset _k`,
  `_k=$EMULATOR_ACCESS _u=$1 _s=$2 _m=$(umask)`,
  `unset EMULATOR_ACCESS`,
  `shift 2`,
  `umask 077`,
  `_d="\${XDG_CACHE_HOME:-$HOME/.cache}/bridex-emulators"`,
  `_f="$_d/connect-$(printf %.12s "$_s").mjs"`,
  `no() { echo "emulator: $1" >&2; exit 75; }`,
  `ok() { [ "$({ sha256sum <"$1" || shasum -a 256 <"$1"; } 2>/dev/null | cut -c1-64)" = "$_s" ]; }`,
  `node -e 'process.exit(parseInt(process.versions.node) < 22 ? 1 : 0)' 2>/dev/null || no "Node 22 or newer is needed"`,
  `mkdir -p "$_d" && [ ! -L "$_d" ] && chmod 700 "$_d" || no "cannot use the folder $_d"`,
  `if [ -L "$_f" ] || { [ -e "$_f" ] && [ ! -f "$_f" ]; }; then no "$_f is not a plain file, remove it"; fi`,
  `if ! ok "$_f"; then ` +
    `curl -fsS --retry 2 --connect-timeout 10 --max-time 60 "$_u" | node -e '${KEEP}' "$_f" "$_s"; ` +
    `case $? in 0) ;; 3) no "cannot download the connector" ;; 4) no "the downloaded connector is incomplete or changed: wrong SHA-256" ;; *) no "cannot write to $_d" ;; esac; fi`,
  `umask "$_m"`,
  `export EMULATOR_ACCESS="$_k"`,
  `exec node "$_f" "$@"`,
].join("; ");

/**
 * One line for the agent's shell. It ends in `-- bash check.sh`, which the agent
 * replaces by its own command; `--close` goes before the `--`.
 * @param {object} options
 * @param {string} options.sourceUrl address of connect.mjs
 * @param {string} options.sha256 of connect.mjs, 64 hex digits
 * @param {{ url: string, lease: string, key: string, until: string }} options.access
 */
export function connectCommand({ sourceUrl, sha256, access }) {
  const packed = Buffer.from(JSON.stringify(access)).toString("base64url");
  return `EMULATOR_ACCESS=${quote(packed)} sh -c ${quote(SCRIPT)} emulator ${quote(sourceUrl)} ${quote(sha256)} -- bash check.sh`;
}
