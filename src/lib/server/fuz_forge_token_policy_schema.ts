import { literal, object, optional, record, union, type Infer } from '@fuzdev/fuz_schema/schema.ts';

/**
 * The resources an operation is allowed on: `'*'` for any, or a record keyed by resource id
 * (a repo id, a filename or an RPC method). Ids match exactly, with no glob patterns.
 * `true` and `{}` mean the same; the object leaves room for qualifiers.
 */
export const FuzForgeTokenPolicyResourceMap = union([
	literal('*'),
	record(union([literal(true), object({})]))
]);
export type FuzForgeTokenPolicyResourceMap = Infer<typeof FuzForgeTokenPolicyResourceMap>;

/** Forge-section grammar: per-operation per-repo allowlist. */
export const FuzForgeTokenPolicyForge = object({
	push: optional(FuzForgeTokenPolicyResourceMap),
	pull: optional(FuzForgeTokenPolicyResourceMap)
});
export type FuzForgeTokenPolicyForge = Infer<typeof FuzForgeTokenPolicyForge>;

/** File-store-section grammar: per-operation per-filename allowlist. */
export const FuzForgeTokenPolicyFiles = object({
	read: optional(FuzForgeTokenPolicyResourceMap),
	write: optional(FuzForgeTokenPolicyResourceMap),
	delete: optional(FuzForgeTokenPolicyResourceMap)
});
export type FuzForgeTokenPolicyFiles = Infer<typeof FuzForgeTokenPolicyFiles>;

/**
 * A scoped token's policy document, stored in `fuz_forge_api_token_policy`. It only allows:
 * an operation or a resource it doesn't list is denied. An unknown key fails the whole
 * document, so change the grammar together with its Rust twin (`token_policy/types.rs`).
 *
 * A token with no row has no policy, which is not a denial:
 * `server/fuz_forge_token_surfaces.ts` says what governs such a token.
 */
export const FuzForgeTokenPolicy = object({
	version: literal(1),
	forge: optional(FuzForgeTokenPolicyForge),
	files: optional(FuzForgeTokenPolicyFiles),
	/**
	 * The methods the `rpc_subset` template named, kept as a record. **Nothing checks it**:
	 * the spine gates RPC by `api_token.scope`, which the mint derives from the same
	 * template.
	 */
	rpc: optional(FuzForgeTokenPolicyResourceMap)
});
export type FuzForgeTokenPolicy = Infer<typeof FuzForgeTokenPolicy>;

/**
 * The policy that a stored document which doesn't parse resolves to. It grants nothing,
 * where `null` would pass every `policy_check`.
 *
 * Frozen because every caller gets this one object, so a grant written onto it would widen
 * them all. Twin of the Rust `DENY_ALL_POLICY` (`token_policy/types.rs`).
 */
export const DENY_ALL_POLICY: FuzForgeTokenPolicy = Object.freeze({ version: 1 });

/**
 * The largest policy `fuz_forge_token_create_scoped` stores, in bytes of serialized JSON. A
 * files template that names enough files goes over it, and the mint is refused. Twin of the
 * Rust `MAX_POLICY_BYTES` (`token_policy/types.rs`).
 */
export const MAX_POLICY_BYTES = 4 * 1024;
