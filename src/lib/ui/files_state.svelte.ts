import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { ui_fetch } from '@fuzdev/fuz_app/ui/ui_fetch.ts';
import {
	ThrownRequestError,
	to_request_error_from_response
} from '@fuzdev/fuz_app/ui/request_error.ts';

import type { FileMetaOutput } from '../fuz_forge/file_meta.ts';

export class FilesState {
	readonly load = new AsyncSlot<Array<FileMetaOutput>>();

	files: Array<FileMetaOutput> = $state.raw([]);

	async fetch(): Promise<void> {
		const files = await this.load.run(async () => {
			const response = await ui_fetch('/api/fuz_forge/files');
			if (!response.ok) {
				throw new ThrownRequestError(await to_request_error_from_response(response));
			}
			const data = await response.json();
			return data.files ?? [];
		});
		if (files) this.files = files;
	}
}
