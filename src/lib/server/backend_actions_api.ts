import type { Logger } from '@fuzdev/fuz_util/log.ts';
import {
	create_broadcast_api,
	type BroadcastTarget
} from '@fuzdev/fuz_app/actions/broadcast_api.ts';

import { broadcast_action_specs, type BackendActionsApi } from './backend_action_types.ts';

export interface CreateBackendActionsApiOptions {
	/** The `/api/ws` endpoint's connection registry — every broadcast goes out on it. */
	registry: BroadcastTarget;
	/**
	 * Where an invalid or failed broadcast is logged; `null` logs nothing.
	 * @default a `Logger` labelled `[broadcast]`
	 */
	log?: Logger | null;
}

/**
 * Create the API that pushes the forge's notifications to every socket on `/api/ws`.
 *
 * It filters no recipients (`create_broadcast_api`'s `should_deliver`), because that
 * endpoint admits only admins (`build_ws_endpoint_specs`). If it ever admits anyone else,
 * filter here.
 */
export const create_backend_actions_api = (
	options: CreateBackendActionsApiOptions
): BackendActionsApi =>
	create_broadcast_api<BackendActionsApi>({
		registry: options.registry,
		specs: broadcast_action_specs,
		log: options.log
	});
