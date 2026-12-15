/**
 * Tests for `#lib/setup/dev_setup.ts` over a mock project directory and mock
 * `createdb` / `dropdb`: what the setup and reset create, run, and keep, and
 * their refusals.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { to_createdb_args, to_dropdb_args } from '@fuzdev/fuz_app/db/postgres_url.ts';
import { create_mock_dir, type MockDir } from '@fuzdev/fuz_app/runtime/mock_dir.ts';
import {
	create_mock_program,
	create_mock_program_factory,
	mock_program_exit,
	type MockProgramFactory
} from '@fuzdev/fuz_app/runtime/mock.ts';
import {
	create_recording_setup_flow_logger,
	setup_flow_log_messages,
	type RecordingSetupFlowLogger
} from '@fuzdev/fuz_app/testing/setup_logger_helpers.ts';
import type { Spawn, SpawnProgramOptions } from '@fuzdev/gro/spawn.ts';
import { is_task_error } from '@fuzdev/gro/task_error.ts';

import {
	run_dev_reset,
	run_dev_setup,
	to_dev_fuz_forge_home,
	to_postgres_programs,
	type DevSetupDeps
} from '#lib/setup/dev_setup.ts';

const PROJECT = '/scratch/project';
const HOME = `${PROJECT}/.fuz_forge`;
const TOKEN_PATH = `${HOME}/secret_bootstrap_token`;
/** The token file relative to the project directory, as `mock_files` keys it. */
const TOKEN_FILE = '.fuz_forge/secret_bootstrap_token';
const DEV_URL = 'postgres://localhost/fuz_forge_dev';
const EXAMPLE = `PORT=4041\nDATABASE_URL=${DEV_URL}\nSECRET_FUZ_COOKIE_KEYS=\n`;
const KEY = 'SECRET_FUZ_COOKIE_KEYS=' + 'a'.repeat(64) + '\n';
const OLD_TOKEN = 'b'.repeat(64) + '\n';

interface TestDeps extends DevSetupDeps {
	project: MockDir;
	postgres: { createdb: MockProgramFactory; dropdb: MockProgramFactory };
	log: RecordingSetupFlowLogger;
}

/**
 * An empty mock project directory, `createdb` / `dropdb` that succeed unless
 * given other fakes, and a logger that records the flow's output.
 */
const create_deps = (postgres: Partial<TestDeps['postgres']> = {}): TestDeps => {
	return {
		project: create_mock_dir({}, PROJECT),
		postgres: {
			createdb: postgres.createdb ?? create_mock_program_factory(),
			dropdb: postgres.dropdb ?? create_mock_program_factory()
		},
		log: create_recording_setup_flow_logger()
	};
};

/** The arguments of every call each Postgres program got, `null` for one not installed. */
const calls_of = (deps: TestDeps) => ({
	createdb: deps.postgres.createdb.program?.calls ?? null,
	dropdb: deps.postgres.dropdb.program?.calls ?? null
});

/** Run `fn` expecting a `TaskError`, returning its message. */
const task_error_message = async (fn: () => Promise<void>): Promise<string> => {
	try {
		await fn();
	} catch (error) {
		assert.ok(is_task_error(error), `expected a TaskError, got ${error}`);
		return error.message;
	}
	assert.fail('expected a TaskError');
};

describe('to_dev_fuz_forge_home', () => {
	test("is the project's .fuz_forge", () => {
		const project = create_mock_dir({}, PROJECT);
		assert.deepEqual(to_dev_fuz_forge_home(project), { dir: project, path: '.fuz_forge' });
	});
});

describe('to_postgres_programs', () => {
	test('finds each program with the libpq variables and the env it is asked for', () => {
		const finds: Array<[string, SpawnProgramOptions | undefined]> = [];
		const spawn = {
			find: (name: string, options?: SpawnProgramOptions) => {
				finds.push([name, options]);
				return null;
			}
		} as unknown as Spawn;
		const programs = to_postgres_programs(spawn);
		assert.isNull(programs.createdb({ PGPASSWORD: 'pw' }));
		assert.isNull(programs.dropdb({}));
		assert.deepEqual(finds, [
			['createdb', { pass_env: ['PG*'], env: { PGPASSWORD: 'pw' } }],
			['dropdb', { pass_env: ['PG*'], env: {} }]
		]);
	});
});

