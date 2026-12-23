import type { Gen } from '@fuzdev/gro/gen.ts';
import {
	ImportBuilder,
	compose_gen_file,
	generate_backend_actions_api
} from '@fuzdev/fuz_app/actions/action_codegen.ts';

import { all_fuz_forge_action_specs } from '../action_specs.ts';

/**
 * Generates `server/backend_action_types.ts`: the forge's broadcast notifications, as
 * `BackendActionsApi` and `broadcast_action_specs`. `all_standard_action_specs` is left out
 * because it has no notification.
 *
 * @nodocs
 */
export const gen: Gen = ({ origin_path }) => {
	const imports = new ImportBuilder();
	return compose_gen_file({
		origin_path,
		imports,
		blocks: [
			generate_backend_actions_api(all_fuz_forge_action_specs, imports, {
				specs_module: '../action_specs.ts',
				collections_path: '../action_collections.ts'
			})
		]
	});
};
