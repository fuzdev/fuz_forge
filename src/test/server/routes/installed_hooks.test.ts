/**
 * The hook scripts `install_hooks` writes, run as git runs them: in the repo, in the env
 * `git http-backend` hands down (`server/routes/git_cgi.ts`), with `<old> <new> <ref>`
 * lines on stdin. A loopback server stands in for the forge's `/internal/*` routes.
 *
 * The refs are moved with plumbing, so no push runs here. The pushes are in
 * `repo_git.integration.db.test.ts`, and the Rust twin is `forge_git/cgi.rs`.
 *
 * Needs `git` and `python3` on `PATH`.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, assert, beforeEach, describe, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_node_runtime } from '@fuzdev/fuz_app/runtime/node.ts';

import { init_bare_repo, install_hooks } from '#lib/fuz_forge/repo/storage.ts';
import { proxy_to_git_http_backend } from '#lib/server/routes/git_cgi.ts';
import type { GitAuthOk, GitRequest } from '#lib/server/routes/repo_git_auth.ts';
import { spawn_collect } from '#lib/server/subprocess.ts';
import { commit_files, create_work_repo, git } from '../../cross_backend/git_helpers.ts';
import { load_parity_fixture, parity_rows, parity_string } from '../../fixtures/parity/load.ts';

const REPO_ID = '00000000-0000-4000-8000-000000000001';

let store: string;
let work: string;
let repo: string;
let server: Server;
/** What the stand-in for `/internal/repo-config` answers. */
let default_branch: string;
/** The updates the hooks posted to `/internal/repo-receive-callback`, a list to a call. */
let posted: Array<Array<{ old: string; new: string; ref: string }>>;

const runtime = create_node_runtime([]);
const storage_deps = {
	...runtime,
	spawn_collect,
	env_get: (name: string) => (name === 'FUZ_FORGE_REPO_STORE_PATH' ? store : runtime.env_get(name))
};

beforeEach(async () => {
	store = await mkdtemp(join(tmpdir(), 'fuz_forge-hooks-'));
	work = await create_work_repo('hooks');
	default_branch = 'main';
	posted = [];
	server = createServer((req, res) => {
		const chunks: Array<Buffer> = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const body = Buffer.concat(chunks);
			// the forge's cap on a request's body
			if (body.length > 1024 * 1024) {
				res.statusCode = 413;
				res.end();
				return;
			}
			if (req.method === 'POST') posted.push(JSON.parse(String(body)).updates);
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ default_branch }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	({ path: repo } = await init_bare_repo(storage_deps, REPO_ID));
	await install_hooks(storage_deps, {
		id: REPO_ID,
		hook_secret: 'shh',
		callback_url_base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	});
});

afterEach(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(store, { recursive: true, force: true });
	await rm(work, { recursive: true, force: true });
});

/** The env the forge gives `git http-backend`, which git passes on to the hooks. */
const http_backend_env = async (): Promise<Record<string, string>> => {
	let env: Record<string, string> | undefined;
	await proxy_to_git_http_backend(
		{
			runtime: storage_deps,
			log: new Logger('test', { level: 'off' }),
			spawn_streaming: (_cmd, _args, options) => {
				env = options.env;
				return {
					stdin: new WritableStream(),
					stdout: new Response('Content-Type: text/plain\r\n\r\n').body!,
					stderr: new Response('').body!,
					status: Promise.resolve({ code: 0, success: true }),
					kill: () => undefined
				};
			}
		},
		{
			request: new Request('http://localhost/', { method: 'POST' }),
			client_ip: '127.0.0.1'
		} as GitRequest,
		{ account_id: 'an-account', username: 'someone', repo_id: REPO_ID } as GitAuthOk,
		{
			request_method: 'POST',
			path_info: `/${REPO_ID}.git/git-receive-pack`,
			query_string: ''
		}
	);
	assert(env !== undefined, 'the proxy spawns git');
	return env;
};

const run_hook = async (
	name: 'pre-receive' | 'post-receive',
	lines: string | Buffer,
	extra_env?: Record<string, string>
): Promise<{ code: number | null; stderr: string }> => {
	const env = { ...(await http_backend_env()), ...extra_env };
	return new Promise((resolve, reject) => {
		const child = spawn(join(repo, 'hooks', name), [], { cwd: repo, env });
		let stderr = '';
		child.stderr.on('data', (chunk) => (stderr += String(chunk)));
		child.on('error', reject);
		child.on('close', (code) => resolve({ code, stderr }));
		child.stdin.end(lines);
	});
};

