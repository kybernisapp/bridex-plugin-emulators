# Android emulators from a shared pool for Bridex agents

## Overview
- A Bridex plugin that lets any agent of any workspace take an Android emulator from a shared Simlock pool, work with it through plain `adb`, and give it back.
- Today every project needs its own token, script and instruction. With the plugin a project needs nothing: the tool descriptions are the instruction.
- The plugin runs in the Bridex server process and keeps the pool's token. The agent gets a key to one emulator and one shell command. The command starts a small connector next to the agent, which may run on another machine than the server.

## Decisions
- **Context**: agents run on Linux ARM64 and on macOS, where they are sandboxed. No official Android emulator runs on Linux ARM64, so emulators run on other computers behind a Simlock 0.13.0 gateway. An agent token of Simlock allows commands on those computers, so an agent must not hold it.
- **Chosen approach**: tools in the plugin → gateway over HTTPS → a lease and a one-device ("handover") key → one shell command → a connector that tunnels `adb`, renews the lease and runs the agent's command. Existing scripts that use `adb` work unchanged.
- **Rejected alternatives**: everything through plugin tools (every tap a separate call, existing `adb` scripts useless); no plugin, a common token and script in the agents' image (every agent could run commands on the pool's computers).
- **Verified facts** (checked against the running gateway on 2026-12-31 unless said otherwise):
  - A lease is granted in about 2 s when an emulator is free. With a handover key: renew answers 200, a new lease request 403. The key dies with the lease.
  - A lease with a 60 s TTL was back in the pool 59 s after its holder was killed.
  - Node 22's global `WebSocket` sends an `Authorization` header given as `new WebSocket(url, { headers })`.
  - Debian bookworm's `adb` (29.0.6) and its libraries, about 1 MB, run from a user folder with `LD_LIBRARY_PATH`, as an unprivileged user, on ARM64, and install and start an app on a pool emulator.
  - On macOS plain `mktemp -d` ignores `TMPDIR`; the agents' sandbox allows writes only to the agent's folders and `$TMPDIR`. Node's `os.tmpdir()` does use `TMPDIR`.
  - `ctx.jobs.pending()` returns the jobs of all plugins: filter by the label prefix.

## Context (from discovery)
- New repository, nothing to migrate. Plain ES modules, Node 22, `node --test`, no build step and no runtime dependencies. `zod` and `ws` are dev dependencies: the instance passes `ctx.z`, the tests need a WebSocket server.
- Pattern to follow for jobs, wake-ups, reload and test fakes: the public plugin `kybernisapp/bridex-plugin-e2b-blender` (`index.mjs`: `track`, `adoptJobs`, `settle`, `pollOnce`, `onShutdown`; `test/fakes.mjs`).
- Plugin contract: public repository documentation of Bridex, `docs/PLUGINS.md`. What this plugin uses is written out under Technical Details.

## Development Approach
- Use targeted tests for each implementation task (`node --test test/<file>`). Reserve the full suite for acceptance before review and for finalize after base sync.
- **Testing approach**: Regular (code first, then tests)
- Complete each task fully before moving to the next; small, focused changes.
- **Every task includes new or updated tests**, success and error cases, as separate items. Targeted tests pass before the next task starts.
- Update this plan when the scope changes.
- **This repository is public.** No internal addresses, machine names, user names, tokens or keys in code, tests, docs or commit messages. Examples use `https://pool.example.com`.
- The pool's token never appears in a tool answer, a log line or an error. Errors of the gateway are passed on as code and message only.

## Testing Strategy
- **Unit tests** against a fake gateway in `test/fakes.mjs`: a real local HTTP and WebSocket server that behaves as described under Technical Details, with a clock and timers the test controls, and a fake `ctx`.
- **Connector tests** start `connect.mjs` as a real process against the fake gateway, with a fake `adb` first in `PATH`. No network, no real `adb`.
- **Sandbox test** on macOS runs the connector under `sandbox-exec` with writes denied except its HOME and `$TMPDIR`; skipped elsewhere.
- **Live test** `test/live/run.mjs` needs `EMULATORS_URL` and `EMULATORS_TOKEN` and is not part of `npm test`.

