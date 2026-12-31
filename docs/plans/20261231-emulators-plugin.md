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
  - A repeated request with the same `Idempotency-Key` returns the same request. A `runId` chosen by the caller stays on the lease and is in the list of leases. The list has no `createdAt` and no `os`; a single lease has both.
  - `adb emu rotate` through exec answers `OK` with the instance's token and 403 with a handover key.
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
- The pool's token never appears in a tool answer, a log line or an error. Error texts are the plugin's own: the gateway's text can name leases of other agents.

## Testing Strategy
- **Unit tests** against a fake gateway in `test/fakes.mjs`: a real local HTTP and WebSocket server that behaves as described under Technical Details, with a clock and timers the test controls, and a fake `ctx`.
- **Connector tests** call the exported functions with injected clock, intervals and pins; real processes are used for exit codes, signals, SIGKILL and the sandbox. A fake `adb` comes first in `PATH`. No network, no real `adb`.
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
- 2026-12-31 grill: **accepted** - the queue job is tracked before the request is sent, and the plugin's own `runId`/`Idempotency-Key` ties job, request and lease together (Tasks 3, 5) - decided by grill: `GET /v1/leases` does not show waiting requests and the gateway drops `requestId` on restart; replay and `runId` checked on the running gateway.
- 2026-12-31 grill: **accepted** - the grant time and Android version come from `GET /v1/leases/<id>` (Technical Details, Task 5) - decided by grill: the list has neither, checked on the running gateway.
- 2026-12-31 grill: **accepted** - closing a request whose device is being prepared leaves a `closing` job that releases the later grant (Task 4) - decided by grill: 409 `REQUEST_NOT_CANCELLABLE` comes before a lease exists.
- 2026-12-31 grill: **accepted** - a failed request wakes the agent with the reason (Task 4) - decided by grill: the agent was told to end its run.
- 2026-12-31 grill: **accepted** - wakes may repeat after a crash, never after an orderly reload (Task 5) - decided by grill: `wakeAgent` returns nothing and merges only pending wakes.
- 2026-12-31 grill: **accepted** - reopening renews first and replaces a lease that has ended (Task 3) - decided by grill: background wakes may start late.
- 2026-12-31 grill: **accepted** - the per-agent lock is not held while waiting; one deadline per tool call (Task 3) - decided by grill: two waits of 120 s exceed the limit of a tool call.
- 2026-12-31 grill: **accepted** - the connector renews to 90 s before anything else and one renewal at a time (Task 10) - decided by grill: a renewal sets the deadline to now plus its TTL.
- 2026-12-31 grill: **accepted** - the deadline travels in `EMULATOR_ACCESS`, so it holds while the server is away; 60 minutes is a constant, not a setting (Tasks 2, 5, 10) - decided by grill: the handover key may renew; the accepted decision names one value.
- 2026-12-31 grill: **accepted** - limits for a tunnel that never opens, and a check of the lease after a failed upgrade (Tasks 7, 9) - decided by grill: `WebSocket` hides the HTTP status.
- 2026-12-31 grill: **accepted** - one `adb` connection at a time instead of a general multiplexer (Task 7) - decided by grill: an `adb` server keeps one TCP connection per network device.
- 2026-12-31 grill: **accepted** - the key leaves the environment before the first child process; hash check on every start, checked source data, private cache folder (Tasks 2, 9) - decided by grill: children inherit the environment; the cache is writable by the agent.
- 2026-12-31 grill: **accepted** - a supervisor ends `adb` and the agent's command when the connector is killed (Task 9) - decided by grill: a killed process cannot pass on a signal.
- 2026-12-31 grill: **accepted** - the plugin writes its own error texts (Task 1) - decided by grill: the gateway's `REQUESTER_ALREADY_LEASED` names another agent's lease.
- 2026-12-31 grill: **accepted** - no fallback to a version tag; without install data the plugin asks to be installed properly (Task 2) - decided by grill: the installer writes `repo` and `commit` for both ways of installing; a tag could differ from the installed copy.
- 2026-12-31 grill: **accepted** - `emulator_status` shows only the agent's own state (Task 6) - decided by grill: no flow uses the pool's numbers.
- 2026-12-31 grill: **accepted** - the old connector task became three, the plugin's queue and restart two, the leak check moved to Task 1 and coverage to the validation commands - decided by grill: the parts fail independently; a ticked line is no check.
- 2026-12-31 grill: **accepted** - connector parts take clock, intervals and pins as parameters, a stub exists from Task 2 (Tasks 2, 7) - decided by grill: a test cannot move the clock of another process; Tasks 2 and 3 need the file's hash.

