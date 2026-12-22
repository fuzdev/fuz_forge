/**
 * The frontend's handlers for backend notifications, which pass each one on to the
 * notification bus. An RPC action has no entry, since call sites use `FuzForgeApp.api`.
 *
 * @module
 */

import type { FrontendActionHandlers } from '../frontend_action_types.ts';
import type { FuzForgeNotificationDispatch } from './fuz_forge_notification_bus.ts';

export const create_fuz_forge_action_handlers = (
	dispatch: FuzForgeNotificationDispatch
): FrontendActionHandlers => ({
	fuz_forge_repo_updated: {
		receive: ({ data: { input } }) => dispatch('fuz_forge_repo_updated', input)
	}
});
