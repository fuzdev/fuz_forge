/**
 * Tests that a fact store root which can't be written fails the TS server's boot
 * (`create_fact_store_root`), not the first upload that needs the disk.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test } from 'vitest';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSystemErrorName } from 'node:util';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_node_runtime } from '@fuzdev/fuz_app/runtime/node.ts';
import { expect_logged_error } from '@fuzdev/fuz_app/testing/logged_errors.ts';

import { create_fact_store_root } from '#lib/server/app_assembly.ts';

describe('create_fact_store_root', () => {
	const runtime = create_node_runtime();
	const log = new Logger('test');
	let scratch: string;

	beforeEach(async () => {
		scratch = await mkdtemp(join(tmpdir(), 'fuz_forge_fact_store_root_'));
	});

	afterEach(async () => {
		await rm(scratch, { recursive: true });
	});

	/** The message a root is refused with, checked for the variable and the path. */
	const refusal = async (root: string, fs = runtime): Promise<string> => {
		try {
			await create_fact_store_root(fs, root, log);
		} catch (error) {
			assert.instanceOf(error, Error);
			assert.ok(
				error.message.startsWith(`the facts directory ${root} (FUZ_FORGE_FACT_STORE_PATH): `),
				error.message
			);
			return error.message;
		}
		return assert.fail(`${root} was not refused`);
	};

	test('makes a missing root and its parents, and leaves no file behind', async () => {
		const root = join(scratch, 'data/facts');
		await create_fact_store_root(runtime, root, log);
		assert.deepEqual(await readdir(root), ['.tmp']);
		assert.deepEqual(await readdir(join(root, '.tmp')), []);
	});

	test('uses a root that exists, or a link to one, with its mode unchanged', async () => {
		const root = join(scratch, 'facts');
		await mkdir(root);
		await chmod(root, 0o750);
		await symlink(root, join(scratch, 'link'));
		await create_fact_store_root(runtime, root, log);
		await create_fact_store_root(runtime, join(scratch, 'link'), log);
		assert.strictEqual((await stat(root)).mode & 0o777, 0o750);
	});

	test('refuses a root that exists and can not be written', async () => {
		const root = join(scratch, 'facts');
		await mkdir(root);
		await chmod(root, 0o555);
		assert.include(await refusal(root), 'EACCES');
	});

	test('refuses a file at the root', async () => {
		const root = join(scratch, 'facts');
		await writeFile(root, '');
		assert.include(await refusal(root), 'EEXIST');
	});

	test('passes a full disk, logged, and refuses any other failed write', async () => {
		// a full disk makes the file and has no room for its byte
		const failing = (errno: number): typeof runtime => ({
			...runtime,
			write_text_file: async (path, content, options) => {
				assert.isAbove(content.length, 0);
				await runtime.write_text_file(path, '', options);
				const code = getSystemErrorName(-errno);
				throw Object.assign(new Error(code), { errno: -errno, code });
			}
		});
		const root = join(scratch, 'facts');
		expect_logged_error('fact storage is full');
		expect_logged_error('fact storage is full');
		await create_fact_store_root(failing(constants.errno.ENOSPC), root, log);
		await create_fact_store_root(failing(constants.errno.EDQUOT), root, log);
		assert.include(await refusal(root, failing(constants.errno.EROFS)), 'EROFS');
		assert.deepEqual(await readdir(join(root, '.tmp')), []);
	});
});
