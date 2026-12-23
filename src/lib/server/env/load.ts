import {
	load_env as load_env_generic,
	EnvValidationError,
	log_env_validation_error
} from '@fuzdev/fuz_app/env/load.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

import { ServerEnv } from './schema.ts';

let cached_env: ServerEnv | null = null;

/**
 * Load the server env from `runtime`, printing what is wrong with an invalid one before it
 * throws.
 *
 * The first env that validates is kept for the life of the process: every later call
 * returns it, whatever `runtime` it is given.
 *
 * @throws EnvValidationError when the env doesn't match `ServerEnv`
 */
export const load_env = (runtime: Pick<RuntimeDeps, 'env_get'>): ServerEnv => {
	if (cached_env) return cached_env;

	try {
		cached_env = load_env_generic(ServerEnv, (key) => runtime.env_get(key));
		return cached_env;
	} catch (e) {
		if (e instanceof EnvValidationError) {
			if (e.all_undefined) {
				console.error('[server] No environment configured.');
				console.error('');
				console.error('Options:');
				console.error('  npm run dev:server                Load .env.development');
				console.error('  server_main.ts --env_file <path>  Load from an env file');
				console.error('  Export vars directly              each required variable below');
				console.error('');
				console.error('Required variables:');
				console.error('  NODE_ENV                development | production');
				console.error('  DATABASE_URL            e.g., postgres://localhost/fuz_forge_dev');
				console.error('  SECRET_FUZ_COOKIE_KEYS  generate with: openssl rand -hex 32');
				console.error('  FUZ_ALLOWED_ORIGINS     e.g., http://localhost:5173');
			} else {
				log_env_validation_error(e, 'fuz_forge daemon');
			}
		}
		throw e;
	}
};
