/**
 * Repo-cell fixtures for the route and RPC suites: a repo cell seeded straight
 * into the database, a runtime to find its bare repo with, and a fake
 * `spawn_collect` standing in for `git`.
 *
 * @module
 */

import type { Db } from '@fuzdev/fuz_app/db/db.ts';
import { query_cell_create, query_cell_get } from '@fuzdev/fuz_app/db/cell_queries.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_mock_runtime, type MockRuntime } from '@fuzdev/fuz_app/runtime/mock.ts';

import { repo_cell_path, type RepoCellData } from '#lib/fuz_forge/repo/plan_repo.ts';
import { repo_name_from_slug } from '#lib/fuz_forge/repo/repo_id.ts';
import type { SpawnCollect } from '#lib/server/subprocess.ts';

/** A well-formed UUID that no seeded cell uses. */
export const ABSENT_UUID = '99999999-9999-4999-8999-999999999999';

/**
 * A repo cell's data: `fuzdev/fuz_app`, never pushed to. The name follows an
 * overridden slug, and the hook secret's hash reads as a leak wherever a
 * response carries it.
 */
export const create_repo_cell_data = (overrides: Partial<RepoCellData> = {}): RepoCellData => {
	const slug = overrides.slug ?? 'fuzdev/fuz_app';
	return {
		slug,
		name: repo_name_from_slug(slug),
		default_branch: 'main',
		seed_from: null,
		seed_completed_at: null,
		hook_secret_hash: 'secret-must-not-leak',
		head_sha: null,
		last_pushed_at: null,
		last_pushed_by: null,
		last_push_username: null,
		...overrides
	};
};

/** `create_repo_cell_data` of a repo that has been pushed to, its tip `a…a`. */
export const create_pushed_repo_cell_data = (overrides: Partial<RepoCellData> = {}): RepoCellData =>
	create_repo_cell_data({
		head_sha: 'a'.repeat(40),
		last_pushed_at: '2026-05-13T00:00:00Z',
		...overrides
	});

/** Seed a repo cell at `repos/<slug>` and return its id, which is the id on the wire. */
export const seed_repo_cell = async (
	db: Db,
	data: RepoCellData = create_repo_cell_data()
): Promise<Uuid> => {
	const cell = await query_cell_create(
		{ db },
		{ path: repo_cell_path(data.slug), data, kind: 'repo' }
	);
	return cell.id;
};

/** The stored data of a repo cell, `null` when there is no such cell. */
export const read_repo_cell_data = async (db: Db, cell_id: Uuid): Promise<RepoCellData | null> => {
	const cell = await query_cell_get({ db }, cell_id);
	return (cell?.data as RepoCellData | undefined) ?? null;
};

/**
 * A mock runtime that sets `HOME` alone, so the store root is the default. The
 * default starts with `~`, which refuses without a `HOME`.
 */
export const create_repo_runtime = (): MockRuntime => {
	const runtime = create_mock_runtime();
	runtime.mock_env.set('HOME', '/home/test');
	return runtime;
};

/** One program a fake `spawn_collect` was asked to run. */
export interface SpawnCall {
	cmd: string;
	args: Array<string>;
	env: Record<string, string>;
}

/** What a fake program printed and exited with. */
export interface SpawnResponse {
	stdout?: string;
	stderr?: string;
	code: number;
}

/**
 * A `SpawnCollect` that runs nothing: it records each call in `calls` and
 * answers `respond`'s response, or rejects with what `respond` throws.
 */
export const create_fake_spawn_collect = (
	respond: (call: SpawnCall) => SpawnResponse
): { spawn_collect: SpawnCollect; calls: Array<SpawnCall> } => {
	const calls: Array<SpawnCall> = [];
	const encoder = new TextEncoder();
	return {
		calls,
		spawn_collect: async (cmd, args, options) => {
			const call: SpawnCall = { cmd, args: [...args], env: options.env };
			calls.push(call);
			const { stdout = '', stderr = '', code } = respond(call);
			return {
				stdout: encoder.encode(stdout),
				stderr: encoder.encode(stderr),
				code,
				success: code === 0
			};
		}
	};
};
