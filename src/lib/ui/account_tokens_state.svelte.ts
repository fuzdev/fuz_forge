/**
 * Reactive state for the account page's API tokens: fuz_app's token list, joined with the
 * template names of the tokens that have a policy row.
 *
 * @module
 */

import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { ClientApiTokenJson } from '@fuzdev/fuz_app/auth/account_schema.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { FuzForgeTokenTemplateInput } from '../action_specs.ts';

export interface AccountTokensStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
}

export class AccountTokensState {
	#api: ThrowingApi<FrontendActionsApi>;

	readonly list = new AsyncSlot<{
		tokens: Array<ClientApiTokenJson>;
		templates: Record<string, string>;
	}>();
	readonly create = new AsyncSlot<void>();
	readonly revoke = new KeyedAsyncSlot<string, void>();

	tokens: Array<ClientApiTokenJson> = $state.raw([]);

	/** The template name by token id, for the tokens that have a policy row. */
	templates: Record<string, string> = $state.raw({});

	/** The secret of the token just created, which no later fetch returns. */
	created_token: string | null = $state.raw(null);

	/** The template name of the token just created. */
	created_template: string | null = $state.raw(null);

	readonly count = $derived(this.tokens.length);

	constructor(options: AccountTokensStateOptions) {
		this.#api = options.api;
	}

	/**
	 * What a token's chip says: the template it was minted from, or, with no policy row, `admin`
	 * for a `full` scope and the scope's own label for any other. fuz_app's
	 * `account_token_create` can narrow a token and writes no policy row.
	 */
	template_for(token_id: string): string {
		const template = this.templates[token_id];
		if (template !== undefined) return template;
		const scope = this.tokens.find((t) => t.id === token_id)?.scope;
		return scope === undefined || scope === 'full' ? 'admin' : scope;
	}

	async fetch(): Promise<void> {
		const result = await this.list.run(async () => {
			const [tokens_result, policies_result] = await Promise.all([
				this.#api.account_token_list(),
				this.#api.fuz_forge_token_policy_list({})
			]);
			const templates: Record<string, string> = {};
			for (const row of policies_result.policies) templates[row.api_token_id] = row.template;
			return { tokens: tokens_result.tokens, templates };
		});
		if (!result) return; // failure or supersession, and the slot carries the error
		this.tokens = result.tokens;
		this.templates = result.templates;
	}

	/** Resolves to whether the token was created, with its secret then in `created_token`. */
	async submit_create(input: {
		name: string;
		template: FuzForgeTokenTemplateInput;
	}): Promise<boolean> {
		this.created_token = null;
		this.created_template = null;
		let succeeded = false as boolean;
		await this.create.run(async () => {
			if (input.template.kind === 'admin') {
				// fuz_app's own action, since there is no policy row to write. `full` is
				// what the `admin` template means, and it must be spelled: the spine
				// has no permissive default, which is the whole point of scoping.
				const result = await this.#api.account_token_create({
					name: input.name,
					scope: { kind: 'full' },
					// TODO expose a ttl picker in the mint form; eternal is the
					// pre-lifetime behavior, now spelled explicitly
					lifetime: { kind: 'eternal' }
				});
				this.created_token = result.token;
				this.created_template = 'admin';
			} else {
				const result = await this.#api.fuz_forge_token_create_scoped({
					name: input.name,
					template: input.template,
					lifetime: { kind: 'eternal' }
				});
				this.created_token = result.token;
				this.created_template = result.template;
			}
			succeeded = true;
		});
		if (succeeded) await this.fetch();
		return succeeded;
	}

	async submit_revoke(id: string): Promise<void> {
		await this.revoke.run(id, async () => {
			await this.#api.account_token_revoke({ token_id: id });
		});
		if (this.revoke.succeeded(id)) await this.fetch();
	}
}
