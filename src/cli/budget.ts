/**
 * Computes the resource budget from the HOST (inside a container /proc/meminfo and the CPU
 * count reflect the host, since containers have no fixed limits — the cap is the systemd slice).
 * Usage: node dist/cli/budget.js [--out /run/budget/budget.env]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { computeBudget, budgetToEnvFile, platformFactsEnv } from '../lib/budget.js';
import { logger } from '../lib/logger.js';

function hostMemBytes(): number {
  try {
    const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {
    /* not linux */
  }
  return Number(process.env.HOST_MEM_BYTES ?? 0) || 4 * 1024 ** 3;
}

const pct = (name: string, def: number) => {
  const v = Number(process.env[name] ?? def);
  if (!Number.isFinite(v) || v <= 0 || v > 100) throw new Error(`${name} must be a percentage in (0,100]`);
  return v;
};

const budget = computeBudget({
  hostMemBytes: Number(process.env.HOST_MEM_BYTES_OVERRIDE ?? 0) || hostMemBytes(),
  hostCpus: Number(process.env.HOST_CPUS_OVERRIDE ?? 0) || availableParallelism(),
  memoryPercent: pct('APPHOST_MEMORY_PERCENT', 40),
  cpuPercent: pct('APPHOST_CPU_PERCENT', 50),
  appHostInstances: Number(process.env.APP_HOST_INSTANCES ?? 2) || 2,
  pgNodes: Number(process.env.PG_NODE_COUNT ?? 2) || 2,
  redisNodes: Number(process.env.REDIS_NODE_COUNT ?? 2) || 2,
  extraReservedMb: Number(process.env.PLATFORM_EXTRA_RESERVED_MB ?? 0) || 0,
});

const outIdx = process.argv.indexOf('--out');
const out = outIdx > 0 ? process.argv[outIdx + 1] : undefined;
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, budgetToEnvFile(budget) + platformFactsEnv(process.env));
}
logger.info({ budget, out: out ?? null }, 'resource budget computed');
if (!out) process.stdout.write(budgetToEnvFile(budget) + platformFactsEnv(process.env));
