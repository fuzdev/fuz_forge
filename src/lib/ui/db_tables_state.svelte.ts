/**
 * Reactive state for the admin DB tables sidebar.
 *
 * @module
 */

import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { ui_fetch } from '@fuzdev/fuz_app/ui/ui_fetch.ts';
import {
	ThrownRequestError,
	to_request_error_from_response
} from '@fuzdev/fuz_app/ui/request_error.ts';

export interface TableInfo {
	name: string;
	row_count: number;
}

export class DbTablesState {
	readonly list = new AsyncSlot<void>();

	tables: Array<TableInfo> = $state.raw([]);

	async fetch(): Promise<void> {
		await this.list.run(async () => {
			const response = await ui_fetch('/api/db/tables');
			if (!response.ok) {
				throw new ThrownRequestError(await to_request_error_from_response(response));
			}
			const data = await response.json();
			this.tables = data.tables ?? [];
		});
	}
}
