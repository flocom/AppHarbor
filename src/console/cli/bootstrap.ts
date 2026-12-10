/**
 * Create (or re-enable enrollment for) a console admin and print a one-time enrollment link.
 *
 *   npm run console:bootstrap -- --email you@example.com --name "Your Name"
 *   docker compose exec console node dist/console/cli/bootstrap.js --email you@example.com --name "Your Name"
 *
 * The link (https://CONSOLE_HOSTNAME/enroll#code=...) is valid 15 minutes, single use, and only
 * for that email: the browser must still pass Cloudflare Access as that email, then registers a
 * passkey. The code is 32 random bytes; only its SHA-256 is stored (Redis, 15 min TTL).
 * Running it again for an existing admin issues a new link (passkey recovery from the server shell,
 * e.g. every passkey lost): it also clears that email's failed-attempt lockout. A disabled admin is
 * refused unless --enable is given (recovery when nobody can sign in to re-enable it).
 */
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createDb } from '../../db/client.js';
import { createRedis } from '../../lib/redis.js';
import { loadConsoleEnv } from '../env.js';
import { clearFailures, createEnrollment, ENROLL_TTL_S } from '../lib/store.js';
import { displayNameSchema, emailSchema } from '../lib/validation.js';

export async function bootstrapAdmin(opts: {
  email: string;
  name: string;
  enable?: boolean;
  source?: NodeJS.ProcessEnv;
}) {
  const env = loadConsoleEnv(opts.source ?? process.env);
  const email = emailSchema.parse(opts.email);
  const name = displayNameSchema.parse(opts.name);
  const { db } = createDb(env.DATABASE_URL, 1);
  const redis = createRedis(env.REDIS_URL);
  try {
    const existing = await db
      .selectFrom('admin_users')
      .select(['id', 'disabled_at'])
      .where('email', '=', email)
      .executeTakeFirst();
    let reenabled = false;
    if (existing?.disabled_at) {
      if (!opts.enable)
        throw new Error(
          `admin ${email} is disabled; re-enable it from the console, or run again with --enable`,
        );
      await db.updateTable('admin_users').set({ disabled_at: null }).where('id', '=', existing.id).execute();
      reenabled = true;
    }
    let created = false;
    if (!existing) {
      await db.insertInto('admin_users').values({ email, display_name: name }).execute();
      created = true;
    }
    const code = await createEnrollment(redis, email, 'cli');
    // Recovery must not be blocked by an earlier lockout of this email.
    await clearFailures(redis, email);
    await db
      .insertInto('audit_log')
      .values({
        app_slug: null,
        shop_domain: null,
        actor: 'cli',
        action: created ? 'admin.bootstrap' : 'admin.bootstrap_reenroll',
        details: JSON.stringify({ email, reenabled }),
        ip: null,
      })
      .execute();
    return {
      email,
      created,
      reenabled,
      link: `${env.origin}/enroll#code=${code}`,
      code,
      ttlSeconds: ENROLL_TTL_S,
    };
  } finally {
    redis.disconnect();
    await db.destroy();
  }
}

async function main() {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, name: { type: 'string' }, enable: { type: 'boolean' } },
    strict: true,
  });
  if (!values.email) {
    console.error('usage: console:bootstrap --email you@example.com [--name "Your Name"] [--enable]');
    process.exit(2);
  }
  const res = await bootstrapAdmin({
    email: values.email,
    name: values.name ?? values.email.split('@')[0]!,
    enable: values.enable === true,
  });
  console.log(
    [
      '',
      res.created
        ? `Admin ${res.email} created.`
        : `Admin ${res.email} already exists${res.reenabled ? ' (re-enabled)' : ''}: new enrollment link issued.`,
      '',
      `One-time enrollment link (valid ${res.ttlSeconds / 60} minutes, single use, only for ${res.email}):`,
      '',
      `  ${res.link}`,
      '',
      'Open it in a browser signed in to Cloudflare Access as that email, then register a passkey.',
      'Do not share it: anyone who passes Cloudflare Access as this email could use it.',
      '',
    ].join('\n'),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`console:bootstrap failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
