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

/** The committed template of an env file: its `.example` beside it. */
export const to_env_example_path = (env_path: string): string => `${env_path}.example`;

/**
 * Creates `env_path` from its example with a generated `SECRET_FUZ_COOKIE_KEYS`, or fills in
 * that secret in an existing file where it's empty. It never overwrites a value that is set.
 *
 * @param env_path - relative to `project`
 * @throws `TaskError` - when neither the file nor its example exists
 * @mutates filesystem - when it writes `env_path`, leaves it at mode `0o600`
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
