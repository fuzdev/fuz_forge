/**
 * The admin dashboard's probes of the backend: the public `/health`, and the authenticated
 * `/api/server/status` and `/api/db/health`. Each has its own `AsyncSlot`, so one that fails
 * shows its own error and is retried by itself.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { ui_fetch } from '@fuzdev/fuz_app/ui/ui_fetch.ts';
import {
	ThrownRequestError,
	to_request_error_from_response
} from '@fuzdev/fuz_app/ui/request_error.ts';
import { probe_backend } from '@fuzdev/fuz_app/ui/backend_probe.svelte.ts';

export const capabilities_context = create_context<Capabilities>();

/** What a passing `/health` probe reports. */
export interface BackendInfo {
	/** Round-trip milliseconds of the `/health` request. */
	response_time: number;
}

/** What `/api/server/status` reports. */
export interface ServerInfo {
	version: string | null;
	uptime_ms: number | null;
}

/** What `/api/db/health` reports. */
export interface DatabaseInfo {
	type: 'postgres' | null;
	name: string | null;
	table_count: number | null;
}

/**
 * Whether a probe is worth (re)running: it has never run, or its last run
 * failed. A pending or successful slot is left alone — re-running a pending
 * one would abort it through `AsyncSlot`'s supersession.
 */
const probe_needs_check = <T>(slot: AsyncSlot<T>): boolean => slot.initial || slot.failed;

/** The state of the three probes. None runs until `init` or its own `check_*` is called. */
export class Capabilities {
	/** Whether the backend answers, by the public `/health`. */
	readonly backend = new AsyncSlot<BackendInfo>();

	/** The server build, from the authenticated `/api/server/status`. */
	readonly server = new AsyncSlot<ServerInfo>();

	/** The database, from the authenticated `/api/db/health`. */
	readonly database = new AsyncSlot<DatabaseInfo>();

	/**
	 * When `check_backend` last settled, whether it succeeded or failed, in epoch milliseconds.
	 * `null` before the first.
	 */
	backend_checked_at: number | null = $state(null);

	/** When `check_server` last settled, as `backend_checked_at` tells it. */
	server_checked_at: number | null = $state(null);

	/** When `check_database` last settled, as `backend_checked_at` tells it. */
	database_checked_at: number | null = $state(null);

	readonly backend_available = $derived(this.backend.succeeded);

	/**
	 * Runs each probe that has never run or whose last run failed. The two authenticated ones
	 * are left out unless `/health` has passed.
	 */
	async init(): Promise<void> {
		if (probe_needs_check(this.backend)) await this.check_backend();
		// The two protected probes are pointless against an unreachable
		// backend — their own 4xx/network errors would just restate this one.
		if (!this.backend.succeeded) return;
		await Promise.all([
			probe_needs_check(this.server) ? this.check_server() : null,
			probe_needs_check(this.database) ? this.check_database() : null
		]);
	}

	/**
	 * Probes `/health`. Only the health reply passes, never a static fallback's HTML. Every
	 * failure is a `connection` error, with the reason in its `message`.
	 */
	async check_backend(): Promise<void> {
		const start = performance.now();
		await this.backend.run(async (signal) => {
			const result = await probe_backend({ signal });
			const response_time = Math.round(performance.now() - start);
			if (!result.ok) throw new ThrownRequestError({ kind: 'connection', message: result.error });
			return { response_time };
		});
		this.backend_checked_at = Date.now();
	}

	async check_server(): Promise<void> {
		await this.server.run(async (signal) => {
			const res = await ui_fetch('/api/server/status', { signal });
			if (!res.ok) throw new ThrownRequestError(await to_request_error_from_response(res));
			const data = await res.json();
			return { version: data.version ?? null, uptime_ms: data.uptime_ms ?? null };
		});
		this.server_checked_at = Date.now();
	}

	async check_database(): Promise<void> {
		await this.database.run(async (signal) => {
			const res = await ui_fetch('/api/db/health', { signal });
			if (!res.ok) throw new ThrownRequestError(await to_request_error_from_response(res));
			const data = await res.json();
			return {
				type: data.type ?? null,
				name: data.name ?? null,
				table_count: data.table_count ?? null
			};
		});
		this.database_checked_at = Date.now();
	}
}
