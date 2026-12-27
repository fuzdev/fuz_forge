/**
 * On-disk storage for the forge's bare git repos, one directory a repo, at
 * `<store root>/<id>.git`.
 *
 * A repo is assembled in a temp directory beside its final path and renamed into place,
 * so a half-built one never appears there. `set_default_head` and `install_hooks` then
 * change it in place.
 *
 * The two hook scripts call back into the server over `127.0.0.1`, authenticated by a
 * secret of the repo's own that they embed. `pre-receive` is the default branch's
 * force-push guard, and `post-receive` reports each push to the server.
 *
 * An error thrown here is for the log, not for a client: it can name paths on the host and
 * carry git's output.
 *
 * Twin of `crates/fuz_forge_server/src/repo_storage.rs`, down to the text of the hook
 * scripts.
 *
 * @module
 */

import type {
	EnvDeps,
	FsReadDeps,
	FsRemoveDeps,
	FsWriteDeps
} from '@fuzdev/fuz_app/runtime/deps.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import { fuz_forge_home, resolve_env_path } from '../../runtime/path.ts';
import { is_spawn_timeout, type SpawnCollect } from '../../server/subprocess.ts';
import { git_env, shown_git_text } from '../../server/git/read.ts';

/**
 * The directory the repos live under: `FUZ_FORGE_REPO_STORE_PATH`, tilde-expanded, or
 * `<fuz_forge_home>/repos` when that is unset or empty. It reads the variable without
 * `ServerEnv`, which refuses a blank one at boot.
 *
 * @throws Error when the path starts with `~` and `HOME` is unset, empty, or relative, which
 *   `resolve_server_config` refuses at boot
 */
export const repo_store_root = (deps: Pick<EnvDeps, 'env_get'>): string => {
	const raw = deps.env_get('FUZ_FORGE_REPO_STORE_PATH');
	if (raw) return resolve_env_path(deps, 'FUZ_FORGE_REPO_STORE_PATH', raw);
	return `${fuz_forge_home(deps)}/repos`;
};

/**
 * A repo's bare directory on disk. Nothing checks `id`, so pass the id of a cell that
 * was looked up, never a client's string.
 */
export const repo_path = (deps: Pick<EnvDeps, 'env_get'>, id: string): string => {
	return `${repo_store_root(deps)}/${id}.git`;
};

/**
 * Cap in bytes on each output stream of a storage subprocess, which is killed past it.
 * Without one, the output of a `git clone` from a hostile upstream would be buffered
 * without bound. Twin of `MAX_CMD_OUTPUT` in `repo_storage.rs`.
 */
const MAX_CMD_OUTPUT = 1_000_000;

/**
 * Wall-clock budget for a repo create's whole on-disk assembly: the init or seed clone,
 * the config, the `chmod`s, the hooks, and the seeded-tip read. A seed slower than this
 * fails the create.
 *
 * One budget covers all the steps because the create's transaction sits idle across
 * them. It has to end before the 30 seconds after which the database closes an idle
 * transaction (`DEFAULT_DB_SESSION_TIMEOUTS` in fuz_app). Twin of
 * `REPO_ASSEMBLY_TIMEOUT` in `repo_storage.rs`.
 */
export const REPO_ASSEMBLY_TIMEOUT_MS = 25_000;

/**
 * Wall-clock budget for one pass over a repo's hook scripts: the rewrite, and
 * separately the restore after a failed one. Both run in one transaction, so the two
 * together have to fit in the same 30 seconds as `REPO_ASSEMBLY_TIMEOUT_MS`. Twin of
 * `HOOK_WRITE_TIMEOUT` in `repo_storage.rs`.
 */
export const HOOK_WRITE_TIMEOUT_MS = 10_000;

/**
 * Thrown when a storage subprocess outlives its limit and is killed. The message is for
 * the operator's log, not for a client. Twin of `StorageError::TimedOut` in
 * `repo_storage.rs`.
 */
export class RepoStorageTimeoutError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'RepoStorageTimeoutError';
	}
}