## Validation Commands
- npm ci
- npm run check
- npm run coverage

## Implementation Steps

### Task 1: Repository skeleton and the gateway client
- [x] create `package.json` (`type: module`, private, `version` 0.1.0, `engines.node >= 22`; scripts `test` = `node --test "test/*.test.mjs"`, `check` = `node --check` over every `.mjs` file, `coverage` = the tests with `--experimental-test-coverage --test-coverage-lines=80`) with exact dev dependencies `zod` 4 and `ws` 8, and commit `package-lock.json`
- [x] create `gateway.mjs`: a client over the global `fetch` with `requestLease`, `waitRequest`, `cancelRequest`, `leases`, `lease`, `renew`, `release`, `handover`, `exec`, `identity`, `catalog`, each with a time limit; `Content-Type: application/json` on every body; `https:` only, `http:` for loopback addresses
- [x] throw `GatewayError { status, code }` with a message written by the plugin for every known code and a general one otherwise; the gateway's own text goes nowhere, because it can name leases of other agents of the instance
- [x] create `test/fakes.mjs` with the fake `ctx` and the fake gateway without its tunnel: requests, queue, idempotent replay, grants, TTL, handover scope, exec stream, 415 without the content type
- [x] let the fakes fail a test when the pool's token appears in a tool answer, log line, error, job or wake prompt, or the one-device key anywhere but in the answer of `emulator_open`; test that a planted leak fails
- [x] write tests for the client: success of every call, exec stream split across chunks
- [x] write tests for errors: JSON errors, non-JSON answers, time-out, refused connection, plain `http:` address, a message with another agent's lease
- [x] run targeted tests - must pass before task 2

### Task 2: Settings, health check and the connect command
- [x] create `plugin.yaml`: `name: emulators`, `version` equal to `package.json`, `kind: integration`, `config_schema` with `url` and `token` (`secret: true`), both required
- [x] create `index.mjs` with `activate(ctx)`: `needsConfig` when a setting is empty or the plugin was not installed by the installer (no `repo` and `commit`), `registerCheck` that calls identity and catalog and names the Android versions, `onShutdown`
- [x] create a stub `connect.mjs` that prints one line and exits 1; tasks 6 to 10 fill it. `activate` computes its SHA-256 from the file
- [x] create `command.mjs`: `installedSource(dir)` reads `.bridex-install.yaml` and accepts only `https://github.com/<owner>/<repo>` and a 40-digit commit; `connectorUrl(source)`; `connectCommand({ sourceUrl, sha256, access })` returns the one-line shell command described under Technical Details with every value quoted
- [x] write tests for the settings: missing, wrong token, unreachable gateway, good, missing install data, equal versions
- [x] write tests that run the command in `sh` with a local file server: first download, second run from the cache, two at once, wrong hash refused, a changed cached file replaced, a link in its place refused, HOME with a space, shell characters in the source refused
- [x] ➕ resolve `${NAME}` references in the settings: Bridex keeps a `secret: true` value in its credentials store and hands the plugin the reference
- [x] run targeted tests - must pass before task 3

