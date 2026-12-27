/**
 * CGI-head error-path tests for the git smart-HTTP routes.
 *
 * The auth file uses `spawn_streaming: undefined` to assert auth gates
 * fire before the subprocess. This file instead injects a fake
 * `spawn_streaming` whose stdout misbehaves — closing before the CGI
 * `\r\n\r\n` separator, or pumping bytes past the head-size cap — so
 * the route's CGI-head parser exercises its error path and we verify
 * the response is a 502 (not a default-200 with truncated bytes).
 * A child that lives on past the failure is killed. One case runs the real
 * `spawn_streaming` with no `git` on `PATH`, for the 503.
 *
 * @module
 */

import { assert, test, describe } from 'vitest';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';
import type { Db } from '@fuzdev/fuz_app/db/db.ts';

import {
	spawn_streaming,
	type SpawnStreaming,
	type SpawnStreamingHandle
} from '#lib/server/subprocess.ts';

import { basic_header } from '../../cross_backend/git_helpers.ts';
import { describe_db } from '../../db_fixture.ts';
import { create_fuz_forge_test_app } from './fuz_forge_test_helpers.ts';
import { seed_repo_cell } from './repo_cell_test_helpers.ts';
import { advertise, repo_git_runtime } from './repo_git_test_helpers.ts';

const SLUG = 'fuzdev/fuz_app';

/**
 * Build a `SpawnStreamingHandle` whose stdout yields `stdout_bytes`
 * (chunked as a single push) then closes. stderr yields `stderr_text`,
 * and stdin is inert.
 * Used to drive the CGI-head parser into its error branches without
 * spawning a real subprocess.
 */
const make_fake_handle = (stdout_bytes: Uint8Array, stderr_text = ''): SpawnStreamingHandle => ({
	stdin: new WritableStream<Uint8Array>({
		write() {
			/* swallow */
		},
		close() {
			/* swallow */
		}
	}),
	stdout: new ReadableStream<Uint8Array>({
		start(controller) {
			if (stdout_bytes.length > 0) controller.enqueue(stdout_bytes);
			controller.close();
		}
	}),
	stderr: new ReadableStream<Uint8Array>({
		start(controller) {
			if (stderr_text) controller.enqueue(new TextEncoder().encode(stderr_text));
			controller.close();
		}
	}),
	status: Promise.resolve({ code: 0, success: true }),
	kill: () => {
		/* no-op */
	}
});

/**
 * A handle whose child writes `stdout_bytes`, closes stdout when `closes_stdout`, and
 * then lives until it is killed. `killed` resolves with the signal.
 */
const make_lingering_handle = (
	stdout_bytes: Uint8Array,
	closes_stdout: boolean
): { handle: SpawnStreamingHandle; killed: Promise<string | undefined> } => {
	const killed = Promise.withResolvers<string | undefined>();
	return {
		handle: {
			...make_fake_handle(new Uint8Array(0)),
			stdout: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(stdout_bytes);
					if (closes_stdout) controller.close();
				}
			}),
			status: killed.promise.then(() => ({ code: 128, success: false })),
			kill: (signal) => killed.resolve(signal)
		},
		killed: killed.promise
	};
};

const build_test_app = (get_db: () => Db, spawn_streaming: SpawnStreaming): Promise<TestApp> =>
	create_fuz_forge_test_app(get_db, {
		route_deps: () => ({ repo_git: { runtime: repo_git_runtime, spawn_streaming } })
	});

