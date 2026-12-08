/**
 * A `setupFiles` entry of the `unit` and `db` projects (`vite.config.ts`):
 * turns every `Logger` off, so a run's output is the tests'. The logged-error
 * gate (`logged_error_gate.ts`) still counts an error logged at `'off'`.
 *
 * @module
 */

import { configure_log_level } from '@fuzdev/fuz_util/log.ts';

configure_log_level('off');