## Progress Tracking
- Mark completed items with `[x]` immediately when done
- Add newly discovered tasks with ➕ prefix
- Document issues/blockers with ⚠️ prefix

## Decision Log
- 2026-12-31 design: **accepted** - public repository; the installer clones without credentials and the connector is downloaded from the repository at the installed commit.
- 2026-12-31 design: **accepted** - four tools: open, close, status, rotate; rotating Android needs `adb emu rotate`, which a one-device key may not run, so the plugin runs it.
- 2026-12-31 design: **accepted** - own connector in one file without dependencies instead of the npm package `simlock` (77 MB, 30 s to install); the tunnel protocol is small and documented.
- 2026-12-31 design: **accepted** - the connector gets `adb` itself, pinned by SHA-256, instead of waiting for a new agents' image.
- 2026-12-31 design: **accepted** - 10 minutes to connect, then a short lease of 90 s that the connector renews, at most 60 minutes in all. Not tied to the end of the agent's run: long checks go on in background jobs after it.
- 2026-12-31 planning: **accepted** - after a command that ended normally the lease is renewed once for 10 minutes, so an agent that works step by step keeps its emulator and the app's state while it thinks. `--close` gives the emulator back at once and is the advised form for background checks. A killed connector still frees it within 90 s.
- 2026-12-31 design: **accepted** - one emulator per agent, enforced by the plugin; the gateway counts a whole instance as one requester and needs a higher `lease.maxPerRequester`.
- 2026-12-31 design: **accepted** - a busy pool: wait up to 2 minutes in the call, then let the agent go and wake it.
- 2026-12-31 design: **accepted** - a restart or reload keeps emulators and queue places; state lives in `ctx.jobs` and in the gateway, there is no state file.

## Validation Commands
- npm ci
- npm run check
- npm test

## Implementation Steps

### Task 1: Repository skeleton and the gateway client
- [ ] create `package.json` (`type: module`, private, `engines.node >= 22`, scripts `test` = `node --test "test/*.test.mjs"` and `check` = `node --check` over every `.mjs` file) with exact dev dependencies `zod` 4 and `ws` 8, and commit `package-lock.json`
- [ ] create `gateway.mjs`: a client over the global `fetch` with `requestLease`, `waitRequest`, `cancelRequest`, `leases`, `release`, `handover`, `exec`, `identity`, `catalog`, each with a time limit; `https:` only, `http:` for loopback addresses
- [ ] throw `GatewayError { status, code, message }`; replace the token with `***` in every message before it leaves the module
- [ ] create `test/fakes.mjs` with the fake gateway (requests, queue, grants, TTL, handover scope, exec stream, tunnel endpoint) and the fake `ctx`
- [ ] write tests for the client: success of every call, exec stream split across chunks
- [ ] write tests for errors: JSON errors, non-JSON answers, time-out, refused connection, plain `http:` address, token never in a message
- [ ] run targeted tests - must pass before task 2

### Task 2: Settings, health check and the connect command
- [ ] create `plugin.yaml`: `name: emulators`, `kind: integration`, `config_schema` with `url` and `token` (`secret: true`), both required, and `max_minutes` (default 60, 5 to 240)
- [ ] create `index.mjs` with `activate(ctx)`: `needsConfig` when a setting is empty, `registerCheck` that calls identity and catalog and names the Android versions, `onShutdown`
- [ ] create `command.mjs` with a pure `connectCommand({ repo, ref, sha256, access })` that returns the one-line shell command described under Technical Details, and `installedSource(dir)` that reads `repo` and `commit` from `.bridex-install.yaml`, or falls back to the tag `v<version>`
- [ ] write tests for the settings: missing, wrong token, unreachable gateway, good
- [ ] write tests that run the command in `sh` with a local file server: first download, second run from the cache, two at once, wrong hash refused, HOME with a space
- [ ] run targeted tests - must pass before task 3

