import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { FuzForgeTokenTemplateInput } from '../action_specs.ts';

import { parse } from '@fuzdev/fuz_schema/schema.ts';
import {
	DENY_ALL_POLICY,
	FuzForgeTokenPolicy,
	type FuzForgeTokenPolicyResourceMap
} from './fuz_forge_token_policy_schema.ts';

/**
 * An operation on one repo or file, checked against a token's policy.
 *
 * RPC methods have no variant because the spine gates them by `api_token.scope` before a
 * handler runs, so a check here would decide nothing.
 */
export type FuzForgeCapability =
	| { kind: 'forge.push'; repo_id: string }
	| { kind: 'forge.pull'; repo_id: string }
	| { kind: 'files.read'; filename: string }
	| { kind: 'files.write'; filename: string }
	| { kind: 'files.delete'; filename: string };

/**
 * Whether `map` allows `id`. An absent map denies, and a key allows whichever value it has,
 * since neither value carries a qualifier yet.
 */
const resource_map_allows = (
	map: FuzForgeTokenPolicyResourceMap | undefined,
	id: string
): boolean => {
	if (map === undefined) return false;
	if (map === '*') return true;
	// own keys only: `id in map` would allow a file named `constructor`
	return Object.hasOwn(map, id);
};

/**
 * Whether a token's policy allows a capability. What the policy doesn't list is denied.
 * `server/fuz_forge_token_surfaces.ts` has the rule for when the policy is what decides.
 *
 * **A `null` policy passes.** It means the token has no policy, not that the token may act,
 * so a gate must also ask `token_scope_admits_forge_surface`, as `enforce_capability` does.
 */
export const policy_check = (
	policy: FuzForgeTokenPolicy | null,
	capability: FuzForgeCapability
): boolean => {
	if (policy === null) return true;
	switch (capability.kind) {
		case 'forge.push':
			return resource_map_allows(policy.forge?.push, capability.repo_id);
		case 'forge.pull':
			return resource_map_allows(policy.forge?.pull, capability.repo_id);
		case 'files.read':
			return resource_map_allows(policy.files?.read, capability.filename);
		case 'files.write':
			return resource_map_allows(policy.files?.write, capability.filename);
		case 'files.delete':
			return resource_map_allows(policy.files?.delete, capability.filename);
	}
};

/**
 * Read a stored policy document, answering `DENY_ALL_POLICY` for one that doesn't parse. It
 * never answers `null`: the row exists, so the token is scoped, and `null` would pass every
 * `policy_check`. Twin of the Rust `policy_from_stored` (`token_policy/check.rs`).
 *
 * @param stored - the `policy` column as the driver parsed it, returned as is when it is
 * valid
 * @param api_token_id - named in the line logged when it isn't
 */
export const policy_from_stored = (
	stored: unknown,
	api_token_id: string,
	log: Pick<Logger, 'error'>
): FuzForgeTokenPolicy => {
	const parsed = parse(FuzForgeTokenPolicy, stored);
	// the stored document itself, not the parsed copy: a record parse drops an own
	// `__proto__` key, which would turn a stored `files.read:__proto__` grant into a
	// denial the Rust twin (whose `BTreeMap` keeps the key) does not make
	if (parsed.ok) return stored as FuzForgeTokenPolicy;
	log.error(
		`fuz_forge_token_policy: stored policy for ${api_token_id} is unreadable; denying every capability`,
		parsed.issues
	);
	return DENY_ALL_POLICY;
};

/**
 * Format a capability as `<section>.<op>:<resource_id>`, such as `files.read:<filename>`.
 * Refusals report it as `required`, and clients may parse it, so keep the format.
 */
export const capability_string = (capability: FuzForgeCapability): string => {
	switch (capability.kind) {
		case 'forge.push':
		case 'forge.pull':
			return `${capability.kind}:${capability.repo_id}`;
		case 'files.read':
		case 'files.write':
		case 'files.delete':
			return `${capability.kind}:${capability.filename}`;
	}
};

/**
 * Build the resource map that allows `ids`.
 *
 * Keep `Object.fromEntries` rather than assigning by key: `record['__proto__'] = true` sets
 * nothing, so the grant on a file of that name, which the file store admits, would be lost.
 */
const build_resource_map = (ids: '*' | ReadonlyArray<string>): FuzForgeTokenPolicyResourceMap =>
	ids === '*' ? '*' : Object.fromEntries([...new Set(ids)].map((id) => [id, true as const]));

/**
 * Build the policy document for a mint template, or `null` for `admin`, whose token gets no
 * policy row. It checks nothing: the caller has validated the template and that the issuer
 * may mint it.
 */
export const policy_from_template = (
	template: FuzForgeTokenTemplateInput
): FuzForgeTokenPolicy | null => {
	switch (template.kind) {
		case 'admin':
			return null;
		case 'forge_push':
			return { version: 1, forge: { push: build_resource_map(template.repo_ids) } };
		case 'forge_pull':
			return { version: 1, forge: { pull: build_resource_map(template.repo_ids) } };
		case 'files_read':
			return { version: 1, files: { read: build_resource_map(template.filenames) } };
		case 'files_write':
			return { version: 1, files: { write: build_resource_map(template.filenames) } };
		case 'files_read_write': {
			const map = build_resource_map(template.filenames);
			return { version: 1, files: { read: map, write: map } };
		}
		case 'rpc_subset':
			// `rpc` is a **record, not a grant**: nothing reads it back, because the
			// spine's `api_token.scope` — derived from this same template at mint —
			// is what gates RPC methods. It stays so the stored row still says what
			// the token was minted for. Do not add a checker for it; that decision
			// belongs to `perform_action`.
			return { version: 1, rpc: build_resource_map(template.methods) };
	}
};