/** Suffix used when assembling a repo in a tmp sibling before atomic rename. */
const TMP_SUFFIX = '.tmp';

const random_suffix = (): string => Math.random().toString(36).slice(2, 10);

const tmp_path_for = (final_path: string): string =>
	`${final_path}${TMP_SUFFIX}.${Date.now()}.${random_suffix()}`;

const remove_best_effort = async (
	deps: Pick<FsRemoveDeps, 'remove'>,
	path: string
): Promise<void> => {
	try {
		await deps.remove(path, { recursive: true });
	} catch {
		// already gone or unreadable — nothing to do
	}
};

/**
 * The `-c` overrides every `seed_from` clone runs under, in argument order.
 *
 * - `http.followRedirects=false`: by default git follows a redirect of its first
 *   request, so an admitted host could send the clone on to a loopback or LAN address,
 *   past the host policy (`seed_from_host_is_private`). A seed that redirects fails,
 *   and the operator gives the final URL.
 * - `protocol.allow=never`, then `http` and `https` allowed: the transports the
 *   `seed_from` grammar admits, held in git too in case the grammar regresses.
 *
 * These hold only because `git_env` keeps the system and user config out. A
 * `http.<url>.followRedirects` in one of those files is more specific than the `-c`
 * here and wins over it. Twin of `SEED_CLONE_GIT_CONFIG` in `repo_storage.rs`.
 */
export const SEED_CLONE_GIT_CONFIG: ReadonlyArray<string> = [
	'http.followRedirects=false',
	'protocol.allow=never',
	'protocol.http.allow=always',
	'protocol.https.allow=always'
];

/**
 * The arguments after `git` for a seed clone, under `SEED_CLONE_GIT_CONFIG`. Twin of
 * `seed_clone_args` in `repo_storage.rs`.
 *
 * @param url - the canonical seed URL
 * @param dest - the temp path the bare clone assembles in
 */
export const seed_clone_args = (url: string, dest: string): Array<string> => [
	...SEED_CLONE_GIT_CONFIG.flatMap((entry) => ['-c', entry]),
	'clone',
	'--bare',
	url,
	dest
];

/**
 * What the storage module runs `git` and `chmod` through.
 *
 * A `SpawnCollect` inherits nothing from the server, whose `HOME` would bring back the
 * `~/.gitconfig` that `git_env` keeps out.
 */
export interface RepoCommandDeps {
	env_get: EnvDeps['env_get'];
	spawn_collect: SpawnCollect;
}

/**
 * Runs a storage subprocess under `git_env`, and throws unless it exits 0. The message
 * starts with `label` and carries what the command printed, as `shown_git_text` has it.
 *
 * The limit here is the longest any budget allows. A caller bounds a sequence of runs
 * by passing in a `spawn_collect` from `spawn_collect_within`.
 *
 * @throws RepoStorageTimeoutError when the run outlives its limit
 * @throws Error on any other failure. One killed at `MAX_CMD_OUTPUT` reads
 * `spawn failed`, as one that never started does.
 */
const run_ok = async (
	deps: RepoCommandDeps,
	cmd: string,
	args: Array<string>,
	label: string
): Promise<void> => {
	let result;
	try {
		result = await deps.spawn_collect(cmd, args, {
			env: git_env(deps),
			max_output_bytes: MAX_CMD_OUTPUT,
			timeout_ms: REPO_ASSEMBLY_TIMEOUT_MS
		});
	} catch (err) {
		if (is_spawn_timeout(err)) {
			throw new RepoStorageTimeoutError(`${label}: ${to_error_message(err)}`, { cause: err });
		}
		throw new Error(`${label}: spawn failed: ${to_error_message(err)}`);
	}
	if (result.success) return;
	const decoder = new TextDecoder('utf-8');
	const stderr = decoder.decode(result.stderr).trim();
	const detail = stderr.length === 0 ? decoder.decode(result.stdout) : stderr;
	throw new Error(`${label} failed: ${shown_git_text(detail)}`);
};

