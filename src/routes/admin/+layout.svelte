<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import CopyToClipboard from '@fuzdev/fuz_ui/CopyToClipboard.svelte';
	import { AuthState, auth_state_context } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
	import LoginForm from '@fuzdev/fuz_app/ui/LoginForm.svelte';
	import LogoutButton from '@fuzdev/fuz_app/ui/LogoutButton.svelte';
	import BootstrapForm from '@fuzdev/fuz_app/ui/BootstrapForm.svelte';
	import ColumnLayout from '@fuzdev/fuz_ui/ColumnLayout.svelte';
	import MenuLink from '@fuzdev/fuz_ui/MenuLink.svelte';
	import {
		create_admin_rpc_adapters,
		provide_admin_rpc_contexts
	} from '@fuzdev/fuz_app/ui/admin_rpc_adapters.ts';
	import {
		account_sessions_rpc_context,
		create_account_sessions_rpc_adapter
	} from '@fuzdev/fuz_app/ui/account_sessions_state.svelte.ts';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
	import { format_request_error } from '@fuzdev/fuz_app/ui/request_error.ts';
	import { resolve } from '$app/paths';
	import { browser } from '$app/env';
	import { page } from '$app/state';

	import { capabilities_context } from '#lib/ui/capabilities.svelte.ts';
	import { create_fuz_forge_app, fuz_forge_app_context } from '#lib/ui/fuz_forge_app.svelte.ts';
	import RoleGrantOffers from '#lib/ui/RoleGrantOffers.svelte';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	const { children }: { children: Snippet } = $props();

	const auth_state = auth_state_context.set(new AuthState());
	if (browser) void auth_state.check_session();
	const fuz_forge_app = fuz_forge_app_context.set(create_fuz_forge_app());
	const capabilities = capabilities_context.set(fuz_forge_app.capabilities);
	// Probe backend reachability up front (public `/health`) so the gate can surface
	// a recovery hint when the daemon is down, instead of a dead login form. The
	// `init()` below, for an admin, runs once this has passed and adds the protected
	// checks.
	if (browser) void capabilities.check_backend();

	provide_admin_rpc_contexts(create_admin_rpc_adapters(fuz_forge_app.api));

	// Self-serve account sessions context, consumed by `AccountSessions` on
	// `/admin/account`. Not part of `provide_admin_rpc_contexts`, so wire it
	// here against the same typed throwing client.
	account_sessions_rpc_context.set(() => create_account_sessions_rpc_adapter(fuz_forge_app.api));

	// the server opens the socket and answers the database probe for admins alone
	$effect(() => {
		if (!auth_state.is_admin) return;
		untrack(() => fuz_forge_app.socket.connect());
		return () => {
			untrack(() => fuz_forge_app.socket.disconnect());
		};
	});

	$effect(() => {
		if (auth_state.is_admin && capabilities.backend_available) {
			untrack(() => void capabilities.init());
		}
	});
</script>

