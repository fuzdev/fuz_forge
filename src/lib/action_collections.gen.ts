import type { Gen } from '@fuzdev/gro/gen.ts';
import {
	ImportBuilder,
	compose_gen_file,
	create_namespace_qualifier,
	generate_action_event_datas,
	generate_action_inputs_outputs,
	generate_action_specs_record
} from '@fuzdev/fuz_app/actions/action_codegen.ts';
import { all_admin_action_specs } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts';
import { all_account_action_specs } from '@fuzdev/fuz_app/auth/account_action_specs.ts';

import { all_fuz_forge_action_specs } from './action_specs.ts';

/**
 * Generates `action_collections.ts` from the forge's specs and fuz_app's standard ones. The
 * cell actions the server also mounts are left out. A spec group the frontend calls goes
 * here and in `action_metatypes.gen.ts`, whose output reads these types.
 *
 * @nodocs
 */
export const gen: Gen = ({ origin_path }) => {
	const imports = new ImportBuilder();
	const { qualify_spec, all_specs } = create_namespace_qualifier(
		[
			{ ns: 'fuz_forge_specs', module: './action_specs.ts', specs: all_fuz_forge_action_specs },
			{
				ns: 'admin_specs',
				module: '@fuzdev/fuz_app/auth/admin_action_specs.ts',
				specs: all_admin_action_specs
			},
			{
				ns: 'role_grant_offer_specs',
				module: '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts',
				specs: all_role_grant_offer_action_specs
			},
			{
				ns: 'account_specs',
				module: '@fuzdev/fuz_app/auth/account_action_specs.ts',
				specs: all_account_action_specs
			}
		],
		imports
	);
	// `action_metatypes.ts` names the protocol actions, so they need types here
	const options = { qualify_spec, include_protocol_actions: true };
	return compose_gen_file({
		origin_path,
		imports,
		blocks: [
			generate_action_specs_record(all_specs, imports, options),
			generate_action_inputs_outputs(all_specs, imports, options),
			generate_action_event_datas(all_specs, imports, options)
		]
	});
};
