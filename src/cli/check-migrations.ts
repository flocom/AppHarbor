/**
 * CI guard: fails when a migration contains a destructive change that is not explicitly marked
 * as a contract step (see src/lib/migration-guard.ts and README "Database migrations").
 * Usage: tsx src/cli/check-migrations.ts [migrations dir]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkMigration } from '../lib/migration-guard.js';

const dir = resolve(process.argv[2] ?? 'migrations');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
let failed = 0;
for (const f of files) {
  for (const issue of checkMigration(f, readFileSync(join(dir, f), 'utf8'))) {
    failed++;
    process.stderr.write(`${issue.file}:${issue.line}: ${issue.reason}: ${issue.statement}\n`);
  }
}
if (failed) {
  process.stderr.write(
    `\n${failed} unsafe migration statement(s). The previous version keeps running during a ` +
      'zero-downtime update: add new things first, remove old ones in a later release, and mark ' +
      'that later migration with "-- appharbor:contract <reason>".\n',
  );
  process.exit(1);
}
process.stdout.write(`${files.length} migration(s) checked: all safe for zero-downtime updates.\n`);