describe('run_dev_setup', () => {
	test('creates the env file with a generated key, the token, and the database', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development.example', EXAMPLE);
		await run_dev_setup(deps);

		const env = deps.project.mock_files.get('.env.development');
		assert.ok(env);
		assert.include(env, `PORT=4041\nDATABASE_URL=${DEV_URL}\n`);
		assert.match(env, /^SECRET_FUZ_COOKIE_KEYS=[0-9a-f]{64}$/m);
		assert.match(deps.project.mock_files.get(TOKEN_FILE) ?? '', /^[0-9a-f]{64}\n$/);
		assert.strictEqual(deps.project.mock_modes.get('.fuz_forge'), 0o700);
		assert.strictEqual(deps.project.mock_modes.get(TOKEN_FILE), 0o600);
		assert.deepEqual(calls_of(deps), {
			createdb: [to_createdb_args('fuz_forge_dev', DEV_URL)],
			dropdb: []
		});
		assert.deepEqual(deps.log.entries, [
			['print', 'fuz_forge dev setup'],
			['print', `Home: ${HOME}`],
			['print', ''],
			['print', 'Environment file:'],
			['ok', 'Created .env.development with generated secrets'],
			['print', ''],
			['print', 'Bootstrap token:'],
			['ok', `Created ${TOKEN_PATH} (one-shot, deleted after first use)`],
			['print', ''],
			['print', 'Database:'],
			['ok', 'Created fuz_forge_dev database'],
			['print', ''],
			['print', 'Done. Next: gro dev'],
			['print', ''],
			['print', 'After starting the server, bootstrap your keeper account:'],
			['print', '  1. Open the web UI'],
			['print', `  2. Enter the bootstrap token: cat ${TOKEN_PATH}`],
			['print', '  3. Choose a username and password']
		]);
	});

	test('keeps an existing env file and token as they are, creating the database it names', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development.example', EXAMPLE);
		const existing = 'DATABASE_URL=postgres://localhost/mine\n' + KEY;
		deps.project.mock_files.set('.env.development', existing);
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		await run_dev_setup(deps);
		assert.strictEqual(deps.project.mock_files.get('.env.development'), existing);
		assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
		assert.deepEqual(calls_of(deps).createdb, [
			to_createdb_args('mine', 'postgres://localhost/mine')
		]);
	});

	test("backfills an existing env file's empty key, keeping its other lines", async () => {
		const deps = create_deps();
		deps.project.mock_files.set(
			'.env.development',
			'DATABASE_URL=postgres://localhost/mine\nSECRET_FUZ_COOKIE_KEYS=\n'
		);
		await run_dev_setup(deps);
		const env = deps.project.mock_files.get('.env.development') ?? '';
		assert.include(env, 'DATABASE_URL=postgres://localhost/mine\n');
		assert.match(env, /^SECRET_FUZ_COOKIE_KEYS=[0-9a-f]{64}$/m);
	});

	test('an existing env file needs no example', async () => {
		const deps = create_deps();
		const existing = `DATABASE_URL=${DEV_URL}\n` + KEY;
		deps.project.mock_files.set('.env.development', existing);
		await run_dev_setup(deps);
		assert.strictEqual(deps.project.mock_files.get('.env.development'), existing);
	});

	test('reads an existing database as done', async () => {
		const deps = create_deps({
			createdb: create_mock_program_factory(
				create_mock_program(() =>
					mock_program_exit(
						1,
						'createdb: error: database creation failed: ERROR:  database "fuz_forge_dev" already exists'
					)
				)
			)
		});
		deps.project.mock_files.set('.env.development.example', EXAMPLE);
		await run_dev_setup(deps);
		assert.include(setup_flow_log_messages(deps.log, 'print'), 'Done. Next: gro dev');
	});

	test('an in-memory database needs no createdb', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development', 'DATABASE_URL=memory://\n' + KEY);
		await run_dev_setup(deps);
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
		assert.include(setup_flow_log_messages(deps.log, 'print'), 'Done. Next: gro dev');
	});

	test('refuses with neither the env file nor its example, changing nothing', async () => {
		const deps = create_deps();
		const message = await task_error_message(() => run_dev_setup(deps));
		assert.include(message, '.env.development.example');
		assert.isFalse(deps.project.mock_files.has('.env.development'));
		assert.isFalse(deps.project.mock_files.has(TOKEN_FILE));
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
	});

	test('refuses an env file with no DATABASE_URL, before the token', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development', KEY);
		const message = await task_error_message(() => run_dev_setup(deps));
		assert.include(message, '.env.development has no DATABASE_URL');
		assert.isFalse(deps.project.mock_files.has(TOKEN_FILE));
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
	});

	test('fails without createdb, after the env file and the token', async () => {
		const deps = create_deps({ createdb: create_mock_program_factory(null) });
		deps.project.mock_files.set('.env.development.example', EXAMPLE);
		const message = await task_error_message(() => run_dev_setup(deps));
		assert.include(message, "createdb isn't installed");
		assert.match(setup_flow_log_messages(deps.log, 'skip').at(-1) ?? '', /^createdb not found/);
		assert.notInclude(setup_flow_log_messages(deps.log, 'print'), 'Done. Next: gro dev');
		assert.deepEqual(deps.postgres.createdb.envs, [{}], 'asked for createdb once');
		assert.isTrue(deps.project.mock_files.has('.env.development'));
		assert.isTrue(deps.project.mock_files.has(TOKEN_FILE));
	});

	test('fails when createdb fails', async () => {
		const deps = create_deps({
			createdb: create_mock_program_factory(
				create_mock_program(() =>
					mock_program_exit(2, 'createdb: error: connection to server failed: Connection refused')
				)
			)
		});
		deps.project.mock_files.set('.env.development.example', EXAMPLE);
		const message = await task_error_message(() => run_dev_setup(deps));
		assert.include(message, 'was not created');
		assert.deepEqual(deps.log.entries.slice(-2), [
			['print', 'Database:'],
			[
				'error',
				'Failed to create database fuz_forge_dev: createdb: error: connection to server failed: Connection refused'
			]
		]);
	});

	for (const url of ['file:///scratch/pglite', 'mysql://localhost/x']) {
		test(`refuses ${url.split(':')[0]}://, which names no Postgres database`, async () => {
			const deps = create_deps();
			deps.project.mock_files.set('.env.development', `DATABASE_URL=${url}\n` + KEY);
			const message = await task_error_message(() => run_dev_setup(deps));
			assert.include(message, 'names no Postgres database');
			assert.notInclude(setup_flow_log_messages(deps.log, 'print'), 'Done. Next: gro dev');
			assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
		});
	}
});