describe_db('repo_git CGI head error paths', (get_db) => {
	describe('GET /:slug.git/info/refs', () => {
		test('502 when subprocess closes stdout without CGI separator', async () => {
			expect_logged_error(
				'repo_git: git http-backend CGI head parse failed (CGI head missing separator before stdout EOF)'
			);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(new Uint8Array(0));
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 502);
		});

		test('502 when subprocess emits partial headers then EOF', async () => {
			expect_logged_error(
				'repo_git: git http-backend CGI head parse failed (CGI head missing separator before stdout EOF)'
			);
			// "Status: 200 OK\nContent-Type: foo" — no blank line, then EOF.
			const partial = new TextEncoder().encode('Status: 200 OK\nContent-Type: foo');
			const fake_spawn: SpawnStreaming = () => make_fake_handle(partial);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 502);
		});

		test('502 when CGI head exceeds size cap without a separator', async () => {
			expect_logged_error(
				'repo_git: git http-backend CGI head parse failed (CGI head exceeded 65536 bytes without a separator)'
			);
			// 128 KiB of header-looking bytes with no blank line — should trip
			// the 64 KiB cap and bail out as 502.
			const oversize = new Uint8Array(128 * 1024).fill(0x41); // 'A'
			const fake_spawn: SpawnStreaming = () => make_fake_handle(oversize);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 502);
		});

		test("the child's stderr is escaped onto one line of the log", async () => {
			// it holds text the pusher chose; twin of the Rust
			// `the_logged_stderr_is_escaped_and_cut`
			expect_logged_error(
				'CGI head missing separator before stdout EOF); stderr: "fatal: \\u001b[2J\\u000aerror: forged"'
			);
			const fake_spawn: SpawnStreaming = () =>
				make_fake_handle(new Uint8Array(0), 'fatal: \u001b[2J\nerror: forged\n');
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 502);
		});

		test.each([
			['overruns the head cap', new Uint8Array(128 * 1024).fill(0x41), false, 'CGI head exceeded'],
			[
				'closes stdout without a separator',
				new TextEncoder().encode('Status: 200 OK\n'),
				true,
				'CGI head missing separator'
			]
		] as const)(
			'a child that %s and lives on is killed, and the request answers 502',
			async (_label, stdout_bytes, closes_stdout, reason) => {
				expect_logged_error(`repo_git: git http-backend CGI head parse failed (${reason}`);
				const { handle, killed } = make_lingering_handle(stdout_bytes, closes_stdout);
				const test_app = await build_test_app(get_db, () => handle);
				const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
				await seed_repo_cell(get_db());

				const res = await advertise(test_app, SLUG, 'git-upload-pack', {
					Authorization: basic_header(admin.account.username, admin.api_token)
				});
				assert.strictEqual(res.status, 502);
				assert.strictEqual(await killed, 'SIGTERM');
			}
		);

		test('503 when git cannot start', async () => {
			// the real spawn, with a `PATH` that holds no `git`; twin of the Rust
			// `spawn_http_backend`'s answer
			expect_logged_error('repo_git: git http-backend spawn failed');
			const spawn_without_git: SpawnStreaming = (cmd, args, options) =>
				spawn_streaming(cmd, args, { ...options, env: { ...options.env, PATH: '/nonexistent' } });
			const test_app = await build_test_app(get_db, spawn_without_git);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 503);
			assert.strictEqual(await res.text(), 'Forge subprocess unavailable\n');
		});

		test('happy path: separator present yields the parsed status', async () => {
			const head = new TextEncoder().encode(
				'Status: 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\n\r\nbody-bytes'
			);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(head);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(
				res.headers.get('Content-Type'),
				'application/x-git-upload-pack-advertisement'
			);
			assert.strictEqual(await res.text(), 'body-bytes');
		});

		test('a lone \\r inside a CGI head line is not a line break', async () => {
			// Twin fixture of the Rust `forge_git::cgi::tests::lone_cr_is_not_a_line_break`.
			// `parse_cgi_head` splits on /\r?\n/, so the lone \r folds into the
			// preceding header's VALUE and `X-Injected` never becomes a header of
			// its own. The Rust twin used to split on ['\n', '\r'] and promoted it
			// to a real response header — a head-injection divergence, since the
			// head comes from `git http-backend`'s stdout.
			//
			// The \r sits on a NON-`Status` header deliberately: that is the
			// branch where the two backends actually diverged. The folded value
			// carries a \r, which no HTTP layer can represent, so both drop the
			// header and answer the default `text/plain` in its place.
			const head = new TextEncoder().encode(
				'Content-Type: text/plain\rX-Injected: yes\r\n\r\nbody-bytes'
			);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(head);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.headers.get('X-Injected'), null, 'lone \\r must not open a header');
			assert.strictEqual(
				res.headers.get('Content-Type'),
				'text/plain',
				'a value carrying a lone \\r is unrepresentable — dropped, the default in its place'
			);
			assert.strictEqual(await res.text(), 'body-bytes');
		});

		test("git http-backend's own refusal keeps its status, with a default Content-Type", async () => {
			// The head `git http-backend` writes for its 415 (git 2.47): a status and
			// the no-cache headers, no `Content-Type`. The status and message pass
			// through, typed `text/plain`, as on the Rust twin (`apply_cgi_headers`).
			const head = new TextEncoder().encode(
				'Status: 415 Unsupported Media Type\r\nExpires: Fri, 01 Jan 1980 00:00:00 GMT\r\n' +
					'Pragma: no-cache\r\nCache-Control: no-cache, max-age=0, must-revalidate\r\n\r\n' +
					'Expected POST with Content-Type application/x-git-upload-pack-request\n'
			);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(head);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 415);
			assert.strictEqual(res.headers.get('Content-Type'), 'text/plain');
			assert.strictEqual(res.headers.get('Pragma'), 'no-cache');
			assert.strictEqual(
				await res.text(),
				'Expected POST with Content-Type application/x-git-upload-pack-request\n'
			);
		});

		test('only a three-digit CGI Status both runtimes can emit becomes the response status', async () => {
			// Twin fixture table of the Rust
			// `forge_git::cgi::tests::status_value_must_be_a_supported_three_digit_code`
			// + `head_with_an_unusable_status_defaults_to_200`. Three divergences
			// converge here:
			//
			// - `parseInt` salvaged the leading digits of `404abc` and answered
			//   404 where Rust's `parse::<u16>()` answered the default 200.
			// - `600` went out as an HTTP 600 on Rust, while `new Response`
			//   throws a `RangeError` on it here — a 500, plus a `git
			//   http-backend` child left unreaped. `099` was a 500 on Rust the
			//   same way. 200-599 minus the null-body statuses (204/205/304) is the
			//   set both runtimes can emit.
			// - The status token was split on `\s` here and `split_whitespace`
			//   there, which disagree on U+FEFF: `404\uFEFFNot Found` was a 404
			//   on TS and a 200 on Rust. Both now split on space/tab alone.
			const cases: Array<[value: string, expected: number]> = [
				['404 Not Found', 404],
				['404', 404],
				['404abc', 200],
				['600', 200],
				['100', 200],
				['099', 200],
				['204', 200],
				['304 Not Modified', 200],
				['', 200],
				['404\uFEFFNot Found', 200]
			];
			let head = new Uint8Array(0);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(head);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			for (const [value, expected] of cases) {
				head = new TextEncoder().encode(
					`Status: ${value}\r\nContent-Type: application/x-git-upload-pack-advertisement\r\n\r\nbody-bytes`
				);
				const res = await advertise(test_app, SLUG, 'git-upload-pack', {
					Authorization: basic_header(admin.account.username, admin.api_token)
				});
				assert.strictEqual(res.status, expected, `Status: ${JSON.stringify(value)}`);
				assert.strictEqual(
					res.headers.get('Content-Type'),
					'application/x-git-upload-pack-advertisement',
					`Status: ${JSON.stringify(value)}`
				);
				await res.text();
			}
		});

		test('the CGI env key set is exactly the pinned list', async () => {
			// Twin of the Rust `forge_git::cgi::tests::cgi_env_key_set_is_pinned`
			// — the same authenticated `info/refs` shape, the same literal list.
			// The CGI env is the COMPLETE subprocess env (both backends clear the
			// parent), so its key set is a contract: `GIT_CONFIG_NOSYSTEM` keeps
			// `/etc/gitconfig` — and any system `core.hooksPath` — away from
			// `git http-backend`, and `GIT_HTTP_EXPORT_ALL` must never appear
			// (the `git-daemon-export-ok` marker is the export switch).
			const head = new TextEncoder().encode(
				'Status: 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\n\r\nbody-bytes'
			);
			let captured: Record<string, string> | undefined;
			const fake_spawn: SpawnStreaming = (_cmd, _args, options) => {
				captured = options?.env;
				return make_fake_handle(head);
			};
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header(admin.account.username, admin.api_token)
			});
			assert.strictEqual(res.status, 200);
			await res.text();

			assert(captured !== undefined, 'the CGI proxy must pass an explicit env');
			assert.deepStrictEqual(Object.keys(captured).sort(), [
				'FUZ_FORGE_PUSH_ACCOUNT_ID',
				'FUZ_FORGE_PUSH_USERNAME',
				'GIT_CONFIG_NOSYSTEM',
				'GIT_NO_REPLACE_OBJECTS',
				'GIT_PROJECT_ROOT',
				'GIT_TERMINAL_PROMPT',
				'PATH',
				'PATH_INFO',
				'QUERY_STRING',
				'REMOTE_ADDR',
				'REMOTE_USER',
				'REQUEST_METHOD'
			]);
			assert.strictEqual(captured.GIT_CONFIG_NOSYSTEM, '1');
			assert.strictEqual(captured.GIT_TERMINAL_PROMPT, '0');
			// `PATH_INFO` is `/<repo-uuid>.git/info/refs` — `GIT_PROJECT_ROOT` is
			// the store root, so the repo dir is part of the CGI path.
			assert.isTrue(
				captured.PATH_INFO?.endsWith('/info/refs'),
				`unexpected PATH_INFO: ${captured.PATH_INFO}`
			);
		});

		test('any Basic username is accepted with a valid token (PAT semantics)', async () => {
			const head = new TextEncoder().encode(
				'Status: 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\n\r\nbody-bytes'
			);
			const fake_spawn: SpawnStreaming = () => make_fake_handle(head);
			const test_app = await build_test_app(get_db, fake_spawn);
			const admin = await test_app.create_account({ username: 'real_user', roles: [ROLE_ADMIN] });
			await seed_repo_cell(get_db());

			// Username 'anything' != 'real_user': the token alone identifies the
			// account, so a mismatched (or arbitrary) git username still succeeds.
			const res = await advertise(test_app, SLUG, 'git-upload-pack', {
				Authorization: basic_header('anything', admin.api_token)
			});
			assert.strictEqual(res.status, 200);
		});
	});
});