### Task 3: emulator_open and emulator_close
- [x] add `emulator_open { android?: string }`: make a random id `bx-<uuid>`, track the job `emulators: queue <android>` with it as `externalId`, then send the request with that id as `runId` and `Idempotency-Key`, TTL 10 minutes, label `<workspace>/<agent>` cut to 64 printable characters; on a grant track `emulators: lease <android>` with the same id, settle the queue job, make a handover key and answer with the command, a two-line example and the time limits
- [x] an agent that already holds an emulator: renew it to 10 minutes (never past its deadline) and answer with a fresh key and command; when the lease is gone, settle its job and make a new request in the same call; another Android version is refused with the advice to close first
- [x] hold the agent's lock only while state changes, not while waiting: a second open joins the running wait, a close interrupts it; one deadline of 150 s covers a whole tool call
- [x] add `emulator_close`: release, settle the job, say so when there was nothing to close; only the agent's own emulator can be closed
- [x] write the tool descriptions as the agent's only instruction: when to use it, put the whole check in one script, one command at a time on an emulator, `--close` for background jobs, what survives between commands, never copy the key elsewhere
- [x] write tests for the grant, reopening with 5 s left and after the lease ended, two opens at once, two agents, two workspaces with agents of the same name, close
- [x] write tests for errors: unknown Android version lists the available ones, gateway down, a lost answer to the request (the replay finds the same one), limit per requester reached, a grant whose handover fails is released
- [x] run targeted tests - must pass before task 4

### Task 4: Queue, wake-up and closing
- [x] after 120 s of waiting answer with the place in the queue and "end your run, you will be woken"; the job exists already, only the answer changes
- [x] poll while there are own jobs: on a grant track the lease job, wake the agent in its conversation (`key: emulators:<id>`, no `sessionKey` when it is null), then settle the queue job; `emulator_open` by the woken agent returns the command and withdraws a wake that has not started
- [x] on a request that failed, was cancelled by someone else or is unknown to the gateway wake the agent once with the reason and settle the job as failed; network errors and 503 keep it
- [x] `emulator_close` cancels a waiting request; on 409 without a lease track `emulators: closing` with the same id and settle the queue job: the poller releases the lease as soon as it is granted and wakes nobody, and a new `emulator_open` starts its own request
- [x] ➕ only one request of an instance can wait at the gateway (see ⚠️ under Technical Details): when an own request already waits, a 409 `REQUESTER_ALREADY_LEASED` keeps the queue job, and the poller sends the request again, oldest job first, when the one before it is over; the same 409 without an own waiting request is the limit and is reported; test it with two and three agents
- [x] write tests for the queue, the wake-up, a failed request, the woken agent's open
- [x] write tests for close while queued, while booting, at the moment of the grant, and with a release that fails at first
- [x] run targeted tests - must pass before task 5

### Task 5: Time limit and restart
- [x] the deadline of a lease is its `createdAt` plus 60 minutes (constant): release it then; settle the job of a lease that ended by itself, waking nobody
- [x] on `activate` adopt own jobs from `ctx.jobs.pending()`: find the lease by `runId`, else send the same request again under the same `Idempotency-Key`; a queue job older than 2 hours is settled as failed; on `onShutdown` stop timers and waits, release nothing, wake nobody
- [x] write tests for the time limit: at minute 60, restart at minute 50 and at minute 70, a grant while the server was away, an emulator never picked up
- [x] write tests for reload 1 s and 119 s into a wait, restart with a queued, held and closing emulator, gateway restarted or away for a while
- [x] write tests with a crash after each step (tracked, sent, granted, woken): no emulator is lost, a wake may repeat only after a crash and never after an orderly reload
- [x] ➕ a wake that has not started stays when its lease ends by itself (the agent was promised one); the agent's next open or close withdraws it, and an open without a version takes the same version again
- [x] ➕ after a restart ask the gateway about the adopted requests one after the other, oldest first: which of them it has is not known, and only one of an instance can wait there
- [x] run targeted tests - must pass before task 6