### Task 3: emulator_open and emulator_close
- [ ] add `emulator_open { android?: string }`: one request with TTL 10 minutes, label `<workspace>/<agent>` cut to 64 printable characters, an idempotency key; on a grant track the job, make a handover key and answer with the command, a two-line example and the time limits
- [ ] an agent that already holds an emulator gets a fresh key and command for the same one; asking for another Android version is refused with the advice to close first; calls of one agent run one after the other
- [ ] add `emulator_close`: release, settle the job, say so when there was nothing to close; only the agent's own emulator can be closed
- [ ] write the tool descriptions as the agent's only instruction: when to use it, put the whole check in one script, `--close` for background jobs, what survives between commands, never print the key elsewhere
- [ ] write tests for the grant, the repeated open, two agents, two workspaces with agents of the same name, close
- [ ] write tests for errors: unknown Android version lists the available ones, gateway down, limit per requester reached, a grant whose handover fails is released
- [ ] run targeted tests - must pass before task 4

### Task 4: Queue, wake-up, time limit and restart
- [ ] wait up to 120 s in `emulator_open`, then track the request as a queue job and answer with the place in the queue and "end your run, you will be woken"
- [ ] poll while there are own jobs: on a grant track the lease job, wake the agent once in its conversation (`key: emulators:<requestId>`), then settle the queue job; `emulator_open` by the woken agent returns the command and withdraws a wake that has not started
- [ ] release a lease `max_minutes` after its grant; settle the job of a lease that ended by itself; `emulator_close` cancels a waiting request, and releases when the grant came first
- [ ] on `activate` adopt own jobs from `ctx.jobs.pending()` and match them with `GET /v1/leases` by `requestId`; on `onShutdown` stop timers and pending waits, release nothing, wake nobody
- [ ] write tests for the queue, the wake-up, a failed request, cancel against grant, the time limit, an emulator never picked up
- [ ] write tests for reload during a wait, restart with a queued and with a held emulator, gateway away for a while: nothing released, nobody woken twice
- [ ] run targeted tests - must pass before task 5

### Task 5: emulator_status and emulator_rotate
- [ ] add `emulator_status`: the agent's own emulator or place in the queue, minutes left, busy and free emulators, Android versions; no leases of others by name
- [ ] add `emulator_rotate`: `adb emu rotate` through exec with the plugin's token on the agent's own lease, a quarter turn per call, with the hint that an app may lock its orientation
- [ ] write tests for both, with and without an emulator
- [ ] write tests for a refused exec, an exec that ends without an exit event, a non-zero exit code
- [ ] run targeted tests - must pass before task 6

### Task 6: Connector, the tunnel
- [ ] create `connect.mjs` (no imports but `node:`) with a tunnel client for the frames under Technical Details: one WebSocket, a listener on `127.0.0.1` with a free port, one numbered connection per TCP connection
- [ ] honour flow control both ways: send only within the credit, grant credit after the local socket took the bytes, pause the local socket otherwise; half-close with END, abort with RESET
- [ ] when the socket drops while the lease lives, reconnect with a growing pause; new local connections wait, old ones are reset; stop on 4001 and 4003
- [ ] write tests: echo of 20 MB both ways with a slow reader, 20 connections at once, half-close, RESET from either side, frames at the size limit
- [ ] write tests for REFUSED, a dropped socket, the end of the lease, a revoked key, a malformed frame
- [ ] run targeted tests - must pass before task 7

### Task 7: Connector, getting adb
- [ ] use the `adb` of `PATH` when `adb version` answers within 5 s (a program for another processor does not)
- [ ] otherwise take the pinned files under Technical Details into `${XDG_CACHE_HOME:-$HOME/.cache}/bridex-emulators/adb-<pin>`: download in parallel, check SHA-256, unpack with `dpkg-deb -x` or `unzip` into a temporary folder beside it, move into place, so parallel runs never see half of it
- [ ] on another system, or without the unpacking tool, stop with one line that says to put `adb` into `PATH`
- [ ] write tests with a local file server and small made-up archives: first run, cached run, two at once, wrong hash, an interrupted download, unsupported system
- [ ] write a test that every pinned entry has an `https:` address with a fixed version or date and a 64-digit hash
- [ ] run targeted tests - must pass before task 8

