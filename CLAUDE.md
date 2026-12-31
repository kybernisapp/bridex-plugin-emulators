# bridex-plugin-emulators

A Bridex plugin that gives agents Android emulators from a shared Simlock pool.
What it does and how it is set up: `README.md`. Facts about the gateway, the tunnel
protocol and the decisions behind the code: `docs/plans/`.

## Commands

- `npm ci`, `npm run check` (syntax), `npm run coverage` (all tests, Node 22.8+)
- one file: `node --test test/queue.test.mjs`
- `test/live/run.mjs` needs a real pool and is not part of the tests

## Files

- `index.mjs` settings and activation; `tools.mjs` everything agents read
- `pool.mjs` who has which emulator: requests, queue, limits, restart
- `gateway.mjs` client of the Simlock gateway
- `command.mjs` the shell command an agent gets
- `connect.mjs` the connector: it runs next to the agent, not in the server
- `test/fakes.mjs` clock, gateway and `ctx` for the tests

## Rules

- `connect.mjs` is downloaded as one file: it imports `node:` modules only. The
  plugin has no runtime dependencies.
- The pool's token and the gateway's own error texts never reach an answer, log
  line, error, job or wake. The one-device key is only in the answer of
  `emulator_open`. The guard in `test/fakes.mjs` fails a test that leaks one.
- There is no state file. After a restart the jobs are read back by their labels
  (`emulators: queue`, `lease`, `closing`), `externalId` and `model`, so a change
  must still understand the jobs of the version before.
- Order at a grant: track the lease job, wake the agent, end the queue job. A crash
  in between may repeat a wake but loses no emulator.
- A 404 or 401 about a lease is no proof that it ended: a gateway that has just
  started answers so for up to a minute.
- Only parts of `ctx` listed in the fake `ctx` are used. A new one raises the
  minimum Bridex version in `README.md`.
- This repository is public: no internal addresses, names, tokens or keys. Examples
  use `https://pool.example.com`. The versions in `plugin.yaml` and `package.json`
  are equal.
