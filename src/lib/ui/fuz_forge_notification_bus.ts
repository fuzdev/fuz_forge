/**
 * The typed bus behind `FuzForgeApp.on_notification`.
 *
 * @module
 */

import type { ActionSpecs, ActionInputs } from '../action_collections.ts';

/** Methods whose specs are backend-initiated `remote_notification`s. */
export type FuzForgeNotificationMethod = {
	[K in keyof ActionSpecs]: ActionSpecs[K]['kind'] extends 'remote_notification'
		? ActionSpecs[K]['initiator'] extends 'backend'
			? K
			: never
		: never;
}[keyof ActionSpecs];

export type FuzForgeNotificationHandler<M extends FuzForgeNotificationMethod> = (
	input: ActionInputs[M]
) => void;

/** Calls every subscriber to `method`. One that throws is logged, and the rest still run. */
export type FuzForgeNotificationDispatch = <M extends FuzForgeNotificationMethod>(
	method: M,
	input: ActionInputs[M]
) => void;

export interface FuzForgeNotificationBus {
	/** Subscribe a handler. Returns an unsubscribe. */
	on: <M extends FuzForgeNotificationMethod>(
		method: M,
		handler: FuzForgeNotificationHandler<M>
	) => () => void;
	dispatch: FuzForgeNotificationDispatch;
}

export const create_fuz_forge_notification_bus = (): FuzForgeNotificationBus => {
	const handlers: Map<string, Set<(input: unknown) => void>> = new Map();

	const dispatch: FuzForgeNotificationDispatch = (method, input) => {
		const set = handlers.get(method);
		if (!set || set.size === 0) return;
		for (const handler of set) {
			try {
				handler(input);
			} catch (error) {
				console.error(`[fuz_forge_notification_bus] handler for ${method} threw:`, error);
			}
		}
	};

	const on = <M extends FuzForgeNotificationMethod>(
		method: M,
		handler: FuzForgeNotificationHandler<M>
	): (() => void) => {
		let set = handlers.get(method);
		if (!set) {
			set = new Set();
			handlers.set(method, set);
		}
		const untyped = handler as (input: unknown) => void;
		set.add(untyped);
		return () => {
			set.delete(untyped);
		};
	};

	return { on, dispatch };
};
