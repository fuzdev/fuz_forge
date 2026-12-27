/**
 * What the git smart-HTTP route suites share: the runtime the store root is read
 * from, and the two request shapes a git client sends.
 *
 * @module
 */

import type { TestApp } from '@fuzdev/fuz_app/testing/test_app.ts';

import { create_repo_runtime } from './repo_cell_test_helpers.ts';

/**
 * The git routes' runtime, reached once a request passes every gate. Its store
 * root is the default.
 */
export const repo_git_runtime = create_repo_runtime();

/** The ref advertisement a clone, fetch or push starts with. */
export const advertise = async (
	test_app: TestApp,
	slug: string,
	service: string,
	headers: Record<string, string>
): Promise<Response> =>
	await test_app.app.request(`/${slug}.git/info/refs?service=${service}`, {
		method: 'GET',
		headers
	});

/** The pack request that follows it, with an empty body. */
export const post_pack = async (
	test_app: TestApp,
	slug: string,
	endpoint: 'git-upload-pack' | 'git-receive-pack',
	headers: Record<string, string>
): Promise<Response> =>
	await test_app.app.request(`/${slug}.git/${endpoint}`, {
		method: 'POST',
		headers: { 'Content-Type': `application/x-${endpoint}-request`, ...headers },
		body: new Uint8Array(0) as unknown as BodyInit
	});
