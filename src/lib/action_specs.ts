/**
 * The specs of the forge's own RPC actions and notifications, shared by the server's handlers
 * and the frontend's typed client.
 *
 * The Rust server states the same contract by hand, in
 * `crates/fuz_forge_server/src/actions.rs` and the handlers' input parsing, so a method, a
 * bound, or an auth rule changes in both.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	check,
	integer,
	literal,
	max_length,
	max_value,
	message,
	min_length,
	min_value,
	nullable,
	number,
	object,
	optional,
	pipe,
	string,
	tagged_union,
	union,
	void as fuz_void,
	with_default,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import type {
	RemoteNotificationActionSpec,
	RequestResponseActionSpec,
	ActionSpecUnion
} from '@fuzdev/fuz_app/actions/action_spec.ts';
import { heartbeat_action_spec } from '@fuzdev/fuz_app/actions/heartbeat.ts';
import { cancel_action_spec } from '@fuzdev/fuz_app/actions/cancel.ts';
import { peer_ping_action_spec } from '@fuzdev/fuz_app/actions/peer_ping.ts';
import { protocol_action_specs } from '@fuzdev/fuz_app/actions/protocol.ts';
import { ActingActor, Timestamp } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { ERROR_TOKEN_LIFETIME_INVALID } from '@fuzdev/fuz_app/auth/account_action_specs.ts';
import { TokenLifetimeInput } from '@fuzdev/fuz_app/auth/token_lifetime.ts';
// brings in the `invalid_reason` meta key, merged into fuz_schema's `SchemaMeta`
import type {} from '@fuzdev/fuz_app/schema_meta.ts';
import type {} from '@fuzdev/fuz_app/id_access.ts';
import type {} from '@fuzdev/fuz_app/sensitivity.ts';

// Re-exported for the generated `action_collections.ts`, which names every spec of
// `all_fuz_forge_action_specs` off this module's namespace.
export { heartbeat_action_spec, cancel_action_spec, peer_ping_action_spec };

import { RepoId, RepoSlug } from './fuz_forge/repo/repo_id.ts';
import { RepoListSince } from './fuz_forge/repo/repo_list_since.ts';
import { seed_from_url_canonical, SEED_FROM_URL_MESSAGE } from './fuz_forge/repo/seed_from.ts';

/**
 * A forge-hosted repo. Its fields are those of `RepoCellData`, which documents them, without
 * `hook_secret_hash`. `created_at` and `updated_at` are the
 * cell's own, and a push moves `updated_at` too.
 */
export const FuzForgeRepoOutput = object({
	/** Cell-id UUID — the repo's wire/dir/URL handle. */
	id: string,
	/** Canonical `org/repo` clone handle. */
	slug: string,
	/** Repo-name segment of the slug. */
	name: string,
	default_branch: string,
	seed_from: nullable(string),
	seed_completed_at: nullable(Timestamp),
	head_sha: nullable(string),
	last_pushed_at: nullable(Timestamp),
	last_pushed_by: nullable(string),
	last_push_username: nullable(string),
	created_at: Timestamp,
	updated_at: Timestamp
});
export type FuzForgeRepoOutput = Infer<typeof FuzForgeRepoOutput>;

// Remote notifications (backend → frontend over the `/api/ws` WebSocket)

/**
 * Broadcast when a push lands on a forge-hosted repo. It reaches admins only, since the
 * `/api/ws` upgrade requires the role.
 *
 * `head_sha` is the default branch's tip after the push, or `null` when it has none. The
 * message doesn't say which refs moved: a push to another branch repeats the `head_sha` of
 * before. `last_pushed_by` is the id of the account that pushed.
 */
export const fuz_forge_repo_updated_action_spec = {
	method: 'fuz_forge_repo_updated',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	async: true,
	input: object({
		repo_id: string,
		head_sha: nullable(string),
		last_pushed_at: Timestamp,
		last_pushed_by: nullable(string)
	}),
	output: fuz_void,
	description: 'A forge-hosted repo received a push'
} satisfies RemoteNotificationActionSpec;

// RPC request/response actions

/**
 * The filters of `fuz_forge_repo_list`. Repos come newest created first, and all of them when
 * no filter is given.
 */
export const FuzForgeRepoListInput = with_default_fn(
	object({
		/** An exact prefix. Slugs are lowercase, so one with an uppercase letter matches nothing. */
		slug_prefix: optional(pipe(string, max_length(255))),
		/** Keeps the repos last pushed to at this time or after, which drops one never pushed to. */
		since: optional(RepoListSince),
		acting: ActingActor
	}),
	() => ({})
);
export type FuzForgeRepoListInput = Infer<typeof FuzForgeRepoListInput>;

