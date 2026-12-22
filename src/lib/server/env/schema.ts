import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { object, optional, string, with_default, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import { BaseServerEnv } from '@fuzdev/fuz_app/server/env.ts';
import { env_integer, EnvStringbool } from '@fuzdev/fuz_app/env/env_schemas.ts';

/**
 * The TS server's env: fuz_app's `BaseServerEnv` and the forge's own variables. Twin of the
 * Rust `FuzForgeEnv`. `docs/deploy.md` §Server env has the table for both.
 * `FUZ_FORGE_HOME` isn't here: `fuz_forge_home` reads it.
 */
export const ServerEnv = object({
	...BaseServerEnv.def,
	/**
	 * The largest upload the file store admits. Uploads stream to disk, but this server reads a
	 * whole file into memory to download it. The file-store routes are exempt from the generic body
	 * cap (`server/app_assembly.ts`), so this is the only size limit the server puts on them.
	 */
	FUZ_FORGE_FILE_STORE_MAX_BYTES: meta(with_default(env_integer({ min: 1 }), 10 * 1024 ** 3), {
		description: 'Maximum upload size in bytes for the file store (default 10 GiB)'
	}),
	/**
	 * The free space an upload must leave on the fact store's volume. One whose declared
	 * length would leave less is refused with `507 storage_full`, since the database and the
	 * logs may share the disk. Uploads in progress aren't counted, so concurrent ones can
	 * still use up the margin.
	 *
	 * `0` still refuses an upload larger than the free space. An upload that declares no
	 * length isn't checked ahead, nor is any upload when the volume can't be probed.
	 */
	FUZ_FORGE_FILE_STORE_FREE_SPACE_MARGIN_BYTES: meta(with_default(env_integer(), 1024 ** 3), {
		description:
			'Free-space headroom in bytes kept beyond a declared upload, else 507 storage_full (default 1 GiB, 0 disables)'
	}),
	/** How many uploads may stream to disk at once. The rest wait their turn. */
	FUZ_FORGE_FILE_STORE_MAX_CONCURRENT_UPLOADS: meta(with_default(env_integer({ min: 1 }), 4), {
		description: 'Ceiling on concurrent streaming uploads to the file store (default 4)'
	}),
	/**
	 * The directory for facts too large to keep in the database, `~` expanded. Unset or empty,
	 * it is `facts` in the forge home (`fuz_forge_home`).
	 */
	FUZ_FORGE_FACT_STORE_PATH: meta(optional(string), {
		description: 'Override for the on-disk fact-byte store (default <FUZ_FORGE_HOME>/facts)'
	}),
	/**
	 * The directory for the bare repos the forge hosts, `~` expanded. Unset or empty, it is
	 * `repos` in the forge home. Read it through `repo_store_root`.
	 */
	FUZ_FORGE_REPO_STORE_PATH: meta(optional(string), {
		description: 'Override for the bare-git-repo store (default <FUZ_FORGE_HOME>/repos)'
	}),
	/**
	 * Admit a `seed_from` on a private host (`seed_from_host_is_private`), to mirror from a
	 * machine on your own LAN. An admin can then make the server fetch from whatever its
	 * machine can reach.
	 */
	FUZ_FORGE_SEED_FROM_ALLOW_PRIVATE_HOSTS: meta(with_default(EnvStringbool, false), {
		description:
			'Admit a seed_from upstream on a loopback, link-local, or private-range host, a stringbool (default false)'
	})
});
export type ServerEnv = Infer<typeof ServerEnv>;
