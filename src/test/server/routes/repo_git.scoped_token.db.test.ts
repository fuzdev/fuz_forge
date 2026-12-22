/**
 * Scoped-token capability tests for the forge smart-HTTP
 * routes.
 *
 * The companion `repo_git.auth.db.test.ts` locks the unscoped auth
 * gates (HTTP Basic, admin role, Origin/Referer rejection). This file
 * adds the scoped-token policy layer: an authenticated admin token can
 * be **narrowed** so it only push/pulls specific repos.
 *
 * Capabilities key on the repo's cell-id UUID (the wire id), so the
 * policies built here reference the id returned by `seed_repo_cell`, not
 * the slug.
 *
 * Same fixture shape as `repo_git.auth.db.test.ts` — `spawn_streaming`
 * is `undefined` so handlers that pass all gates land on the
 * "subprocess unavailable" 503. A 503 = "auth + policy + service all
 * passed"; 401 = "any gate failed."
 *
 * @module
 */

import { assert, test, describe } from 'vitest';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';

import { policy_from_template } from '#lib/server/fuz_forge_token_policy.ts';

import { basic_header } from '../../cross_backend/git_helpers.ts';
import { describe_db } from '../../db_fixture.ts';
import { create_fuz_forge_test_app } from './fuz_forge_test_helpers.ts';
import { attach_policy } from './scoped_token_helpers.ts';
import { create_repo_cell_data, seed_repo_cell } from './repo_cell_test_helpers.ts';
import { advertise, post_pack, repo_git_runtime } from './repo_git_test_helpers.ts';

const SLUG = 'fuzdev/fuz_app';

const build_test_app = (get_db: () => Db): Promise<TestApp> =>
	create_fuz_forge_test_app(get_db, {
		route_deps: () => ({ repo_git: { runtime: repo_git_runtime } })
	});

describe_db('repo_git scoped-token capability gating', (get_db) => {
	describe("unscoped token (regression: today's behavior)", () => {
		test('admin token with no policy row reaches subprocess for push', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const res = await post_pack(test_app, SLUG, 'git-receive-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			// 503 = all gates passed; subprocess unavailable.
			assert.strictEqual(res.status, 503);
		});
		test('admin token with no policy row reaches subprocess for pull', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const res = await post_pack(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 503);
		});
	});

	describe('forge_push scoped token', () => {
		test('push to allowed repo reaches subprocess', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const repo_id = await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			const policy = policy_from_template({ kind: 'forge_push', repo_ids: [repo_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_push');

			const res = await post_pack(test_app, SLUG, 'git-receive-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 503);
		});
		test('push to disallowed repo denied (401)', async () => {
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const fuz_app_id = await seed_repo_cell(
				get_db(),
				create_repo_cell_data({ slug: 'fuzdev/fuz_app' })
			);
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'fuzdev/fuz_ui' }));
			const token_id = admin.api_token_id;
			// Allow push to fuz_app only.
			const policy = policy_from_template({ kind: 'forge_push', repo_ids: [fuz_app_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_push');

			const res = await post_pack(test_app, 'fuzdev/fuz_ui', 'git-receive-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 401);
		});
		test("pull denied even on the push-allowed repo (push doesn't grant pull)", async () => {
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const repo_id = await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			const policy = policy_from_template({ kind: 'forge_push', repo_ids: [repo_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_push');

			const res = await post_pack(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 401);
		});
	});

	describe('forge_pull scoped token', () => {
		test('pull to allowed repo reaches subprocess', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const repo_id = await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			const policy = policy_from_template({ kind: 'forge_pull', repo_ids: [repo_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_pull');

			const res = await post_pack(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 503);
		});
		test("push denied (pull doesn't grant push)", async () => {
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const repo_id = await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			const policy = policy_from_template({ kind: 'forge_pull', repo_ids: [repo_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_pull');

			const res = await post_pack(test_app, SLUG, 'git-receive-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 401);
		});
	});

	describe('/info/refs advertise: capability matches service= param', () => {
		test('scoped-pull token: advertise for upload-pack reaches subprocess, advertise for receive-pack denied', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			const repo_id = await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			const policy = policy_from_template({ kind: 'forge_pull', repo_ids: [repo_id] });
			assert.ok(policy);
			await attach_policy(get_db(), token_id, policy, 'forge_pull');

			const auth_header = basic_header(admin.account.username, admin.api_token);
			const pull = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: auth_header
			});
			assert.strictEqual(pull.status, 503);

			const push = await advertise(test_app, SLUG, 'git-receive-pack', {
				Authorization: auth_header
			});
			assert.strictEqual(push.status, 401);
		});
	});

	describe('wildcard "*" capability', () => {
		test('forge.push: "*" allows push to any repo', async () => {
			expect_logged_error('repo_git: spawn_streaming not configured');
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'fuzdev/fuz_app' }));
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: 'fuzdev/fuz_ui' }));
			const token_id = admin.api_token_id;
			await attach_policy(
				get_db(),
				token_id,
				{ version: 1, forge: { push: '*' } },
				'wildcard_push'
			);

			const auth_header = basic_header(admin.account.username, admin.api_token);
			const r1 = await post_pack(test_app, 'fuzdev/fuz_app', 'git-receive-pack', {
				Authorization: auth_header
			});
			const r2 = await post_pack(test_app, 'fuzdev/fuz_ui', 'git-receive-pack', {
				Authorization: auth_header
			});
			assert.strictEqual(r1.status, 503);
			assert.strictEqual(r2.status, 503);
		});
	});

	describe('deny-all policy (empty document)', () => {
		test('every operation rejected with 401', async () => {
			const test_app = await build_test_app(get_db);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db(), create_repo_cell_data({ slug: SLUG }));
			const token_id = admin.api_token_id;
			await attach_policy(get_db(), token_id, { version: 1 }, 'deny_all');

			const auth_header = basic_header(admin.account.username, admin.api_token);
			const push_post = await post_pack(test_app, SLUG, 'git-receive-pack', {
				Authorization: auth_header
			});
			const pull_post = await post_pack(test_app, SLUG, 'git-upload-pack', {
				Authorization: auth_header
			});
			const push_adv = await advertise(test_app, SLUG, 'git-receive-pack', {
				Authorization: auth_header
			});
			const pull_adv = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: auth_header
			});
			assert.strictEqual(push_post.status, 401);
			assert.strictEqual(pull_post.status, 401);
			assert.strictEqual(push_adv.status, 401);
			assert.strictEqual(pull_adv.status, 401);
		});
	});
});