describe('run_dev_reset', () => {
	const SCRATCH_URL = 'postgres://localhost/scratch_dev';

	test('drops and recreates the database the env file names and re-mints the token', async () => {
		const deps = create_deps();
		const existing = `DATABASE_URL=${SCRATCH_URL}\n` + KEY;
		deps.project.mock_files.set('.env.development', existing);
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		await run_dev_reset(deps);
		assert.deepEqual(calls_of(deps), {
			dropdb: [to_dropdb_args('scratch_dev', SCRATCH_URL)],
			createdb: [to_createdb_args('scratch_dev', SCRATCH_URL)]
		});
		const token = deps.project.mock_files.get(TOKEN_FILE);
		assert.match(token ?? '', /^[0-9a-f]{64}\n$/);
		assert.notStrictEqual(token, OLD_TOKEN);
		assert.strictEqual(deps.project.mock_files.get('.env.development'), existing, 'secrets kept');
		assert.deepEqual(deps.log.entries, [
			['print', 'fuz_forge dev reset'],
			['print', `Home: ${HOME}`],
			['print', ''],
			['print', 'Database:'],
			['ok', 'Dropped database: scratch_dev'],
			['ok', 'Created database: scratch_dev'],
			['print', ''],
			['print', 'Bootstrap token:'],
			['ok', `Removed existing ${TOKEN_PATH}`],
			['ok', `Created ${TOKEN_PATH} (one-shot, deleted after first use)`],
			['print', ''],
			['print', 'Environment file:'],
			['skip', '.env.development already configured'],
			['print', ''],
			['print', 'Done. Start the server and bootstrap a new account.']
		]);
	});

	test("passes the URL's password in the environment, never argv", async () => {
		const deps = create_deps();
		const url = 'postgres://dev:hunter2@localhost/scratch_dev';
		deps.project.mock_files.set('.env.development', `DATABASE_URL=${url}\n` + KEY);
		await run_dev_reset(deps);
		assert.deepEqual(deps.postgres.dropdb.envs, [{ PGPASSWORD: 'hunter2' }]);
		assert.deepEqual(deps.postgres.createdb.envs, [{ PGPASSWORD: 'hunter2' }]);
		assert.notInclude(JSON.stringify(calls_of(deps)), 'hunter2');
	});

	test('refuses when the database is not dropped, before touching the token', async () => {
		const deps = create_deps({
			dropdb: create_mock_program_factory(
				create_mock_program(() =>
					mock_program_exit(1, 'dropdb: error: database is being accessed by other users')
				)
			)
		});
		deps.project.mock_files.set('.env.development', `DATABASE_URL=${SCRATCH_URL}\n`);
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		const message = await task_error_message(() => run_dev_reset(deps));
		assert.include(message, 'The database scratch_dev was not dropped and recreated.');
		assert.deepEqual(calls_of(deps), {
			dropdb: [to_dropdb_args('scratch_dev', SCRATCH_URL)],
			createdb: []
		});
		assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
	});

	test('refuses without dropdb, before touching the token', async () => {
		const deps = create_deps({ dropdb: create_mock_program_factory(null) });
		deps.project.mock_files.set('.env.development', `DATABASE_URL=${SCRATCH_URL}\n`);
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		const message = await task_error_message(() => run_dev_reset(deps));
		assert.include(message, 'The database scratch_dev was not dropped and recreated.');
		assert.deepEqual(calls_of(deps), { dropdb: null, createdb: [] });
		assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
	});

	test('refuses a Postgres URL naming no database, before touching the token', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development', 'DATABASE_URL=postgres://localhost\n');
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		assert.include(
			await task_error_message(() => run_dev_reset(deps)),
			'The DATABASE_URL in .env.development names no database.'
		);
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
		assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
	});

	for (const url of ['file:///scratch/pglite', 'mysql://localhost/x']) {
		test(`refuses ${url.split(':')[0]}://, which names no Postgres database, before touching the token`, async () => {
			const deps = create_deps();
			deps.project.mock_files.set('.env.development', `DATABASE_URL=${url}\n`);
			deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
			assert.include(
				await task_error_message(() => run_dev_reset(deps)),
				'names no Postgres database'
			);
			assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
			assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
		});
	}

	test('an in-memory database has nothing to reset, and the token is re-minted', async () => {
		const deps = create_deps();
		deps.project.mock_files.set('.env.development', 'DATABASE_URL=memory://\n' + KEY);
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		await run_dev_reset(deps);
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
		assert.notStrictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
	});

	test('refuses without a DATABASE_URL, before touching the database or the token', async () => {
		const deps = create_deps();
		deps.project.mock_files.set(TOKEN_FILE, OLD_TOKEN);
		const message = await task_error_message(() => run_dev_reset(deps));
		assert.include(message, 'Could not read DATABASE_URL from .env.development');
		assert.include(message, 'npm run dev:setup');
		assert.deepEqual(calls_of(deps), { createdb: [], dropdb: [] });
		assert.strictEqual(deps.project.mock_files.get(TOKEN_FILE), OLD_TOKEN);
	});
});
