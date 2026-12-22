/**
 * Cell reads the spine doesn't provide.
 *
 * @module
 */

import type { QueryDeps } from '@fuzdev/fuz_app/db/query_deps.ts';
import { cell_row_projection, type CellRow } from '@fuzdev/fuz_app/db/cell_queries.ts';

/**
 * List the live cells of one `cell.kind` that sit at a path, newest created first, with no
 * visibility check and no page cap.
 *
 * A repo or a stored file is addressed by its path, so a pathless cell of either kind is
 * no entry. The spine's `query_cell_list_by_kind` would return it. The Rust twin has one
 * SQL site per caller: the repo list (`handlers/repo_read.rs`) and the file-store list
 * (`files/handlers.rs`).
 */
export const query_addressed_cells_by_kind = (
	deps: QueryDeps,
	kind: string
): Promise<Array<CellRow>> =>
	deps.db.query<CellRow>(
		`SELECT ${cell_row_projection('cell')}
		 FROM cell
		 WHERE kind = $1
		   AND path IS NOT NULL
		   AND deleted_at IS NULL
		 ORDER BY cell.created_at DESC`,
		[kind]
	);
