/**
 * Validate every app config in APPS_DIR (default ./apps). Exit code 1 if any is invalid.
 * Secrets: by default a missing client secret env var is an error; pass --no-secrets to
 * validate files only (e.g. in CI where secrets are absent).
 */
import { resolve } from 'node:path';
import { loadAllApps } from '../config/registry.js';

const dir = resolve(process.env.APPS_DIR ?? './apps');
const noSecrets = process.argv.includes('--no-secrets');
const envSource = noSecrets
  ? (new Proxy({}, { get: () => 'x'.repeat(32) }) as NodeJS.ProcessEnv)
  : process.env;
const { apps, errors } = loadAllApps(dir, envSource);

for (const a of apps.values()) {
  const metrics = Object.keys(a.config.metrics);
  console.log(
    `✔ ${a.config.slug.padEnd(24)} ${Object.keys(a.config.plans).length} plan(s), metrics: ${metrics.join(', ') || '-'}  (${a.file})`,
  );
}
for (const e of errors) console.error(`✘ ${e.file}\n    ${e.error.split('; ').join('\n    ')}`);
console.log(`\n${apps.size} valid, ${errors.length} invalid${noSecrets ? ' (secrets not checked)' : ''}`);
process.exit(errors.length ? 1 : 0);
