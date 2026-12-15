/**
 * The env files the operator tasks create and read.
 *
 * @module
 */

import {
	setup_env_file,
	type SetupEnvResult,
	type SetupLogger
} from '@fuzdev/fuz_app/dev/setup.ts';
import type { DirRead, DirRemove, DirWrite } from '@fuzdev/fuz_app/runtime/dir.ts';
import { TaskError } from '@fuzdev/gro/task_error.ts';

/** The development env file, created from its example by `npm run dev:setup`. */
export const DEV_ENV_PATH = '.env.development';

/** The forge target's operator deploy env, created from its example by `npm run prod:setup`. */
export const PROD_ENV_PATH = '.env.production';

/** What the env-file flows do beneath the project directory, a gro `FsDir` outside tests. */
export type EnvFileDir = Pick<DirRead, 'stat' | 'read_text' | 'read_text_if_exists'> &
	Pick<DirWrite, 'write' | 'rename'> &
	DirRemove;

/**
 * The committed template of an env file.
 *
 * @param env_path - the env file
 * @returns its `.example` beside it
 */
export const to_env_example_path = (env_path: string): string => `${env_path}.example`;

/**
 * Create `env_path` from its example with generated secrets, or backfill the
 * empty generated values of an existing one, which is never overwritten.
 *
 * @param project - the project directory, which `env_path` is relative to
 * @param env_path - the env file, whose example is read only when it's absent
 * @param log - takes `setup_env_file`'s status line
 * @returns what `setup_env_file` did
 * @throws `TaskError` - when neither file exists
 * @mutates filesystem - writes `env_path` at mode `0o600`
 */
export const ensure_env_file = async (
	project: EnvFileDir,
	env_path: string,
	log: SetupLogger
): Promise<SetupEnvResult> => {
	const example_path = to_env_example_path(env_path);
	if (
		(await project.stat(env_path))?.kind !== 'file' &&
		(await project.stat(example_path))?.kind !== 'file'
	) {
		throw new TaskError(
			`Neither ${env_path} nor its template ${example_path} exists; restore the template from git.`
		);
	}
	return setup_env_file(project, env_path, example_path, { log });
};
