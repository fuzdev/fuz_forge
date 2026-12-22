/**
 * The forge's own nginx `location` blocks, written once for `zap.ts` (Debian) and
 * `zap.forge2.ts` (Alpine) so that their server blocks can't drift apart.
 *
 * @module
 */

import { limit_conn_directives } from '@fuzdev/zap/recipe_nginx.ts';

/**
 * The site recipe's default connection caps, which it also writes in `/api`, `/health`, and
 * `/ready`, at the location indent.
 */
const LIMIT_CONN = limit_conn_directives()
	.map((directive) => `        ${directive}`)
	.join('\n');

/**
 * The file store's upload cap on a deployed host, in bytes. nginx takes it from the location
 * block, and the backend from `FUZ_FORGE_FILE_STORE_MAX_BYTES`, which both deploy configs set
 * to it, so the two refuse at the same size.
 */
export const FORGE_FILE_STORE_MAX_BYTES = 900 * 1024 * 1024;

/**
 * The `extra_locations` text for zap's `debian_nginx_spa_site` and `alpine_nginx_spa_site`: a
 * 404 for the loopback-only `/internal`, the file store, and git over HTTP. `{{port}}` is left
 * for zap to fill in.
 *
 * The file store and git blocks have no `limit_req`, and `/api`'s doesn't reach them, since
 * nginx picks both over `location /api`. What bounds them is their body caps, the connection
 * caps, and the daemon's auth.
 *
 * None of the blocks may set `add_header`. nginx gives a block that sets one none of the
 * server's, which would drop the security headers there.
 *
 * @returns text indented for the server block, with no blank line at either end
 */
export const forge_nginx_locations = (): string =>
	`    # /internal/* is loopback-only on the daemon (post-receive callback,
    # repo-config lookup, etc.) — the daemon already gates on the raw TCP
    # connection IP, but the public listener should never forward these
    # paths at all. Explicit 404 here is the load-bearing layer; the
    # code-side check is defense-in-depth.
    location ~ ^/internal(/|$) {
        return 404;
    }

    # File store API — forwards Authorization header for bearer auth from CLI.
    # \`^~\`: the longest matching prefix, and nginx skips the regex locations,
    # so neither /api's rate limit nor the git route applies to file-store paths.
    location ^~ /api/fuz_forge/files {
        proxy_pass http://127.0.0.1:{{port}};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Authorization $http_authorization;
${LIMIT_CONN}

        # Large uploads, capped at the backend's FUZ_FORGE_FILE_STORE_MAX_BYTES
        client_max_body_size ${FORGE_FILE_STORE_MAX_BYTES};

        # Streamed, not spooled: buffered, nginx would write a whole anonymous body to
        # disk before the daemon checked its credential and its free space. A refusal
        # sent before the body is read can reach the client as a 502 instead.
        proxy_request_buffering off;
    }

    # Forge smart-HTTP — \`/<org>/<repo>.git/*\` paths go to the daemon's git
    # http-backend handler. The slug is exactly two segments, as the daemon's
    # route takes it. Preserves Authorization header for HTTP Basic auth (the
    # password is an API token; the username is ignored but must be non-empty).
    # Push/clone bodies can be large and slow — turn off buffering and
    # raise timeouts.
    location ~ ^/[^/]+/[^/]+\\.git/ {
        proxy_pass http://127.0.0.1:{{port}};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Authorization $http_authorization;
${LIMIT_CONN}

        client_max_body_size 5g;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }`;
