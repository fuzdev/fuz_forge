/**
 * Streaming proxy from the git smart-HTTP routes to `git http-backend`.
 *
 * The backend is a CGI program. It takes the request as an env and a stdin, and writes a
 * block of headers, a blank line, and the body. `proxy_to_git_http_backend` streams both
 * bodies, and holds in memory only the header block and what the child writes to stderr.
 *
 * Twin of `crates/fuz_forge_server/src/forge_git/cgi.rs`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { RuntimeDeps } from '@fuzdev/fuz_app/runtime/deps.ts';
import {
	route_raw,
	ROUTE_RAW_REFUSED_HEADERS,
	type RouteRaw
} from '@fuzdev/fuz_app/http/route_result.ts';

import { repo_path } from '../../fuz_forge/repo/storage.ts';
import { concat_uint8 } from '../../runtime/bytes.ts';
import type { SpawnStreaming, SpawnStreamingHandle } from '../subprocess.ts';
import type { GitAuthOk, GitRequest } from './repo_git_auth.ts';

export interface GitCgiDeps {
	runtime: RuntimeDeps;
	spawn_streaming: SpawnStreaming | undefined;
	log: Logger;
}

interface ProxyOptions {
	request_method: 'GET' | 'POST';
	path_info: string;
	query_string: string;
}

/**
 * Build the env of `git http-backend`, which inherits nothing from the server's. The
 * `post-receive` hook reads the two `FUZ_FORGE_PUSH_*` values and reports them to the
 * internal callback.
 *
 * `GIT_HTTP_EXPORT_ALL` stays unset, so git serves only a repo that carries the
 * `git-daemon-export-ok` marker (`fuz_forge/repo/storage.ts`).
 */
const build_cgi_env = (
	deps: GitCgiDeps,
	auth: GitAuthOk,
	route: GitRequest,
	options: ProxyOptions
): Record<string, string> => {
	const project_root = repo_path(deps.runtime, auth.repo_id).replace(/\/[^/]+\.git$/, '');
	const content_type = route.request.headers.get('Content-Type');
	const content_encoding = route.request.headers.get('Content-Encoding') ?? '';
	const env: Record<string, string> = {
		GIT_PROJECT_ROOT: project_root,
		PATH_INFO: options.path_info,
		REQUEST_METHOD: options.request_method,
		QUERY_STRING: options.query_string,
		REMOTE_USER: auth.username,
		REMOTE_ADDR: route.client_ip,
		FUZ_FORGE_PUSH_ACCOUNT_ID: auth.account_id,
		FUZ_FORGE_PUSH_USERNAME: auth.username,
		// Fixed, as in the Rust twin, so the host's git must be in one of these directories.
		PATH: '/usr/local/bin:/usr/bin:/bin',
		GIT_TERMINAL_PROMPT: '0',
		// A `core.hooksPath` in `/etc/gitconfig` would replace the repo's own hooks, and with
		// them the force-push guard and the push callback. The user's config is out of reach
		// already, since `HOME` isn't set.
		GIT_CONFIG_NOSYSTEM: '1',
		// Else a `refs/replace/<sha>` in the repo stands in for that commit, and the
		// `pre-receive` hook, which gets this env, judges a history nobody pushed.
		GIT_NO_REPLACE_OBJECTS: '1'
	};
	if (content_type !== null) env.CONTENT_TYPE = content_type;
	if (content_encoding) env.HTTP_CONTENT_ENCODING = content_encoding;
	return env;
};

/**
 * Spawn `git http-backend`, or return the 503 to answer when `spawn_streaming` isn't wired
 * or git can't start.
 */
const spawn_http_backend = (
	deps: GitCgiDeps,
	env: Record<string, string>
): SpawnStreamingHandle | RouteRaw => {
	const spawn = deps.spawn_streaming;
	if (!spawn) {
		deps.log.error('repo_git: spawn_streaming not configured');
		return plain_text_answer(503, 'Forge subprocess unavailable\n');
	}
	try {
		return spawn('git', ['http-backend'], { env });
	} catch (err) {
		deps.log.error(`repo_git: git http-backend spawn failed: ${to_error_message(err)}`);
		return plain_text_answer(503, 'Forge subprocess unavailable\n');
	}
};

/**
 * Read the child's stderr in the background, so that the child never blocks on a full
 * pipe. Returns a function that decodes what has arrived so far.
 */
const drain_stderr = (handle: SpawnStreamingHandle): (() => string) => {
	const stderr_chunks: Array<Uint8Array> = [];
	const stderr_reader = handle.stderr.getReader();
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await stderr_reader.read();
				if (done) break;
				stderr_chunks.push(value);
			}
		} catch {
			// reader cancelled — nothing to do
		}
	})();
	return () => new TextDecoder().decode(concat_uint8(stderr_chunks));
};

