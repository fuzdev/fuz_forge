/**
 * Helpers for the routes that authenticate in their own handlers,
 * `server/routes/repo_git.ts` and `server/routes/repo_internal.ts`. Both mount outside
 * `/api/*`, where no auth middleware runs.
 *
 * @module
 */

import { timingSafeEqual } from 'node:crypto';
import { route_raw, type RouteRaw } from '@fuzdev/fuz_app/http/route_result.ts';

/**
 * Compare two strings by their UTF-8 bytes, in a time that doesn't depend on where they
 * differ. Strings of different byte lengths return `false` at once, so compare digests
 * where a secret's length matters.
 */
export const strings_equal_constant_time = (a: string, b: string): boolean => {
	const enc = new TextEncoder();
	const a_buf = enc.encode(a);
	const b_buf = enc.encode(b);
	if (a_buf.length !== b_buf.length) return false;
	return timingSafeEqual(a_buf, b_buf);
};

export interface UnauthorizedOptions {
	/**
	 * Headers to add, such as the `WWW-Authenticate` that makes a git client ask for
	 * credentials.
	 */
	headers?: Record<string, string>;
}

/**
 * Build the 401 answer, plain text with the fixed body `Unauthorized`. It names no cause,
 * so a caller can't tell an unknown repo from a bad credential.
 */
export const unauthorized = (options: UnauthorizedOptions = {}): RouteRaw =>
	route_raw({
		status: 401,
		headers: { 'Content-Type': 'text/plain; charset=utf-8', ...options.headers },
		body: 'Unauthorized\n'
	});
