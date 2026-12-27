# fuz_forge

> personal-scale forge for self-hosting git repos, signed releases, and files

Conventions and standing rules: the [fuz-stack skill](https://docs.fuz.dev/skills/fuz-stack).

## Overview

- **Package**: `@fuzdev/fuz_forge` — pre-alpha, not ready to be used.
- **Frontend**: a prerendered SvelteKit SPA (adapter-static) served by nginx;
  no SSR, no `hooks.server.ts`.
- **Backends**: two, held to wire parity by the cross-backend test harness
  and the shared parity fixtures (documented divergences aside). **Production
  runs the Rust `fuzfd`** (crate `fuz_forge_server`, Axum on the spine
  crates). The **TS Hono server is the reference twin** — run directly on
  Node for tests, benchmarks, and local dev; never compiled or shipped.
- **Client**: the Rust `fuzf` CLI (crate `fuz_forge`) — a forge client, not a
  parity twin.
- **Provisioning and deploy**: the standalone `zap` CLI, driven by `zap.ts` /
  `zap.forge2.ts`. The forge carries no convergence engine.
- **Hosts**: no hosted instance; a forge is self-hosted at an
  operator-configured `<forge-host>`. Its own binaries are to ship via GitHub
  Releases (none yet); see ./docs/distribution.md.

## Scope

Three use cases (./docs/forge.md § Initial focus) — hold the UX to these:
(1) **mirroring** git repos behind auth (push-primary, no anonymous read),
(2) **reviewing** commits and diffs as a reader (no PR/comment workflow; one
repo at a time today, with a cross-repo view of what landed as the goal),
(3) **moving files** to/from the server and self-hosting Fuz's first-party
signed tool registry.

## Commands

```bash
npm run check  # typecheck, the `unit` and `db` tests, the gen and format checks
```

It covers the TS side alone. The Rust crates have the commands below, ESLint
runs only with `npm run check -- --lint` (CI passes the flag), and the
cross-backend suites and the PostgreSQL legs are in ./src/test/CLAUDE.md
§ Running and § Database Testing. Neither zap config is format-checked —
`gro format`'s root list does not name them. `gro build` builds the site and
both binaries.

Use `npm run check` and `node_modules/.bin/gro gen`, which run the Node gro:
on the `gro` binary, `src/test/server/routes/auth_attack_surface.gen.json.ts`
fails to load, since fuz_app's testing helpers import `node:fs`.

```bash
cargo build --workspace
cargo fmt -p fuz_forge -p fuz_forge_server -p fuz_forge_wire -p testing_fuz_forge_server -p xtask --check
cargo clippy --workspace --all-targets -- -D warnings   # workspace lints in Cargo.toml
cargo test --workspace
cargo xtask check-release        # release dep-graph audit

# Rustdoc — the only command that enforces the doc-link gate
RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --workspace --document-private-items
```

`cargo fmt` names every workspace package rather than taking `--all`:
rustfmt follows path dependencies, so `--all` would format the sibling spine
checkout too.

Run the rustdoc command when a doc comment's links move. Keep
`--document-private-items` — without it, links in private items go unchecked.

CI's workflows, `.github/workflows/check.yml` and `cross-backend.yml`,
describe their own jobs. The nightly cross-backend run is expected to be red
while `fuz` `main` is ahead of the fuz_app the lockfile pins; otherwise a red
run is a break to fix, here or in `fuz`.

## Where to look

- repo hosting: git over HTTP, the hooks, `seed_from`, the browse UI, what isn't built — ./docs/forge.md
- the file store, signed tools, releases — ./docs/distribution.md
- server env, the zap configs, hosts, applying and deploying — ./docs/deploy.md
- accounts, roles, tokens and their scopes — ./docs/auth_walkthrough.md
- any test, or a change to the database schema — ./src/test/CLAUDE.md

## First-time setup

```bash
npm i
npm run dev:setup                      # copies .env, generates secrets, creates the DB
npm run dev:fuzf -- init --server http://localhost:4041   # writes the project-local .fuz_forge/config.json
gro dev                                # Vite + the TS server on 127.0.0.1:4041 (`npm run dev:server` for the server alone)
```

Then bootstrap the keeper account at `/admin` with the token in
`.fuz_forge/secret_bootstrap_token` (`dev:setup` prints the command to read it), mint an API token at
`/admin/account`, and write it to `.fuz_forge/api_token` so `dev:fuzf` can
reach the server.

The dev scripts keep their forge home in the project's `.fuz_forge/`. A bare
`fuzf` reads `~/.fuz_forge/` by default, which may point at a real server, so
use `npm run dev:fuzf --` against the dev one.

## Layout

- ./src/lib/action_specs.ts — action specs; the `*.gen.ts` beside it generate the action types. The Rust server states the same contract by hand, in ./crates/fuz_forge_server/src/actions.rs and the handlers' input parsing, so an action changes in both
- ./src/lib/fuz_forge/ — forge-domain helpers shared by server and UI
- ./src/lib/server/ — the TS reference server: `server.ts` + `app_assembly.ts` (composition), `server_main.ts` (entry)
- ./src/lib/ui/ — Svelte state classes and the RPC/WS app wiring (`fuz_forge_app.svelte.ts`, `fuz_forge_notification_bus.ts`)
- ./src/lib/nginx_locations.ts — the nginx `location` blocks both deploy configs share
- ./src/tasks/ — the Gro tasks behind the operator scripts (`dev_setup`, `dev_reset`, `prod_setup`, `db_status`, `release`), thin roots over ./src/lib/setup/ (the env files, the dev and prod setup flows, the dev-DB status) and ./src/lib/release.ts; outside `src/lib/` so their `task` and `Args` exports stay out of the docs' flat namespace
- ./crates/testing_fuz_forge_server/ — the `testing_fuzfd` binary for cross-process tests (fast hasher + the `fuz_testing` seams)
- ./crates/fuz_forge_wire/ — wire validators (slug / repo-id grammar) and the typed output DTOs shared by `fuzf` and `fuzfd`; its `output` module doc states the serialization invariants

`testing_fuzfd` never ships: the build and the release name their binaries by
an exact allowlist (`gro.config.ts`, `src/lib/release.ts`), and
`cargo xtask check-release` audits the release dep graph (no production binary
links `fuz_testing` / `fuz_audit`, plus layering and test-only features).

## The two backends

TS ↔ Rust twins pair file for file, for example `server/routes/fuz_forge_repo_{read,write,cell}.ts` + `fuz_forge_token.ts` ↔ `handlers/{repo_read,repo_write,repo_cell,token}.rs`; `repo_git.ts` / `repo_git_auth.ts` / `git_cgi.ts` ↔ `forge_git/{mod,auth,cgi}.rs`; `fuz_forge_token_surfaces.ts` ↔ `token_surfaces.rs`; `subprocess.ts`, `query_params.ts` ↔ the same names in `.rs`.

A pure function both backends implement keeps its cases in
./src/test/fixtures/parity/, one JSON fixture that both sides' unit suites
read (./src/test/CLAUDE.md § Parity fixtures). A few have twin tables written
by hand instead (§ In-process parity suites there).

**UUIDs.** The TS schemas (`Uuid`, `RepoId`) take only the hyphenated form, in
any case, with an RFC 9562 version and variant, or the nil or max UUID.
`Uuid::parse_str` (and Postgres) also take hyphenless, braced and `urn:uuid:`
spellings with any nibbles — so a synthetic id could be `-32602`/400 on TS and
a live lookup on Rust. Every ingress therefore applies the canonical grammar first:
`fuz_forge_wire::is_valid_repo_id` for a repo id, and for any other UUID a
`fuz_http` decoder such as `deserialize_optional_wire_uuid` on a serde-typed
field, or `fuz_http::parse_wire_uuid` where it is decoded by hand.

**The two `since` filters** are held to **different grammars deliberately**,
each identical across backends. `repo_find.since` is a strict UTC ISO 8601
datetime, `-32602` off the grammar (the reasons are in
`src/lib/fuz_forge/repo/repo_find_since.ts`). `repo_log.since` is git's
approxidate, handed to `git log --since=` verbatim, so a misspelled date is
never an error.

## Architecture

- **SPA auth** — the client fetches `GET /api/account/status` on load and
  renders bootstrap / login / dashboard from it, or a refusal for an account
  without the `admin` role, where it can accept an offer of that role.
- **One RPC endpoint + one WebSocket** — `/api/rpc` (JSON-RPC 2.0, GET + POST)
  and `/api/ws`, both built in `src/lib/server/routes/fuz_forge_route_specs.ts`
  and mounted by fuz_app. The WS serves the RPC endpoint's action set and is
  admin-gated at upgrade. The frontend `FuzForgeApp` is one
  `create_frontend_rpc_client` call with a `ws` lane: spec actions go over the
  WS, HTTP RPC is the fallback (reads as `GET`s), and login, bootstrap, and the
  file store are REST routes.
- **Broadcasts** — the admin gate at the `/api/ws` upgrade is the whole ACL over
  `fuz_forge_repo_updated`: neither backend filters broadcasts per recipient
  (`ws_role_gate.cross.test.ts`).
- **Facts + cells** — immutable blake3-addressed facts plus mutable JSONB cells,
  in PostgreSQL (dev included). Repos and stored files are cells; file bytes
  are facts. The substrate comes from `@fuzdev/fuz_app` (TS) and the spine
  crates (Rust).

## CLI

`fuzf` talks to a running forge; it never provisions machines.

`fuzf` exits `2` when the caller must change something local (arguments,
config, credentials) and `1` otherwise — the contract is in the crate doc
(`crates/fuz_forge/src/main.rs`).

`fuzfd` takes one of two commands: `fuzfd start` runs the server in the
foreground (the service units pass it), and `fuzfd db-status` reports
migration status for the `DATABASE_URL` in its process env (the same report as
`npm run db:status`, which reads `.env.development`).

### Client state

```
<home>/                    # FUZ_FORGE_HOME (tilde-expanded, must be absolute) if set, else ~/.fuz_forge
├── config.json            # server URL, written by fuzf init
└── api_token              # bearer token for the CLI
```

The server URL resolves from `FUZ_FORGE_BASE_URL` (blank = unset) →
`config.json` (`tool publish` also takes `--server` first); the token from
`FUZ_FORGE_TOKEN` → `api_token`. The URL must be `https://`, or `http://` to
`localhost` / `127.0.0.1` / `[::1]`, and carry no userinfo, query, or
fragment: the policy **is** `fuz_storage::base_url`, the one `forge://`
storage applies. The client follows no redirect and never touches the
database. `fuz`'s `forge://` storage shares the home, token, and
`FUZ_FORGE_BASE_URL` resolver (not `config.json`). On a server host the same
home also holds the fact store (`facts/`), the repo store (`repos/`),
and — where `FUZ_BOOTSTRAP_TOKEN_PATH` points there, as the dev tasks and Zap
deploys do — `secret_bootstrap_token`.

## Server env

The env table, and how each backend loads it, is ./docs/deploy.md § Server env.

## Build

`gro build` compiles `fuzf` and `fuzfd` with `cargo build --release` into
`dist_artifacts/`. Its knobs:

- `FUZ_FORGE_BUILD_TARGET=x86_64-unknown-linux-musl` builds static musl
  binaries via `cargo zigbuild` (needs `cargo-zigbuild` + `zig`)
- `FUZ_FORGE_BUILD_SKIP_SERVER=1` builds `fuzf` only

Every crate but `fuz_forge_wire` path-deps the sibling `fuz/` checkout (paths in
`Cargo.toml`), and the workspace also needs `pglet/` beside it (which fuz's
test harness path-depends on); when either is absent the cargo step skips
with a warning. Both variables and the checkouts' presence are in the build
cache key (`build_cache_config`), so a build under one setting is never reused for
another at the same commit; changes inside `../fuz` and `../pglet` aren't, so
rebuild with `gro build --force_build` after either checkout changes.

## Deploy

Two targets: **forge** (Debian/glibc, `zap.ts`) and **forge2** (Alpine/musl,
`zap.forge2.ts`). Both serve the SPA via nginx with `fuzfd` behind it. See
./docs/deploy.md.

## Auth & access

Auth via the fuz_app account + role-grant system: cookie sessions (browser) and
API tokens (CLI; the account's full authority unless narrowed by
`fuz_forge_token_create_scoped`; scoped tokens are HTTP-only). See
./docs/forge.md § Authentication and ./docs/auth_walkthrough.md § Scoped API
tokens.

## Code conventions

- **State classes** compose `AsyncSlot`s from
  `@fuzdev/fuz_app/ui/async_slot.svelte.ts`, one per async operation, instead of
  `loading_*` / `error_*` scalars; `KeyedAsyncSlot` for per-row in-flight state.
  Use `$state` / `$derived`, avoid `$effect`; expose `dispose()` when cleanup
  is needed.
- **API design** — no optional parameters, an options object for 3+ params,
  no silent defaults.
- A feature that changes a wire or stored shape changes its schema with it, on
  both backends.