/** Copies a commit and its history from the work repo into the forge's, under no branch. */
const store_commit = (sha: string): Promise<unknown> =>
	git(repo, ['fetch', work, `${sha}:refs/keep/${sha}`]);

describe('the pre-receive guard on the default branch', () => {
	test('reads the real history of a commit that has a replace ref', async () => {
		const old = await commit_files(work, { f: '1' }, 'first');
		const descendant = await commit_files(work, { f: '2' }, 'second');
		await git(work, ['checkout', '--orphan', 'other']);
		const unrelated = await commit_files(work, { f: '3' }, 'unrelated');
		await git(work, ['update-ref', 'refs/heads/other', unrelated]);
		for (const sha of [old, descendant, unrelated]) await store_commit(sha);

		assert.deepEqual(await run_hook('pre-receive', `${old} ${descendant} refs/heads/main\n`), {
			code: 0,
			stderr: ''
		});

		await git(repo, ['update-ref', `refs/replace/${unrelated}`, descendant]);
		const refused = await run_hook('pre-receive', `${old} ${unrelated} refs/heads/main\n`);
		assert.strictEqual(refused.code, 1, 'an unrelated history is refused');
		assert.include(refused.stderr, 'non-fast-forward push to main rejected');
	});
});

describe('a push with a ref name that is not UTF-8', () => {
	const old = '1'.repeat(40);
	const sha = '2'.repeat(40);
	const lines = Buffer.concat([
		Buffer.from(`${old} ${sha} refs/heads/a`),
		Buffer.of(0xff),
		Buffer.from(`\n${old} ${sha} refs/heads/main\n`)
	]);

	test('posts the update of the default branch, in a body the server can read', async () => {
		// the env the forge sets, and one whose stdin python would decode strictly
		const envs: Array<Record<string, string>> = [{}, { PYTHONIOENCODING: 'utf-8' }];
		for (const extra_env of envs) {
			posted.length = 0;
			assert.deepEqual(await run_hook('post-receive', lines, extra_env), { code: 0, stderr: '' });
			assert.lengthOf(posted, 1);
			assert.deepInclude(posted[0]!, { old, new: sha, ref: 'refs/heads/main' });
			for (const { ref } of posted[0]!) assert.isTrue(ref.isWellFormed(), JSON.stringify(ref));
		}
	});
});

describe('a push of very many refs', () => {
	const old = '0'.repeat(40);
	const sha = '2'.repeat(40);
	const lines = Array.from({ length: 10_000 }, (_, i) => `${old} ${sha} refs/heads/b${i}\n`).join(
		''
	);

	test('posts the update of the default branch alone', async () => {
		const update = `${old} ${sha} refs/heads/main\n`;
		assert.deepEqual(await run_hook('post-receive', lines + update), { code: 0, stderr: '' });
		assert.deepEqual(posted, [[{ old, new: sha, ref: 'refs/heads/main' }]]);
	});

	test('posts no update without the default branch', async () => {
		assert.deepEqual(await run_hook('post-receive', lines), { code: 0, stderr: '' });
		assert.deepEqual(posted, [[]]);
	});
});

describe('a branch name reaches the hooks whole', () => {
	// Git allows whitespace beyond ASCII in a ref name. The Rust twin's hooks run over the
	// same names.
	const branches = parity_rows(load_parity_fixture('hook_ref_lines'), 'branches').map((row) =>
		parity_string(row, 'name')
	);

	test('in what post-receive posts', async () => {
		const updates = branches.map((name) => ({
			old: '1'.repeat(40),
			new: '2'.repeat(40),
			ref: `refs/heads/${name}`
		}));
		const lines = updates.map((u) => `${u.old} ${u.new} ${u.ref}\n`).join('');
		for (const name of branches) {
			default_branch = name;
			assert.deepEqual(await run_hook('post-receive', lines), { code: 0, stderr: '' });
		}
		assert.deepEqual(
			posted,
			updates.map((update) => [update])
		);
	});

	for (const name of branches) {
		test(`in the pre-receive guard on ${JSON.stringify(name)}`, async () => {
			default_branch = name;
			const old = await commit_files(work, { f: '1' }, 'first');
			await store_commit(old);
			await git(work, ['checkout', '--orphan', 'other']);
			const unrelated = await commit_files(work, { f: '2' }, 'unrelated');
			await store_commit(unrelated);
			const refused = await run_hook('pre-receive', `${old} ${unrelated} refs/heads/${name}\n`);
			assert.strictEqual(refused.code, 1);
			assert.include(refused.stderr, `non-fast-forward push to`);
		});
	}
});