/**
 * Pipe the request body into the child's stdin in the background, and kill the child if
 * that fails. Without a body, stdin is closed so that the child doesn't wait on it.
 */
const pipe_request_body = (
	handle: SpawnStreamingHandle,
	request: Request,
	deps: GitCgiDeps,
	path_info: string
): void => {
	const body = request.body;
	if (body) {
		void body.pipeTo(handle.stdin).catch((err: unknown) => {
			deps.log.warn(`repo_git: stdin pipe failed for ${path_info}: ${String(err)}`);
			handle.kill('SIGTERM');
		});
	} else {
		void handle.stdin.close().catch(() => {
			/* ignore: subprocess may have already exited */
		});
	}
};

/**
 * Run a request through `git http-backend` and stream back its answer. Answers 503 when
 * `spawn_streaming` isn't wired or git can't start, and 502 when the child closes its
 * stdout without a complete header block or writes too long a one.
 *
 * Checks no authority itself: call it after `authenticate_git_request` and
 * `check_repo_capability`. `options.path_info` names the repo that is served.
 */
export const proxy_to_git_http_backend = async (
	deps: GitCgiDeps,
	route: GitRequest,
	auth: GitAuthOk,
	options: ProxyOptions
): Promise<RouteRaw> => {
	const env = build_cgi_env(deps, auth, route, options);
	const handle = spawn_http_backend(deps, env);
	if ('ok' in handle) return handle;

	const read_stderr = drain_stderr(handle);
	pipe_request_body(handle, route.request, deps, options.path_info);

	let head_buffer: Uint8Array;
	let body_stream: ReadableStream<Uint8Array>;
	try {
		const parsed = await read_cgi_head(handle.stdout, () => handle.kill('SIGTERM'));
		head_buffer = parsed.head_buffer;
		body_stream = parsed.body_stream;
	} catch (err) {
		// a child that lives on would hold the wait below, and the request, open
		handle.kill('SIGTERM');
		await handle.status.catch(() => undefined);
		const reason = to_error_message(err);
		deps.log.error(
			`repo_git: git http-backend CGI head parse failed (${reason}); stderr: ${read_stderr().trim()}`
		);
		return plain_text_answer(502, 'Forge subprocess error\n');
	}
	const { status, headers } = parse_cgi_head(deps, head_buffer);

	// git's own refusals carry a plain-text message and no `Content-Type`, which a raw
	// answer with a body must have
	headers['content-type'] ??= [CGI_DEFAULT_CONTENT_TYPE];

	if (status >= 400) {
		void handle.status.then(() => {
			const stderr_text = read_stderr();
			if (stderr_text.trim()) {
				deps.log.warn(`repo_git: git http-backend stderr: ${stderr_text.trim()}`);
			}
		});
	}

	return route_raw({ status, headers, body: body_stream });
};

/**
 * The `Content-Type` of a CGI answer whose header block names none, as in git's own
 * refusals, whose body is a plain-text message. Twin of the Rust
 * `CGI_DEFAULT_CONTENT_TYPE` (`forge_git/cgi.rs`).
 */
const CGI_DEFAULT_CONTENT_TYPE = 'text/plain';

/** A plain-text answer for the proxy's own failures. */
const plain_text_answer = (status: number, body: string): RouteRaw =>
	route_raw({ status, headers: { 'Content-Type': 'text/plain; charset=UTF-8' }, body });

/**
 * Once this many bytes have arrived without the blank line that ends the header block, the
 * read gives up. git's is a few short lines, so a longer one is a broken child.
 */
const CGI_HEAD_MAX_BYTES = 64 * 1024;

/**
 * Read the child's stdout through the blank line that ends its header block. Returns the
 * block and a stream of the rest.
 *
 * Canceling the stream kills the child as well as closing its stdout. The spine cancels a
 * body it doesn't send, as for a `HEAD` or an answer it refuses, and a `git-receive-pack`
 * still reading its stdin must not go on to apply a push whose client was refused.
 *
 * @throws Error when stdout ends before the blank line, or more than
 *   `CGI_HEAD_MAX_BYTES` arrive without one
 */
