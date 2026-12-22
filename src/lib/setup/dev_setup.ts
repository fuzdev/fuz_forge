/**
 * The local development setup and reset flows.
 *
 * Dev state is project-local: the forge home is the project's `.fuz_forge/`,
 * the one `gro dev` and `npm run dev:server` run the server with, so the dev
 * forge never touches a `~/.fuz_forge/` pointed at a real server.
 *
 * @module
 */

import { parse_db_name } from '@fuzdev/fuz_app/db/postgres_url.ts';
import {
	create_database,
	read_env_vars,
	reset_bootstrap_token,
	reset_database,
	setup_bootstrap_token,
	type PostgresProgramDeps,
	type SetupFlowLogger
} from '@fuzdev/fuz_app/dev/setup.ts';
import {
	to_dir_display_path,
	type DirPath,
	type DirRead,
	type DirWrite
} from '@fuzdev/fuz_app/runtime/dir.ts';
import type { Spawn } from '@fuzdev/gro/spawn.ts';
import { TaskError } from '@fuzdev/gro/task_error.ts';

import { DEV_ENV_PATH, ensure_env_file, type EnvFileDir } from './env_file.ts';

/** What the dev flows do beneath the project directory, a gro `FsDir` outside tests. */
export type DevSetupDir = EnvFileDir & Pick<DirRead, 'path'> & DirWrite;

export interface DevSetupDeps {
	/** The project directory, holding the env file and the dev forge home. */
	project: DevSetupDir;
	/** `createdb` and `dropdb`, which create and reset the database `DATABASE_URL` names. */
	postgres: PostgresProgramDeps;
	/** Takes the flow's output, fuz_app's helpers' status lines included. */
	log: SetupFlowLogger;
}

/**
 * The Postgres client programs, found on `PATH` through a task's spawn root.
 *
 * Each gets the libpq variables (`PG*`), so a host's `PGHOST` or `PGSSLMODE` still applies where
 * the URL is silent. It also gets the `env` that fuz_app's helpers pass, which carries the URL's
 * password. Spawn's base set passes `HOME`, for `~/.pgpass`.
 *
 * @returns the factories, each making `null` when its program isn't installed
 */
export const to_postgres_programs = (spawn: Spawn): PostgresProgramDeps => ({
	createdb: (env) => spawn.find('createdb', { pass_env: ['PG*'], env }),
	dropdb: (env) => spawn.find('dropdb', { pass_env: ['PG*'], env })
});

/** A project's dev forge home, its `.fuz_forge/`, which need not exist yet. */
export const to_dev_fuz_forge_home = <TDir>(project: TDir): DirPath<TDir> => ({
	dir: project,
	path: '.fuz_forge'
});

/**
 * Sets up development for the first time: the env file, the bootstrap token, and the
 * database. A step already done is skipped, so it can be run again.
 *
 * The database is the one `.env.development`'s `DATABASE_URL` names, created on its server when
 * missing. An in-memory URL needs none.
 *
 * @throws `TaskError` - when a step can't be done, which leaves the ones before it done
 * @mutates filesystem - writes `.env.development` and `.fuz_forge/secret_bootstrap_token`
 */