### Task 8: Connector, running the agent's command
- [ ] start an own `adb` server (`nodaemon server start`) on a free port under a shell that ends it when the connector dies, connect to the tunnel, wait until the device answers, set `immersive_mode_confirmations confirmed`
- [ ] run the command after `--` with `ANDROID_SERIAL`, `ANDROID_ADB_SERVER_PORT` and a folder first in `PATH` whose `adb` passes everything on, except: `start-server`, `kill-server`, `emu kill` do nothing and succeed, `emu rotate` names the tool `emulator_rotate`
- [ ] renew every 30 s with a TTL of 90 s; when the lease is gone or 90 s passed without a renewal, stop the command and exit 75 with the reason
- [ ] at the end return the command's exit code (128 + n for a signal); pass SIGINT and SIGTERM on to its process group; then renew once for 10 minutes, or release with `--close`; leave no processes and no temporary files; a failed clean-up never changes the exit code
- [ ] write tests for exit codes 0, 5 and a signal, SIGTERM to the connector, `--close`, no command given, the `adb` wrapper, a lease that ends in the middle, kill -9 (no renewals and no `adb` server afterwards)
- [ ] write the macOS sandbox test
- [ ] run targeted tests - must pass before task 9

### Task 9: The whole path and the live test
- [ ] write a test of the whole path on the fakes: `emulator_open`, run the returned command in a clean environment, a second command on the same emulator, `emulator_close`
- [ ] write a test of the whole path through the queue with a restart in the middle
- [ ] create `test/live/run.mjs`: open through the plugin with a fake `ctx`, install the APK given as an argument, start it, save a screenshot, check `--close`, check that after kill -9 the lease is gone within 100 s; it prints no token or key and always releases what it took
- [ ] test that the live script stops with a clear line when its variables are missing
- [ ] run targeted tests - must pass before task 10

### Task 10: Verify acceptance criteria
- [ ] verify all requirements from Overview are implemented
- [ ] verify that no file holds an internal address, name, token or key, and that `connect.mjs` imports only `node:` modules
- [ ] verify that the token appears in no answer, log line or error of any test (a check in the fakes that fails the test)
- [ ] run all Validation Commands, including the full test suite
- [ ] verify coverage of the plugin and connector modules is 80 % or more (`node --test --experimental-test-coverage`)

### Task 11: [Final] Update documentation
- [ ] write `README.md`: what it does, the four tools, setup with a token of the gateway and `lease.maxPerRequester`, what an agent token allows and why agents never see it, the live test, release steps (version, tag, commit)

## Technical Details

**Plugin context used**: `ctx.config`, `ctx.log`, `ctx.z`, `ctx.registerTool({ name, description, schema, handler(args, call) })` with `call = { workspace, agent, runId, sessionKey, taskId }`, `ctx.registerCheck`, `ctx.needsConfig`, `ctx.reportProblem`, `ctx.onShutdown`, `ctx.wakeAgent({ workspace, agent, key, prompt, sessionKey })`, `ctx.withdrawWake({ workspace, agent, key })`, `ctx.jobs.track({ workspace, agent, taskId, sessionKey, runId, externalId, model, label })` → id, `ctx.jobs.settle(id, { status, result | error })`, `ctx.jobs.pending()`. Nothing else, so older instances work. A tool call may take up to about 170 s.

**Jobs**: label `emulators: queue` with `externalId` = request id, and `emulators: lease` with `externalId` = request id as well; the lease is found by its `requestId`. A crash between two steps may repeat a step, never lose an emulator.

**Gateway calls** (`Authorization: Bearer <token>`):

