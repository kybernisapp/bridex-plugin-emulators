# bridex-plugin-emulators

Android emulators from a shared [Simlock](https://github.com/callstackincubator/simlock)
pool for [Bridex](https://bridex.app) agents. An agent of any workspace takes an
emulator, works with it through plain `adb` and gives it back. A project needs no
token, script or instruction of its own: the descriptions of the tools are the
instruction.

## How it works

```
agent ── emulator_open ──> plugin (Bridex server) ── agent token ──> Simlock gateway ──> emulator
  │                                                                       │
  └── one shell command ──> connector (next to the agent) ── key to one emulator
```

1. The plugin runs in the Bridex server and keeps the pool's token. It takes a
   lease at the gateway and makes a key that is good for this one emulator only.
2. The agent gets one shell command with that key. The command downloads the
   connector (`connect.mjs`, one file without dependencies) from this repository
   at the installed commit, checks its SHA-256 and starts it.
3. The connector carries `adb` to the emulator through the gateway, renews the
   lease and runs the agent's own command, in which plain `adb` reaches exactly
   that emulator. The agent may run on another computer than the server.

## Tools

| Tool | What it does |
|---|---|
| `emulator_open` | Takes an emulator, of an Android version if one is given (`android: "34"`), and returns the shell command. Called again it gives a new command for the same emulator. When none is free it waits up to 2 minutes, then gives the place in the queue; the agent ends its run and is woken when the emulator is ready. |
| `emulator_close` | Gives the emulator back with everything on it, or withdraws the request. |
| `emulator_status` | The agent's own emulator and the minutes left, or its place in the queue. Changes nothing. |
| `emulator_rotate` | Turns the screen by a quarter turn. The plugin does it, because `adb emu rotate` is not allowed with the agent's key. |

An agent has one emulator at a time. Its command ends in `-- bash check.sh`,
which the agent replaces by its own command. `--close` before that `--` gives the
emulator back as soon as the command ends; it is the right form for a background
job. What the command leaves running in the background ends with it.

The exit code is that of the agent's command, 128 + n when a signal ended it, 126
or 127 when it could not be started. Two codes are the connector's own: 75 means
that the emulator was not reached or was lost, or that this computer lacks
something the connector needs; 64 means a wrong command line or damaged access
data. One line on stderr says why.

## Setup

You need Bridex 0.1.2487 or newer (an older one keeps parts of the old version in
memory when the plugin is updated without a restart of the server) and a Simlock
gateway (built for version 0.13.0) with at least one computer that runs
Android emulators, at an `https://` address that both the Bridex server and the
agents can reach.

1. **Turn on tunnels.** They are off by default in Simlock, and the connector
   reaches the emulator through one. On the gateway:

   ```sh
   simlock --gateway config set capabilities.tunnel.enabled true
   ```

   and on every computer that runs Android emulators:

   ```sh
   simlock config set capabilities.tunnel.enabled true
   simlock daemon restart
   ```

   The gateway takes the value with its restart in step 3. The plugin's check
   cannot see this setting: without it `emulator_open` works, but every command
   ends with 75 and "There was no connection to the emulator for 60 seconds."

2. **Make a token** on the gateway, one for each Bridex instance, with the role
   `agent`. The secret is shown once. A token without `--expires-in` never expires.

   ```sh
   simlock --gateway token create --role agent --label team-a
   ```

3. **Raise `lease.maxPerRequester`** on the gateway. To the gateway a whole Bridex
   instance is one requester, and the default is 1: one emulator for all its
   agents together. A waiting request counts too, so set it at least one higher
   than the number of emulators in the pool: only below the limit is an agent
   queued and woken. A lower number is a hard limit for one instance. It holds for
   every requester of the gateway. For a pool of 4 emulators:

   ```sh
   simlock --gateway config set lease.maxPerRequester 5
   simlock --gateway daemon stop
   simlock --gateway daemon start
   ```

   The new values hold after the restart. An agent at the limit is told to try
   again in a few minutes; it is not queued.

4. **Install the plugin** from the catalog (Settings → Plugins → Catalog) or from
   its public `https://github.com/<owner>/<repo>` address with
   `plugin_admin install_git`. Copying the folder by hand is not enough: the
   installer notes the repository and the commit, and agents download the
   connector from there. For the same reason the repository must be public.

5. **Set the address and the token** in Settings → Plugins, or in `bridex.yaml`:

   ```yaml
   plugins:
     emulators:
       config:
         url: https://pool.example.com
         token: ${EMULATORS_TOKEN}
   ```

6. **Run the plugin's check** in Settings → Plugins. It names the Android versions
   of the pool.

### What the agent's computer needs

- Node 22 or newer, `curl`, and `sha256sum` or `shasum`.
- Direct HTTPS and WebSocket (`wss://`) access to the gateway, and HTTPS access to
  `raw.githubusercontent.com`. The connector sets up no proxy: with `HTTPS_PROXY`
  alone `curl` may work and the connector not.
- Permission to listen on ports of `127.0.0.1` and to connect to them.
- `adb`. When `PATH` has none that runs, the connector downloads a pinned one and
  checks its SHA-256: on Linux (ARM64, x86-64) from `snapshot.debian.org`, unpacked
  with `dpkg-deb`; on macOS from `dl.google.com`, unpacked with `unzip`.
- A writable `${XDG_CACHE_HOME:-$HOME/.cache}`: the connector and `adb` are kept
  there in `bridex-emulators`.
- A writable temporary folder (`$TMPDIR`) from which programs may be started.

### Waiting for an emulator

The gateway lets a requester have only one waiting request per platform, whatever
`lease.maxPerRequester` is. The plugin therefore lines up the requests of its
instance and sends them one after the other. Requests and emulators survive a
restart of the server and a reload of the plugin.

## The token and the key

**The agent token allows much more than using an emulator.** Its holder can run
commands on the pool's computers, with the rights of the account that runs
Simlock there: Simlock's own advice is to treat an agent token like shell access.
So agents never see it:

- it stays in the Bridex server; it is in no answer of a tool, no log line and no
  error, and errors of the gateway are replaced by the plugin's own texts;
- an agent gets a handover key instead. It can use, renew and give back one
  emulator. It cannot take another one or run commands on the pool's computers,
  and it ends with the lease.

The key is part of the shell command, so an agent is told not to write the command
into files, commits, messages or logs. The connector takes the key out of the
environment before it starts any other program.

When a token may have leaked, find its id with `simlock --gateway token list`,
take it back with `simlock --gateway token revoke <token-id>` and set a new one.
Emulators that are in use then lose their keys.

## Time limits

| Limit | Time |
|---|---|
| From `emulator_open` to the first command | 10 minutes |
| Between two commands | 10 minutes |
| Until the emulator answers, when a command starts | 2 minutes, then it goes back |
| Without a connection to the emulator while a command runs | 60 seconds, then the command is stopped with 75 |
| After the connector was killed or lost the network | 90 seconds |
| With one emulator in all | 60 minutes |

When a time is over the emulator goes back to the pool with everything on it, and
a command that still runs is cut off. The 60 minutes count from the moment the
emulator was given out. They are a constant, not a setting, and are kept twice:
the plugin takes the emulator back, and the connector stops by itself, also when
the server is away.

What the limit does not stop:

- **A key used by hand.** The key may renew its lease. While the Bridex server is
  down or the plugin is off, an agent that calls the gateway itself instead of
  using the connector can go on after the 60 minutes. When the plugin runs again
  it takes the emulator back. Only the gateway could forbid this.
- **The next emulator.** An agent may open a new one right after the old one.
- **A wrong clock.** The connector compares the end with the clock of the agent's
  computer. The plugin uses the server's.

## Development

Plain ES modules for Node 22, no build step, no runtime dependencies.

```sh
npm ci
npm test              # against a fake gateway, needs no network
npm run check         # syntax of all files
npm run coverage      # the tests, and at least 80 % of the lines; needs Node 22.8
```

### Live test

It runs the plugin and the `connect.mjs` of this checkout against a real pool and
is not part of `npm test`:

```sh
EMULATORS_URL=https://pool.example.com EMULATORS_TOKEN=... node test/live/run.mjs app.apk
```

It installs and starts the app, turns the screen, saves two screenshots, checks
that `--close` gives the emulator back, and that the lease of a killed connector
is gone within 100 seconds. It takes one or two emulators, one after the other,
for about four minutes, longer when it must wait in the queue.

- Use a temporary token (`--expires-in 2h`) and revoke it afterwards.
- The emulator must not have the app already: the test finds the app by comparing
  the installed packages before and after.
- It prints no token and no key, and gives back what it took, also when it fails
  or is interrupted. If that does not work, it names what is left.
- Exit code: 0 passed, 1 failed, 64 a variable or the APK is missing.

### Release

This repository is public: no internal addresses, names, tokens or keys in files
or commit messages.

1. Raise the version in `plugin.yaml` and `package.json`; a test compares them.
   `npm version --no-git-tag-version <version>` changes `package.json` and
   `package-lock.json`, `plugin.yaml` is changed by hand. People see the version;
   instances find an update by the commit in the catalog.
2. Run `npm ci`, `npm run check`, `npm run coverage` and the live test.
3. Commit, and push to the public repository. The commit must be there before
   anyone installs it: agents download `connect.mjs` at exactly this commit.
4. Put the new `version` and the full 40-digit `commit` into the plugin's entry in
   the catalog, with `min_bridex: 0.1.2487`; raise that when the plugin starts to
   use a newer part of `ctx`. An instance takes the new commit at its next start or
   when someone updates the plugin in Settings → Plugins. One that installed from
   the address runs `plugin_admin install_git` again.

Never remove a released commit from the public repository, for example by a force
push: instances that have it installed would hand out a command that cannot
download the connector.