/**
 * Strips group and world access from a whole bare repo, whose hook scripts embed the
 * callback secret. `git init` and `git clone` follow the umask, which commonly leaves a
 * repo readable by every local account.
 *
 * `go-rwx` leaves the owner's bits as git set them, where a fixed mode would make every
 * file executable or no directory traversable. Files git writes later follow the umask
 * again: what covers them is the `0700` this leaves on the repo's root directory.
 */
const restrict_repo_perms = async (deps: RepoCommandDeps, repo_dir: string): Promise<void> => {
	await run_ok(deps, 'chmod', ['-R', 'go-rwx', repo_dir], 'chmod -R go-rwx');
};

/**
 * Lets `git http-backend` serve a bare repo.
 *
 * The `git-daemon-export-ok` marker is what opts a repo in. `GIT_HTTP_EXPORT_ALL` is
 * never set (`server/routes/git_cgi.ts`), so any other repo under the store root
 * answers 404. The two `http.*` keys spell out git's own defaults for a request with a
 * `REMOTE_USER`, which the forge always sends.
 */
const configure_http_export = async (
	deps: RepoCommandDeps & Pick<FsWriteDeps, 'write_text_file'>,
	repo_dir: string
): Promise<void> => {
	// Empty marker file — git only checks existence, not contents.
	await deps.write_text_file(`${repo_dir}/git-daemon-export-ok`, '');

	for (const [key, value] of [
		['http.receivepack', 'true'],
		['http.uploadpack', 'true']
	] as const) {
		await run_ok(deps, 'git', ['-C', repo_dir, 'config', key, value], `git config ${key}=${value}`);
	}
};

export type RepoStorageDeps = Pick<FsReadDeps, 'stat' | 'read_text_file'> &
	Pick<FsWriteDeps, 'mkdir' | 'write_text_file' | 'rename'> &
	Pick<FsRemoveDeps, 'remove'> &
	RepoCommandDeps;

export interface RepoStorageResult {
	/** The bare repo, as `repo_path` names it. */
	path: string;
}

/**
 * Creates an empty bare repo at `repo_path`, ready to serve over HTTP but without its
 * hooks (`install_hooks`).
 *
 * @throws Error when something is already at that path
 */
export const init_bare_repo = async (
	deps: RepoStorageDeps,
	id: string
): Promise<RepoStorageResult> => {
	const store = repo_store_root(deps);
	await deps.mkdir(store, { recursive: true });
	const final_path = `${store}/${id}.git`;
	if (await path_exists(deps, final_path)) {
		throw new Error(`repo path already exists: ${final_path}`);
	}
	const tmp = tmp_path_for(final_path);
	try {
		await run_ok(deps, 'git', ['init', '--bare', tmp], 'git init --bare');
		await configure_http_export(deps, tmp);
		await restrict_repo_perms(deps, tmp);
		await deps.rename(tmp, final_path);
	} catch (err) {
		await remove_best_effort(deps, tmp);
		throw err;
	}
	return { path: final_path };
};

/**
 * Creates a bare repo at `repo_path` by cloning an upstream, once: nothing keeps the
 * two in step. Like `init_bare_repo`, it leaves the hooks to `install_hooks`.
 *
 * @param seed_from_url - a URL from `seed_from_url_canonical` that the host policy let
 * through. Nothing here checks it.
 * @throws RepoStorageTimeoutError when the clone outlives its limit
 * @throws Error when something is already at that path, or when the clone fails
 */
export const clone_bare_repo = async (
	deps: RepoStorageDeps,
	id: string,
	seed_from_url: string
): Promise<RepoStorageResult> => {
	const store = repo_store_root(deps);
	await deps.mkdir(store, { recursive: true });
	const final_path = `${store}/${id}.git`;
	if (await path_exists(deps, final_path)) {
		throw new Error(`repo path already exists: ${final_path}`);
	}
	const tmp = tmp_path_for(final_path);
	try {
		await run_ok(deps, 'git', seed_clone_args(seed_from_url, tmp), 'git clone --bare');
		await configure_http_export(deps, tmp);
		await restrict_repo_perms(deps, tmp);
		await deps.rename(tmp, final_path);
	} catch (err) {
		await remove_best_effort(deps, tmp);
		throw err;
	}
	return { path: final_path };
};

