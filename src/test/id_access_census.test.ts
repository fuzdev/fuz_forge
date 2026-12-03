import { test } from 'vitest';
import { assert_id_access_census } from '@fuzdev/fuz_app/testing/cross_backend/id_access_census.ts';
import { resolve_rpc_endpoints_for_setup } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';

import { FUZ_FORGE_SESSION_COOKIE_NAME } from '#lib/server/routes/account.ts';
import {
	FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
	FUZ_FORGE_ID_ACCESS_OVERRIDES
} from './cross_backend/fuz_forge_id_access_tables.ts';
import { fuz_forge_rpc_endpoints } from './cross_backend/fuz_forge_rpc_mount.ts';

// the request-response specs of the forge’s declared RPC surface, each method once,
// as the cross call's census reads them — it runs in `gro check`, with no backend
test('every id field the forge’s RPC surface takes declares its access', () => {
	const seen: Set<string> = new Set();
	const specs = resolve_rpc_endpoints_for_setup(
		fuz_forge_rpc_endpoints,
		FUZ_FORGE_SESSION_COOKIE_NAME
	)
		.flatMap((endpoint) => endpoint.actions)
		.flatMap(({ spec }) => {
			if (spec.kind !== 'request_response' || seen.has(spec.method)) return [];
			seen.add(spec.method);
			return [spec];
		});
	assert_id_access_census(specs, {
		exemptions: FUZ_FORGE_ID_ACCESS_EXEMPTIONS,
		overrides: FUZ_FORGE_ID_ACCESS_OVERRIDES
	});
});
