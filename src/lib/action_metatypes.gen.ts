import type { Gen } from '@fuzdev/gro/gen.ts';
import {
	type ActionMethodEnumKind,
	ImportBuilder,
	compose_gen_file,
	generate_action_method_enums,
	generate_frontend_actions_api
} from '@fuzdev/fuz_app/actions/action_codegen.ts';
import { all_standard_action_specs } from '@fuzdev/fuz_app/auth/standard_action_specs.ts';

import { all_fuz_forge_action_specs } from './action_specs.ts';

/** The enums of method names by kind and by side. They include the protocol actions. */
const OPEN_UNION_KINDS: ReadonlySet<ActionMethodEnumKind> = new Set([
	'all',
	'request_response',
	'remote_notification',
	'local_call',
	'frontend',
	'backend'
]);
/**
 * The enums of the requests each side handles and of the broadcasts. They leave out the
 * protocol actions.
 */
const HANDLER_NARROW_KINDS: ReadonlySet<ActionMethodEnumKind> = new Set([
	'frontend_handled',
	'backend_handled',
	'broadcast'
]);

/**
 * Generates `action_metatypes.ts` from the specs that `action_collections.gen.ts` lists. An
 * enum with no methods is not emitted.
 *
 * @nodocs
 */
export const gen: Gen = ({ origin_path }) => {
	const all_specs = [...all_fuz_forge_action_specs, ...all_standard_action_specs];
	const imports = new ImportBuilder();
	return compose_gen_file({
		origin_path,
		imports,
		blocks: [
			generate_action_method_enums(all_specs, imports, {
				emit: OPEN_UNION_KINDS,
				include_protocol_actions: true
			}),
			generate_action_method_enums(all_specs, imports, {
				emit: HANDLER_NARROW_KINDS
			}),
			generate_frontend_actions_api(all_specs, imports, {
				include_protocol_actions: true
			})
		]
	});
};
