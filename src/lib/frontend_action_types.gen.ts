import type { Gen } from '@fuzdev/gro/gen.ts';
import {
	ImportBuilder,
	compose_gen_file,
	generate_frontend_action_handlers,
	generate_typed_action_event_alias
} from '@fuzdev/fuz_app/actions/action_codegen.ts';

import { all_fuz_forge_action_specs } from './action_specs.ts';

/**
 * Generates `frontend_action_types.ts` from the forge's own specs. `FrontendActionHandlers`
 * also gets slots for the protocol actions, which the forge leaves unset.
 *
 * @nodocs
 */
export const gen: Gen = ({ origin_path }) => {
	const imports = new ImportBuilder();
	return compose_gen_file({
		origin_path,
		imports,
		blocks: [
			generate_typed_action_event_alias(imports),
			generate_frontend_action_handlers(all_fuz_forge_action_specs, imports, {
				include_protocol_actions: true
			})
		]
	});
};
