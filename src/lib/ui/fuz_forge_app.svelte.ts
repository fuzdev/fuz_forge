/**
 * The frontend's application context: the typed RPC client, the WebSocket client, and shared
 * state. The admin layout provides it.
 *
 * RPC goes over the WebSocket, and over HTTP while the socket is down. Login, signup,
 * bootstrap, and the file store are REST routes outside it.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { FrontendWebsocketClient } from '@fuzdev/fuz_app/actions/socket.svelte.ts';
import { to_same_origin_ws_url } from '@fuzdev/fuz_app/actions/transports_ws.ts';
import { create_frontend_rpc_client } from '@fuzdev/fuz_app/actions/frontend_rpc_client.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';

import { action_specs } from '../action_collections.ts';
import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';
import { Capabilities } from './capabilities.svelte.ts';
import { create_fuz_forge_action_handlers } from './fuz_forge_action_handlers.ts';
import {
	create_fuz_forge_notification_bus,
	type FuzForgeNotificationHandler,
	type FuzForgeNotificationMethod
} from './fuz_forge_notification_bus.ts';

export const fuz_forge_app_context = create_context<FuzForgeApp>();

export interface FuzForgeApp {
	/**
	 * The typed RPC client. A call returns the unwrapped value, or throws an `Error` that
	 * carries the JSON-RPC `code` and `data`.
	 */
	api: ThrowingApi<FrontendActionsApi>;
	/** The same client, with a call returning a `Result<{value}, {error}>` in place of throwing. */
	api_result: FrontendActionsApi;
	capabilities: Capabilities;
	/**
	 * The WebSocket client. It stays closed until the caller calls its `connect`, and until
	 * then no notification arrives.
	 */
	socket: FrontendWebsocketClient;
	/** Subscribes to a backend notification, and returns the unsubscribe function. */
	on_notification: <M extends FuzForgeNotificationMethod>(
		method: M,
		handler: FuzForgeNotificationHandler<M>
	) => () => void;
}

export const create_fuz_forge_app = (): FuzForgeApp => {
	const notification_bus = create_fuz_forge_notification_bus();
	const action_handlers: FrontendActionHandlers = create_fuz_forge_action_handlers(
		notification_bus.dispatch
	);

	// the backend's WebSocket sits on the page's origin like `/api/rpc` (nginx in
	// production, the Vite dev proxy in dev). Creating the client opens nothing, so
	// this is safe during SSR
	const socket = new FrontendWebsocketClient(to_same_origin_ws_url('/api/ws'));

	// `action_specs` (from `action_collections.gen.ts`) is the SAME source that
	// drives `FrontendActionsApi` in `action_metatypes.gen.ts`, so the runtime
	// dispatcher and the typed surface cannot drift — an unknown method surfaces
	// as `rpc method not found` from the throwing-api wrapper.
	const { api, api_result } = create_frontend_rpc_client<FrontendActionsApi>({
		specs: action_specs,
		ws: { client: socket },
		action_handlers
	});

	return {
		api,
		api_result,
		capabilities: new Capabilities(),
		socket,
		on_notification: notification_bus.on
	};
};
