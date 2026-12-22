/**
 * The WebSocket upgrade probe the suites that refuse one share: a raw upgrade
 * request, and the refusal it is expected to answer.
 *
 * @module
 */

import { request as http_request } from 'node:http';

import type { BackendConfig } from '@fuzdev/fuz_app/testing/cross_backend/backend_config.ts';
import { RAW_WS_UPGRADE_HEADERS } from '@fuzdev/fuz_app/testing/transports/ws_raw_client.ts';

/**
 * Upper bound on one upgrade probe. A gate that neither answers nor upgrades
 * is the failure this suite exists to catch, and without a bound it surfaces as
 * vitest's bare "test timed out" with no clue which request hung — so the
 * helper fails with its own message instead. Well clear of the handful of
 * milliseconds a local upgrade takes, well under the 5 s default.
 */
const UPGRADE_PROBE_TIMEOUT = 4_000;

/** Outcome of an upgrade attempt: admitted (`101`) or refused with a body. */
export type UpgradeOutcome =
	| { upgraded: true }
	| { upgraded: false; status: number; content_type: string | undefined; body: unknown };

/**
 * The refusal outcome a case expects: `status` with the JSON `body` where the
 * backend sends a refused upgrade's body, else the same with an empty body.
 */
export const to_refusal = (config: BackendConfig, status: number, body: unknown): UpgradeOutcome =>
	config.capabilities.ws_refusal_body
		? { upgraded: false, status, content_type: 'application/json', body }
		: { upgraded: false, status, content_type: 'application/json', body: '' };

/**
 * Attempt a WebSocket upgrade carrying `auth_headers`.
 *
 * `origin` is explicit rather than defaulted because it selects the credential
 * channel: a session cookie is the browser channel and must carry an
 * allowlisted `Origin`, while a bearer token must carry **none** (the auth
 * middleware discards bearer credentials when an Origin/Referer is present, so
 * the token has to look like a non-browser caller to be seen at all).
 *
 * Built on `node:http` because undici's `fetch` refuses client-set
 * `Connection` / `Upgrade` headers.
 *
 * Resolves `{upgraded: true}` on `101` — the socket is destroyed immediately,
 * the control only needs to know the gate admitted it — or the refusal's
 * status, content type, and parsed JSON body.
 */
export const probe_ws_upgrade = (
	config: BackendConfig,
	options: { auth_headers: Record<string, string>; origin: string | null }
): Promise<UpgradeOutcome> =>
	new Promise((resolve, reject) => {
		const { auth_headers, origin } = options;
		const url = new URL(`${config.base_url}${config.ws_path}`);
		const req = http_request(
			{
				hostname: url.hostname,
				port: url.port,
				path: url.pathname,
				method: 'GET',
				headers: {
					...auth_headers,
					...(origin === null ? {} : { Origin: origin }),
					...RAW_WS_UPGRADE_HEADERS
				}
			},
			(res) => {
				const chunks: Array<Buffer> = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8');
					let body: unknown;
					try {
						body = JSON.parse(raw);
					} catch {
						body = raw;
					}
					settle({
						upgraded: false,
						status: res.statusCode ?? 0,
						content_type: res.headers['content-type'],
						body
					});
				});
			}
		);
		const timer = setTimeout(() => {
			req.destroy();
			reject(
				new Error(
					`WS upgrade probe to ${url.pathname} neither answered nor upgraded within ` +
						`${UPGRADE_PROBE_TIMEOUT}ms`
				)
			);
		}, UPGRADE_PROBE_TIMEOUT);
		const settle = (outcome: UpgradeOutcome): void => {
			clearTimeout(timer);
			resolve(outcome);
		};
		req.on('upgrade', (_res, socket) => {
			socket.destroy();
			settle({ upgraded: true });
		});
		req.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		req.end();
	});