export const run_dev_setup = async (deps: DevSetupDeps): Promise<void> => {
	const { project, postgres, log } = deps;
	const fuz_forge_home = to_dev_fuz_forge_home(project);
	const home_path = to_dir_display_path(fuz_forge_home);

	log.print('fuz_forge dev setup');
	log.print(`Home: ${home_path}`);
	log.print('');

	log.print('Environment file:');
	await ensure_env_file(project, DEV_ENV_PATH, log);
	const { DATABASE_URL: database_url } = await read_env_vars(project, DEV_ENV_PATH, [
		'DATABASE_URL'
	]);
	if (!database_url) {
		throw new TaskError(
			`${DEV_ENV_PATH} has no DATABASE_URL. Set one, as its example does, and re-run \`npm run dev:setup\`.`
		);
	}
	log.print('');

	log.print('Bootstrap token:');
	await setup_bootstrap_token(fuz_forge_home, { log });
	log.print('');

	log.print('Database:');
	const created = await create_database(postgres, database_url, { log });
	// `create_database` has just logged why; fuz_forge opens no PGlite
	// `file://` database, so only `memory://` needs no Postgres one
	if (
		created.kind === 'skipped' &&
		created.db_type !== 'postgres' &&
		created.db_type !== 'memory'
	) {
		throw new TaskError(
			`The DATABASE_URL in ${DEV_ENV_PATH} names no Postgres database, the only kind dev:setup creates (fuz_forge opens no file:// PGlite database; use postgres:// or memory://).`
		);
	}
	if (created.kind === 'skipped' && created.db_type === 'postgres') {
		throw new TaskError(
			`createdb isn't installed. Install PostgreSQL, or set the DATABASE_URL in ${DEV_ENV_PATH} to memory:// (fuz_forge opens no file:// PGlite database), and re-run \`npm run dev:setup\`.`
		);
	}
	if (created.kind === 'failed') {
		throw new TaskError(
			`The database the DATABASE_URL in ${DEV_ENV_PATH} names was not created. Fix that and re-run \`npm run dev:setup\`.`
		);
	}
	log.print('');

	log.print('Done. Next: gro dev');
	log.print('');
	log.print('After starting the server, bootstrap your keeper account:');
	log.print('  1. Open the web UI');
	log.print(`  2. Enter the bootstrap token: cat ${home_path}/secret_bootstrap_token`);
	log.print('  3. Choose a username and password');
};

/**
 * Resets local development state, for a forgotten password or a fresh start. It drops and
 * recreates the database `.env.development` names, then replaces the bootstrap token.
 *
 * Only a Postgres database is reset. An in-memory URL has no database to reset, so only the
 * rest runs, and any other URL is refused.
 *
 * @throws `TaskError` - when `.env.development` has no `DATABASE_URL`, before changing anything
 * @throws `TaskError` - when its database isn't dropped and recreated, before the token
 * @mutates filesystem - replaces `.fuz_forge/secret_bootstrap_token`, and fills in an empty
 * generated secret in `.env.development`, keeping one that is set
 */
export const run_dev_reset = async (deps: DevSetupDeps): Promise<void> => {
	const { project, postgres, log } = deps;
	const fuz_forge_home = to_dev_fuz_forge_home(project);
	const home_path = to_dir_display_path(fuz_forge_home);

	log.print('fuz_forge dev reset');
	log.print(`Home: ${home_path}`);
	log.print('');

	const { DATABASE_URL: database_url } = await read_env_vars(project, DEV_ENV_PATH, [
		'DATABASE_URL'
	]);
	if (!database_url) {
		throw new TaskError(
			`Could not read DATABASE_URL from ${DEV_ENV_PATH}. Run \`npm run dev:setup\` first.`
		);
	}

	log.print('Database:');
	const reset = await reset_database({ ...postgres, remove_pglite_data_dir: null }, database_url, {
		log
	});
	// a database that wasn't dropped and recreated, which `reset_database` has
	// just logged why; fuz_forge names no PGlite directory, so a `file://` URL
	// is skipped and refused here too
	if (!reset.reset && reset.db_type !== 'memory') {
		const db_name = parse_db_name(database_url);
		throw new TaskError(
			reset.db_type !== 'postgres'
				? `The DATABASE_URL in ${DEV_ENV_PATH} names no Postgres database, the only kind dev:reset resets.`
				: db_name
					? `The database ${db_name} was not dropped and recreated.`
					: `The DATABASE_URL in ${DEV_ENV_PATH} names no database.`
		);
	}
	log.print('');

	log.print('Bootstrap token:');
	await reset_bootstrap_token(fuz_forge_home, { log });
	log.print('');

	log.print('Environment file:');
	await ensure_env_file(project, DEV_ENV_PATH, log);
	log.print('');

	log.print('Done. Start the server and bootstrap a new account.');
};