/**
 * Points a repo's `HEAD` at `refs/heads/<default_branch>`, whether or not that branch
 * exists yet. Without this `HEAD` is whatever git or the seed's upstream chose. Twin of
 * `set_default_head` in `repo_storage.rs`.
 */
export const set_default_head = async (
	deps: RepoStorageDeps,
	id: string,
	default_branch: string
): Promise<void> => {
	await run_ok(
		deps,
		'git',
		['-C', repo_path(deps, id), 'symbolic-ref', 'HEAD', `refs/heads/${default_branch}`],
		'git symbolic-ref HEAD'
	);
};

/**
 * Removes a repo's bare directory, and swallows any failure to. It unwinds a create
 * that fails after its disk write: the transaction rolls the cell back, but not the
 * directory.
 */
export const remove_repo_dir = async (
	deps: Pick<EnvDeps, 'env_get'> & Pick<FsRemoveDeps, 'remove'>,
	id: string
): Promise<void> => {
	await remove_best_effort(deps, repo_path(deps, id));
};

/** Hook script names installed under `<repo>/hooks/`. */
export const HOOK_NAMES = ['pre-receive', 'post-receive'] as const;
export type HookName = (typeof HOOK_NAMES)[number];

export interface InstallHooksOptions {
	id: string;
	/**
	 * Per-repo shared secret used to authenticate the callback — the plaintext
	 * the scripts embed; the cell holds its digest.
	 */
	hook_secret: string;
	/** Base URL of the daemon (e.g. `http://127.0.0.1:4041`). */
	callback_url_base: string;
}

/**
 * The shebang and imports both hook scripts start with. Twin of `HOOK_HEADER` in
 * `repo_storage.rs`.
 */
export const HOOK_HEADER = `#!/usr/bin/env python3
# Installed by fuz_forge.
import json
import os
import sys
import urllib.error
import urllib.request

`;

/** The functions both hook scripts share. Twin of `HOOK_HELPERS` in `repo_storage.rs`. */
const HOOK_HELPERS = `

def die(message: str) -> "None":
    print(f"fuz_forge: {message}", file=sys.stderr)
    sys.exit(1)


def fetch_default_branch() -> str:
    req = urllib.request.Request(
        f"{FUZ_FORGE_CALLBACK_BASE}/internal/repo-config/{FUZ_FORGE_REPO_ID}",
        headers={"X-FuzForge-Repo-Secret": FUZ_FORGE_HOOK_SECRET},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            payload = json.load(resp)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as err:
        hook = os.path.basename(__file__)
        die(f"{hook} callback failed (daemon unreachable?): {err}")
    branch = payload.get("default_branch") if isinstance(payload, dict) else None
    if not isinstance(branch, str) or not branch:
        die("could not read default_branch from daemon")
    return branch
`;

/**
 * The pre-receive hook script, the default branch's force-push guard. Deleting that
 * branch counts as a force push.
 *
 * It asks the server for the default branch on every push, and fails closed: when that
 * call fails, a push to any ref is refused.
 *
 * The scripts are python3 so that JSON and HTTP go through the standard library, where
 * a shell would build both out of strings. Twin of `render_pre_receive_hook` in
 * `repo_storage.rs`.
 */
