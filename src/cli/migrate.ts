import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { createDb } from '../db/client.js';
import { migrate } from '../db/migrate.js';
import { logger } from '../lib/logger.js';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
const { pool, db } = createDb(env().DATABASE_URL, 1);
migrate(pool, dir)
  .then((applied) => logger.info({ applied }, applied.length ? 'migrations applied' : 'database up to date'))
  .catch((e) => {
    logger.fatal({ err: (e as Error).message }, 'migration failed');
    process.exitCode = 1;
  })
  .finally(() => void db.destroy());