### Task 6: emulator_status and emulator_rotate
- [x] add `emulator_status`: the agent's own emulator with the minutes left, or its place in the queue, or neither
- [x] add `emulator_rotate`: `adb emu rotate` through exec with the plugin's token on the agent's own lease, a quarter turn per call, with the hint that an app may lock its orientation
- [x] write tests for both, with and without an emulator
- [x] write tests for a refused exec, a stream that ends without an exit event, a non-zero exit code
- [x] run targeted tests - must pass before task 7

### Task 7: Connector, the tunnel
- [x] make `connect.mjs` (no imports but `node:`) export `createTunnel`, `ensureAdb` and `runSession` with the clock, intervals, pins and folders as parameters, so tests need no real minutes; `main()` runs only when the file itself is started, also through a link
- [x] write the tunnel client for the frames under Technical Details: one WebSocket and a listener on `127.0.0.1` with a free port. An `adb` server keeps one connection per device, so there is one at a time: a new one resets the one before and takes the next even number; END or RESET from the worker closes the local socket, a closed local socket sends RESET
- [x] honour flow control both ways: send only within the credit, grant credit after the local socket took the bytes, pause the local socket otherwise
- [x] when the socket drops, reconnect with a growing pause for at most 60 s; `WebSocket` hides the HTTP status, so after a failed upgrade ask `GET /v1/leases/<id>` with the key: 403 ends it, 401 and 404 only when there was no tunnel before (see ⚠️ "A gateway that has just started"), 503 and network errors go on; stop on 4001 and 4003
- [x] add the tunnel endpoint to the fake gateway, with frame tests written from the documented bytes
- [x] write tests: 20 MB both ways with a slow reader, a second connection replaces the first, frames at the size limit, a dropped socket that comes back
- [x] write tests for REFUSED, tunnels switched off for good, a lease that ended while disconnected, a revoked key, a malformed frame
- [x] run targeted tests - must pass before task 8

### Task 8: Connector, getting adb
- [x] use the `adb` of `PATH` when `adb version` answers within 5 s (a program for another processor does not)
- [x] otherwise take the pinned files under Technical Details into `${XDG_CACHE_HOME:-$HOME/.cache}/bridex-emulators/adb-<pin>`: download in parallel, check SHA-256, unpack with `dpkg-deb -x` or `unzip` into a temporary folder beside it, move into place, so parallel runs never see half of it
- [x] on another system, or without the unpacking tool, stop with one line that says to put `adb` into `PATH`
- [x] write tests with a local file server and small made-up archives: first run, cached run, two at once, wrong hash, an interrupted download, unsupported system
- [x] write a test that every pinned entry has an `https:` address with a fixed version or date and a 64-digit hash
- [x] run targeted tests - must pass before task 9

### Task 9: Connector, the adb session
- [x] take `EMULATOR_ACCESS` out of the environment before the first child process starts; no child, argument or message gets the key
- [x] start an own `adb` server (`nodaemon server start`) on a free port, connect it to the tunnel, wait until the device answers, set `immersive_mode_confirmations confirmed`; when tunnel and device are not ready within 120 s, release the lease and exit 75 with the reason
- [x] run the server and the agent's command under a small supervisor that holds a private pipe to the connector and ends both process groups when the pipe closes, so kill -9 leaves nothing behind
- [x] put a folder first in `PATH` whose `adb` passes everything on, except: `start-server`, `kill-server` and `emu kill` do nothing and succeed, `emu rotate` names the tool `emulator_rotate`
- [x] write tests for the wrapper, the environment of every child, a server that does not start, a device that never answers
- [x] write a test that kills the connector with SIGKILL while a command with a child of its own runs: all processes end and the ports close
- [x] run targeted tests - must pass before task 10

