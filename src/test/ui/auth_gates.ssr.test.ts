/**
 * What the auth gates of `/admin` and `/signup` show for each state of the session.
 *
 * Each page renders on the server around a real `AuthState`, driven over a stubbed
 * `fetch` and handed in through `auth_state_context`. A server render runs no
 * effect, so the admin layout's socket and capabilities effects aren't covered here,
 * and it can't type into a form: that a refused submit keeps what was typed rests on
 * the form's branch being the one shown at every step of the submit. It can't click
 * either: what an accept does is in `role_grant_offers.test.ts`.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import {
	ACCOUNT_STATUS_PATH,
	AuthState,
	auth_state_context
} from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
import {
	RoleGrantOffersState,
	role_grant_offers_state_context,
	type RoleGrantOffersRpc
} from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';

import AdminLayout from '#routes/admin/+layout.svelte';
import SignupPage from '#routes/signup/+page.svelte';
import { Capabilities } from '#lib/ui/capabilities.svelte.ts';

import { create_role_grant_offer } from './role_grant_offer_test_helpers.ts';

const build = vi.hoisted(() => ({ browser: true }));

// build-time flags, and SvelteKit's page, have no parameter to pass
vi.mock('$app/env', () => ({
	get browser() {
		return build.browser;
	}
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/repos') } }));

const HEALTH_PATH = '/health';
const LOGIN_PATH = '/api/account/login';
const SIGNUP_PATH = '/api/account/signup';
const USERNAME = 'ada';

const ADMIN_CONTENT = 'the admin page';
const ADMIN_PENDING = 'verifying session...';
const ADMIN_REFUSAL = `You are logged in as ${USERNAME}, which isn't an admin account. An admin can grant it the admin role.`;
const OFFERS_HEADING = 'Pending Offers';
const OFFER_FIND_URL = '/api/rpc?method=role_grant_offer_find';
const ADMIN_NAV = 'aria-label="admin"';
const SIGNUP_PENDING = 'checking session...';
const USERNAME_INPUT = 'name="username"';

type Route = () => Response | Promise<Response>;

/** An unrouted URL is a test bug, not a 404. */
let routes: Map<string, Route>;
let calls: Array<string>;

const json_response = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

const signed_out = (): Response => json_response({ error: 'authentication_required' }, 401);

const signed_in_as = (role: 'admin' | null) => (): Response =>
	json_response({
		account: {
			id: '00000000-0000-4000-8000-000000000001',
			username: USERNAME,
			email: null,
			email_verified: false,
			created_at: '2026-01-01T00:00:00.000Z'
		},
		actor: { id: '00000000-0000-4000-8000-000000000002', name: USERNAME },
		role_grants: role
			? [
					{
						id: '00000000-0000-4000-8000-000000000003',
						role,
						scope_kind: null,
						scope_id: null,
						created_at: '2026-01-01T00:00:00.000Z',
						expires_at: null,
						granted_by: null
					}
				]
			: []
	});

/** Holds a route's answer until `answer` is called. */
const hold_route = (path: string): { answer: (response: Response) => void } => {
	const held = Promise.withResolvers<Response>();
	routes.set(path, () => held.promise);
	return { answer: held.resolve };
};

