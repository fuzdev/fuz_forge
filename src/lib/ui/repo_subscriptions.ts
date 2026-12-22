import type { FuzForgeApp } from './fuz_forge_app.svelte.ts';

/**
 * Calls `on_update` on each push to the repo `id`, and returns the unsubscribe function. The
 * `id` is fixed at the call, so a component whose `id` changes has to subscribe again.
 */
export const subscribe_to_repo_updates = (
	fuz_forge_app: FuzForgeApp,
	id: string,
	on_update: () => void
): (() => void) =>
	fuz_forge_app.on_notification('fuz_forge_repo_updated', (input) => {
		if (input.repo_id === id) on_update();
	});
