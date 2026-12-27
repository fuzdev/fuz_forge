/**
 * The CI run has the PostgreSQL leg it claims. Without
 * `FUZ_TEST_POSTGRES_URL` the `pg` legs and the `describe_pg` suites (the lock
 * waits and races) skip themselves, so a workflow that lost the variable would
 * stay green having run none of them. `CI` is the variable GitHub Actions sets.
 *
 * It holds the variable, not the server: a leg given a URL it can't connect to
 * fails by itself.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { FUZ_TEST_POSTGRES_URL_ENV, to_test_postgres_url } from '@fuzdev/fuz_app/testing/db.ts';

test.runIf(process.env.CI)('CI runs the PostgreSQL legs', () => {
	assert.ok(
		to_test_postgres_url(process.env[FUZ_TEST_POSTGRES_URL_ENV]),
		`${FUZ_TEST_POSTGRES_URL_ENV} is unset, so every PostgreSQL leg of this run skipped itself`
	);
});
