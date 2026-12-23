/**
 * Database schema for the policies of scoped API tokens.
 *
 * A token with a row here is scoped: on the forge's own surfaces, the file store and git,
 * it is limited to what the row's `policy` allows. A token without one is governed there
 * by its `api_token.scope` (`server/fuz_forge_token_surfaces.ts`).
 *
 * The table is the forge's own, beside fuz_app's `api_token` that it references, because a
 * policy names forge resources (repos and file keys) that fuz_app has no vocabulary for.
 *
 * @module
 */

/**
 * The policy table's DDL. The `fuz_forge_initial` migration (`FUZ_FORGE_MIGRATION_NS`)
 * runs it, after the auth namespace that creates `api_token`.
 *
 * It is the Rust twin's `FUZ_FORGE_INITIAL_DDL` byte for byte, comment included: the
 * tracker records a checksum of the text, and a backend refuses a database whose
 * recorded checksum differs.
 *
 * `IF NOT EXISTS` lets that migration pass on a database that has the table but no
 * `fuz_forge` row in `schema_version`.
 *
 * - `api_token_id`: revoking a token deletes its policy.
 * - `policy`: a `FuzForgeTokenPolicy` document.
 * - `policy_version`: the document's own `version`, copied out so rows can be selected by
 *   it without parsing the `jsonb`.
 * - `template`: the template the token was minted from, such as `forge_push`, which the
 *   token list shows.
 */
export const FUZ_FORGE_API_TOKEN_POLICY_SCHEMA = `
-- fuz_forge_initial: scoped-token policy (the fact substrate lives in fuz_facts)

CREATE TABLE IF NOT EXISTS fuz_forge_api_token_policy (
    api_token_id   TEXT        PRIMARY KEY REFERENCES api_token(id) ON DELETE CASCADE,
    policy         JSONB       NOT NULL,
    policy_version INTEGER     NOT NULL DEFAULT 1,
    template       TEXT        NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;
