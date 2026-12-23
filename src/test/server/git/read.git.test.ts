/**
 * `server/git/read.ts` over a real bare repo: what the viewer answers for a commit, a
 * branch or a filter is what a clone would show, whatever else a pusher stored in the repo.
 *
 * Needs `git` on `PATH`. The Rust twin is `forge_git/read/tests.rs`.
 *
 * @module
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, assert, beforeEach, describe, test } from 'vitest';

import {
	MAX_LOG_BYTES,
	read_blob,
	read_commit,
	read_default_branch_tip,
	read_log,
	read_refs,
	read_tree,
	type GitReadDeps
} from '#lib/server/git/read.ts';
import { SpawnOutputTooLargeError, spawn_collect } from '#lib/server/subprocess.ts';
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

describe('a ref', () => {
	test('is a branch before a tag, unless it is a sha or a full name', async () => {
		const older = await commit_files(work, { f: 'older\n' }, 'older');
		const newer = await commit_files(work, { f: 'newer\n' }, 'newer');
		const repo_path = await create_bare();
		for (const [name, sha] of [
			['refs/heads/both', newer],
			['refs/tags/both', older],
			['refs/tags/only-a-tag', older],
			['refs/heads/feat/é!', newer],
			['refs/tags/feat/é!', older],
			// a branch named as the repo's `HEAD`, and a ref the refs page doesn't list
			['refs/heads/HEAD', older],
			['refs/tags/unlisted', older],
			['refs/unlisted', newer],
			// git would find this one for `refs/heads/only-a-tag`
			['refs/tags/refs/heads/only-a-tag', newer],
			// branches named as another ref's full name or as a commit's sha
			['refs/heads/refs/tags/both', newer],
			[`refs/heads/${older}`, newer],
			// no sha has this many digits here
			[`refs/heads/${'a1'.repeat(32)}`, newer],
			[`refs/tags/${'a1'.repeat(32)}`, older]
		] as const) {
			await git(repo_path, ['update-ref', name, sha]);
		}

		const cases: Array<[ref: string, sha: string]> = [
			['both', newer],
			['feat/é!', newer],
			['refs/heads/both', newer],
			['refs/tags/both', older],
			['only-a-tag', older],
			['tags/both', older],
			['HEAD', newer],
			['refs/heads/HEAD', older],
			['unlisted', older],
			['refs/unlisted', newer],
			[older, older],
			[older.toUpperCase(), older],
			[older.slice(0, 12), older],
			['a1'.repeat(32), newer]
		];
		for (const [ref, sha] of cases) {
			const log = await read_log(deps, { repo_path, ref });
			assert.ok(log.ok, ref);
			assert.strictEqual(log.commits[0]?.sha, sha, `the log of ${ref}`);

			const tree = await read_tree(deps, { repo_path, ref, path: '' });
			assert.ok(tree.ok, ref);
			assert.strictEqual(tree.resolved_sha, sha, `the tree of ${ref}`);

			const blob = await read_blob(deps, { repo_path, ref, path: 'f' });
			assert.ok(blob.ok, ref);
			assert.deepEqual(
				blob.body,
				{ kind: 'text', text: sha === newer ? 'newer\n' : 'older\n' },
				`the blob at ${ref}`
			);
		}
	});

	test('the repo has none of is an empty log, and a missing ref to a tree or a blob', async () => {
		await commit_files(work, { f: '1' }, 'only');
		const repo_path = await create_bare();
		// a bare repo holds a file by the second name
		for (const ref of ['nope', 'description']) {
			const log = await read_log(deps, { repo_path, ref });
			assert.ok(log.ok);
			assert.lengthOf(log.commits, 0);
			const tree = await read_tree(deps, { repo_path, ref, path: '' });
			assert.strictEqual(!tree.ok && tree.reason, 'no_such_ref');
			const blob = await read_blob(deps, { repo_path, ref, path: 'f' });
			assert.strictEqual(!blob.ok && blob.reason, 'no_such_ref');
		}
		const blob = await read_blob(deps, { repo_path, ref: 'main', path: 'nope' });
		assert.strictEqual(!blob.ok && blob.reason, 'no_such_path');
	});

	test('by its full name is that ref alone, whatever a tag is named', async () => {
		const sha = await commit_files(work, { f: '1' }, 'only');
		const repo_path = await create_bare();
		// git would find this one for `refs/heads/gone`
		await git(repo_path, ['update-ref', 'refs/tags/refs/heads/gone', sha]);

		const ref = 'refs/heads/gone';
		const tip = await read_default_branch_tip(deps, { repo_path, default_branch: 'gone' });
		assert.strictEqual(!tip.ok && tip.reason, 'no_such_ref');
		const log = await read_log(deps, { repo_path, ref });
		assert.ok(log.ok);
		assert.lengthOf(log.commits, 0);
		const tree = await read_tree(deps, { repo_path, ref, path: '' });
		assert.strictEqual(!tree.ok && tree.reason, 'no_such_ref');
		const blob = await read_blob(deps, { repo_path, ref, path: 'f' });
		assert.strictEqual(!blob.ok && blob.reason, 'no_such_ref');

		const main = await read_default_branch_tip(deps, { repo_path, default_branch: 'main' });
		assert.deepEqual(main, { ok: true, sha });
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

describe('a log page over `MAX_LOG_BYTES`', () => {
	test('is cut to commits that fit, and a commit over it alone keeps its sha and date', async () => {
		const shas: Array<string> = [];
		for (const length of [300_000, 300_000, 1_200_000, 300_000, 300_000, 300_000, 300_000]) {
			await writeFile(join(work, 'message'), 's'.repeat(length));
			await git(work, ['commit', '-q', '--allow-empty', '-F', 'message']);
			shas.unshift((await git(work, ['rev-parse', 'HEAD'])).stdout.trim());
		}
		const repo_path = await create_bare();
		const large = shas[4]!;

		for (const limit of [1, 2, 6, 7, 50]) {
			const read: Array<string> = [];
			let cursor: string | null | undefined;
			while (cursor !== null) {
				const page = await read_log(deps, {
					repo_path,
					ref: 'main',
					limit,
					cursor: cursor ?? undefined
				});
				assert.ok(page.ok, `${limit}`);
				assert.isNotEmpty(page.commits);
				assert.isAtMost(page.commits.length, limit);
				for (const { sha, subject, author_name, author_date } of page.commits) {
					assert.strictEqual(subject.length, sha === large ? 0 : 300_000);
					assert.strictEqual(author_name, sha === large ? '' : 'Forge Test');
					assert.isNotEmpty(author_date);
					read.push(sha);
				}
				cursor = page.next_cursor;
			}
			assert.deepEqual(read, shas, `pages of ${limit}`);
		}

		const first = await read_log(deps, { repo_path, ref: 'main', limit: 6 });
		assert.lengthOf(first.ok ? first.commits : [], 3, 'every commit that fits');
	});

	test('takes one more read at most, within the time limit of one', async () => {
		const timeouts: Array<number> = [];
		const result = await read_log(
			{
				...deps,
				spawn_collect: async (_cmd, _args, options) => {
					timeouts.push(options.timeout_ms);
					await new Promise((resolve) => setTimeout(resolve, 20));
					throw new SpawnOutputTooLargeError('stdout', MAX_LOG_BYTES, new Uint8Array());
				}
			},
			{ repo_path: '/nonexistent.git', ref: 'main', limit: 200, cursor: `${'a'.repeat(40)}:1` }
		);
		assert.isFalse(result.ok);
		assert.lengthOf(timeouts, 2);
		assert.isBelow(timeouts[1]!, timeouts[0]!);
	});
});

describe('a leading byte-order mark', () => {
	test('is kept in a subject, a branch name and a text', async () => {
		const bom = '\uFEFF';
		const sha = await commit_files(work, { f: `${bom}text\n` }, `${bom}subject`);
		const repo_path = await create_bare();
		await git(repo_path, ['update-ref', `refs/heads/${bom}b`, sha]);

		const commit = await read_commit(deps, { repo_path, sha });
		assert.ok(commit.ok);
		assert.strictEqual(commit.commit.subject, `${bom}subject`);
		const log = await read_log(deps, { repo_path, ref: `${bom}b` });
		assert.ok(log.ok);
		assert.strictEqual(log.commits[0]?.subject, `${bom}subject`);
		const refs = await read_refs(deps, { repo_path });
		assert.ok(refs.ok);
		assert.sameMembers(
			refs.refs.map((r) => r.name),
			[`refs/heads/${bom}b`, 'refs/heads/main']
		);
		const blob = await read_blob(deps, { repo_path, ref: 'main', path: 'f' });
		assert.ok(blob.ok);
		assert.deepEqual(blob.body, { kind: 'text', text: `${bom}text\n` });
	});
});

describe('the log', () => {
	test('has every commit, whatever control characters one holds', async () => {
		const subjects = ['first', 'a\x1eb', 'last'];
		const shas: Array<string> = [];
		for (const subject of subjects) {
			shas.unshift(await commit_files(work, { f: subject }, subject));
		}
		await git(work, ['commit', '--allow-empty', '--author=x\x1ey <x@fuz.dev>', '-m', 'an author']);
		shas.unshift((await git(work, ['rev-parse', 'HEAD'])).stdout.trim());
		const repo_path = await create_bare();

		const log = await read_log(deps, { repo_path, ref: 'main' });
		assert.ok(log.ok);
		assert.deepEqual(
			log.commits.map((c) => c.sha),
			shas
		);
		assert.deepEqual(
			log.commits.map((c) => c.subject),
			['an author', 'last', 'a\x1eb', 'first']
		);
		assert.strictEqual(log.commits[0]!.author_name, 'x\x1ey');

		const page = await read_log(deps, { repo_path, ref: 'main', limit: 3 });
		assert.ok(page.ok);
		assert.lengthOf(page.commits, 3);
	});
});
