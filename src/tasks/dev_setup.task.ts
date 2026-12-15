import { default_setup_flow_logger } from '@fuzdev/fuz_app/dev/setup.ts';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import { fs } from '@fuzdev/gro/fs.ts';
import { spawn } from '@fuzdev/gro/spawn.ts';
import type { Task } from '@fuzdev/gro/task.ts';

import { run_dev_setup, to_postgres_programs } from '#lib/setup/dev_setup.ts';

export const Args = s.object({});
export type Args = s.Infer<typeof Args>;

/** `npm run dev:setup` */
export const task: Task<Args> = {
	summary: 'first-time dev setup: .env.development, the bootstrap token, the database',
	Args,
	run: async () => {
		await run_dev_setup({
			project: fs.project,
			postgres: to_postgres_programs(spawn),
			log: default_setup_flow_logger
		});
	}
};