### Task 10: Connector, the agent's command and the lease
- [x] renew to 90 s as the very first action, before getting `adb`, then every 30 s, one renewal at a time and never past the deadline in `EMULATOR_ACCESS`; at the deadline, when the lease is gone, or after 90 s without a renewal, stop the command and exit 75 with the reason
- [x] run the command after `--` with `ANDROID_SERIAL` and `ANDROID_ADB_SERVER_PORT`; return its exit code (128 + n for a signal); pass SIGINT and SIGTERM on to its process group
- [x] at the end wait for a running renewal, then renew once for 10 minutes, or release with `--close`; leave no processes and no temporary files; a failed clean-up never changes the exit code
- [x] write tests for exit codes 0, 5 and a signal, SIGTERM to the connector, `--close`, no command given, a failed last renewal
- [x] write tests for a lease that ends in the middle, the deadline, a slow renewal at the end, SIGKILL before and after the first renewal, and that the real intervals are 30 s and 90 s
- [x] write the macOS sandbox test: writes denied except HOME and `$TMPDIR`
- [x] run targeted tests - must pass before task 11

### Task 11: The whole path and the live test
- [x] write a test of the whole path on the fakes: `emulator_open`, run the returned command in a clean environment, a second command on the same emulator, `emulator_close`
- [x] create `test/live/run.mjs`: open through the plugin with a fake `ctx` and the local `connect.mjs` served from this computer, install the APK given as an argument, start it, rotate, save a screenshot, check `--close`, check that after SIGKILL the lease is gone within 100 s; it prints no token or key and always releases what it took
- [x] test that the live script stops with a clear line when its variables are missing
- [x] run targeted tests - must pass before task 12

### Task 12: Verify acceptance criteria
- [x] verify all requirements from Overview are implemented
- [x] verify that no file holds an internal address, name, token or key, and that `connect.mjs` imports only `node:` modules
- [x] run all Validation Commands, including the full test suite
- [x] ➕ the sandbox test runs its connector without `NODE_V8_COVERAGE`: under `npm run coverage` Node wrote its reports outside the allowed folders and the test failed

### Task 13: [Final] Update documentation
- [x] write `README.md`: what it does, the four tools, setup with a token of the gateway and `lease.maxPerRequester`, what an agent token allows and why agents never see it, the time limit and what it does not stop, the live test, release steps (version, commit)

## Technical Details

**Plugin context used**: `ctx.config`, `ctx.log`, `ctx.z`, `ctx.registerTool({ name, description, schema, handler(args, call) })` with `call = { workspace, agent, runId, sessionKey, taskId }`, `ctx.registerCheck`, `ctx.needsConfig`, `ctx.onShutdown`, `ctx.wakeAgent({ workspace, agent, key, prompt, sessionKey })`, `ctx.withdrawWake({ workspace, agent, key })`, `ctx.jobs.track({ workspace, agent, taskId, sessionKey, runId, externalId, model, label })` → id, `ctx.jobs.settle(id, { status, result | error })`, `ctx.jobs.pending()`. Nothing else, so instances from Bridex 0.1.1296 on have all of it (the build that added `ctx.withdrawWake`). The minimum is 0.1.2487 all the same: only from there on does an update without a restart of the server load the plugin's inner modules anew, not `index.mjs` alone. A tool call may take up to about 170 s.

**Jobs**: labels `emulators: queue <android>`, `emulators: lease <android> <lease id>`, `emulators: closing`, all with `externalId` = the plugin's id `bx-<uuid>`, which is also the lease's `runId` and the request's `Idempotency-Key`. `model` holds the Android version: after a restart a closing job needs it to send the same request again. The queue job is tracked before the request is sent. Order on a grant: track the lease job, wake, settle the queue job. A crash between two steps may repeat a wake, never lose an emulator. `ctx.wakeAgent` merges a repeated key only while the earlier wake is pending. When Bridex does not take a wake, it is tried again for 10 minutes and the queue job stays until then; a closing job of the same request is tracked only after it, because after a restart the closing job hides the queue job. A job that cannot be tracked or settled and a wake that cannot be withdrawn are tried again, the last time at the shutdown; a lease job only when the agent has a key already, else the queue job stays and the next run wakes the agent. A cancel that is refused (401, 403) is tried again for 2 hours; after each failed attempt the next agent in the line may send its request once, because the refused one may be over; a waiting request that may no longer be read is given up and cancelled the same way, after the agent was told.