export const fuz_forge_repo_list_action_spec = {
	method: 'fuz_forge_repo_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoListInput,
	output: object({ repos: array(FuzForgeRepoOutput) }),
	description: 'List forge-hosted repos'
} satisfies RequestResponseActionSpec;

/** Names one repo, by exactly one of `id` and `slug`. */
export const FuzForgeRepoGetInput = pipe(
	object({
		id: meta(optional(RepoId), { id_access: { kind: 'admin', gate: 'role' } }),
		slug: optional(RepoSlug),
		acting: ActingActor
	}),
	message(
		check((v: { id?: string; slug?: string }) => (v.id !== undefined) !== (v.slug !== undefined)),
		'must provide exactly one of id or slug'
	)
);
export type FuzForgeRepoGetInput = Infer<typeof FuzForgeRepoGetInput>;

export const fuz_forge_repo_get_action_spec = {
	method: 'fuz_forge_repo_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoGetInput,
	output: object({ repo: FuzForgeRepoOutput }),
	description: 'Get a forge-hosted repo by id'
} satisfies RequestResponseActionSpec;

/**
 * Names the repo that `fuz_forge_repo_resync` or `fuz_forge_repo_rotate_secret` acts on, by
 * exactly one of `id` and `slug`.
 */
export const FuzForgeRepoMutationInput = pipe(
	object({
		id: meta(optional(RepoId), { id_access: { kind: 'admin', gate: 'role' } }),
		slug: optional(RepoSlug),
		acting: ActingActor
	}),
	message(
		check((v: { id?: string; slug?: string }) => (v.id !== undefined) !== (v.slug !== undefined)),
		'must provide exactly one of id or slug'
	)
);
export type FuzForgeRepoMutationInput = Infer<typeof FuzForgeRepoMutationInput>;

/**
 * The repo's recorded `head_sha` before the resync and after it, equal when the record
 * already matched the disk. `null` means no tip.
 */
export const FuzForgeRepoResyncOutput = object({
	previous_head_sha: nullable(string),
	head_sha: nullable(string)
});
export type FuzForgeRepoResyncOutput = Infer<typeof FuzForgeRepoResyncOutput>;

export const fuz_forge_repo_resync_action_spec = {
	method: 'fuz_forge_repo_resync',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: true,
	async: true,
	input: FuzForgeRepoMutationInput,
	output: FuzForgeRepoResyncOutput,
	description:
		"Re-read the on-disk default-branch tip and write it to the cell's head_sha. Idempotent.",
	// each call forks `git` and may write the cell, so it spends the account
	// budget with the other repo mutations rather than the mutation one
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Success and nothing else. The new secret is only in the repo's hook scripts on disk, and
 * the cell holds its digest.
 */
export const FuzForgeRepoRotateSecretOutput = object({ ok: literal(true) });
export type FuzForgeRepoRotateSecretOutput = Infer<typeof FuzForgeRepoRotateSecretOutput>;

export const fuz_forge_repo_rotate_secret_action_spec = {
	method: 'fuz_forge_repo_rotate_secret',
	kind: 'request_response',
	initiator: 'frontend',
	// Session-only, as `fuz_forge_token_create_scoped` is, so an API token can't
	// rotate the hook-callback credential, whatever its scope.
	auth: {
		account: 'required',
		actor: 'required',
		credential_types: ['session'],
		roles: ['admin']
	},
	side_effects: true,
	async: true,
	input: FuzForgeRepoMutationInput,
	output: FuzForgeRepoRotateSecretOutput,
	description:
		'Mint a fresh per-repo hook secret, rewrite both hook scripts on disk, and update the cell.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const FuzForgeRepoCreateInput = object({
	// Bounded plain string on the wire; the handler parses it as a strict
	// `RepoSlug` (same loose-spec / strict-handler split as `sha` on the
	// commit input). Keeping the regex off the spec lets the generated
	// round-trip/attack-surface harness synthesize a body — its generator
	// can't satisfy the two-segment `org/repo` pattern.
	slug: meta(pipe(string, min_length(3), max_length(129)), {
		description: 'org/repo clone handle (canonical human id); validated server-side'
	}),
	default_branch: meta(with_default(pipe(string, min_length(1), max_length(255)), 'main'), {
		description: 'default branch name (force-push protected)'
	}),
	// Unlike `slug`, the grammar lives ON the schema: `seed_from` is optional,
	// so the generated attack-surface/round-trip harness never has to
	// synthesize one, and the value is handed to `git clone --bare` as the
	// remote — a boundary that belongs at dispatch, before any disk or DB
	// work. Rust twin: `require_seed_from_url` in `handlers/seed_from.rs`.
	//
	// The check only *admits* the value; it deliberately does not normalize
	// it, so the schema stays a plain string in the generated attack surface —
	// the handler re-runs `seed_from_url_canonical` right after parse and
	// stores/clones the canonical form (see
	// `server/routes/fuz_forge_repo_write.ts`).
	seed_from: meta(
		optional(
			pipe(
				string,
				min_length(1),
				max_length(2048),
				message(
					check((value: string) => seed_from_url_canonical(value) !== null),
					SEED_FROM_URL_MESSAGE
				)
			)
		),
		{
			description:
				'one-shot upstream URL to clone --bare from at create time; absolute http(s), host required, no embedded credentials; recorded and cloned in canonical (parser-serialized) form'
		}
	),
	acting: ActingActor
});
export type FuzForgeRepoCreateInput = Infer<typeof FuzForgeRepoCreateInput>;