export const render_pre_receive_hook = (options: InstallHooksOptions): string => {
	const { id, hook_secret, callback_url_base } = options;
	return `${HOOK_HEADER}FUZ_FORGE_REPO_ID = ${python_literal(id)}
FUZ_FORGE_HOOK_SECRET = ${python_literal(hook_secret)}
FUZ_FORGE_CALLBACK_BASE = ${python_literal(callback_url_base)}
${HOOK_HELPERS}

ZERO_SHA = "0000000000000000000000000000000000000000"


def is_ancestor(old: str, new: str) -> bool:
    import subprocess
    result = subprocess.run(
        ["git", "merge-base", "--is-ancestor", old, new],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0


def main() -> "None":
    default_branch = fetch_default_branch()
    default_ref = f"refs/heads/{default_branch}"
    for line in sys.stdin:
        parts = line.rstrip("\\n").split(" ", 2)
        if len(parts) < 3:
            continue
        old, new, ref = parts[0], parts[1], parts[2]
        if ref == default_ref and old != ZERO_SHA:
            if not is_ancestor(old, new):
                die(f"non-fast-forward push to {default_branch} rejected")


if __name__ == "__main__":
    main()
`;
};

/**
 * The post-receive hook script, which tells the server of a push. It posts the default
 * branch's update alone, so a push that leaves that branch as it was posts an empty list.
 *
 * By then the refs have moved, so a failed call can't refuse the push. It leaves the
 * repo's cell stale, which `fuz_forge_repo_resync` mends for `head_sha` alone.
 *
 * The pusher arrives in `FUZ_FORGE_PUSH_ACCOUNT_ID` and `FUZ_FORGE_PUSH_USERNAME`, set
 * by `server/routes/git_cgi.ts`. One that is unset or empty is posted as `null`. Twin
 * of `render_post_receive_hook` in `repo_storage.rs`.
 */
export const render_post_receive_hook = (options: InstallHooksOptions): string => {
	const { id, hook_secret, callback_url_base } = options;
	return `${HOOK_HEADER}FUZ_FORGE_REPO_ID = ${python_literal(id)}
FUZ_FORGE_HOOK_SECRET = ${python_literal(hook_secret)}
FUZ_FORGE_CALLBACK_BASE = ${python_literal(callback_url_base)}
${HOOK_HELPERS}


def main() -> "None":
    # A ref name can hold any bytes, and must not stop the hook or spoil the body.
    sys.stdin.reconfigure(encoding="utf-8", errors="backslashreplace")
    # The server reads no other update, and a body that held every ref of a large
    # push would be over its limit.
    default_ref = f"refs/heads/{fetch_default_branch()}"
    updates = []
    for line in sys.stdin:
        parts = line.rstrip("\\n").split(" ", 2)
        if len(parts) < 3 or parts[2] != default_ref:
            continue
        updates.append({"old": parts[0], "new": parts[1], "ref": parts[2]})

    body = json.dumps({
        "repo_id": FUZ_FORGE_REPO_ID,
        "updates": updates,
        "pushed_by": os.environ.get("FUZ_FORGE_PUSH_ACCOUNT_ID") or None,
        "push_username": os.environ.get("FUZ_FORGE_PUSH_USERNAME") or None,
    }).encode("utf-8")

    req = urllib.request.Request(
        f"{FUZ_FORGE_CALLBACK_BASE}/internal/repo-receive-callback",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-FuzForge-Repo-Secret": FUZ_FORGE_HOOK_SECRET,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp.read()
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as err:
        die(f"post-receive callback failed: {err}")


if __name__ == "__main__":
    main()
`;
};

/**
 * Writes both hook scripts into a repo, over any already there, and makes them
 * executable.
 *
 * The scripts are written in place one after the other, so a throw can leave them out
 * of step. To replace the hooks of a live repo, take a `snapshot_hooks` first and
 * `restore_hooks` on failure.
 */
export const install_hooks = async (
	deps: RepoStorageDeps,
	options: InstallHooksOptions
): Promise<void> => {
	const hooks_dir = `${repo_path(deps, options.id)}/hooks`;
	await deps.mkdir(hooks_dir, { recursive: true });

	const scripts: Record<HookName, string> = {
		'pre-receive': render_pre_receive_hook(options),
		'post-receive': render_post_receive_hook(options)
	};

	for (const name of HOOK_NAMES) {
		const path = `${hooks_dir}/${name}`;
		await deps.write_text_file(path, scripts[name]);
		// Owner-only, since the script embeds the callback secret.
		await run_ok(deps, 'chmod', ['0700', path], `chmod 0700 ${name}`);
	}
};

