# Report: Android emulators from a shared pool for Bridex agents
plan: `docs/plans/20261231-emulators-plugin.md` | branch: `emulators-plugin` | base: `main` | mode: full | executor: claude | task model: claude:opus:medium | review model: claude:opus:high | started: 2026-12-31T11:01:54Z | finished: 2026-12-31T14:23:26Z

## Summary
**Task (from the plan):**

> - A Bridex plugin that lets any agent of any workspace take an Android emulator from a shared Simlock pool, work with it through plain `adb`, and give it back.
> - Today every project needs its own token, script and instruction. With the plugin a project needs nothing: the tool descriptions are the instruction.
> - The plugin runs in the Bridex server process and keeps the pool's token. The agent gets a key to one emulator and one shell command. The command starts a small connector next to the agent, which may run on another machine than the server.

**Result:**

The repository held only a two-line README and the plan. It now holds a complete Bridex plugin, version 0.1.0:

- **Four agent tools:** `emulator_open`, `emulator_close`, `emulator_status` and `emulator_rotate`. Their descriptions are the agent's only instruction.
- **Server side:**
  - a Simlock gateway client (`gateway.mjs`)
  - queueing, wake-ups, the 60-minute limit and restart recovery (`pool.mjs`)
  - settings and a health check (`index.mjs`)
- **Agent side:** a one-file connector (`connect.mjs`) that tunnels `adb`, fetches a pinned `adb` when none is available, renews the lease and runs the agent's command. The shell command from `command.mjs` checks the connector's SHA-256 before every start.
- **Tests and docs:** a suite against a fake gateway, a live-test script, and a README with setup, limits and release steps.

All 13 tasks are ticked. The last reported full run passed 382 of 382 tests. **Nothing has run against a real pool yet:** the live test has only been exercised against the fakes, and several gateway behaviours are taken from the Simlock 0.13.0 source.

| Phase | duration_ms | Approx. |
|---|---:|---:|
| tasks | 5525724 | 1 h 32 min |
| internal review | 2912916 | 48 min 33 s |
| evaluation | 2376155 | 39 min 36 s |
| external review | 1277318 | 21 min 17 s |
| other | 34 | under 1 s |

These timings cover work through finalize, before report assessment and archival. Finalize was not run, so there was no base sync.

## Change scope
| stage | code | tests | docs | other | added | deleted | vs tasks |
|---|---:|---:|---:|---:|---:|---:|---:|
| tasks | +2389 | +5113 | +293 | +51 | +7846 | -81 | 100% |
| internal review | +206 | +478 | +105 | +0 | +789 | -162 | +10% |
| codex:gpt-6.3-astra:high | +347 | +653 | +7 | +0 | +1007 | -90 | +13% |
| post-review | +0 | +0 | +0 | +0 | +0 | -0 | +0% |

The change has 33 files, 9392 additions and 83 deletions in 16 commits. 31 files are new; only `README.md` and the plan were modified.

- **Plugin code:** `index.mjs`, `tools.mjs`, `pool.mjs` (1045 lines), `gateway.mjs`, `command.mjs`, `connect.mjs` (1130 lines).
- **Manifests:** `plugin.yaml`, `package.json`, `package-lock.json`. There are no runtime dependencies; `ws` and `zod` are for development only.
- **Tests:** 20 files under `test/`, including the fake gateway, the fake `adb` and the live-test script.
- **Docs:** `README.md`, `CLAUDE.md`, the plan.

Commits by stage:

- **Tasks (13 commits):** `62a0e47` to `1040ce4`.
- **Internal review (2 commits):** `63f67eb` touched 18 files, mostly the connector, the pool and their tests. `b5218c8` was a small follow-up to the connector and README.
- **External review (1 commit):** `6adcd66` added 1007 lines, 13% of what the tasks added. Of these, 653 are tests. Most of the code change is restart and failure handling in `pool.mjs`, which makes that file the best place to spend human review time.

Post-review changed nothing.

## Evidence
The plugin is new, so its features have no earlier behaviour to compare with. The before/after proof comes from defects found in external review. The evaluator reported regression tests that fail on the old code and pass on the new. This report did not rerun them.

