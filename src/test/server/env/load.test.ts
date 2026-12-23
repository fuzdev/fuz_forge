/**
 * Tests for `server/env/load.ts` — the remediation the TS reference server
 * prints when it boots with no environment at all.
 *
 * That server is not `fuzfd` and `fuzfd` takes no `--env_file`, so the help
 * must name the TS entry's own commands.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';

import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { load_env } from '#lib/server/env/load.ts';
import { ServerEnv } from '#lib/server/env/schema.ts';

describe('load_env with no environment', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('throws and points at the TS server entry, not fuzfd', () => {
		const lines: Array<string> = [];
		vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
			lines.push(args.map(String).join(' '));
		});
		assert.throws(() => load_env({ env_get: () => undefined }));
		const output = lines.join('\n');
		assert.include(output, 'No environment configured');
		assert.include(output, 'npm run dev:server');
		assert.include(output, 'server_main.ts --env_file <path>');
		assert.notInclude(output, 'fuzfd');
	});

	test('lists exactly the variables the schema requires', () => {
		const lines: Array<string> = [];
		vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
			lines.push(args.map(String).join(' '));
		});
		assert.throws(() => load_env({ env_get: () => undefined }));
		const heading = lines.indexOf('Required variables:');
		const listed = lines.slice(heading + 1).map((line) => line.trim().split(/\s+/)[0]);
		const parsed = parse(ServerEnv, {});
		assert.ok(!parsed.ok);
		const required = parsed.issues.map((issue) => String(issue.path?.[0]));
		assert.sameMembers(listed, required);
		// the options above name none, where a partial list would read as the whole one
		const options = lines.slice(0, heading).join('\n');
		assert.deepEqual(
			required.filter((name) => options.includes(name)),
			[]
		);
	});
});
