# Test Infrastructure

> Tests run in vitest (Node.js)

The TS reference server runs on **Node**; its tests run in **vitest**, with
`RuntimeDeps` (from `@fuzdev/fuz_app`) mocked by fuz_app's `create_mock_runtime`. The `fuzf` client is Rust, tested in `crates/fuz_forge/`.

A shared fixture or helper sits where what it *is* belongs, not where
its readers are (§ Route / RPC Integration Tests).

**This file is the map; each suite documents itself.** What a suite *pins* —
the divergence it caught, the controls its negatives need, why a case has its
shape — goes in that file's `@module` header, beside the assertions. Don't
re-narrate a suite here.

## Rules every suite shares

- A test that opens a database is named `.db.test.ts`; without the suffix it
  fails in the `unit` project (`unit_db_guard.ts`).
- An error a test logs fails it, unless the test declares it with
  `expect_logged_error` or `allow_logged_error` (`logged_error_gate.ts`). In
  the cross-backend projects an error the spawned backend logs fails teardown;
  the ones a suite of the standard projects provokes on purpose are allowed in
  `cross_backend/global_setup.ts`.
- The tests that drive real repos need `git` on `PATH`, and `python3` where the
  hooks run.

## Running

```bash
npm test              # gro test → vitest
npm run check         # the TS gate: types, tests, gen, format

# the cross-backend projects, gated so a bare `gro test` stays in-process:
npm run test:cross    # ts_node, rust, and the login-security pair, in one run
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres \
  npm run test:cross:parity  # the parity project, PostgreSQL only: fails naming the variable without it

# or one project at a time:
export FUZ_TEST_CROSS_BACKEND=1
# each `_rust` project's setup gives the backend a `pglet_server` of its own
# (built in this Cargo workspace), or a PostgreSQL database of its own under
# FUZ_TEST_POSTGRES_URL; the parity project runs only under that variable
npx vitest run --project cross_backend_ts_node                 # TS (Node), in-memory pglet
npx vitest run --project cross_backend_rust                    # Rust (testing_fuzfd, Axum)
npx vitest run --project cross_backend_login_security_ts_node  # own pair, limiters ENABLED
npx vitest run --project cross_backend_login_security_rust
```

Run those **one at a time**. `groupOrder` orders projects only inside one
run, so concurrent cross runs collide on the fixed ports; under
`FUZ_TEST_POSTGRES_URL` a second run of a project also fails on its database
(`fuz_testing_fuz_forge_<name>`, held by an advisory lock for the run).

The Rust DB suites run in `cargo test --workspace`, each test on a database of
its own through the spine's `fuz_testing::fresh_test_db`: an in-process pglet
server by default, so they run in parallel with nothing to create first.
`crates/fuz_forge_server/tests/common/` opens the databases and boots a forge
over one. A test that needs what only PostgreSQL has, such as a lock wait, is
`#[ignore = "postgres-only: …"]`. The PostgreSQL leg runs every DB test again,
those included, each in a database it creates and drops through
`FUZ_TEST_POSTGRES_URL` (a role with `CREATEDB`); CI's `rust` job runs it
against a Postgres service. Run it locally when you change code the
Postgres-only tests cover:
`FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres cargo test -p fuz_forge_server -- --include-ignored`.

The `rust` job's Postgres leg names its crates by hand
(`-p fuz_forge_server`); `cargo xtask check-release` holds that list to the
crates that dev-depend on `fuz_testing`. The crate's integration tests are one
binary, `suite`: a new file in `tests/` takes a `mod` line in `tests/main.rs`,
which `check-release` holds too, and one file runs with `--test suite <file>::`.

### After a schema change

After an intentional schema change, regenerate the two committed descriptions
of it and read the second's diff:

```bash
UPDATE_SCHEMA_READY=1 npx vitest run --project db schema_ready
UPDATE_SCHEMA_DESCRIPTION=1 FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres \
  cargo test -p fuz_forge_server --test suite schema_description:: -- --ignored
```

The first writes `src/lib/server/expected_schema.json`, the columns both
backends' `/ready` gates expect. The second writes
`crates/fuz_forge_server/schema_description.txt`, the whole schema as
PostgreSQL 18 renders it, so it catches a changed type, default, constraint, or
index that the column names can't show.

## Database Testing (`db_fixture.ts`)