**Gateway calls** (`Authorization: Bearer <token>`):

| Call | Notes |
|---|---|
| `POST /v1/lease-requests` | `{"platform":"android","os":"34","ttlMs":600000,"runId":"bx-…","label":"ws/agent"}`, header `Idempotency-Key`; the same key returns the stored request until 10 minutes after it finished; 201 `{"request":{"id","state","queuePosition"?,"lease"?,"error"?}}` |
| `GET /v1/lease-requests/<id>?wait=60` | returns on a change of state or after 60 s; states `queued`, `downloading`, `reclaiming`, `provisioning`, `booting`, `granted`, `failed`, `cancelled` |
| `DELETE /v1/lease-requests/<id>` | 204; 409 `REQUEST_NOT_CANCELLABLE` once granted, and also once the device is being prepared, when there is no lease yet |
| `GET /v1/leases` | leases of the whole instance: `id`, `runId`, `label`, `ttlMs`; not `createdAt` or `os` |
| `GET /v1/leases/<id>` | `{"lease":{"id","runId","os","createdAt","expiresAt","ttlMs"}}`; allowed with the handover key. `requestId` is lost when the gateway restarts, do not use it |
| `POST /v1/leases/<id>/renew` | `{"ttlMs":90000}`; allowed with the handover key |
| `DELETE /v1/leases/<id>` | 202; allowed with the handover key |
| `POST /v1/leases/<id>/handovers` | 201 `{"secret":"slk_…"}`, shown once, may be made again |
| `POST /v1/leases/<id>/exec` | `{"tool":"adb","args":["emu","rotate"]}`; server-sent events `output`, then `exit {"exitCode"}` or `error`; 403 with the handover key |
| `GET /v1/identity`, `GET /v1/catalog?platform=android` | for the check and the list of versions |

A body without `Content-Type: application/json` gets 415. Errors: `{"error":{"code","message"}}`: 401 `UNAUTHENTICATED`, 403 `FORBIDDEN`, 404 `UNKNOWN_LEASE`, 409 `REQUESTER_ALREADY_LEASED` / `IDEMPOTENCY_CONFLICT` / `EXEC_LEASE_ENDED`, 422 `UNKNOWN_MODEL` / `RUNTIME_MISSING` / `PASSTHROUGH_REFUSED`, 503 `NO_CAPACITY` / `WORKER_UNREACHABLE` (the lease is still valid, retry). A lease id contains a dot and is passed back as it came.

⚠️ **One waiting request per instance** (found in Task 1 in the source of Simlock 0.13.0, `leasing/wait-queue.js`, `requesterLimitDecision`; not checked on the running gateway): a requester that has a request in the queue or being prepared gets 409 `REQUESTER_ALREADY_LEASED` for the next one on the same platform, whatever `lease.maxPerRequester` is. All agents of an instance are one requester. The fake gateway does the same.

