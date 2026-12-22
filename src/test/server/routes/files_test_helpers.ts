/**
 * The file store's mutations, as a session sends them.
 *
 * @module
 */

import type { TestAccount, TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';

/** The files routes' mount. */
export const FILES_PATH = '/api/fuz_forge/files';

/** Upload `bytes` as `filename` on `account`'s session, declaring their length. */
export const upload_file = async (
	test_app: TestApp,
	account: TestAccount,
	filename: string,
	bytes: Uint8Array
): Promise<Response> =>
	test_app.app.request(`${FILES_PATH}/${filename}`, {
		method: 'POST',
		headers: account.create_session_headers({
			'Content-Type': 'application/octet-stream',
			'Content-Length': String(bytes.length)
		}),
		body: bytes as unknown as BodyInit
	});

/** Delete `filename` on `account`'s session. */
export const delete_file = async (
	test_app: TestApp,
	account: TestAccount,
	filename: string
): Promise<Response> =>
	test_app.app.request(`${FILES_PATH}/${filename}`, {
		method: 'DELETE',
		headers: account.create_session_headers()
	});
