import { test } from 'vitest';
import { assert_rpc_surface_id_access_census } from '@fuzdev/fuz_app/testing/cross_backend/id_access_census.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import {
	FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
	FUZ_FORGE_ID_ACCESS_OVERRIDES
} from './cross_backend/fuz_forge_id_access_tables.ts';
import { fuz_forge_rpc_endpoints } from './cross_backend/fuz_forge_rpc_mount.ts';

// the forge’s declared RPC surface, as the cross call's census reads it — it
// runs in `gro check`, with no backend
test('every id field the forge’s RPC surface takes declares its access', () => {
	assert_rpc_surface_id_access_census({
		rpc_endpoints: fuz_forge_rpc_endpoints,
		session_cookie_name: FUZ_FORGE_SESSION_COOKIE_NAME,
		exemptions: FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
		overrides: FUZ_FORGE_ID_ACCESS_OVERRIDES
	});
});
