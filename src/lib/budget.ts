/**
 * Resource budget: every service sizes itself on a share of the machine, never on total RAM.
 *   BUDGET_MEM = host RAM × APPHOST_MEMORY_PERCENT  (same % as the slice's MemoryMax)
 *   BUDGET_CPU = host cores × APPHOST_CPU_PERCENT   (same % as the slice's CPUQuota)
 * Pure function: unit tested, used by the `budget` init container and logged at startup.
 */
export interface BudgetInput {
  hostMemBytes: number;
  hostCpus: number;
  memoryPercent: number; // e.g. 40
  cpuPercent: number; // e.g. 50
  /**
   * Number of app-host containers running side by side (blue/green for zero-downtime updates).
   * The HTTP share of the budget is split between them. Default 2.
   */
  appHostInstances?: number;
}

export interface Budget {
  HOST_MEM_MB: number;
  HOST_CPUS: number;
  APPHOST_MEMORY_PERCENT: number;
  APPHOST_CPU_PERCENT: number;
  BUDGET_MEM_MB: number;
  BUDGET_CPU: number;
  PG_SHARED_BUFFERS_MB: number;
  PG_EFFECTIVE_CACHE_SIZE_MB: number;
  PG_WORK_MEM_MB: number;
  PG_MAINTENANCE_WORK_MEM_MB: number;
  PG_MAX_CONNECTIONS: number;
  PG_MAX_WORKER_PROCESSES: number;
  REDIS_MAXMEMORY_MB: number;
  APP_HOST_INSTANCES: number;
  APP_HOST_WORKERS: number;
  APP_HOST_MAX_OLD_SPACE_MB: number;
  WORKER_MAX_OLD_SPACE_MB: number;
  PG_POOL_MAX: number;
  UV_THREADPOOL_SIZE: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const MB = 1024 * 1024;

export function computeBudget(input: BudgetInput): Budget {
  if (!(input.hostMemBytes > 0) || !(input.hostCpus > 0)) throw new Error('host resources must be positive');
  if (!(input.memoryPercent > 0 && input.memoryPercent <= 100))
    throw new Error('memoryPercent must be in (0,100]');
  if (!(input.cpuPercent > 0 && input.cpuPercent <= 100)) throw new Error('cpuPercent must be in (0,100]');

  const hostMemMb = Math.floor(input.hostMemBytes / MB);
  const budgetMem = Math.floor((hostMemMb * input.memoryPercent) / 100);
  const budgetCpu = Math.round(((input.hostCpus * input.cpuPercent) / 100) * 100) / 100;

  // Postgres: ~25% shared_buffers, ~50% effective_cache_size, proportional rest, bounded.
  const sharedBuffers = clamp(Math.floor(budgetMem * 0.25), 32, 8192);
  const effectiveCache = clamp(Math.floor(budgetMem * 0.5), 64, 24576);
  const maxConnections = clamp(Math.floor(budgetMem / 32), 20, 200);
  const workMem = clamp(Math.floor((budgetMem * 0.25) / maxConnections), 1, 64);
  const maintenanceWorkMem = clamp(Math.floor(budgetMem * 0.05), 16, 1024);
  const pgWorkers = clamp(Math.ceil(budgetCpu), 2, 8);

  // Redis: ~10%, noeviction (usage counters must never be evicted).
  const redisMax = clamp(Math.floor(budgetMem * 0.1), 32, 4096);

  // Node: HTTP workers by CPU budget, split across the app-host instances (blue/green);
  // heap is a share of the budget split across every HTTP process.
  const instances = clamp(Math.floor(input.appHostInstances ?? 2), 1, 4);
  const workers = clamp(Math.floor(budgetCpu / instances), 1, 8);
  const httpProcs = workers * instances;
  const nodeShare = budgetMem * 0.4; // app-host 30% + worker 10%, the rest is Postgres/Redis/OS slack
  const appHostHeap = clamp(Math.floor((nodeShare * 0.75) / httpProcs), 64, 2048);
  const workerHeap = clamp(Math.floor(nodeShare * 0.25), 64, 1024);
  // Keep total pool connections well under max_connections (every HTTP process + worker).
  const poolMax = clamp(Math.floor((maxConnections * 0.6) / (httpProcs + 1)), 2, 20);

  return {
    HOST_MEM_MB: hostMemMb,
    HOST_CPUS: input.hostCpus,
    APPHOST_MEMORY_PERCENT: input.memoryPercent,
    APPHOST_CPU_PERCENT: input.cpuPercent,
    BUDGET_MEM_MB: budgetMem,
    BUDGET_CPU: budgetCpu,
    PG_SHARED_BUFFERS_MB: sharedBuffers,
    PG_EFFECTIVE_CACHE_SIZE_MB: effectiveCache,
    PG_WORK_MEM_MB: workMem,
    PG_MAINTENANCE_WORK_MEM_MB: maintenanceWorkMem,
    PG_MAX_CONNECTIONS: maxConnections,
    PG_MAX_WORKER_PROCESSES: pgWorkers,
    REDIS_MAXMEMORY_MB: redisMax,
    APP_HOST_INSTANCES: instances,
    APP_HOST_WORKERS: workers,
    APP_HOST_MAX_OLD_SPACE_MB: appHostHeap,
    WORKER_MAX_OLD_SPACE_MB: workerHeap,
    PG_POOL_MAX: poolMax,
    UV_THREADPOOL_SIZE: clamp(Math.ceil(budgetCpu) * 2, 4, 16),
  };
}

export function budgetToEnvFile(b: Budget): string {
  return (
    Object.entries(b)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n'
  );
}