const read_cgi_head = async (
	stdout: ReadableStream<Uint8Array>,
	kill: () => void
): Promise<{ head_buffer: Uint8Array; body_stream: ReadableStream<Uint8Array> }> => {
	const reader = stdout.getReader();
	const head_chunks: Array<Uint8Array> = [];
	let accumulated = 0;
	let leftover: Uint8Array | null = null;
	let head_buffer: Uint8Array | null = null;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		head_chunks.push(value);
		accumulated += value.length;
		const joined = concat_uint8(head_chunks);
		const idx = find_double_newline(joined);
		if (idx >= 0) {
			head_buffer = joined.slice(0, idx);
			leftover = joined.slice(idx);
			break;
		}
		if (accumulated > CGI_HEAD_MAX_BYTES) {
			// closes the child's stdout, so its next write fails
			reader.cancel().catch(() => undefined);
			throw new Error(`CGI head exceeded ${CGI_HEAD_MAX_BYTES} bytes without a separator`);
		}
	}

	if (head_buffer === null) {
		throw new Error('CGI head missing separator before stdout EOF');
	}

	const body_stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (leftover && leftover.length > 0) controller.enqueue(leftover);
		},
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					return;
				}
				controller.enqueue(value);
			} catch (err) {
				controller.error(err);
			}
		},
		cancel() {
			void reader.cancel();
			kill();
		}
	});

	return { head_buffer, body_stream };
};

/** The offset just past the first blank line (`\n\n` or `\r\n\r\n`), or -1. */
const find_double_newline = (buf: Uint8Array): number => {
	for (let i = 0; i < buf.length - 1; i++) {
		// \n\n
		if (buf[i] === 0x0a && buf[i + 1] === 0x0a) return i + 2;
		// \r\n\r\n
		if (
			i + 3 < buf.length &&
			buf[i] === 0x0d &&
			buf[i + 1] === 0x0a &&
			buf[i + 2] === 0x0d &&
			buf[i + 3] === 0x0a
		) {
			return i + 4;
		}
	}
	return -1;
};

const CGI_STATUS_CODE_PATTERN = /^\d{3}$/;

/**
 * The code of a CGI `Status:` value such as `404 Not Found`, or `null` when a raw answer
 * can't carry it, which leaves the status at 200: not three digits, outside 200 to 599, or
 * one of the statuses that forbid a body (204, 205, 304).
 *
 * Splits on space and tab alone, since JS `\s` matches U+FEFF and Rust's whitespace
 * doesn't. Twin of the Rust `parse_cgi_status`.
 */
const parse_cgi_status = (value: string): number | null => {
	const code = value.split(/[ \t]/)[0] ?? '';
	if (!CGI_STATUS_CODE_PATTERN.test(code)) return null;
	const status = Number(code);
	if (status < 200 || status > 599) return null;
	if (status === 204 || status === 205 || status === 304) return null;
	return status;
};

const ROUTE_RAW_REFUSED: ReadonlySet<string> = new Set(ROUTE_RAW_REFUSED_HEADERS);

/** A header value's bytes as axum's `HeaderValue::from_str` admits them: visible ASCII, SP, HTAB. */
const HEADER_VALUE_BYTES = /^[\t\x20-\x7e]*$/;

/** Whether the `Headers` API accepts the name and value, and the value's bytes are `HEADER_VALUE_BYTES`. */
const is_representable_header = (name: string, value: string): boolean => {
	if (!HEADER_VALUE_BYTES.test(value)) return false;
	try {
		new Headers().append(name, value);
		return true;
	} catch {
		return false;
	}
};

/**
 * Parse a CGI header block into its status, 200 without a `Status:` line, and its headers
 * by lowercase name, with a repeated name's values in order.
 *
 * A header that a raw answer can't carry is dropped with a debug log, not a failed
 * request: an empty value, a name or value the `Headers` API refuses, a value with a byte
 * outside visible ASCII, space and tab, or a name in `ROUTE_RAW_REFUSED_HEADERS`. The Rust
 * twin's `apply_cgi_headers` drops the same set, except that it answers 502 for a block that
 * isn't UTF-8.
 */
const parse_cgi_head = (
	deps: GitCgiDeps,
	head_buffer: Uint8Array
): { status: number; headers: Record<string, Array<string>> } => {
	const text = new TextDecoder().decode(head_buffer);
	const headers: Record<string, Array<string>> = {};
	let status = 200;
	for (const raw_line of text.split(/\r?\n/)) {
		if (!raw_line) continue;
		const colon = raw_line.indexOf(':');
		if (colon < 0) continue;
		const name = raw_line.slice(0, colon).trim();
		const value = raw_line.slice(colon + 1).trim();
		if (name.toLowerCase() === 'status') {
			const parsed = parse_cgi_status(value);
			if (parsed !== null) status = parsed;
			continue;
		}
		const key = name.toLowerCase();
		if (!value || ROUTE_RAW_REFUSED.has(key) || !is_representable_header(name, value)) {
			deps.log.debug(`repo_git: dropping unrepresentable CGI header ${JSON.stringify(name)}`);
			continue;
		}
		(headers[key] ??= []).push(value);
	}
	return { status, headers };
};
