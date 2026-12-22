<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	const at_home = $derived(page.url.pathname === '/');
	const at_docs = $derived(page.url.pathname === '/docs');
	const at_about = $derived(page.url.pathname === '/about');
	const inside_admin = $derived(page.url.pathname.startsWith('/admin'));
</script>

<nav class="unstyled" aria-label="site">
	<a href={resolve('/')} class="menuitem py_xs px_md font-weight:600" class:selected={at_home}>
		home
	</a>
	<a href={resolve('/docs')} class="menuitem py_xs px_md" class:selected={at_docs}>docs</a>
	<a href={resolve('/about')} class="menuitem py_xs px_md" class:selected={at_about}>about</a>
	<a
		href={resolve('/admin')}
		class="menuitem py_xs px_md font-weight:600"
		class:selected={inside_admin}
	>
		admin
	</a>
</nav>