beforeEach(() => {
	build.browser = true;
	calls = [];
	routes = new Map([
		[OFFER_FIND_URL, () => json_response({ jsonrpc: '2.0', id: 1, result: { offers: [] } })]
	]);
	vi.stubGlobal('fetch', async (input: string): Promise<Response> => {
		calls.push(input);
		// an RPC read carries its id in the URL
		const route = routes.get(input.startsWith(OFFER_FIND_URL) ? OFFER_FIND_URL : input);
		if (!route) throw new Error(`unrouted fetch: ${input}`);
		return route();
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** A session whose first check has settled on what `status` answers. */
const create_checked_auth_state = async (status: Route): Promise<AuthState> => {
	routes.set(ACCOUNT_STATUS_PATH, status);
	const auth_state = new AuthState();
	await auth_state.check_session();
	return auth_state;
};

/** Hands `auth_state` to the page in place of its own, with the first check already run. */
const provide_auth_state = (auth_state: AuthState): void => {
	const set = auth_state_context.set;
	vi.spyOn(auth_state_context, 'set').mockImplementation(() => set(auth_state));
	vi.spyOn(auth_state, 'check_session').mockResolvedValue();
};

const render_admin = (auth_state: AuthState): string => {
	provide_auth_state(auth_state);
	vi.spyOn(Capabilities.prototype, 'check_backend').mockImplementation(async function (
		this: Capabilities
	) {
		this.backend.set({ response_time: 1 });
	});
	const { body } = render_admin_layout();
	vi.restoreAllMocks();
	return body;
};

/**
 * Renders the admin layout with `offers` in place of the offer state it would create. Its
 * own fetch is stubbed out, since the caller has run it.
 */
const render_admin_with_offers = (auth_state: AuthState, offers: RoleGrantOffersState): string => {
	const set = role_grant_offers_state_context.set;
	vi.spyOn(role_grant_offers_state_context, 'set').mockImplementation(() => set(offers));
	vi.spyOn(offers, 'fetch').mockResolvedValue();
	return render_admin(auth_state);
};

/** An offer state whose fetch has settled on what `find` answers. */
const create_fetched_offers = async (
	auth_state: AuthState,
	find: RoleGrantOffersRpc['find']
): Promise<RoleGrantOffersState> => {
	const unused = (): Promise<never> => Promise.reject(new Error('unexpected call'));
	const offers = new RoleGrantOffersState({
		rpc: {
			find,
			history: unused,
			create: unused,
			accept: unused,
			decline: unused,
			retract: unused
		},
		account_id: () => auth_state.account?.id ?? null,
		actor_id: () => auth_state.actor?.id ?? null
	});
	await offers.fetch();
	return offers;
};

const count_offer_finds = (): number => calls.filter((c) => c.startsWith(OFFER_FIND_URL)).length;

const render_admin_layout = (): { body: string } =>
	render(AdminLayout, {
		props: { children: createRawSnippet(() => ({ render: () => `<p>${ADMIN_CONTENT}</p>` })) }
	});

const render_signup = (auth_state: AuthState): string => {
	provide_auth_state(auth_state);
	const { body } = render(SignupPage);
	vi.restoreAllMocks();
	return body;
};

/** The text a reader sees, with the markup and its whitespace collapsed. */
const to_text = (html: string): string =>
	html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<[^>]*>/g, '')
		.replace(/\s+/g, ' ');

const count_status_reads = (): number => calls.filter((c) => c === ACCOUNT_STATUS_PATH).length;

const count_health_probes = (): number => calls.filter((c) => c === HEALTH_PATH).length;

describe('/admin', () => {
	test('prerenders the pending line without reading the session or probing the backend', () => {
		build.browser = false;
		routes.set(HEALTH_PATH, () => json_response({ status: 'ok' }));

		const { body } = render_admin_layout();

		assert.include(body, ADMIN_PENDING);
		assert.notInclude(body, USERNAME_INPUT);
		assert.strictEqual(count_status_reads(), 0);
		assert.strictEqual(count_health_probes(), 0);
	});

	test('reads the session and probes the backend in the browser', () => {
		routes.set(HEALTH_PATH, () => json_response({ status: 'ok' }));
		routes.set(ACCOUNT_STATUS_PATH, signed_out);

		const { body } = render_admin_layout();

		assert.include(body, ADMIN_PENDING);
		assert.strictEqual(count_status_reads(), 1);
		assert.strictEqual(count_health_probes(), 1);
	});

	test('an admin sees the shell', async () => {
		const body = render_admin(await create_checked_auth_state(signed_in_as('admin')));

		assert.include(body, ADMIN_NAV);
		assert.include(body, ADMIN_CONTENT);
	});

	test('a signed-in account without the admin role sees the refusal and a logout', async () => {
		const body = render_admin(await create_checked_auth_state(signed_in_as(null)));

		assert.notInclude(body, ADMIN_NAV);
		assert.notInclude(body, ADMIN_CONTENT);
		assert.match(body, /<h1 class="mt_0">admin<\/h1>/);
		assert.include(to_text(body), ADMIN_REFUSAL);
		assert.include(body, `<strong>${USERNAME}</strong>`);
		assert.match(to_text(body), /log out/);
		assert.notInclude(body, USERNAME_INPUT);
	});

	test('the refusal fetches the offers made to the account, and the admin shell does not', async () => {
		render_admin(await create_checked_auth_state(signed_in_as('admin')));
		// what a fetch would take to go out, as the refusal's below does
		await new Promise((resolve) => setTimeout(resolve));
		assert.strictEqual(count_offer_finds(), 0);

		render_admin(await create_checked_auth_state(signed_in_as(null)));
		await new Promise((resolve) => setTimeout(resolve));
		assert.strictEqual(count_offer_finds(), 1);
	});

	test('the refusal lists each pending offer with its two answers, below the logout', async () => {
		const auth_state = await create_checked_auth_state(signed_in_as(null));
		const offers = await create_fetched_offers(auth_state, async () => ({
			offers: [
				create_role_grant_offer({ to_account_id: auth_state.account!.id, message: 'welcome' }),
				create_role_grant_offer({ to_account_id: auth_state.account!.id, message: 'again' })
			]
		}));

		const text = to_text(render_admin_with_offers(auth_state, offers));

		assert.include(text, ADMIN_REFUSAL);
		assert.match(text, new RegExp(`log out.*${OFFERS_HEADING}.*welcome.*again`));
		assert.lengthOf(text.match(/\baccept\b/g) ?? [], 2);
		assert.lengthOf(text.match(/\bdecline\b/g) ?? [], 2);
	});

	test('the refusal says nothing of offers when there are none', async () => {
		const auth_state = await create_checked_auth_state(signed_in_as(null));
		const offers = await create_fetched_offers(auth_state, async () => ({ offers: [] }));

		const text = to_text(render_admin_with_offers(auth_state, offers));

		assert.include(text, ADMIN_REFUSAL);
		assert.notMatch(text, /offer/i);
	});

	test('the refusal shows why its offers did not load', async () => {
		const auth_state = await create_checked_auth_state(signed_in_as(null));
		const offers = await create_fetched_offers(auth_state, () =>
			Promise.reject(new Error('the find failed'))
		);

		const text = to_text(render_admin_with_offers(auth_state, offers));

		assert.include(text, OFFERS_HEADING);
		assert.include(text, 'Something went wrong.');
		assert.notInclude(text, 'No pending offers.');
	});

	test('an admin sees no offers', async () => {
		const auth_state = await create_checked_auth_state(signed_in_as('admin'));
		const offers = await create_fetched_offers(auth_state, async () => ({
			offers: [create_role_grant_offer({ to_account_id: auth_state.account!.id, message: null })]
		}));

		const body = render_admin_with_offers(auth_state, offers);

		assert.include(body, ADMIN_NAV);
		assert.notInclude(body, OFFERS_HEADING);
	});

	test('a login keeps its form through the request and a refusal', async () => {
		const auth_state = await create_checked_auth_state(signed_out);
		assert.include(render_admin(auth_state), USERNAME_INPUT);

		const login = hold_route(LOGIN_PATH);
		const logging_in = auth_state.login(USERNAME, 'wrong');
		assert.isTrue(auth_state.verifying);
		assert.include(render_admin(auth_state), USERNAME_INPUT);

		login.answer(json_response({ error: 'invalid_credentials' }, 401));
		assert.isFalse(await logging_in);
		assert.deepEqual(auth_state.verify_error, { kind: 'invalid_credentials' });
		assert.include(render_admin(auth_state), USERNAME_INPUT);
	});

	test('a bootstrap names the token variable and a command for each place it is set', async () => {
		const auth_state = await create_checked_auth_state(() =>
			json_response({ error: 'authentication_required', bootstrap_available: true }, 401)
		);
		const text = to_text(render_admin(auth_state));

		assert.include(
			text,
			"The bootstrap token is in the file the server's FUZ_BOOTSTRAP_TOKEN_PATH names:"
		);
		assert.match(
			text,
			/cat ~\/\.fuz_forge\/secret_bootstrap_token.*\(on a deployed host, as the server's user\)/
		);
		assert.match(text, /cat \.fuz_forge\/secret_bootstrap_token.*\(gro dev, in the checkout\)/);
	});

	test('a bootstrap keeps its form through the request and a refusal', async () => {
		const auth_state = await create_checked_auth_state(() =>
			json_response({ error: 'authentication_required', bootstrap_available: true }, 401)
		);
		const bootstrap = hold_route('/api/account/bootstrap');
		const bootstrapping = auth_state.bootstrap('token', USERNAME, 'password');

		assert.isTrue(auth_state.verifying);
		assert.include(to_text(render_admin(auth_state)), 'No accounts exist yet.');

		bootstrap.answer(json_response({ error: 'invalid_token' }, 401));
		assert.isFalse(await bootstrapping);
		assert.include(to_text(render_admin(auth_state)), 'No accounts exist yet.');
	});

	test('a login that succeeded shows the pending line until its account loads', async () => {
		const auth_state = await create_checked_auth_state(signed_out);
		routes.set(LOGIN_PATH, () => json_response({ ok: true }));
		const status = hold_route(ACCOUNT_STATUS_PATH);
		const logging_in = auth_state.login(USERNAME, 'right');
		await vi.waitUntil(() => auth_state.verified);
		assert.isNull(auth_state.account);

		const body = render_admin(auth_state);
		assert.include(body, ADMIN_PENDING);
		assert.notInclude(to_text(body), 'You are logged in as');
		assert.notInclude(body, USERNAME_INPUT);
		assert.notInclude(body, ADMIN_NAV);

		status.answer(signed_in_as('admin')());
		assert.isTrue(await logging_in);
		assert.include(render_admin(auth_state), ADMIN_NAV);
	});
});

describe('/signup', () => {
	test('prerenders the pending line without reading the session', () => {
		build.browser = false;

		const { body } = render(SignupPage);

		assert.include(body, SIGNUP_PENDING);
		assert.notInclude(body, USERNAME_INPUT);
		assert.strictEqual(count_status_reads(), 0);
	});

	test('a signed-in account sees its name and a logout', async () => {
		const text = to_text(render_signup(await create_checked_auth_state(signed_in_as(null))));

		assert.include(text, `You are logged in as ${USERNAME}.`);
		assert.include(text, 'log out');
	});

	test('a signup keeps its form through the request and a refusal', async () => {
		const auth_state = await create_checked_auth_state(signed_out);
		assert.include(render_signup(auth_state), USERNAME_INPUT);

		const signup = hold_route(SIGNUP_PATH);
		const signing_up = auth_state.signup(USERNAME, 'password');
		assert.isTrue(auth_state.verifying);
		assert.include(render_signup(auth_state), USERNAME_INPUT);

		signup.answer(json_response({ error: 'no_matching_invite' }, 403));
		assert.isFalse(await signing_up);
		assert.include(render_signup(auth_state), USERNAME_INPUT);
	});

	test('a signup that succeeded shows the pending line until its account loads', async () => {
		const auth_state = await create_checked_auth_state(signed_out);
		routes.set(SIGNUP_PATH, () => json_response({ ok: true }));
		const status = hold_route(ACCOUNT_STATUS_PATH);
		const signing_up = auth_state.signup(USERNAME, 'password');
		await vi.waitUntil(() => auth_state.verified);

		const body = render_signup(auth_state);
		assert.include(body, SIGNUP_PENDING);
		assert.notInclude(to_text(body), 'You are logged in as');

		status.answer(signed_in_as(null)());
		assert.isTrue(await signing_up);
		assert.include(to_text(render_signup(auth_state)), `You are logged in as ${USERNAME}.`);
	});
});