⚠️ **A gateway that has just started** (found in review in the source of Simlock 0.13.0, `gateway/fleet-forwarding.js` `REBUILD_WINDOW_MS`, `auth/strategies/handover`; not checked on the running gateway): for up to 60 s, until the emulator's computer has reported, the gateway does not know a lease that is alive. `GET /v1/leases/<id>` answers 404, the list omits it and its handover key gets 401; only renew, release and exec with the instance's token answer 503. So:
- the plugin takes a 404 of a read for the end only when a renewal says 404 too, and after its own restart it looks for a lease that is not listed for 60 s, also for one that a waiting request may have been granted meanwhile: sent again to a gateway that has forgotten it, the request would get a second emulator;
- that can still happen when the gateway grants a request and restarts within those 60 s, or after a lost answer. So 60 s after a request was sent again the plugin gives back every lease with its `runId` that is not the request's own; without that it would end by itself after 10 minutes. The same is done when the request is refused, for example because that lease fills the limit. When the plugin restarts before that, the agent's lease is the one its lease job names, and when that one has ended the others go back too; without a name (nobody was told yet, or a job of an earlier version) it is the one with the latest `createdAt`, chosen only when that is known of all of them;
- the request sent again may still wait while the first emulator is the only one. A plugin that restarts then finds the first lease and would leave that request behind: it keeps the only place of the instance in the queue and gets an emulator nobody wants. So before the queue or closing job is ended the plugin asks whether a request is stored under the id and cancels it. When that does not work for a minute, the agent gets its emulator all the same and the plugin goes on trying for 2 hours: each attempt before that renews the lease. The question is the same `Idempotency-Key` with `"os":"0","noWait":true`: 409 `IDEMPOTENCY_CONFLICT` when there is one, else a refusal without an emulator, a place in the queue or a download (source of Simlock 0.13.0, `gateway/fleet-admission.js` `#checkAdmission`, `leasing/lease-request-book.js` `replay`; not checked on the running gateway). `GET /v1/lease-requests` would list them, but not for an agent's token;
- a 404 for a request (`UNKNOWN_LEASE_REQUEST`) may hide a grant whose answer was lost, so its leases are looked for and given back the same way;
- a 401 or 403 for a request that is sent again does not say that the gateway has none: it is cancelled later like a refused cancel;
- a 404 for a new handover key is checked by a renewal too;
- the connector takes 401 and 404 for the end only when the lease was not alive before; otherwise its limits decide (60 s without a tunnel, 90 s without a renewal).

**Jobs and tasks** (found in review in the source of Bridex, `runtime/idleResume.ts`): a running job with the task or run of an agent counts as something that will wake it, and a task left undone is then not resumed. The lease and closing jobs wake nobody, so they carry `taskId: null` and `runId: null`.

**Tunnel**: WebSocket `GET /v1/leases/<id>/tunnel` with the key. Off by default: `capabilities.tunnel.enabled` must be true on the gateway and on the computer with the emulator. One binary message per frame: tag byte, 4-byte big-endian connection number, payload; 65541 bytes at most.

| Tag | Name | Sent by | Payload |
|---|---|---|---|
| `0x01` | HELLO | client, first, connection 0 | `{"tunnels":[{"kind":"emulator","emulatorPort":"adb"}]}` |
| `0x81` | READY | worker | the same list |
| `0x82` | REFUSED | worker | `{code, message}`, then close 4003 |
| `0x02` | OPEN | client | `{"kind":"emulator","emulatorPort":"adb"}`, even connection numbers, each above the last; DATA may follow at once |
| `0x03` | DATA | both | up to 65536 bytes |
| `0x04` | CREDIT | both | 4-byte count of further bytes the reader accepts |
| `0x05` | END | both | no more bytes from this side |
| `0x06` | RESET | both | closes the connection; from the worker `{reason}` |

Each direction starts with a window of 262144 bytes. Close codes: 4001 the lease or key ended, 4003 refused or revoked, 1001 the gateway stopped, 1011 the lease's worker stopped answering.

**`WebSocket` of Node** (measured in Task 7 with 22.14.0, 22.22.1 and 26.8.1): after a failed upgrade Node 22 sends only `error`, Node 26 `error` and `close`; Node 26 repeats an upgrade once by itself after a 401. The connector takes either event as the end of an attempt. It shows no pings, so a connection that died without a word is found by bytes that stay without CREDIT for 60 s while nothing else arrives. A `close()` the other side never answers holds the process, so `main()` ends with `process.exit`.