| Behaviour | Before | After |
|---|---|---|
| Handover answers 404 after a gateway restart | Treated as the end of the lease; a second emulator was allocated while the first was active | The 404 is checked by a renewal and the agent keeps its emulator |
| Bridex fails to take a wake | The wake was lost and the agent might never resume | Retried for 10 minutes; the queue job stays until then |
| Closing-job write fails | A reload could hand a closed request back to the agent | The write is retried, with a last attempt at shutdown |
| Reload after a replayed request | The replay stayed in the queue and later took an unwanted emulator | It is found, then cancelled or released |
| Probe for a leftover request keeps failing | In 65 simulated minutes the lease was renewed 134 times and the agent never woken | The agent is woken within 3 minutes; an emulator not picked up is gone 12 minutes later |
| `_k` already exported by the caller | The handover key could reach child environments | The script unsets `_k` first |

Reported full-suite results grew with the fixes: 343 passing before them, then 355, 362, 368, 376 and finally 382 of 382. The final run was reported with 99.74% line coverage and a clean syntax check.

All of this ran against the fake gateway. If the fake differs from the real gateway, these tests cannot show it.

## Risk
**medium**

Merging is low risk because nothing existing changes. The rating reflects first use: the recovery logic is intricate and has not met a real gateway.

- **Public APIs:** this adds four tools with new names. The tool texts and connector exit codes (75, 64, 126, 127, 128 + n) become a contract once agents use them.
- **Data schemas:** there is no database or state file. Job labels, `externalId` and `model` act as the persisted format, so later versions must still read them. The lease label gained the lease id during review, and labels without one are still understood.
- **Configuration:** `url` and `token` are both required. The pool also needs tunnels switched on and a higher `lease.maxPerRequester`. The health check cannot detect disabled tunnels.
- **Concurrency:** this is the main risk. Agent calls, polling, renewals, wakes, reloads and gateway restarts all interleave, and external review found real defects here in five of its seven rounds.
- **Migrations:** none.
- **Security:** the pool token allows commands on the pool's computers. It stays in the server, and the test fakes fail any test that leaks it. Agents get a key to one emulator, which is part of the shell command they see.

Known remaining limits:

- **Unverified gateway behaviour:** three assumptions come only from the Simlock source. They are one waiting request per instance, the 60-second rebuild period, and the `os: "0"` / `noWait` probe for stored requests.
- **Stray leases:** rare combinations of a lost answer, a gateway restart and a plugin reload can leave a stray emulator for up to 10 minutes. If the gateway then lists only the stray, the agent can be given that one.
- **Failed job writes:** if Bridex refuses the last write at shutdown, or the server crashes before a retry, a closing intent can be lost or a wake repeated.
- **Time limit:** an agent that renews by hand with its key can pass 60 minutes while the server is down or the plugin is off.

## Merge danger
**Door:** two-way
A plain revert restores the previous state: the repository had no code, and merging neither installs nor publishes anything. This changes after release, because installed instances download `connect.mjs` at their exact commit, so a released commit must stay reachable.

**Blast radius:** isolated
Only this repository is affected until someone installs the plugin. After that it reaches the agents of that Bridex instance and the capacity of the shared pool.

## Migrations and operational steps
There is no database or data migration. Merging needs no action. Before first use:

1. Use Bridex 0.1.2487 or newer and a Simlock 0.13.0 gateway at an `https://` address that both the server and the agents can reach.
2. Set `capabilities.tunnel.enabled true` on the gateway and on every computer that runs emulators, then restart the daemons.
3. Create one gateway token per Bridex instance with the role `agent`.
4. Raise `lease.maxPerRequester` to at least one more than the number of emulators in the pool, then restart the gateway. The default of 1 allows one emulator for the whole instance.
5. Run the live test with a temporary token from a Linux ARM64 container and from a sandboxed macOS shell, then revoke the token.
6. Push the release commit to the public GitHub repository before anyone installs it.
7. Install from the catalog or with `plugin_admin install_git`. Copying the folder is not enough.
8. Set `url` and `token`, then run the plugin's check.
9. Start with one instance, then add the others and the catalog entry.

Agents' computers need Node 22 or newer, `curl`, `sha256sum` or `shasum`, and direct HTTPS and WebSocket access to the gateway. The connector sets up no proxy.

## Plan deviation
Every planned task was implemented. The differences are additions or corrections found along the way.