| Call | Notes |
|---|---|
| `POST /v1/lease-requests` | `{"platform":"android","os":"34","ttlMs":600000,"label":"ws/agent"}`, header `Idempotency-Key`; 201 `{"request":{"id","state","queuePosition"?,"lease"?,"error"?}}` |
| `GET /v1/lease-requests/<id>?wait=60` | returns on a change of state or after 60 s; states `queued`, `downloading`, `reclaiming`, `provisioning`, `booting`, `granted`, `failed`, `cancelled` |
| `DELETE /v1/lease-requests/<id>` | 204; 409 `REQUEST_NOT_CANCELLABLE` once granted or started |
| `GET /v1/leases` | own leases with `id`, `requestId`, `os`, `expiresAt` |
| `POST /v1/leases/<id>/renew` | `{"ttlMs":90000}`; allowed with the handover key |
| `DELETE /v1/leases/<id>` | 202; allowed with the handover key |
| `POST /v1/leases/<id>/handovers` | 201 `{"secret":"slk_…"}`, shown once, may be made again |
| `POST /v1/leases/<id>/exec` | `{"tool":"adb","args":["emu","rotate"]}`; server-sent events `output`, then `exit {"exitCode"}` or `error`; 403 with the handover key |
| `GET /v1/identity`, `GET /v1/catalog?platform=android`, `GET /v1/status` | for the check and the status |

Errors: `{"error":{"code","message"}}`: 401 `UNAUTHENTICATED`, 403 `FORBIDDEN`, 404 `UNKNOWN_LEASE`, 409 `REQUESTER_ALREADY_LEASED`, 422 `UNKNOWN_MODEL` / `RUNTIME_MISSING`, 503 `NO_CAPACITY` / `WORKER_UNREACHABLE` (the lease is still valid, retry). A lease id contains a dot and is passed back as it came.

**Tunnel**: WebSocket `GET /v1/leases/<id>/tunnel` with the key. One binary message per frame: tag byte, 4-byte big-endian connection number, payload; 65541 bytes at most.

| Tag | Name | Sent by | Payload |
|---|---|---|---|
| `0x01` | HELLO | client, first, connection 0 | `{"tunnels":[{"kind":"emulator","emulatorPort":"adb"}]}` |
| `0x81` | READY | worker | the same list |
| `0x82` | REFUSED | worker | `{code, message}`, then close 4003 |
| `0x02` | OPEN | client | `{"kind":"emulator","emulatorPort":"adb"}`, even connection numbers, each above the last; DATA may follow at once |
| `0x03` | DATA | both | up to 65536 bytes |
| `0x04` | CREDIT | both | 4-byte count of further bytes the reader accepts |
| `0x05` | END | both | closes one direction |
| `0x06` | RESET | both | closes the connection; from the worker `{reason}` |

Each direction starts with a window of 262144 bytes; at most 256 connections. Close codes: 4001 the lease or key ended, 4003 refused or revoked, 1001 the gateway stopped, 1011 the lease's worker stopped answering.

**Connect command**: `connect.mjs` is fetched with `curl` from `https://raw.githubusercontent.com/<owner>/<repo>/<commit>/connect.mjs` into `${XDG_CACHE_HOME:-$HOME/.cache}/bridex-emulators/connect-<first 12 digits of its SHA-256>.mjs`, checked against the full SHA-256 that the plugin takes from its own copy, moved into place and started as `EMULATOR_ACCESS='<base64url JSON: url, lease, key>' node <file> [--close] -- <command>`. The answer shows it with `bash check.sh` as the command.

