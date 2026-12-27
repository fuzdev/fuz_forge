import { describe, test, assert } from 'vitest';

import { fuz_forge_home, resolve_env_path, resolve_tilde } from '#lib/runtime/path.ts';

/** Each `HOME` that can't stand in for a `~`, with why. */
const UNUSABLE_HOMES: ReadonlyArray<readonly [home: string | undefined, message: string]> = [
	[undefined, 'HOME is not set'],
	['', 'the home directory (HOME) is empty'],
	['rel', 'the home directory (HOME) is not an absolute path: rel']
];

describe('resolve_tilde', () => {
	for (const [name, path, home, value] of [
		['~/', '~/.fuz_forge/token', '/home/user', '/home/user/.fuz_forge/token'],
		['bare ~', '~', '/home/user', '/home/user'],
		[
			'~/ over a home with a trailing slash',
			'~/.fuz_forge/token',
			'/home/user/',
			'/home/user/.fuz_forge/token'
		],
		// the Rust twin drops the extra separator, which names the same path
		['~// with the extra separator kept', '~//repos', '/home/user', '/home/user//repos']
	] as const) {
		test(`expands ${name}`, () => {
			assert.deepEqual(resolve_tilde(path, home), { ok: true, value });
		});
	}

	for (const [home, message] of UNUSABLE_HOMES) {
		test(`refuses a ~ path when home is ${JSON.stringify(home)}`, () => {
			for (const path of ['~', '~/.fuz_forge/token']) {
				assert.deepEqual(resolve_tilde(path, home), { ok: false, message }, path);
			}
		});
	}

	test('leaves a path with no leading ~ component as it is, whatever home is', () => {
		for (const path of ['~other/.fuz_forge/token', '/etc/config', 'relative/path', 'a/~/b']) {
			for (const home of ['/home/user', undefined, '', 'rel']) {
				assert.deepEqual(resolve_tilde(path, home), { ok: true, value: path }, `${path} ${home}`);
			}
		}
	});
});

// The Rust twin's `an_unusable_home_refuses_a_tilde_path_naming_the_var`.
describe('resolve_env_path', () => {
	for (const [home, message] of UNUSABLE_HOMES) {
		test(`names the variable when home is ${JSON.stringify(home)}`, () => {
			assert.throws(
				() => resolve_env_path({ env_get: () => home }, 'FUZ_FORGE_FACT_STORE_PATH', '~/facts'),
				`cannot expand \`~\` in FUZ_FORGE_FACT_STORE_PATH: ${message}`
			);
		});
	}
});

describe('fuz_forge_home', () => {
	const with_env = (env: Record<string, string>) =>
		fuz_forge_home({ env_get: (name) => env[name] });

	test('is ~/.fuz_forge when FUZ_FORGE_HOME is unset or empty', () => {
		assert.strictEqual(with_env({ HOME: '/home/user' }), '/home/user/.fuz_forge');
		assert.strictEqual(
			with_env({ HOME: '/home/user', FUZ_FORGE_HOME: '' }),
			'/home/user/.fuz_forge'
		);
	});

	test('needs no HOME for an absolute FUZ_FORGE_HOME, and refuses the default without one', () => {
		assert.strictEqual(with_env({ FUZ_FORGE_HOME: '/srv/forge' }), '/srv/forge');
		assert.throws(() => with_env({}), 'cannot expand `~` in FUZ_FORGE_HOME: HOME is not set');
	});
});
