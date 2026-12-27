/**
 * Tests that a `~` store path which `HOME` can't expand fails the TS server's boot
 * (`resolve_server_config`), not the first request that reads the path.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

import { fact_store_root, resolve_server_config } from '#lib/server/app_assembly.ts';

/** `load_env` keeps the first env it validates, so the cases differ only in what it leaves out. */
const REQUIRED_ENV: Readonly<Record<string, string>> = {
	NODE_ENV: 'development',
	DATABASE_URL: 'memory://',
	SECRET_FUZ_COOKIE_KEYS: 'x'.repeat(32),
	FUZ_ALLOWED_ORIGINS: 'http://localhost:5173'
};

/** A runtime that reads `env` and has nothing else. */
const create_env_runtime = (env: Readonly<Record<string, string>>): RuntimeDeps => {
	const vars: Readonly<Record<string, string>> = { ...REQUIRED_ENV, ...env };
	return { env_get: (name: string) => vars[name] } as unknown as RuntimeDeps;
};

describe('resolve_server_config', () => {
	beforeEach(() => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('boots with nothing set but a usable HOME', () => {
		const { env } = resolve_server_config(create_env_runtime({ HOME: '/home/user' }));
		assert.isUndefined(env.FUZ_FORGE_FACT_STORE_PATH);
	});

	test('needs no HOME when no path starts with ~', () => {
		resolve_server_config(create_env_runtime({ FUZ_FORGE_HOME: '/srv/forge' }));
	});

	for (const [name, env, var_name, reason] of [
		['an unset HOME with nothing set', {}, 'FUZ_FORGE_HOME', 'HOME is not set'],
		[
			'an empty HOME with nothing set',
			{ HOME: '' },
			'FUZ_FORGE_HOME',
			'the home directory (HOME) is empty'
		],
		[
			'a relative HOME under a ~ repo store',
			{ HOME: 'rel', FUZ_FORGE_HOME: '/srv/forge', FUZ_FORGE_REPO_STORE_PATH: '~/repos' },
			'FUZ_FORGE_REPO_STORE_PATH',
			'the home directory (HOME) is not an absolute path: rel'
		],
		[
			'an unset HOME under a ~ forge home, whatever the repo store is',
			{ FUZ_FORGE_HOME: '~/forge', FUZ_FORGE_REPO_STORE_PATH: '/srv/repos' },
			'FUZ_FORGE_HOME',
			'HOME is not set'
		],
		[
			'an empty HOME under a ~ repo store, naming it ahead of the default forge home',
			{ HOME: '', FUZ_FORGE_REPO_STORE_PATH: '~/repos' },
			'FUZ_FORGE_REPO_STORE_PATH',
			'the home directory (HOME) is empty'
		]
	] as const) {
		test(`refuses ${name}`, () => {
			assert.throws(
				() => resolve_server_config(create_env_runtime(env)),
				`cannot expand \`~\` in ${var_name}: ${reason}`
			);
		});
	}
});

describe('fact_store_root', () => {
	test('is the override with its tilde expanded, or facts in the forge home', () => {
		const deps = create_env_runtime({ HOME: '/home/user' });
		assert.strictEqual(
			fact_store_root(deps, { FUZ_FORGE_FACT_STORE_PATH: '~/facts' }),
			'/home/user/facts'
		);
		assert.strictEqual(
			fact_store_root(deps, { FUZ_FORGE_FACT_STORE_PATH: undefined }),
			'/home/user/.fuz_forge/facts'
		);
	});

	test('refuses a ~ override that HOME can not expand', () => {
		assert.throws(
			() => fact_store_root(create_env_runtime({}), { FUZ_FORGE_FACT_STORE_PATH: '~/facts' }),
			'cannot expand `~` in FUZ_FORGE_FACT_STORE_PATH: HOME is not set'
		);
	});
});
