/**
 * `server/git/read.ts` over a real bare repo: what the viewer answers for a commit, a
 * branch or a filter is what a clone would show, whatever else a pusher stored in the repo.
 *
 * Needs `git` on `PATH`. The Rust twin is `forge_git/read/tests.rs`.
 *
 * @module
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, assert, beforeEach, describe, test } from 'vitest';

import { read_blob, read_commit, read_log, type GitReadDeps } from '#lib/server/git/read.ts';
import { spawn_collect } from '#lib/server/subprocess.ts';
import { commit_files, create_work_repo, git } from '../../cross_backend/git_helpers.ts';

const deps: GitReadDeps = {
	spawn_collect,
	runtime: { env_get: (name) => (name === 'PATH' ? process.env.PATH : undefined) }
};

let work: string;
let scratch: string;

beforeEach(async () => {
	work = await create_work_repo('read-git');
	scratch = await mkdtemp(join(tmpdir(), 'fuz_forge-read-git-bare-'));
});

afterEach(async () => {
	await rm(work, { recursive: true, force: true });
	await rm(scratch, { recursive: true, force: true });
});

/** The work repo's branches and tags in a bare repo of their own, as the forge stores one. */
const create_bare = async (): Promise<string> => {
	const repo_path = join(scratch, 'repo.git');
	await git(scratch, ['clone', '--bare', work, repo_path]);
	return repo_path;
};

describe('a replace ref', () => {
	test('changes nothing the viewer answers', async () => {
		await commit_files(work, { f: 'good\n' }, 'base');
		const harmless = await commit_files(work, { g: 'other\n' }, 'harmless');
		const real = await commit_files(work, { f: 'changed\n' }, 'real change');
		const repo_path = await create_bare();
		await git(repo_path, ['update-ref', `refs/replace/${real}`, harmless]);

		const commit = await read_commit(deps, { repo_path, sha: real });
		assert.ok(commit.ok);
		assert.strictEqual(commit.commit.subject, 'real change');
		assert.include(commit.diff.text, '+changed');

		const log = await read_log(deps, { repo_path, ref: 'main' });
		assert.ok(log.ok);
		assert.deepEqual(
			log.commits.map((c) => c.subject),
			['real change', 'harmless', 'base']
		);

		const blob = await read_blob(deps, { repo_path, ref: 'main', path: 'f' });
		assert.ok(blob.ok);
		assert.deepEqual(blob.body, { kind: 'text', text: 'changed\n' });
	});
});

describe('the author filter', () => {
	test('matches the author a commit records, whatever `.mailmap` says', async () => {
		await commit_files(work, { f: '1' }, 'first');
		await commit_files(
			work,
			{ '.mailmap': 'Someone Else <else@fuz.dev> <test@fuz.dev>\n' },
			'add a mailmap'
		);
		const repo_path = await create_bare();
		// a bare repo's git reads the mailmap out of `HEAD`
		await git(repo_path, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

		const cases: Array<[author: string, expected: Array<string>]> = [
			['test@fuz.dev', ['add a mailmap', 'first']],
			['else@fuz.dev', []]
		];
		for (const [author, expected] of cases) {
			const log = await read_log(deps, { repo_path, ref: 'main', author });
			assert.ok(log.ok);
			assert.deepEqual(
				log.commits.map((c) => c.subject),
				expected,
				author
			);
		}
	});
});