**`describe_db`** runs every suite on fuz_app's default test database, the
in-memory **pglet-wasm** engine, and again on **PostgreSQL** when
`FUZ_TEST_POSTGRES_URL` is set. `describe_pg` is the same on PostgreSQL
alone, for a test that needs two connections at once. The production backends run
on Postgres, so the `pg` leg is the one on the production engine; CI sets the var.

Each suite starts on an empty, migrated database, and a `beforeEach` truncates
every table. The `db` project runs serially (`isolate: false`,
`fileParallelism: false`).

Build a `create_test_app` app in the test or a `beforeEach`, after the
truncate: it bootstraps a fresh keeper and checks fuz_app's database
invariants when the test finishes. An app built in a `beforeAll` loses its
keeper to the first truncate and is never checked. A test that writes a state
no wire path leaves (an actor tombstoned alone) excludes the invariant it
breaks, with the reason, on its own app (`exclude_db_invariants`).

The DB tests need no setup. To add the `pg` leg, point
`FUZ_TEST_POSTGRES_URL` at a PostgreSQL server and a role with `CREATEDB` —
the same variable the Rust DB tests read. A run killed before its `close()`
leaves `fuz_testing_*` databases; drop them by that prefix:

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npx vitest run --project db
```

## Route / RPC Integration Tests

- `server/routes/fuz_forge_test_helpers.ts` — the test-app factories, over
  `create_test_app`. `create_fuz_forge_test_app` mounts the routes and
  `create_fuz_forge_admin_test_app` the RPC endpoint too. A suite passes only
  what it varies: `route_deps` over `create_test_route_deps`' defaults, and
  `rpc_deps` for the repo actions. The defaults are closed (a throwing runtime,
  fact store and broadcast, no git, a 1 KiB upload cap, no origin carve-out, no
  private-host seeds) but for the disk: no free-space check, and no limit on
  uploads at once. A suite that needs one open says so. Keep them that way: a looser default would weaken every suite that says nothing.
- `server/routes/files_test_helpers.ts` — an upload and a delete on an account's
  session; `server/routes/files_seams.ts` is the file store's app with a seam
  for a concurrent write.
- `server/routes/repo_git_test_helpers.ts` — the git runtime and the two requests
  a git client sends.
- `server/routes/repo_cell_test_helpers.ts` — a repo cell seeded straight into the
  database, and a fake `spawn_collect` standing in for `git`.
- `server/routes/scoped_token_helpers.ts` — token-policy rows.
- `server/routes/auth_attack_surface_helpers.ts` — the attack-surface suites'
  app-surface spec, which the token-surface census and the cross suites read too.
- `cross_backend/{git_helpers,rpc_helpers,scoped_token_mint,ws_helpers}.ts`
  — git repo builders, the forge's repo create and Basic-auth pieces; the WebSocket
  upgrade probe; the JSON-RPC helpers (`post_rpc_session`,
  `post_rpc_bearer`, `get_rpc`, and the shared error-code aliases and
  probe ids the strictness suites read); the forge's scoped-token mints. The
  spine's own pieces come from fuz_app: the RPC path (`SPINE_RPC_PATH`), the
  narrowed-token mint (`mint_narrowed_api_token`) and the second-precision
  timestamp assertion (`assert_iso8601_seconds`).
- `git_upstream_server.ts` — a loopback HTTP git origin for `seed_from` clones,
  and one that redirects.
- `create_mock_runtime` from `@fuzdev/fuz_app/runtime/mock.ts` — the
  `RuntimeDeps` fake. The runtime runs no programs: a flow that does takes each
  as its own handle (the setup flows' `createdb` / `dropdb`), faked with
  fuz_app's `create_mock_program` / `create_mock_program_factory`, while a test
  that runs `git` itself uses the `git` runner in `cross_backend/git_helpers.ts`.

## Filesystem Testing

Tests that touch real disk (e.g. `server/routes/files.db.test.ts` /
`files.scoped_token.db.test.ts`, which drive fuz_app's `PgFactStore` disk CAS)
use a **per-suite tmp dir** with a suite-meaningful prefix, so `/tmp` listings
stay legible and abandoned crash dirs trace back to their origin. Build it in
`beforeAll` as `fuz_forge-<suite>-` plus random hex, and remove it in `afterAll`.

Content addressing makes cross-test reuse safe (same input, same path,
idempotent writes); tests that mutate or remove files between cases use unique
payloads. With `describe_db`, the DB truncates per test while the disk dir
lasts the suite.

## Svelte Rune Testing

A test file's name matches its module, `.svelte.` included: the tests of
`ui/capabilities.svelte.ts` are `ui/capabilities.svelte.test.ts`. The
extension also lets vite compile runes the test writes itself (`$state`,
`$effect.root()`).
`$effect.root()` is needed only when a test mutates state several times and
checks derived values after each: call `flushSync()` from `svelte` after each
mutation, and call the cleanup `$effect.root()` returns in `afterEach`.

## Attack-surface + fixture traps

Rules whose failure mode is silence rather than a red test.

**`skip_routes` cascades.** `describe_standard_attack_surface_tests` threads
one list into all three adversarial groups, so skipping a route for the auth
group drops its adversarial-input and adversarial-404 coverage too. When you
add a skip, say where the other two groups' coverage went — as the comment on
the existing `GET /api/facts/:hash` entry in
`server/routes/auth_attack_surface.test.ts` does.

**The fact routes need a fact-bearing fixture.** The round-trip validators
and the data-exposure suite, all in `server/routes/server.integration.db.test.ts`,
must run inside that file's `describe_forge_schema_db` and pass its `get_db`
(with `fuz_forge_audit_factory`) to `default_in_process_suite_options`. Against the
auth-only default each route's 404 becomes a missing-relation 500, which
round-trip fails on and data exposure silently *skips*
(`if (!res.ok) continue`).

## Parity fixtures (`fixtures/parity/`)

A pure function the two backends implement twice — the git stderr
classifiers, the ref / path / sha validators, the grammars, the token-policy
schema, the raw-query readers, the read-layer constants, the disk-budget
predicate, the surface-authority rule, the reserved cell kinds, the retired env
names, the action rate-limit bounds — keeps its cases in **one JSON fixture** both sides' unit
suites assert against, so a divergence fails a test instead of waiting for a
human to diff two tables. The exceptions are the hand-written twins of
§ In-process parity suites. The directory listing is the inventory.

`counts` declares each table's row count, and both loaders assert it: a row
added or dropped without changing its count fails on both sides.

**The marker rule.** A row one side cannot express carries `"rust_only": true`
or `"ts_only": true`, that side's loader skips it, and the marker always comes
with a `note` naming the missing construct; the consuming site carries the
reason on both sides.

**The censuses.** A fixture is anti-drift only while both sides read it — a
suite refactored back onto a hand-written table leaves the file in place,
correct and silently unshared. So each side asserts its set of consumed
fixtures: `fixtures/parity/parity_fixtures.meta.test.ts` (which also checks
every `source_*` resolves on disk) and
`crates/fuz_forge_server/tests/parity_fixture_census.rs`. The envelope, the
row shapes and the loader contract are in `fixtures/parity/load.ts`.

Two deliberate exceptions, each explained where it lives: `rate_limits.json`
pins upstream **bounds** and names wiring sites rather than an implementation
(`server/action_rate_limit_bounds.test.ts`), and `crates/fuz_forge_wire`'s
own tests read no fixture (it is spine-free and relocatable, so no
`include_str!` outside its own root):
`crates/fuz_forge_server/src/handlers/repo_id.rs` runs its id and slug grammars
over `repo_id.json` and `repo_slug.json`.

## In-process parity suites

Some of the TS↔Rust contract is held in-process on each side: by a shared
fixture, by the committed `expected_schema.json`, or by twin tables written by
hand, such as the CGI-head cases of `server/routes/repo_git.cgi_head.db.test.ts`
and `forge_git/cgi.rs`. Nothing compares the hand-written ones, so change both;
a test names its twin in a comment. A state no wire call leaves, such as an
`admin` grant on a soft-deleted actor, is tested in-process on each side too.

**A new credential surface fails the censuses.** A route mounted without a row
fails `server/fuz_forge_token_surfaces.census.test.ts`, and an unlisted site
that reads a credential fails
`crates/fuz_forge_server/tests/token_surface_census.rs`: classify it, with the
reason. Token scope has three layers of tests: the censuses ask *was the
question asked*, the (policy, scope) unit suites *does the rule answer correctly*, the
route-level suites *is it wired*. The route-level suites are TS-only: Rust
covers the policy gates on its routes over the wire, in the cross suites, and
the git gate in `forge_git/auth.rs`'s unit tests too.
`consumer_surface_scoped_token.cross.test.ts` proves all three over real HTTP on
both backends, but only behind `FUZ_TEST_CROSS_BACKEND=1` — hence the in-process ones.

## Cross-backend integration tests (`cross_backend/`)

The TS (Hono on Node) and Rust (`fuz_forge_server`) backends run the same
wire-shape assertions. The `cross_backend_*` vitest projects spawn a real
backend binary (via `globalSetup`), bootstrap a keeper, and run the shared
`@fuzdev/fuz_app` suites (one `describe_spine_cross_suites` call) plus the
forge-specific suites, each `cross_backend/<name>.cross.test.ts`.

### The testing seams

**Both test servers register the same `_testing_*` methods** — the ones the
spine / fuz_app ship plus the forge's own `_testing_await_signal` — so an
upstream suite reaches the same surface on either backend. Add a seam to both:
the action-manifest gate compares the two sets. All but `_testing_await_signal`
gate on the daemon-token credential; that one is account-grain on purpose (the
WS transport it serves cannot present a bearer).

The spawned binaries are `src/lib/server/testing_server_node.ts` (over
`testing_server_build.ts`) and the `crates/testing_fuz_forge_server` crate;
the crate's header lists its seams, and the TS ones are one list in
`src/lib/server/testing_rpc_actions.ts`, which the binary mounts and
`cross_backend/fuz_forge_rpc_mount.ts` builds the suites' live mount from
(`fuz_forge_live_rpc_endpoints`, beside the declared
`fuz_forge_rpc_endpoints`).

### Shared upstream cross suites

`spine_suites.cross.test.ts` runs every shipped `@fuzdev/fuz_app` cross suite
in one `describe_spine_cross_suites` call, on both backends, in the two
standard projects — so a suite added upstream runs here with no file of its
own. Each suite gates its cases on the backend's capabilities
(`fuz_forge_backend_config.ts` states every mount flag); any other
difference is an option of that call, never a branch on the backend. A skip
nobody declared fails the run: list it in the call's `expected_capability_skips`
or `expected_skips`, with the reason.

fuz_app's **standalone** cross suites, which `describe_spine_cross_suites`
leaves to the consumer, each have a file here.

### The login-security pair

`login_security`, `ws_action_rate_limit` and the forge's
`action_throttle_order` need live rate limiters, which the standard test
binaries disable, so they run on a spawn pair of their own
(`login_security_global_setup.ts`). Another suite that needs them joins
`LOGIN_SECURITY_TESTS` in `vite.config.ts`, which also keeps it out of the
standard projects. The pair also keeps a free-space margin no volume can meet,
for `files_free_space`, so no other suite on it can upload. The env vars that turn the limiters on
(`FUZ_LOGIN_RATE_LIMIT_ENABLED`, `FUZ_ACTION_RATE_LIMIT_ENABLED`,
`FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS`) are read by the test binaries alone;
production keeps the spine defaults.

### Dual-spawn gates

One gated project, `cross_backend_parity`, brings up **both** backends at
once (`dual_spawn_global_setup.ts`) and runs every gate that compares them on
that one pair. A new gate joins `DUAL_SPAWN_TESTS` in `vite.config.ts`.

**Both legs run on PostgreSQL, and only there.** The schema snapshot compares
index definitions as the engine renders them, and pglet drops an index's sort
direction, `NULLS` placement, operator classes and `NULLS NOT DISTINCT` — on
mixed engines correct DDL would read as drift.

What a failure means:

- `schema_parity` — the two migration chains (`src/lib/server/db/fuz_forge_schema.ts`,
  `crates/fuz_forge_server/src/migrations.rs`, or the spines' own) build
  different schemas, or record different `schema_version` rows (a migration's
  namespace, name, sequence or checksum), so one backend may refuse a database
  the other migrated.
- `action_manifest_parity` — a method is mounted on one backend and not the
  other, or its entry differs: input shape, side effects, auth gate, rate-limit
  class, or the id access its fields declare. It is the one mechanical
  tie between `crates/fuz_forge_server/src/actions.rs` and `action_specs.ts`,
  each otherwise pinned only by tests on its own side.
- `differential` — the two answer the same request differently. Fix the side
  that is wrong. An accepted difference goes in
  `differential_known_divergences.ts`, with a tracking id and the reason.
