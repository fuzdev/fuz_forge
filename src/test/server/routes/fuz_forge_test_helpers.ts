/**
 * Shared test app factories for fuz_forge server tests.
 *
 * Wraps `create_test_app` from `@fuzdev/fuz_app/testing/test_app.ts` with
 * `FUZ_FORGE_SESSION_COOKIE_NAME` + fuz_forge route/RPC factories already wired. Pinned route
 * factory uses real DB query deps so handlers can hit the test Postgres DB.
 *
 * @module
 */

import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import {
	create_test_app,
	type CreateTestAppOptions,
	type TestApp
} from '@fuzdev/fuz_app/testing/test_app.ts';
import type { AppServerContext } from '@fuzdev/fuz_app/server/app_server_context.ts';
import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AuditLogRouteOptions } from '@fuzdev/fuz_app/auth/audit_log_routes.ts';
import { create_stub_audit_sse, stub } from '@fuzdev/fuz_app/testing/stubs.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { AsyncSemaphore } from '@fuzdev/fuz_util/async.ts';
import type { RouteParamValues } from '@fuzdev/fuz_app/testing/schema_generators.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import type { FileRoutesDeps } from '#lib/server/routes/files.ts';
import {
	GIT_INFO_REFS_PATH,
	GIT_RECEIVE_PACK_PATH,
	GIT_UPLOAD_PACK_PATH,
	type RepoGitRoutesDeps
} from '#lib/server/routes/repo_git.ts';
import type { RepoInternalRoutesDeps } from '#lib/server/routes/repo_internal.ts';
import type { FuzForgeRoutesDeps } from '#lib/server/routes/fuz_forge_repo_cell.ts';
import {
	build_rpc_endpoint_specs,
	create_fuz_forge_app_route_specs,
	type FuzForgeAppRouteDeps
} from '#lib/server/routes/fuz_forge_route_specs.ts';

/**
 * Path param values for the routes the generic suites can't fill: the git
 * smart-HTTP routes, whose `{.+\.git}` refuses the generated `test_<name>`.
 * `org/repo.git` arrives percent-encoded, one segment: TS reaches the handler,
 * which refuses the encoded `/` with its 401; Rust routes it to the fallback.
 */
export const fuz_forge_param_values: RouteParamValues = {
	[`GET ${GIT_INFO_REFS_PATH}`]: { slug_with_git: 'org/repo.git' },
	[`POST ${GIT_UPLOAD_PACK_PATH}`]: { slug_with_git: 'org/repo.git' },
	[`POST ${GIT_RECEIVE_PACK_PATH}`]: { slug_with_git: 'org/repo.git' }
};

/**
 * Build `FileRoutesDeps` for tests, filling the disk-budget / concurrency
 * fields with test-safe defaults so callers only set what they exercise. No
 * `disk_root` (the free-space preflight no-ops without one), a wide-open
 * semaphore (`Infinity` permits — no contention), and a silent log. Pass
 * `disk_root` / `free_space_margin_bytes` to drive the `507 storage_full`
 * preflight, or a tighter semaphore to drive concurrency.
 */
export const test_file_route_deps = (
	overrides: Pick<FileRoutesDeps, 'query_deps' | 'max_upload_bytes' | 'fact_store'> &
		Partial<FileRoutesDeps>
): FileRoutesDeps => ({
	disk_root: undefined,
	free_space_margin_bytes: 0,
	upload_semaphore: new AsyncSemaphore(Infinity),
	log: new Logger('test'),
	...overrides
});

/**
 * Inert audit-SSE wiring: mounts `GET /api/admin/audit/stream` over a fresh
 * registry nothing broadcasts to, so a stream opened on it receives no audit
 * row.
 *
 * `create_fuz_forge_app_route_specs` requires `audit_sse` so a caller cannot
 * drop the route by omission — which is what happened to the attack-surface
 * snapshot, hiding the one admin route whose gate is a declared
 * `required_scope`. Tests that don't exercise the stream mount it anyway, so
 * every generated surface is the production surface.
 */
const test_audit_sse_deps = (): NonNullable<AuditLogRouteOptions['stream']> => {
	const { registry, log } = create_stub_audit_sse();
	return { registry, log };
};

