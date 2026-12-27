import { test } from 'vitest';
import { assert_find_paging_census } from '@fuzdev/fuz_app/testing/cross_backend/find_paging_census.ts';
import { to_rpc_surface_specs } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import { FUZ_FORGE_FIND_PAGING } from './cross_backend/fuz_forge_find_paging_table.ts';
import { fuz_forge_rpc_endpoints } from './cross_backend/fuz_forge_rpc_mount.ts';

// the forge’s declared RPC surface, as the id-access census reads it — it runs
// in `gro check`, with no backend
test('every find verb the forge mounts says how it pages', () => {
	const methods = to_rpc_surface_specs(fuz_forge_rpc_endpoints, FUZ_FORGE_SESSION_COOKIE_NAME).map(
		(spec) => spec.method
	);
	assert_find_paging_census(methods, { table: FUZ_FORGE_FIND_PAGING });
});