export const FuzForgeRepoCreateOutput = object({ repo: FuzForgeRepoOutput });
export type FuzForgeRepoCreateOutput = Infer<typeof FuzForgeRepoCreateOutput>;

export const fuz_forge_repo_create_action_spec = {
	method: 'fuz_forge_repo_create',
	kind: 'request_response',
	initiator: 'frontend',
	// Admin role, any credential type — the forge CLI (API-token auth) is
	// the primary creation path, so this is NOT session-only (unlike
	// rotate_secret). Slug uniqueness is enforced by the `repos/<slug>`
	// cell-path unique index.
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: true,
	async: true,
	input: FuzForgeRepoCreateInput,
	output: FuzForgeRepoCreateOutput,
	description:
		'Create a forge-hosted repo: init (or seed) the bare repo on disk, install hooks, and create the cell.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * One commit of a `fuz_forge_repo_log` page, its fields as `LogRecord` in
 * `server/git/parse.ts` documents them.
 */
export const FuzForgeRepoCommitSummary = object({
	sha: string,
	short_sha: string,
	subject: string,
	author_name: string,
	author_email: string,
	author_date: string,
	parents: array(string)
});
export type FuzForgeRepoCommitSummary = Infer<typeof FuzForgeRepoCommitSummary>;

/**
 * Cap on the `since` of `fuz_forge_repo_log`, in UTF-16 units. Twin of the Rust
 * `LOG_SINCE_MAX_LENGTH` in `handlers/repo_read.rs`.
 */
export const LOG_SINCE_MAX_LENGTH = 64;

/**
 * The filters and the paging of `fuz_forge_repo_log`.
 *
 * An absent branch, tag, or `cursor` answers an empty page, not an error, but an absent full
 * sha as the `ref` is an error. The first page is empty too for a repo whose `head_sha` is
 * `null`, whichever branch `ref` names.
 */
export const FuzForgeRepoLogInput = object({
	id: meta(RepoId, { id_access: { kind: 'admin', gate: 'role' } }),
	/**
	 * A branch, a tag, or a sha, the default branch when omitted. A name that a branch and a
	 * tag share is the branch, and `refs/tags/<name>` the tag. A `cursor` takes its place.
	 */
	ref: optional(pipe(string, max_length(255))),
	/** `DEFAULT_LOG_LIMIT` when omitted. */
	limit: optional(pipe(number, integer, min_value(1), max_value(200))),
	/**
	 * The `next_cursor` of the previous page, with that page's filters. The pages keep to the
	 * history the first one was read from, whatever is pushed in between. When a force push
	 * drops that history and git has collected it, the page is empty.
	 */
	cursor: optional(pipe(string, max_length(64))),
	/**
	 * A regex for the author's name and email. One git can't compile is refused as invalid
	 * params.
	 */
	author: optional(meta(pipe(string, max_length(200)), { sensitivity: 'personal' })),
	/**
	 * A date as git reads one, such as `2 weeks ago`. A spelling git doesn't know means now,
	 * which leaves out every past commit.
	 */
	since: optional(pipe(string, max_length(LOG_SINCE_MAX_LENGTH))),
	/**
	 * A git pathspec, not a plain path: glob characters such as `*`, and a leading `:`, are
	 * special.
	 */
	path: optional(pipe(string, max_length(1024))),
	acting: ActingActor
});
export type FuzForgeRepoLogInput = Infer<typeof FuzForgeRepoLogInput>;

export const FuzForgeRepoLogOutput = object({
	/**
	 * At most the input's `limit`. A page of very long subjects has fewer, though not none, so go
	 * by `next_cursor` for whether there are more. A commit too long for a page of its own has an
	 * empty subject, author and `parents`.
	 */
	commits: array(FuzForgeRepoCommitSummary),
	/** The `cursor` of the next page, opaque to a client. `null` on the last page. */
	next_cursor: nullable(string),
	/** The input's `ref`, or the default branch when it had none. */
	ref: string
});
export type FuzForgeRepoLogOutput = Infer<typeof FuzForgeRepoLogOutput>;

export const fuz_forge_repo_log_action_spec = {
	method: 'fuz_forge_repo_log',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoLogInput,
	output: FuzForgeRepoLogOutput,
	description: 'Filtered, cursor-paginated commit log for a forge-hosted repo'
} satisfies RequestResponseActionSpec;

/**
 * A commit with its committer and whole message, its fields as `CommitDetailRecord` in
 * `server/git/parse.ts` documents them.
 */
export const FuzForgeRepoCommitDetail = object({
	sha: string,
	short_sha: string,
	subject: string,
	author_name: string,
	author_email: string,
	author_date: string,
	committer_name: string,
	committer_email: string,
	committer_date: string,
	parents: array(string),
	body: string
});
export type FuzForgeRepoCommitDetail = Infer<typeof FuzForgeRepoCommitDetail>;

/**
 * A commit's unified diff. One over `MAX_DIFF_BYTES` isn't cut short: `truncated` is `true`
 * and `text` is empty.
 *
 * A merge's diff is git's combined one, which leaves out what the merge took whole from one
 * parent. So a merge that drops one side's changes can show an empty diff.
 */
export const FuzForgeRepoCommitDiff = object({
	text: string,
	truncated: boolean
});
export type FuzForgeRepoCommitDiff = Infer<typeof FuzForgeRepoCommitDiff>;

export const FuzForgeRepoCommitInput = object({
	id: meta(RepoId, { id_access: { kind: 'admin', gate: 'role' } }),
	/**
	 * A full lowercase SHA-1. Any other value within the cap is a not-found error, as for a
	 * missing commit.
	 */
	sha: pipe(string, max_length(64)),
	acting: ActingActor
});
export type FuzForgeRepoCommitInput = Infer<typeof FuzForgeRepoCommitInput>;

export const FuzForgeRepoCommitOutput = object({
	commit: FuzForgeRepoCommitDetail,
	diff: FuzForgeRepoCommitDiff
});
export type FuzForgeRepoCommitOutput = Infer<typeof FuzForgeRepoCommitOutput>;

export const fuz_forge_repo_commit_action_spec = {
	method: 'fuz_forge_repo_commit',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoCommitInput,
	output: FuzForgeRepoCommitOutput,
	description: 'Single commit metadata + diff for a forge-hosted repo'
} satisfies RequestResponseActionSpec;

/** One branch or tag, its fields as `RefRecord` in `server/git/parse.ts` documents them. */
export const FuzForgeRepoRefEntry = object({
	name: string,
	object_type: string,
	sha: string,
	target_sha: string,
	committer_date: string
});
export type FuzForgeRepoRefEntry = Infer<typeof FuzForgeRepoRefEntry>;

export const FuzForgeRepoRefsInput = object({
	id: meta(RepoId, { id_access: { kind: 'admin', gate: 'role' } }),
	acting: ActingActor
});
export type FuzForgeRepoRefsInput = Infer<typeof FuzForgeRepoRefsInput>;

export const FuzForgeRepoRefsOutput = object({
	refs: array(FuzForgeRepoRefEntry),
	default_branch: string
});
export type FuzForgeRepoRefsOutput = Infer<typeof FuzForgeRepoRefsOutput>;

export const fuz_forge_repo_refs_action_spec = {
	method: 'fuz_forge_repo_refs',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoRefsInput,
	output: FuzForgeRepoRefsOutput,
	description: 'List branches and tags on a forge-hosted repo'
} satisfies RequestResponseActionSpec;

/**
 * One entry of a directory, its fields as `TreeEntry` in `server/git/parse.ts` documents
 * them.
 */
export const FuzForgeRepoTreeEntry = object({
	mode: string,
	type: string,
	sha: string,
	size: string,
	name: string
});
export type FuzForgeRepoTreeEntry = Infer<typeof FuzForgeRepoTreeEntry>;

export const FuzForgeRepoTreeInput = object({
	id: meta(RepoId, { id_access: { kind: 'admin', gate: 'role' } }),
	/** Read as the `ref` of `FuzForgeRepoLogInput` is. */
	ref: pipe(string, max_length(255)),
	/** The directory to list, the root when empty. One `is_safe_path` refuses answers not found. */
	path: with_default(pipe(string, max_length(4096)), ''),
	acting: ActingActor
});
export type FuzForgeRepoTreeInput = Infer<typeof FuzForgeRepoTreeInput>;

export const FuzForgeRepoTreeOutput = object({
	entries: array(FuzForgeRepoTreeEntry),
	/**
	 * The sha `ref` stood for at the time, to link to after the ref moves. For an annotated
	 * tag it is the tag object's, not the commit's.
	 */
	resolved_sha: string
});
export type FuzForgeRepoTreeOutput = Infer<typeof FuzForgeRepoTreeOutput>;

export const fuz_forge_repo_tree_action_spec = {
	method: 'fuz_forge_repo_tree',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoTreeInput,
	output: FuzForgeRepoTreeOutput,
	description: 'List tree entries at a path within a ref of a forge-hosted repo'
} satisfies RequestResponseActionSpec;

/**
 * A file's text, or why it isn't sent: `binary` for a NUL in the first
 * `BLOB_BINARY_SNIFF_BYTES`, `truncated` for a file over `MAX_BLOB_BYTES`. In `text`,
 * invalid UTF-8 is replaced with U+FFFD.
 */
export const FuzForgeRepoBlobBody = tagged_union('kind', [
	object({ kind: literal('text'), text: string }),
	object({ kind: literal('binary') }),
	object({ kind: literal('truncated'), size: number })
]);
export type FuzForgeRepoBlobBody = Infer<typeof FuzForgeRepoBlobBody>;

export const FuzForgeRepoBlobInput = object({
	id: meta(RepoId, { id_access: { kind: 'admin', gate: 'role' } }),
	/** Read as the `ref` of `FuzForgeRepoLogInput` is. */
	ref: pipe(string, max_length(255)),
	path: pipe(string, min_length(1), max_length(4096)),
	acting: ActingActor
});
export type FuzForgeRepoBlobInput = Infer<typeof FuzForgeRepoBlobInput>;

export const FuzForgeRepoBlobOutput = object({
	/** The blob's own sha, which `git show` takes. */
	sha: string,
	size: number,
	body: FuzForgeRepoBlobBody
});
export type FuzForgeRepoBlobOutput = Infer<typeof FuzForgeRepoBlobOutput>;

export const fuz_forge_repo_blob_action_spec = {
	method: 'fuz_forge_repo_blob',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	async: true,
	input: FuzForgeRepoBlobInput,
	output: FuzForgeRepoBlobOutput,
	description: 'Fetch a single file blob at a path within a ref'
} satisfies RequestResponseActionSpec;

// -- fuz_forge_token_create_scoped -----------------------------------------------
//
// Mint a per-account API token narrowed by a JSON policy. Issuer must
// hold the global `admin` role (no privilege escalation through a
// scoped token). `credential_types: ['session']` follows fuz_app's stance
// on credential-channel mutations: they take a session, never a bearer, so a
// leaked bearer can't compose this to widen its own surface.
//
// `FuzForgeTokenTemplateInput` is the one template grammar — the wire shape
// and the server helpers' parameter type, so the two can't drift. Each
// variant has the input fields the template builder needs;
// `policy_from_template` is a pure function over this shape and produces a
// `FuzForgeTokenPolicy` (or `null` for the `admin` template).

/**
 * The repos a `forge_push` or `forge_pull` template names, by cell id and never by slug.
 * The git gate looks up the id, so a slug would mint a token that authorizes nothing, and
 * git answers every refusal with the same 401. Refusing it here is the only place the
 * mistake shows. Twin of the Rust `validate_repo_ids` in `handlers/token.rs`.
 */
const FuzForgeTokenTemplateRepoIds = meta(pipe(array(RepoId), min_length(1), max_length(64)), {
	id_access: { kind: 'admin', gate: 'role' }
});

/**
 * The files a `files_*` template names: `'*'` for every file, or a list of names. In a list,
 * `'*'` is no wildcard, and matches no file.
 */
const FuzForgeTokenTemplateFilenames = union([
	literal('*'),
	pipe(array(pipe(string, min_length(1))), min_length(1), max_length(256))
]);

/**
 * What a token minted by `fuz_forge_token_create_scoped` can do. `admin` narrows nothing: it
 * writes no policy row, and the token has its account's full authority. `forge_push` doesn't
 * grant a pull, and no `files_*` template grants a delete.
 */
export const FuzForgeTokenTemplateInput = tagged_union('kind', [
	object({ kind: literal('admin') }),
	object({ kind: literal('forge_push'), repo_ids: FuzForgeTokenTemplateRepoIds }),
	object({ kind: literal('forge_pull'), repo_ids: FuzForgeTokenTemplateRepoIds }),
	object({ kind: literal('files_read'), filenames: FuzForgeTokenTemplateFilenames }),
	object({ kind: literal('files_write'), filenames: FuzForgeTokenTemplateFilenames }),
	object({ kind: literal('files_read_write'), filenames: FuzForgeTokenTemplateFilenames }),
	object({
		kind: literal('rpc_subset'),
		methods: pipe(array(pipe(string, min_length(1))), min_length(1), max_length(64))
	})
]);
export type FuzForgeTokenTemplateInput = Infer<typeof FuzForgeTokenTemplateInput>;

export const FuzForgeTokenCreateScopedInput = object({
	name: meta(pipe(string, min_length(1), max_length(80)), {
		description: 'Human-friendly label; shown in the token list.'
	}),
	template: FuzForgeTokenTemplateInput,
	lifetime: meta(TokenLifetimeInput, {
		description:
			"How long the token lives — required, mirroring the spine's `account_token_create`: " +
			"`{kind:'eternal'}` never expires, `{kind:'ttl',days:N}` expires N days from mint.",
		invalid_reason: ERROR_TOKEN_LIFETIME_INVALID
	}),
	acting: ActingActor
});
export type FuzForgeTokenCreateScopedInput = Infer<typeof FuzForgeTokenCreateScopedInput>;

export const FuzForgeTokenCreateScopedOutput = object({
	ok: literal(true),
	/** The secret, which no later call returns. */
	token: string,
	id: string,
	name: string,
	/** The input template's `kind`. */
	template: string
});
export type FuzForgeTokenCreateScopedOutput = Infer<typeof FuzForgeTokenCreateScopedOutput>;

export const fuz_forge_token_create_scoped_action_spec = {
	method: 'fuz_forge_token_create_scoped',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		credential_types: ['session'],
		roles: ['admin']
	},
	side_effects: true,
	async: true,
	input: FuzForgeTokenCreateScopedInput,
	output: FuzForgeTokenCreateScopedOutput,
	description:
		'Mint a scoped API token narrowed by a template-derived policy. Issuer must hold global admin.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * The template each of the account's narrowed tokens was minted from.
 *
 * A token with no policy row is absent. That is one minted from `admin`, or by fuz_app's
 * `account_token_create`, which can still have limited its RPC methods.
 */
export const FuzForgeTokenPolicyListOutput = object({
	policies: array(
		object({
			api_token_id: string,
			template: string
		})
	)
});
export type FuzForgeTokenPolicyListOutput = Infer<typeof FuzForgeTokenPolicyListOutput>;

export const fuz_forge_token_policy_list_action_spec = {
	method: 'fuz_forge_token_policy_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		credential_types: ['session'],
		roles: ['admin']
	},
	side_effects: false,
	async: true,
	input: with_default_fn(object({ acting: ActingActor }), () => ({})),
	output: FuzForgeTokenPolicyListOutput,
	description:
		'List per-token policy template names for the calling account. Absent tokens are unscoped.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * The forge's specs, led by fuz_app's protocol ones so that the typed client has those too.
 * The server mounts the protocol ones separately.
 */
export const all_fuz_forge_action_specs: Array<ActionSpecUnion> = [
	...protocol_action_specs,
	fuz_forge_repo_updated_action_spec,
	fuz_forge_repo_list_action_spec,
	fuz_forge_repo_get_action_spec,
	fuz_forge_repo_log_action_spec,
	fuz_forge_repo_commit_action_spec,
	fuz_forge_repo_refs_action_spec,
	fuz_forge_repo_tree_action_spec,
	fuz_forge_repo_blob_action_spec,
	fuz_forge_repo_create_action_spec,
	fuz_forge_repo_resync_action_spec,
	fuz_forge_repo_rotate_secret_action_spec,
	fuz_forge_token_create_scoped_action_spec,
	fuz_forge_token_policy_list_action_spec
];
