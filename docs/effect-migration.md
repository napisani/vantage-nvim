# Effect migration ledger

Baseline: `6b0cabdc80effb73303087af9091e23240cf8658` (`effect_ts`).

| Sources and callers | Contract and lifetime | Verification |
| --- | --- | --- |
| `index.ts`, Pi extension manifest | Interactive session owns replay, socket, turn snapshots and active tools. Print/RPC register tools but do not advertise a socket. Pi owns event and tool callback signatures. | Pi loader smoke, fake-Pi tests and Neovim integration |
| `server.ts`, `protocol.ts`, `actions.ts` | Version 1 JSON lines, owner-only Unix socket, workspace realpath and session match; requests ordered per connection; probe is short-lived. Lua remains the wire client and renderer. | Real sockets, malformed inputs, shutdown and Lua suite |
| `review.ts`, `tools.ts`, `messages.ts` | Actions and Pi replies produce events, send/withdraw agent messages, and broadcast in order. The Pi parameter schema is generated from Effect Schema. Message formatting is pure. | Existing action/reply scenarios and tool registration |
| `state.ts`, `store.ts` | Pure transitions, atomic validation of batches, session log replay and transient busy state. Session records are decoded before replay; unknown or rejected events are skipped. | Reducer, replay and transcript tests |
| `git.ts`, `snapshots.ts` | Git discovery and ref resolution; before/after snapshots never touch the real index, HEAD or stash. Scratch indexes and subprocesses are scoped, refs expire after 30 days, and unchanged trees reuse their snapshot. | Local Git fixtures and a controlled clock |
| `test/{fake,pi.test,review.test,server.test,state.test,turns.test}.ts`, `test/fixtures/review-v1.json`, `nvim/tests/support/extension_host.ts` | Node tests, real offline Pi registration and the Neovim harness exercise the review and socket. The fixture captures a baseline session's actual serialized events and state; stdin control is test-only. | Node and Neovim suites; isolated built artifact with Pi SDK |
| `scripts/build-plugin-package.ts`, `package{,-lock}.json`, `tsconfig.json`, `Makefile`, release workflow | Distributable plugin tree copies source and frozen dependency metadata, not tests. | Build, frozen artifact install and loading |

`tools/oxlint` contains 64 synchronized copies of shared lint files, not
Vantage sources. Lua, Vim syntax and the release workflow are unchanged.
Baseline: 40 Node tests, 259 Neovim tests on 0.12.6, and 259 central Oxlint
spacing violations across 16 owned sources. The baseline health-buffer test
fails on the 0.13.0 nightly because of timing; release CI uses 0.12.x.

## Remaining boundaries

- `index.ts`: Pi owns callbacks and their return types. A per-session
  `ManagedRuntime` owns the socket, background work and operations entered from
  those callbacks. TypeBox exists only in `tools.ts` as the Pi SDK adapter for
  JSON Schema generated from Effect Schema; no application-owned Zod or
  TypeBox validators remain. Pi's own dependency tree is separate.
- `server.ts`, `git.ts` and `snapshots.ts`: Node supplies Unix sockets, owner and
  mode metadata, argv-based child processes and filesystem operations. Effect
  scopes their lifetime; Git receives the fiber's abort signal. Native Node
  adapters keep the existing Node floor (the matching Effect platform Node
  package requires Node 22.19+). `scripts/build-plugin-package.ts` uses Node's
  filtered copy and writes the CLI result. The test host owns stdin/stdout and
  Node's test runner owns the test promises.
- `state.ts` uses Effect `Result` for a pure reducer; `messages.ts` uses native
  string formatting, including JSON quoting for command text. Domain values,
  pure lookups and collections used only within a calculation stay synchronous.

Protocol v1 keeps the same Lua envelopes, request IDs and response kinds. The
existing input length limit applies to both complete and partial frames. Invalid
session entries still do not prevent replaying the rest of the session. Rolling
back means reverting the migration together with the npm manifest and lock.

## Verification

The registered check passed with Node 22.23.3 and Neovim 0.12.6: 48 Node tests
and 259 Neovim tests. Project lint, central Oxlint (21 authored files selected
by `typescriptSources()` and `oxlintArgs()`) and Effect language diagnostics
(21 checked, no diagnostics) passed. The copied distribution passed
`npm ci --omit=dev`, both offline Pi host tests, and a headless Neovim plugin
load. It contains 13 extension source files and no tests.

The distribution grew from 422,851 to 435,349 bytes before dependencies.
One cold Node 22 import measured 196 ms at baseline and 235 ms after the port;
these are smoke measurements, not a startup benchmark.

The first six-lens review confirmed that replay needed a historical fixture.
The fixture records a baseline question, answer, recalled round, walkthrough,
and turn, and compares the rebuilt state after JSON encoding. Independent
verification dropped the silent-replay warning: skipping unknown or rejected
entries was already the recovery contract at baseline; no incompatible record
produced by Vantage was demonstrated.
