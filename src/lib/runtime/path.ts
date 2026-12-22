/**
 * Where fuz_forge keeps its state, and the tilde expansion that a path from an env var needs,
 * since filesystem APIs don't do it.
 *
 * @module
 */

import type { EnvDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

/**
 * Expands a leading `~` or `~/` to `home`. A `~user` path is left as it is, and so is every
 * path when `home` is undefined or empty.
 */
export const resolve_tilde = (path: string, home: string | undefined): string => {
	if (!home || !path.startsWith('~')) return path;
	if (path === '~') return home;
	if (path[1] === '/') return home.replace(/\/+$/, '') + path.slice(1);
	return path; // ~user or ~other — don't expand
};

/**
 * The directory that fuz_forge's state paths default under, the fact and repo stores among
 * them: `FUZ_FORGE_HOME` with its tilde expanded, or `~/.fuz_forge`. A relative
 * `FUZ_FORGE_HOME` stays relative, and without `HOME` the `~` stays literal.
 *
 * The bootstrap token's path isn't one of them. Leaving `FUZ_BOOTSTRAP_TOKEN_PATH` unset turns
 * bootstrap off.
 *
 * Twin of `FuzForgeEnv::fuz_forge_home` in `crates/fuz_forge_server/src/env.rs`. That one
 * finds the home without `HOME` too, from the password database.
 */
export const fuz_forge_home = (deps: Pick<EnvDeps, 'env_get'>): string => {
	const override = deps.env_get('FUZ_FORGE_HOME');
	if (override) return resolve_tilde(override, deps.env_get('HOME'));
	return resolve_tilde('~/.fuz_forge', deps.env_get('HOME'));
};