{#snippet backend_unavailable()}
	<Alert status="error" style="width: auto">
		<p>
			<strong>Backend unavailable:</strong>
			{capabilities.backend.error
				? format_request_error(capabilities.backend.error, texts)
				: texts.connection_error()}
		</p>
		<p>
			Start the server with <code>fuzfd start</code>, or in development run <code>gro dev</code>
			(Vite plus the TS reference backend)
		</p>
	</Alert>
{/snippet}

{#if auth_state.is_admin}
	<div class="admin-layout">
		<ColumnLayout class="flex:1 overflow:hidden" toggle_label="admin">
			{#snippet aside()}
				<nav aria-label="admin">
					<MenuLink href={resolve('/admin')} exact class="menuitem font_size_lg">admin</MenuLink>
					<hr class="nav-separator" />
					<MenuLink href={resolve('/admin/files')} class="menuitem">files</MenuLink>
					<MenuLink href={resolve('/admin/repos')} class="menuitem">repos</MenuLink>
					<hr class="nav-separator" />
					<MenuLink href={resolve('/admin/db')} class="menuitem">db</MenuLink>
					<MenuLink href={resolve('/admin/capabilities')} class="menuitem">capabilities</MenuLink>
					<hr class="nav-separator" />
					<MenuLink href={resolve('/admin/accounts')} class="menuitem">accounts</MenuLink>
					<MenuLink href={resolve('/admin/invites')} class="menuitem">invites</MenuLink>
					<MenuLink href={resolve('/admin/sessions')} class="menuitem">sessions</MenuLink>
					<MenuLink href={resolve('/admin/audit-log')} class="menuitem">audit log</MenuLink>
					<MenuLink href={resolve('/admin/role-grant-history')} class="menuitem">
						role grant history
					</MenuLink>
					<hr class="nav-separator" />
					<MenuLink href={resolve('/admin/account')} class="menuitem">account</MenuLink>
				</nav>
			{/snippet}
			<main class="admin-content">
				<!-- in the content column, not above the layout, so it scrolls with the page
					content instead of holding its height inside the bounded box -->
				{#if capabilities.backend.failed}
					<div class="row p_lg">
						<!-- TODO look into maybe removing `width: 100%` on this upstream, problem is it's a flex container, maybe add a block wrapper? -->
						{@render backend_unavailable()}
					</div>
				{/if}
				{@render children()}
			</main>
		</ColumnLayout>
	</div>
{:else}
	<main class="p_lg">
		<!-- not on `verifying`, which a submit sets too: unmounting its form would lose what was typed -->
		{#if !auth_state.session_checked ||
			capabilities.backend.initial ||
			capabilities.backend.loading
		}
			<p class="text_50">verifying session...</p>
		{:else if capabilities.backend.failed}
			{@render backend_unavailable()}
		{:else if auth_state.needs_bootstrap}
			<h1 class="mt_0">create account</h1>
			<p>No accounts exist yet. Create the first admin account.</p>
			<p>
				The bootstrap token is in the file the server's <code>FUZ_BOOTSTRAP_TOKEN_PATH</code> names:
			</p>
			<ul>
				<li class="row gap_sm">
					<code>cat ~/.fuz_forge/secret_bootstrap_token</code>
					<CopyToClipboard text="cat ~/.fuz_forge/secret_bootstrap_token" />
					<span>(on a deployed host, as the server's user)</span>
				</li>
				<li class="row gap_sm">
					<code>cat .fuz_forge/secret_bootstrap_token</code>
					<CopyToClipboard text="cat .fuz_forge/secret_bootstrap_token" />
					<span>(<code>gro dev</code>, in the checkout)</span>
				</li>
			</ul>
			<!-- stay on the admin page that asked for it -->
			<BootstrapForm redirect_on_bootstrap={page.url.pathname} />
		{:else if auth_state.account}
			<h1 class="mt_0">admin</h1>
			<p>
				You are logged in as <strong>{auth_state.account.username}</strong>, which isn't an admin
				account. An admin can grant it the admin role.
			</p>
			<LogoutButton />
			<!-- after the button, so that offers arriving late don't move it -->
			<!-- keyed, since a session recheck can move the tab to another account in place -->
			{#key auth_state.account.id}
				<RoleGrantOffers />
			{/key}
		{:else if auth_state.verified}
			<!-- a login or bootstrap succeeded and its account is still loading -->
			<p class="text_50">verifying session...</p>
		{:else}
			<h1 class="mt_0">log in</h1>
			<!-- stay on the admin page that asked for the login -->
			<LoginForm username_label="username" redirect_on_login={page.url.pathname} />
			<p class="mt_lg">Need an account? <a href={resolve('/signup')}>Sign up</a></p>
		{/if}
	</main>
{/if}

<style>
	.admin-layout {
		display: flex;
		flex-direction: column;
		/* a viewport tall, not `100%` of the shell's content column, which has
		   only a min-height and so wouldn't bound it; nothing sits above this
		   in the shell, so the whole viewport is ours - with `min-height: 0`
		   and `overflow: hidden`, the `ColumnLayout` columns scroll
		   independently inside it on wide screens, and on narrow ones its
		   stacked column scrolls as one under a sticky toggle */
		height: 100dvh;
		min-height: 0;
		overflow: hidden;
	}

	/* passes the content column's bounded height down, so a nested
	   `ColumnLayout` (`/admin/db`) resolves its `height: 100%` against it and
	   scrolls its own columns, as it did with the column as its parent */
	.admin-content {
		height: 100%;
	}

	.nav-separator {
		margin: var(--space_md) 0;
		border: none;
		border-top: 1px solid var(--ink_10);
	}
</style>