**Added items (all done)**
- **`${NAME}` references in settings are resolved.** Bridex passes a secret setting as a reference, not as its value.
- **Requests of one instance are lined up in the plugin.** The gateway allows one waiting request per requester; the others are sent oldest first.
- **An unstarted wake stays when its lease ends by itself.** The next open or close withdraws it, and an open without a version asks for the same version again.
- **After a restart, adopted requests are checked one at a time, oldest first.**
- **The sandbox test runs its connector without `NODE_V8_COVERAGE`.** Coverage reports were being written outside the allowed folders.

**Blocked items (both are ⚠️ findings about the gateway; no task was left undone)**
- **One waiting request per instance:** worked around by the line described above. Not checked on the running gateway.
- **A gateway that has just started:** for up to 60 seconds it may not know a live lease. The plugin confirms a 404 with a renewal, waits out that period, and gives back stray leases. Not checked on the running gateway.

**Skipped items:** none.

**Changes to the plan's design**
- The connector no longer treats every 401 or 404 as the end of a lease. It does so only when the lease was not alive before.
- The lease job's label now includes the lease id, so a restart finds the agent's own emulator.
- Lease and closing jobs carry no task or run id. Otherwise Bridex would not resume an unfinished task.
- The plan expected older Bridex instances to work. The minimum is now 0.1.2487, so that updates load the inner modules without a server restart.
- `CLAUDE.md` was added during internal review and was not a planned file.

The plan's Post-Completion steps, including the live test and the first installation, remain with the operator.

## Backlog
There were none.

## External review
### codex:gpt-6.3-astra:high
- label: codex
- iterations: 7
- duration_ms: 3653348
- ended by: done
- had findings: true

The seven iterations raised 24 findings: 23 were fixed and 1 was dismissed. The reviewer later agreed with the dismissal and withdrew that finding.

**Iteration 1**
- High: restart recovery can allocate two emulators to one agent -> fixed
- High: a handover 404 after a gateway restart orphans a live emulator -> fixed
- High: a failed queue-job settlement leaves a persistent orphan -> fixed
- High: a refused cancellation silently abandons the request -> fixed
- Medium: a database failure while settling a rejected request strands the agent -> fixed
- Medium: closing during a failed lease-job write can reopen the emulator -> fixed
- Medium: a transient `wakeAgent` failure loses the promised notification -> fixed
- Low: the handover key can leak through an already exported `_k` -> fixed

**Iteration 2**
- High: recovery can still allocate two emulators when the gateway restarts during it -> fixed (the second lease cannot be fully prevented; it is given back about 60 seconds after the request is sent again)
- High: a refused replay abandons the cancellation -> fixed
- High: a failed closing-job write can resurrect a closed request -> fixed (a hard crash before a retry succeeds can still lose the closing job)
- Medium: a failed wake after a refused poll is lost across a reload -> fixed
- Medium: a failed `withdrawWake` leaves a stale notification -> fixed
- Medium: a delayed lease-job write wakes an agent that already has access -> fixed

**Iteration 3**
- High: a reload before the delayed clean-up can switch the agent to the wrong emulator -> fixed
- High: a lost grant answer followed by a gateway restart can orphan a lease when the replay gets 409 -> fixed
- Medium: a refused cancellation can block other agents for two hours -> fixed
- Medium: the unnecessary-wake fix does not survive an orderly reload -> fixed (a wake can repeat if the last write fails or the server crashes)

**Iteration 4**
- Medium: a failed closing-job write can resurrect a request after an orderly reload -> dismissed (the final attempt at shutdown does happen and two tests cover it; the reviewer confirmed this in iteration 5)

**Iteration 5**
- High: recovery can abandon a replayed request -> fixed
- Medium: a lost polling answer can leave a granted emulator untracked -> fixed

**Iteration 6**
- High: a transient 404 or missing `createdAt` can select the wrong emulator -> fixed
- High: persistent replay-probe failures can extend a lease indefinitely -> fixed
- Medium: `--close` followed by a reload can leave the agent with a different emulator -> fixed

**Iteration 7**
- No issues found.

## Validation
Commands:
- `npm ci`
- `npm run check`
- `npm run coverage`

Timings:
- duration_ms: 407975
- runs: 9

The timing is the supplied total for all runs; no per-command times were supplied. Before the last commit the evaluator reported a clean syntax check and 382 of 382 tests passing. The live test against a real pool was not run.