const path_exists = async (deps: Pick<FsReadDeps, 'stat'>, path: string): Promise<boolean> => {
	const s = await deps.stat(path);
	return s !== null;
};

/**
 * A repo's hook scripts as they stood before a rewrite, for `restore_hooks` to put
 * back. `null` is a script that was absent.
 *
 * The cell keeps only a digest of the hook secret, so the old scripts can't be rendered
 * again from it. The texts hold the secret itself: don't log them. Twin of
 * `HookSnapshot` in `repo_storage.rs`.
 */
export type HookSnapshot = Record<HookName, string | null>;

/**
 * Whether a thrown filesystem error means the path doesn't exist. The `stat` of
 * `RuntimeDeps` can't tell: it returns `null` on every failure, a permission error
 * included.
 */
const is_not_found_error = (error: unknown): boolean =>
	typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';

/**
 * Reads a repo's installed hook scripts. A missing one is `null`, and any other read
 * failure throws.
 */
export const snapshot_hooks = async (deps: RepoStorageDeps, id: string): Promise<HookSnapshot> => {
	const hooks_dir = `${repo_path(deps, id)}/hooks`;
	const snapshot: HookSnapshot = { 'pre-receive': null, 'post-receive': null };
	for (const name of HOOK_NAMES) {
		try {
			snapshot[name] = await deps.read_text_file(`${hooks_dir}/${name}`);
		} catch (error) {
			if (!is_not_found_error(error)) throw error;
		}
	}
	return snapshot;
};

/**
 * Puts a repo's hook scripts back as a `HookSnapshot` recorded them, removing one that
 * was absent.
 */
export const restore_hooks = async (
	deps: RepoStorageDeps,
	id: string,
	snapshot: HookSnapshot
): Promise<void> => {
	const hooks_dir = `${repo_path(deps, id)}/hooks`;
	for (const name of HOOK_NAMES) {
		const path = `${hooks_dir}/${name}`;
		const text = snapshot[name];
		if (text === null) {
			try {
				await deps.remove(path);
			} catch (error) {
				if (!is_not_found_error(error)) throw error;
			}
			continue;
		}
		await deps.write_text_file(path, text);
		await run_ok(deps, 'chmod', ['0700', path], `chmod 0700 ${name}`);
	}
};

/**
 * The callback port when `PORT` is unset, which is the port this server then binds
 * (`BaseServerEnv`). The Rust server binds 4041 by default and falls back to that, so
 * the two numbers differ on purpose.
 */
const DEFAULT_CALLBACK_PORT = 4040;

/**
 * The base URL the hook scripts call back to: `127.0.0.1`, on the port in `PORT`, or 4040
 * when that is unset. When the server isn't listening there, the pre-receive hook refuses
 * every push.
 */
export const build_callback_url_base = (deps: Pick<EnvDeps, 'env_get'>): string => {
	const raw_port = deps.env_get('PORT');
	const port = raw_port ? Number(raw_port) || DEFAULT_CALLBACK_PORT : DEFAULT_CALLBACK_PORT;
	return `http://127.0.0.1:${port}`;
};

/**
 * A single-quoted Python 3 string literal for `value`, in ASCII whatever it holds. No
 * character in `value` can end the literal or its line.
 */
const python_literal = (value: string): string => {
	let out = "'";
	for (const ch of value) {
		const code = ch.codePointAt(0)!;
		if (ch === '\\') out += '\\\\';
		else if (ch === "'") out += "\\'";
		else if (ch === '\n') out += '\\n';
		else if (ch === '\r') out += '\\r';
		else if (ch === '\t') out += '\\t';
		else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
		else if (code > 0xffff) out += `\\U${code.toString(16).padStart(8, '0')}`;
		else if (code > 0x7e) out += `\\u${code.toString(16).padStart(4, '0')}`;
		else out += ch;
	}
	return out + "'";
};