/**
 * Stand-in fact-store disk root for suites that mount the two fact-serving
 * routes without reading an external fact through them.
 *
 * `create_fuz_forge_app_route_specs` requires `facts_dir` so a caller cannot
 * drop the routes by omission (the same reason `audit_sse` is required). Only an
 * external (`file:<shard>/<rest>`) fact streams from this directory, and these
 * suites seed none — an embedded fact comes off the `fact.bytes` column.
 */
export const test_facts_dir = (): string => join(tmpdir(), 'fuz_forge-test-facts');

/** What a suite varies of `create_test_route_deps`, field by field. */
export interface TestRouteDepsOverrides {
	files?: Partial<FileRoutesDeps>;
	repo_git?: Partial<RepoGitRoutesDeps>;
	repo_internal?: Partial<RepoInternalRoutesDeps>;
	facts_dir?: string;
}

/**
 * The deps `create_fuz_forge_app_route_specs` takes, closed where a suite says
 * nothing: a runtime, fact store or broadcast that is reached throws, no git
 * runs, and an upload is capped at 1 KiB.
 *
 * @param query_deps - the database every route group reads, or a throwing stub
 */
export const create_test_route_deps = (
	query_deps: QueryDeps,
	overrides: TestRouteDepsOverrides = {}
): FuzForgeAppRouteDeps => {
	const log = new Logger('test');
	return {
		files: test_file_route_deps({
			query_deps,
			max_upload_bytes: 1024,
			fact_store: stub,
			...overrides.files
		}),
		repo_git: {
			runtime: stub,
			query_deps,
			spawn_streaming: undefined,
			log,
			...overrides.repo_git
		},
		repo_internal: { query_deps, broadcast: stub, log, ...overrides.repo_internal },
		version: '0.0.0-test',
		get_uptime_ms: () => 42,
		facts_dir: overrides.facts_dir ?? test_facts_dir(),
		audit_sse: test_audit_sse_deps()
	};
};

/** Fields callers may override on the fuz_forge test app. */
export type FuzForgeTestAppOverrides = Partial<
	Omit<CreateTestAppOptions, 'session_cookie_name' | 'create_route_specs' | 'db'>
> & {
	/** What the REST, git and hook routes run on, over `create_test_route_deps`' defaults. */
	route_deps?: (ctx: AppServerContext) => TestRouteDepsOverrides;
};

/**
 * Create a fuz_forge test app bound to the given database, its routes reading
 * that database.
 *
 * The origin check covers every path. A suite that sends an `Origin` to
 * `/internal/*` passes production's `FUZ_FORGE_ORIGIN_CARVE_OUTS` through
 * `app_options`.
 */
export const create_fuz_forge_test_app = (
	get_db: () => Db,
	{ route_deps, ...options }: FuzForgeTestAppOverrides = {}
): Promise<TestApp> =>
	create_test_app({
		session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
		create_route_specs: (ctx) =>
			create_fuz_forge_app_route_specs(
				ctx,
				create_test_route_deps({ db: ctx.deps.db }, route_deps?.(ctx))
			),
		db: get_db(),
		...options
	});

/**
 * Create a fuz_forge test app with the RPC surface mounted. The bootstrapped
 * account holds `keeper` + `admin`, `create_test_app`'s default.
 *
 * Use for tests that exercise admin-only RPC methods (audit log reads,
 * role grant create/revoke, account listing). Additional accounts created via
 * `test_app.create_account()` default to no roles.
 *
 * @param rpc_deps - what the repo actions run on. Left out, a runtime that is
 *   reached throws, no git runs, and a `seed_from` on a private host is refused.
 */
export const create_fuz_forge_admin_test_app = (
	get_db: () => Db,
	{
		rpc_deps,
		...options
	}: Omit<FuzForgeTestAppOverrides, 'rpc_endpoints'> & {
		rpc_deps?: Partial<FuzForgeRoutesDeps>;
	} = {}
): Promise<TestApp> =>
	create_fuz_forge_test_app(get_db, {
		rpc_endpoints: (ctx) =>
			build_rpc_endpoint_specs(ctx, {
				fuz_forge_deps: {
					runtime: stub,
					query_deps: { db: ctx.deps.db },
					seed_from_allow_private_hosts: false,
					log: new Logger('test'),
					...rpc_deps
				},
				extra_actions: [],
				final_actions_factory: null
			}),
		...options
	});
