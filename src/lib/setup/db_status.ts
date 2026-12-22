/**
 * The status of the development database: connectivity, tables, and migration versions.
 *
 * @module
 */

import type { CreateDbResult } from '@fuzdev/fuz_app/db/create_db.ts';
import { display_db_url, format_db_status, query_db_status } from '@fuzdev/fuz_app/db/status.ts';
import { read_env_vars, type SetupFlowLogger } from '@fuzdev/fuz_app/dev/setup.ts';
import type { DirRead } from '@fuzdev/fuz_app/runtime/dir.ts';
import { ReportedError, TaskError } from '@fuzdev/gro/task_error.ts';

import { fuz_forge_migration_namespaces } from '../server/db/fuz_forge_schema.ts';
import { DEV_ENV_PATH } from './env_file.ts';

export interface DbStatusDeps {
	/** The project directory, where the env file is read. */
	project: Pick<DirRead, 'read_text_if_exists'>;
	/** Opens the database a URL names, fuz_app's `create_db` outside tests. */
	connect: (database_url: string) => Promise<CreateDbResult>;
	/** Takes the report: stdout when connected, stderr when not. */
	log: Pick<SetupFlowLogger, 'print' | 'print_error'>;
}

/**
 * Prints the status of the database that `.env.development`'s `DATABASE_URL` names, the URL
 * without its password or query. It writes nothing to the database.
 *
 * When connected, the report is the one `fuzfd db-status` prints, plus a `driver:` line. When
 * the database can't be reached, the reason goes to stderr alone.
 *
 * @throws `TaskError` - when `.env.development` has no `DATABASE_URL`
 * @throws `ReportedError` - when the database can't be reached, after reporting why
 */
export const run_db_status = async (deps: DbStatusDeps): Promise<void> => {
	const { DATABASE_URL: database_url } = await read_env_vars(deps.project, DEV_ENV_PATH, [
		'DATABASE_URL'
	]);
	if (!database_url) {
		throw new TaskError(
			`Could not read DATABASE_URL from ${DEV_ENV_PATH}. Run \`npm run dev:setup\` first.`
		);
	}

	const { db, close, db_type } = await deps.connect(database_url);
	let connected: boolean;
	try {
		const status = await query_db_status(db, fuz_forge_migration_namespaces);
		connected = status.connected;
		// the report ends in a newline, which a printed line would double
		const report = format_db_status(status).trimEnd();
		if (connected) {
			deps.log.print('database status');
			deps.log.print(`  url: ${display_db_url(database_url)}`);
			deps.log.print(`  driver: ${db_type}`);
			deps.log.print(report);
		} else {
			deps.log.print_error(report);
		}
	} finally {
		await close();
	}
	if (!connected) throw new ReportedError();
};