**Pinned adb** (addresses and hashes of the main files checked on 2026-12-31, the rest taken from Debian's package index; Debian files from `https://snapshot.debian.org/archive/debian/20261215T000000Z/`):

| System | File | SHA-256 |
|---|---|---|
| Linux ARM64 | `pool/main/a/android-platform-tools/adb_29.0.6-28_arm64.deb` | `878e7c045cc921acefb7634fda4d6042eec5c7a69b7fb62cb89d23979030daf1` |
| | `pool/main/a/android-platform-tools/android-liblog_29.0.6-28_arm64.deb` | `d21c4868a3118dd24feb5b7f82b7e1eaaf3c85544a1f26cd94fb0f9d9def9108` |
| | `pool/main/a/android-platform-tools/android-libbase_29.0.6-28_arm64.deb` | `cae49d095f25ab9fbadf2c062123885e87ac5bf861e2ab415510e5b60575decd` |
| | `pool/main/a/android-platform-tools/android-libcutils_29.0.6-28_arm64.deb` | `ac1565d9f4b4c1c8a3e50d577e785086856c8928089e0bb857adb9a5c52e4839` |
| | `pool/main/a/android-platform-external-boringssl/android-libboringssl_13.0.0+r24-2_arm64.deb` | `b7604d234939abbd7bf4eecd3f857dfbe018bf62c60c50690fb09abb762503fc` |
| | `pool/main/libb/libbsd/libbsd0_0.11.7-2_arm64.deb` | `ef00f132ddd268ee67d756998723ee18543db27ab34930c0a9f1cff75cf55382` |
| | `pool/main/libm/libmd/libmd0_1.0.4-2_arm64.deb` | `99a8c7dd591fae9fb37d8bf8dfdffa850e207fa405b3198c5b24711a5f972381` |
| | `pool/main/libu/libusb-1.0/libusb-1.0-0_1.0.26-1_arm64.deb` | `e0648086b231c9204514d31480d517cb1b51e301ac39e69335a67d01ec785608` |
| Linux x86-64 | `pool/main/a/android-platform-tools/adb_29.0.6-28_amd64.deb` | `a12693b0fab2edd8389017ce4589f59d11770dcdb585f090f3eff26f4a7d2dbc` |
| | `pool/main/a/android-platform-tools/android-liblog_29.0.6-28_amd64.deb` | `d495761ec2dc87070f6ac75c771d221d05e2be387cbaeab7e7c7fcd740ce4ce2` |
| | `pool/main/a/android-platform-tools/android-libbase_29.0.6-28_amd64.deb` | `c651582c9beb229b6a4581eef5d03796293aa2da3b602eafc5427b198060819f` |
| | `pool/main/a/android-platform-tools/android-libcutils_29.0.6-28_amd64.deb` | `12ac0a99beb683269d77af09bf80ddd7b8c428fda442c05070ea3ff50429718c` |
| | `pool/main/a/android-platform-external-boringssl/android-libboringssl_13.0.0+r24-2_amd64.deb` | `638b90834022a5dfe46c13778481d1d22b9b54eabee26a7bddf83253c14c009b` |
| | `pool/main/libb/libbsd/libbsd0_0.11.7-2_amd64.deb` | `bb31cc8b40f962a85b2cec970f7f79cc704a1ae4bad24257a822055404b2c60b` |
| | `pool/main/libm/libmd/libmd0_1.0.4-2_amd64.deb` | `03539fd30c509e27101d13a56e52eda9062bdf1aefe337c07ab56def25a13eab` |
| | `pool/main/libu/libusb-1.0/libusb-1.0-0_1.0.26-1_amd64.deb` | `0a8a6c4a7d944538f2820cbde2a313f2fe6f94c21ffece9e6f372fc2ab8072e1` |
| macOS | `https://dl.google.com/android/repository/platform-tools_r37.0.4-darwin.zip` | `afc79bd65189cd57bbd55ee86cecbf5ceac7df986eb44c089fe20b2797112045` |

In a Debian address `+` is written `%2B` when a server asks for it. Libraries lie in `usr/lib/<arch>-linux-gnu` and its `android` folder, `adb` in `usr/lib/android-sdk/platform-tools`; the library path is set only for `adb`, never for the agent's command.

## Post-Completion
*No checkboxes, done by the operator with a separate approval for each step*

- Raise `lease.maxPerRequester` on the gateway before two agents of one instance use the pool.
- Live test with a temporary token from a Linux ARM64 container and from a sandboxed macOS shell; revoke the token afterwards.
- Install on one instance, then the others; offer the plugin to the public catalog.
- Acceptance: an agent in an empty workspace, told only "check this APK on Android", takes an emulator by itself and gives it back.
- Measure how many emulators one computer of the pool can run.