**Connect command**: `connect.mjs` is fetched with `curl` from `https://raw.githubusercontent.com/<owner>/<repo>/<commit>/connect.mjs` into `${XDG_CACHE_HOME:-$HOME/.cache}/bridex-emulators/connect-<first 12 digits of its SHA-256>.mjs`, checked against the full SHA-256 that the plugin takes from its own copy, before every start and not only after the download, and started as `EMULATOR_ACCESS='<base64url JSON: url, lease, key, until>' node <file> [--close] -- <command>`. The cache folder has mode 700. `until` is the lease's deadline, so the 60 minutes hold while the server is away. The answer shows the command with `bash check.sh`. The download and the check run in a fixed `sh -c` script that gets address and hash as arguments, so nothing leaks into the agent's shell; it hides the key from the programs it runs and ends with 75 when the connector could not be started.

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

In a Debian address `+` is written `%2B` when a server asks for it. Libraries lie in `usr/lib/<arch>-linux-gnu` and its `android` folder, `adb` in `usr/lib/android-sdk/platform-tools`; the library path is set only for `adb`, never for the agent's command: `ensureAdb` returns `{ path, env }`, `env` being what `adb` alone needs. Checked in Task 8 with all pinned files: they download and `adb version` answers on macOS ARM64 and, as an unprivileged user in `node:22-bookworm-slim`, on Linux ARM64 and x86-64.

**The adb session** (built in Task 9; checked with `adb` 33 on macOS and Debian's 29.0.6 on Linux ARM64 against a made-up device that speaks the `adb` protocol, not against a real emulator): `openSession` returns `{ run, lost, close }`, `runSession` uses it and already gives 75 when the emulator is lost in the middle, 128 + n for a signal, 127 and 126 for a command that cannot run, 64 for wrong use. The supervisor is `connect.mjs --supervise`; it also removes the session's folder, so SIGKILL leaves no files either. A client gets the server as `ADB_SERVER_SOCKET=tcp:127.0.0.1:<port>`: with a plain port `adb` starts a server of its own when it finds none, and that one would stay. When no `adb` can be had, the exit code is 75 but the lease is kept, because the agent can put one into `PATH`.

**The lease of a command** (built in Task 10): `keepLease` renews with a time limit of 25 s per call, so a call that hangs is over before the next one. SIGINT and SIGTERM go to the command's process group; one that comes before the command starts ends the connector with 130 or 143. When the emulator does not answer, or the lease is lost before the command starts, the emulator is given back, unless the gateway already said that the lease is gone. Without an `adb` the lease gets its 10 minutes back, or is released with `--close`. When the last renewal fails, the exit code stays and one line on stderr says to call `emulator_open` before the next command. The deadline is compared with the clock of the agent's computer.

**The live test** (built in Task 11): `EMULATORS_URL=… EMULATORS_TOKEN=… node test/live/run.mjs app.apk`; exit code 0 passed, 1 failed, 64 a variable or the APK is missing. The pool must not have the app installed beforehand: the script finds the package by comparing the lists before and after. `test/live.test.mjs` runs the script against the fakes; it has not run against a real pool yet, see Post-Completion.

## Post-Completion
*No checkboxes, done by the operator with a separate approval for each step*

- The 60 minutes bind the plugin and the connector. An agent that renews with its key by hand could go on while the server is down; only the gateway could forbid that.
- Raise `lease.maxPerRequester` on the gateway before two agents of one instance use the pool.
- Live test with a temporary token from a Linux ARM64 container and from a sandboxed macOS shell; revoke the token afterwards.
- Install on one instance, then the others; offer the plugin to the public catalog.
- Acceptance: an agent in an empty workspace, told only "check this APK on Android", takes an emulator by itself and gives it back.
- Measure how many emulators one computer of the pool can run.
