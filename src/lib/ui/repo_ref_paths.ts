/**
 * The ref and path helpers of the repo browse pages.
 *
 * The `[...rest]` param of the `tree` and `blob` routes is git's own `<ref>:<path>`, or the
 * bare ref for the root of the tree. The first `:` is the separator, since a ref name can hold
 * a `/` and never a `:`. A later one is part of the path.
 *
 * A `.` or `..` segment passes through as it is, for the backends' `is_safe_path` to refuse.
 *
 * @module
 */

/** Drops the empty segments that a hand-edited URL leaves, so `/a//b/` becomes `a/b`. */
const join_path_segments = (path: string): string =>
	path
		.split('/')
		.filter((segment) => segment !== '')
		.join('/');

/** Drops a leading `refs/heads/` or `refs/tags/`, so the result doesn't say which it was. */
export const ref_short_name = (full: string): string => {
	if (full.startsWith('refs/heads/')) return full.slice('refs/heads/'.length);
	if (full.startsWith('refs/tags/')) return full.slice('refs/tags/'.length);
	return full;
};

/**
 * The name to link a ref by, from its full name: a branch's short name, and the full name of
 * a tag, since the server takes a short name for the branch when both exist. A branch whose
 * short name would read as `HEAD`, as a sha, or as a full name keeps its full name.
 *
 * A full name over 255 characters, the most a request's `ref` holds, gives the short name.
 */
export const ref_link_name = (full: string): string => {
	const short = ref_short_name(full);
	if (full.length > 255) return short;
	const is_plain =
		full.startsWith('refs/heads/') &&
		short !== 'HEAD' &&
		!short.startsWith('refs/') &&
		!/^[0-9a-f]{40}$/i.test(short);
	return is_plain ? short : full;
};

/**
 * Parses the `[...rest]` param of a `tree` or `blob` route, the inverse of `ref_path_rest`. A
 * param with no `:` is all ref. Empty segments are dropped from both halves, since the param is
 * the address bar's text as typed.
 */
export const split_ref_path = (rest: string): { ref: string; path: string } => {
	const colon = rest.indexOf(':');
	if (colon === -1) return { ref: join_path_segments(rest), path: '' };
	return {
		ref: join_path_segments(rest.slice(0, colon)),
		path: join_path_segments(rest.slice(colon + 1))
	};
};

/**
 * Builds the `[...rest]` param of a `tree` or `blob` route, the inverse of `split_ref_path`. An
 * empty `path` gives the bare ref. Empty segments are dropped, since SvelteKit's `resolve`
 * throws on a param that starts or ends with a slash.
 */
export const ref_path_rest = (ref: string, path: string): string => {
	const ref_part = join_path_segments(ref);
	const path_part = join_path_segments(path);
	return path_part === '' ? ref_part : `${ref_part}:${path_part}`;
};
