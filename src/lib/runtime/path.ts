/**
 * Where fuz_forge keeps its state, and the tilde expansion that a path from an env var needs,
 * since filesystem APIs don't do it.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';
import type { EnvDeps } from '@fuzdev/fuz_app/runtime/deps.ts';

/**
 * Expands a leading `~` or `~/` in `path` to `home`, and refuses to when `home` is undefined,
 * empty, or relative. More separators after the `~` change nothing: `~//rest` is `~/rest`. Any
 * other path, a `~user` one included, comes back as it is, whatever `home` is.
 *
 * Twin of the Rust `fuz_sys::expand_tilde_checked`.
 */
export const resolve_tilde = (
	path: string,
	home: string | undefined
): Result<{ value: string }, { message: string }> => {
	if (path !== '~' && !path.startsWith('~/')) return { ok: true, value: path };
	if (home === undefined) return { ok: false, message: 'HOME is not set' };
	if (home === '') return { ok: false, message: 'the home directory (HOME) is empty' };
	if (!home.startsWith('/')) {
		return {
			ok: false,
			message: `the home directory (HOME) is not an absolute path: ${home}`
		};
	}
	const rest = path.slice(1).replace(/^\/+/, '');
	return { ok: true, value: rest === '' ? home : `${home.replace(/\/+$/, '')}/${rest}` };
};

/**
 * Expands a leading `~` in `path`, the value of the env var `name`, to `HOME`.
 *
 * Twin of `expand_env_path` in `crates/fuz_forge_server/src/env.rs`. That one finds the home
 * without `HOME` too, from the password database.
 *
 * @throws Error naming the variable when `path` starts with `~` and `HOME` is unset, empty, or
 *   relative
 */
export const resolve_env_path = (
	deps: Pick<EnvDeps, 'env_get'>,
	name: string,
	path: string
): string => {
	const resolved = resolve_tilde(path, deps.env_get('HOME'));
	if (!resolved.ok) throw new Error(`cannot expand \`~\` in ${name}: ${resolved.message}`);
	return resolved.value;
};

/**
 * The directory that fuz_forge's state paths default under, the fact and repo stores among
 * them: `FUZ_FORGE_HOME` with its tilde expanded, or `~/.fuz_forge` when that is unset or
 * empty. A relative `FUZ_FORGE_HOME` stays relative.
 *
 * The bootstrap token's path isn't one of them. Leaving `FUZ_BOOTSTRAP_TOKEN_PATH` unset turns
 * bootstrap off.
 *
 * Twin of `FuzForgeEnv::fuz_forge_home` in `crates/fuz_forge_server/src/env.rs`.
 *
 * @throws Error when the path starts with `~`, as the default does, and `HOME` is unset, empty,
 *   or relative (`resolve_env_path`)
 */
export const fuz_forge_home = (deps: Pick<EnvDeps, 'env_get'>): string =>
	resolve_env_path(deps, 'FUZ_FORGE_HOME', deps.env_get('FUZ_FORGE_HOME') || '~/.fuz_forge');
