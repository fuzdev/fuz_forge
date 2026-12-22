/**
 * Git smart-HTTP routes for hosted repos.
 *
 * - `GET /<slug>.git/info/refs?service=…`: the ref advertisement that opens a fetch or a
 *   push
 * - `POST /<slug>.git/git-upload-pack`: clone and fetch
 * - `POST /<slug>.git/git-receive-pack`: push
 *
 * A handler authenticates the request and checks the token's authority
 * (`server/routes/repo_git_auth.ts`), then streams it through `git http-backend`
 * (`server/routes/git_cgi.ts`). The split into three modules is the Rust twin's
 * `forge_git/{mod,auth,cgi}.rs`. The hooks that `fuz_forge/repo/storage.ts` installs
 * refuse a force-push to the default branch and report each push to
 * `server/routes/repo_internal.ts`.
 *
 * ## Refusals
 *
 * An auth failure of any kind is the same 401, so a caller can't tell a repo that doesn't exist
 * from a bad token. Some requests are refused before the handler runs, and none of those answers
 * says anything about a repo: 403 for a `Host` or an `Origin` the app doesn't allow, 400 for a path
 * that doesn't decode, and 415 for a POST with no content type or one that a page could send across
 * origins without a preflight. A database failure is no refusal. It throws, and the pipeline
 * answers 500 or 503.
 *
 * ## Clone URLs
 *
 * Only `<base>/<org>/<repo>.git/<endpoint>` is served (`docs/forge.md` § Clone-URL
 * grammar). Any other URL never reaches `git http-backend`. Which status it gets isn't
 * held between the backends: a URL no route matches gets the SPA page here, where the Rust
 * server answers 404.
 *
 * @module
 */

import { is, literal, object, string, unknown } from '@fuzdev/fuz_schema/schema.ts';
import {
	define_route,
	type RouteContext,
	type RouteSpec
} from '@fuzdev/fuz_app/http/route_spec.ts';
import {
	route_fail,
	route_raw,
	type RouteFailOf,
	type RouteRaw
} from '@fuzdev/fuz_app/http/route_result.ts';
import { REST_INVALID_QUERY_PARAMS } from '@fuzdev/fuz_app/http/error_schemas.ts';
import type { PercentDecodeError, QueryPairsRead } from '@fuzdev/fuz_app/http/request_target.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import {
	authenticate_git_request,
	check_repo_capability,
	git_unauthorized,
	type GitOp,
	type GitRequest,
	type RepoGitAuthDeps
} from './repo_git_auth.ts';
import { proxy_to_git_http_backend, type GitCgiDeps } from './git_cgi.ts';
import { RepoSlug } from '../../fuz_forge/repo/repo_id.ts';
import { first_query_param } from '../query_params.ts';

export interface RepoGitRoutesDeps extends RepoGitAuthDeps, GitCgiDeps {}

/**
 * Matches `<slug>.git`, with any number of `/`. The suffix is inside the regex because
 * Hono matches no route whose `:name{regex}` is followed by a literal `.git`.
 *
 * The pattern is wider than the slug grammar on purpose. An off-grammar URL that
 * it matches gets the 401 (`resolve_slug`), and one it doesn't match falls through to the
 * SPA fallback.
 */
const SLUG_WITH_GIT_PATTERN = '.+\\.git';
const GIT_SUFFIX = '.git';

/**
 * Whether the request's path holds a percent-encoded `/`. The route param arrives decoded,
 * so without this check `/org%2Frepo.git/…` would serve `org/repo` under a second URL, one
 * the Rust router doesn't match.
 */
const path_has_encoded_slash = (url: string): boolean => {
	const query_at = url.indexOf('?');
	const path = query_at < 0 ? url : url.slice(0, query_at);
	return path.includes('%2F') || path.includes('%2f');
};

/**
 * The first `service` value of the query: `undefined` without the key, `''` for an empty
 * value, and an error when the query doesn't decode. Twin of the Rust
 * `first_service_param` (`forge_git/mod.rs`).
 */
export const first_service_param = (
	query_pairs: QueryPairsRead
): Result<{ value: string | undefined }, { error: PercentDecodeError }> =>
	first_query_param(query_pairs, 'service');

/** Compose the route path for a smart-HTTP endpoint. */
const git_path = (suffix: string): string => `/:slug_with_git{${SLUG_WITH_GIT_PATTERN}}${suffix}`;

/** The info/refs advertisement route template. */
export const GIT_INFO_REFS_PATH = git_path('/info/refs');

/** The fetch/clone pack route template. */
export const GIT_UPLOAD_PACK_PATH = git_path('/git-upload-pack');

/** The push pack route template. */
export const GIT_RECEIVE_PACK_PATH = git_path('/git-receive-pack');

