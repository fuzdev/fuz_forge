import type { Result } from '@fuzdev/fuz_util/result.ts';
import {
	query_first,
	type PercentDecodeError,
	type QueryPairsRead
} from '@fuzdev/fuz_app/http/request_target.ts';

/**
 * The first value of `key` in a strictly read query: `undefined` when the key is absent,
 * `''` when it has no value (`?meta`, `?meta=`). An escape that doesn't decode refuses the
 * whole query, even when it is in another key.
 *
 * Use this rather than Hono's `c.req.query()`, which lets such an escape through as text, so
 * the TS and Rust servers would answer differently. Twin: `query_params.rs`.
 *
 * @param query_pairs - the route context's `query_pairs`
 */
export const first_query_param = (
	query_pairs: QueryPairsRead,
	key: string
): Result<{ value: string | undefined }, { error: PercentDecodeError }> =>
	query_pairs.ok ? { ok: true, value: query_first(query_pairs.value, key) } : query_pairs;
