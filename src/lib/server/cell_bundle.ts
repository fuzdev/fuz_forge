import type { RpcAction } from '@fuzdev/fuz_app/actions/action_types.ts';
import {
	create_all_cell_actions,
	type AllCellActionDeps
} from '@fuzdev/fuz_app/auth/all_cell_actions.ts';

import { fuz_forge_roles } from './fuz_forge_roles.ts';
import { reserved_kind_create_authorize } from './fuz_forge_cell_create_authorize.ts';

/**
 * The spine's cell actions as the forge mounts them: over `fuz_forge_roles`, and with
 * `reserved_kind_create_authorize`, without which any account could create `repo` and
 * `file` cells. Twin: `router/action_registry.rs`.
 */
export const create_cell_bundle_actions = (
	deps: Omit<AllCellActionDeps, 'authorize_create'>
): Array<RpcAction> =>
	create_all_cell_actions(
		{ ...deps, authorize_create: reserved_kind_create_authorize },
		{ roles: fuz_forge_roles }
	);
