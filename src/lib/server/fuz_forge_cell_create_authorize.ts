import { has_scoped_role } from '@fuzdev/fuz_app/auth/request_context.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type { CellCreateAuthorize } from '@fuzdev/fuz_app/auth/cell_create_authorize.ts';

/**
 * The cell kinds only a global admin may create through `cell_create` and `cell_clone`,
 * because the forge's own routes trust what these cells hold: a `repo` cell has the digest
 * of its hook secret, and a `file` cell is a file-store entry. The cell layer itself
 * reserves no kinds.
 *
 * The forge's own writers create these cells directly, so this doesn't gate them. Twin of
 * the Rust `RESERVED_CELL_KINDS` (`cell_create_authorize.rs`).
 */
export const RESERVED_CELL_KINDS: ReadonlyArray<string> = ['repo', 'file'];

/**
 * Whether a cell of `kind` may be created: always by a global admin, and by anyone else
 * unless the kind is one of `RESERVED_CELL_KINDS`.
 *
 * @param kind - `null` for a typeless cell, which is never reserved
 * @param is_admin - whether the caller holds a global `admin` grant; a scoped one doesn't
 * count
 */
export const cell_create_admits = (kind: string | null, is_admin: boolean): boolean =>
	is_admin || kind === null || !RESERVED_CELL_KINDS.includes(kind);

/**
 * The forge's create authorizer: `cell_create_admits` over the caller's global `admin`
 * grant. `cell_clone` asks it too, with the kind of the cell it copies.
 */
export const reserved_kind_create_authorize: CellCreateAuthorize = {
	authorize: (auth, input) => ({
		allow: cell_create_admits(input.kind, has_scoped_role(auth, ROLE_ADMIN, null))
	})
};
