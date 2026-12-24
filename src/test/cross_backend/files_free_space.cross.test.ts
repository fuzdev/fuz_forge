/**
 * The upload's free-space refusal over the wire, on both backends. It runs on
 * the login-security spawns, whose margin no volume can keep and which nothing
 * else uploads to, so the upload here is a fresh instance's first: the check
 * must be able to probe the fact store's volume before anything is stored.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { default_cross_process_setup } from '@fuzdev/fuz_app/testing/cross_backend/setup.ts';

import { keeper_token } from './git_helpers.ts';

const handle = inject_backend_handle();
const setup_test = default_cross_process_setup(handle);

describe('file-store free space (cross-process, both backends)', () => {
	test('the first upload over the margin → 507 storage_full', async () => {
		const fixture = await setup_test();
		// `fetch` declares the length of a string body
		const res = await fetch(`${handle.config.base_url}/api/fuz_forge/files/first.bin`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${keeper_token(fixture.create_bearer_headers())}`,
				'Content-Type': 'application/octet-stream'
			},
			body: 'bytes'
		});
		assert.deepEqual([res.status, await res.json()], [507, { error: 'storage_full' }]);
	});
});
