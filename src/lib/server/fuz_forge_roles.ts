import { create_role_registry, type RoleRegistry } from '@fuzdev/fuz_app/auth/role_schema.ts';

/** Builtin-only (`admin` / `keeper`) role registry; the forge defines no custom roles. */
export const fuz_forge_roles: RoleRegistry = create_role_registry([]);