/**
 * The smart-HTTP route templates, exactly as mounted — what a middleware
 * carve-out names to leave these routes out of a layer on the surface.
 */
export const GIT_SMART_HTTP_ROUTE_PATHS: ReadonlyArray<string> = [
	GIT_INFO_REFS_PATH,
	GIT_UPLOAD_PACK_PATH,
	GIT_RECEIVE_PACK_PATH
];

const extract_slug = (slug_with_git: string): string =>
	slug_with_git.endsWith(GIT_SUFFIX) ? slug_with_git.slice(0, -GIT_SUFFIX.length) : slug_with_git;

/**
 * The `org/repo` slug of a request's URL, or `''` when it has none, which
 * `authenticate_git_request` refuses.
 *
 * The slug comes back as spelled. It is checked before the cell lookup folds its case, for
 * the reason `query_repo_cell_by_slug` gives. The Rust twin is `bare_slug_from_segments`.
 */
const resolve_slug = (route: GitRouteContext): string => {
	const slug_with_git = route.params.slug_with_git;
	if (!slug_with_git) return '';
	if (path_has_encoded_slash(route.request.url)) return '';
	const slug = extract_slug(slug_with_git);
	return is(RepoSlug, slug) ? slug : '';
};

/**
 * The slug's grammar isn't checked here, where a failure would be a 400. `resolve_slug`
 * checks it, so that an off-grammar slug gets the 401.
 */
const GitRouteParams = object({ slug_with_git: string });

/** What a git route handler reads of the route context. */
type GitRouteContext = GitRequest &
	Pick<RouteContext, 'query_pairs'> & { params: { slug_with_git: string } };

export const create_repo_git_route_specs = (deps: RepoGitRoutesDeps): Array<RouteSpec> => {
	const handle_advertise = async (
		route: GitRouteContext
	): Promise<RouteRaw | RouteFailOf<typeof REST_INVALID_QUERY_PARAMS>> => {
		const auth = await authenticate_git_request(deps, route, resolve_slug(route));
		if (!auth) return git_unauthorized();

		// read after auth, so only an admin sees the two 400s
		const service_read = first_service_param(route.query_pairs);
		if (!service_read.ok) return route_fail(REST_INVALID_QUERY_PARAMS);
		const service = service_read.value;
		if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
			// dumb HTTP isn't supported
			return route_raw({
				status: 400,
				headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
				body: 'Bad Request\n'
			});
		}

		const operation: GitOp = service === 'git-receive-pack' ? 'push' : 'pull';
		if (!(await check_repo_capability(deps, auth, operation))) {
			return git_unauthorized();
		}

		return proxy_to_git_http_backend(deps, route, auth, {
			request_method: 'GET',
			path_info: `/${auth.repo_id}.git/info/refs`,
			query_string: `service=${service}`
		});
	};

	const handle_post =
		(path_suffix: string, operation: GitOp) =>
		async (route: GitRouteContext): Promise<RouteRaw> => {
			const auth = await authenticate_git_request(deps, route, resolve_slug(route));
			if (!auth) return git_unauthorized();

			if (!(await check_repo_capability(deps, auth, operation))) {
				return git_unauthorized();
			}

			return proxy_to_git_http_backend(deps, route, auth, {
				request_method: 'POST',
				path_info: `/${auth.repo_id}.git${path_suffix}`,
				query_string: ''
			});
		};

	return [
		define_route({
			method: 'GET',
			path: GIT_INFO_REFS_PATH,
			auth: { account: 'none', actor: 'none' },
			description:
				'Git smart-HTTP capability advertisement (in-handler HTTP Basic auth; admin role required)',
			input: literal(null),
			params: GitRouteParams,
			output: unknown,
			errors: [REST_INVALID_QUERY_PARAMS],
			transaction: false,
			handler: handle_advertise
		}),
		define_route({
			method: 'POST',
			path: GIT_UPLOAD_PACK_PATH,
			auth: { account: 'none', actor: 'none' },
			description: 'Git fetch/clone body (in-handler HTTP Basic auth; admin role required)',
			input: literal(null),
			params: GitRouteParams,
			raw_body: true,
			output: unknown,
			transaction: false,
			handler: handle_post('/git-upload-pack', 'pull')
		}),
		define_route({
			method: 'POST',
			path: GIT_RECEIVE_PACK_PATH,
			auth: { account: 'none', actor: 'none' },
			description:
				'Git push body (in-handler HTTP Basic auth; admin role required; default-branch force-push protected by pre-receive hook)',
			input: literal(null),
			params: GitRouteParams,
			raw_body: true,
			output: unknown,
			transaction: false,
			handler: handle_post('/git-receive-pack', 'push')
		})
	];
};
