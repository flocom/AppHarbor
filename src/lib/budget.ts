/**
 * Resource budget: every service sizes itself on a share of the machine, never on total RAM.
 *   BUDGET_MEM = host RAM × APPHOST_MEMORY_PERCENT  (same % as the slice's MemoryMax)
 *   BUDGET_CPU = host cores × APPHOST_CPU_PERCENT   (same % as the slice's CPUQuota)
 *
 * The budget covers the whole platform running in the slice: the data services (2 PostgreSQL
 * nodes, 2 Redis nodes, 3 Sentinels, etcd, 2 HAProxy), the edge (2 Caddy proxies, 2 cloudflared),
 * the app-host colours + worker, the deployer/console, and the user apps deployed by the
 * deployer. Platform services get explicit shares; what is left is APPS_MEM_BUDGET_MB, the memory
 * the deployer may hand out to deployed apps (it refuses a deployment beyond it).
 *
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
  /** PostgreSQL nodes (Patroni primary + replica). Each node is sized identically. Default 2. */
  pgNodes?: number;
  /** Redis nodes (master + replica). Each node is sized identically. Default 2. */
  redisNodes?: number;
  /**
   * Additional memory (MB) reserved for anything else running in the slice. The deployer,
   * docker-guard, the admin console and the MCP server are already accounted for. Default 0.
   */
  extraReservedMb?: number;
}

export interface Budget {
  HOST_MEM_MB: number;
  HOST_CPUS: number;
  APPHOST_MEMORY_PERCENT: number;
  APPHOST_CPU_PERCENT: number;
  BUDGET_MEM_MB: number;
  BUDGET_CPU: number;
  /** PostgreSQL nodes and the memory allotted to EACH of them (all PG_* sizes are per node). */
  PG_NODE_COUNT: number;
  PG_NODE_MEM_MB: number;
  PG_SHARED_BUFFERS_MB: number;
  PG_EFFECTIVE_CACHE_SIZE_MB: number;
  PG_WORK_MEM_MB: number;
  PG_MAINTENANCE_WORK_MEM_MB: number;
  PG_MAX_CONNECTIONS: number;
  PG_MAX_WORKER_PROCESSES: number;
  /** Redis nodes and maxmemory of EACH node (policy noeviction). */
  REDIS_NODE_COUNT: number;
  REDIS_MAXMEMORY_MB: number;
  APP_HOST_INSTANCES: number;
  APP_HOST_WORKERS: number;
  APP_HOST_MAX_OLD_SPACE_MB: number;
  WORKER_MAX_OLD_SPACE_MB: number;
  /** Heaps of the deployer, the admin console and the MCP server (docker-guard: fixed 64 MB). */
  DEPLOYER_MAX_OLD_SPACE_MB: number;
  CONSOLE_MAX_OLD_SPACE_MB: number;
  MCP_MAX_OLD_SPACE_MB: number;
  PG_POOL_MAX: number;
  UV_THREADPOOL_SIZE: number;
  /** Everything reserved for platform services (data, edge, app-host, deployer, slack). */
  PLATFORM_MEM_MB: number;
  /** Memory left for user apps deployed by the deployer (never negative). */
  APPS_MEM_BUDGET_MB: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const MB = 1024 * 1024;

/**
 * Fixed reservations (MB) of the small platform services, measured RSS with headroom:
 * etcd (single member, small keyspace), 2 × HAProxy, 3 × Redis Sentinel, 2 × Caddy, 2 × cloudflared.
 */
export const FIXED_SERVICES_MB = {
  etcd: 96,
  haproxy: 2 * 32,
  sentinels: 3 * 16,
  proxies: 2 * 48,
  cloudflared: 2 * 48,
} as const;
/** Patroni (Python) per PostgreSQL node, on top of the PostgreSQL allotment. */
const PATRONI_OVERHEAD_MB = 64;
/** Non-heap memory of a Node.js process (code, buffers, native). */
const NODE_BASE_MB = 48;
/** Heap of docker-guard (fixed in docker/entrypoint-node.sh). */
export const DOCKER_GUARD_HEAP_MB = 64;

export function computeBudget(input: BudgetInput): Budget {
  if (!(input.hostMemBytes > 0) || !(input.hostCpus > 0)) throw new Error('host resources must be positive');
  if (!(input.memoryPercent > 0 && input.memoryPercent <= 100))
    throw new Error('memoryPercent must be in (0,100]');
  if (!(input.cpuPercent > 0 && input.cpuPercent <= 100)) throw new Error('cpuPercent must be in (0,100]');

  const hostMemMb = Math.floor(input.hostMemBytes / MB);
  const budgetMem = Math.floor((hostMemMb * input.memoryPercent) / 100);
  const budgetCpu = Math.round(((input.hostCpus * input.cpuPercent) / 100) * 100) / 100;

  // PostgreSQL: each node (primary AND replica: the replica must be able to take over with the
  // same caches) gets ~12% of the budget; inside a node ~30% shared_buffers, the planner assumes
  // ~75% is cached, work_mem spreads 25% over the connections.
  const pgNodes = clamp(Math.floor(input.pgNodes ?? 2), 1, 3);
  const pgNodeMem = clamp(Math.floor(budgetMem * 0.12), 192, 12288);
  const sharedBuffers = clamp(Math.floor(pgNodeMem * 0.3), 32, 8192);
  const effectiveCache = clamp(Math.floor(pgNodeMem * 0.75), 64, 24576);
  // Connections are shared by the app-host, the worker and every per-app database.
  const maxConnections = clamp(Math.floor(budgetMem / 32), 50, 400);
  const workMem = clamp(Math.floor((pgNodeMem * 0.25) / maxConnections), 1, 64);
  const maintenanceWorkMem = clamp(Math.floor(pgNodeMem * 0.1), 16, 1024);
  const pgWorkers = clamp(Math.ceil(budgetCpu), 2, 8);

  // Redis: each node ~4% of the budget (noeviction: usage counters must never be evicted).
  // Reserved: maxmemory + 50% for the copy-on-write of AOF rewrites / RDB saves and buffers.
  const redisNodes = clamp(Math.floor(input.redisNodes ?? 2), 1, 3);
  const redisMax = clamp(Math.floor(budgetMem * 0.04), 32, 4096);
  const redisReserved = Math.ceil(redisMax * 1.5) + 16;

  // Node: HTTP workers by CPU budget, split across the app-host instances (blue/green);
  // ~15% of the budget for the platform's own Node processes (app-host 75%, worker 25%).
  const instances = clamp(Math.floor(input.appHostInstances ?? 2), 1, 4);
  const workers = clamp(Math.floor(budgetCpu / instances), 1, 8);
  const httpProcs = workers * instances;
  const nodeShare = budgetMem * 0.15;
  const appHostHeap = clamp(Math.floor((nodeShare * 0.75) / httpProcs), 64, 2048);
  const workerHeap = clamp(Math.floor(nodeShare * 0.25), 64, 1024);
  // The platform's own pools may use ~30% of max_connections; the rest is for per-app databases,
  // replication and maintenance sessions.
  const poolMax = clamp(Math.floor((maxConnections * 0.3) / (httpProcs + 1)), 2, 20);

  const fixed = Object.values(FIXED_SERVICES_MB).reduce((a, b) => a + b, 0);
  // Deployer (builds stream tarballs, never buffers them), admin console (low traffic), MCP
  // server (low traffic) and docker-guard: four more Node processes.
  const deployerHeap = clamp(Math.floor(budgetMem * 0.05), 128, 256);
  const consoleHeap = clamp(Math.floor(budgetMem * 0.03), 96, 128);
  const mcpHeap = clamp(Math.floor(budgetMem * 0.03), 96, 128);
  const controlPlane = deployerHeap + consoleHeap + mcpHeap + DOCKER_GUARD_HEAP_MB + 4 * NODE_BASE_MB;
  const extra = Math.max(0, Math.floor(input.extraReservedMb ?? 0));
  const slack = Math.floor(budgetMem * 0.05); // page cache / OS headroom inside the slice
  const platform =
    pgNodes * (pgNodeMem + PATRONI_OVERHEAD_MB) +
    redisNodes * redisReserved +
    appHostHeap * httpProcs +
    workerHeap +
    (httpProcs + 1) * NODE_BASE_MB +
    fixed +
    controlPlane +
    extra +
    slack;

  return {
    HOST_MEM_MB: hostMemMb,
    HOST_CPUS: input.hostCpus,
    APPHOST_MEMORY_PERCENT: input.memoryPercent,
    APPHOST_CPU_PERCENT: input.cpuPercent,
    BUDGET_MEM_MB: budgetMem,
    BUDGET_CPU: budgetCpu,
    PG_NODE_COUNT: pgNodes,
    PG_NODE_MEM_MB: pgNodeMem,
    PG_SHARED_BUFFERS_MB: sharedBuffers,
    PG_EFFECTIVE_CACHE_SIZE_MB: effectiveCache,
    PG_WORK_MEM_MB: workMem,
    PG_MAINTENANCE_WORK_MEM_MB: maintenanceWorkMem,
    PG_MAX_CONNECTIONS: maxConnections,
    PG_MAX_WORKER_PROCESSES: pgWorkers,
    REDIS_NODE_COUNT: redisNodes,
    REDIS_MAXMEMORY_MB: redisMax,
    APP_HOST_INSTANCES: instances,
    APP_HOST_WORKERS: workers,
    APP_HOST_MAX_OLD_SPACE_MB: appHostHeap,
    WORKER_MAX_OLD_SPACE_MB: workerHeap,
    DEPLOYER_MAX_OLD_SPACE_MB: deployerHeap,
    CONSOLE_MAX_OLD_SPACE_MB: consoleHeap,
    MCP_MAX_OLD_SPACE_MB: mcpHeap,
    PG_POOL_MAX: poolMax,
    UV_THREADPOOL_SIZE: clamp(Math.ceil(budgetCpu) * 2, 4, 16),
    PLATFORM_MEM_MB: platform,
    APPS_MEM_BUDGET_MB: Math.max(0, budgetMem - platform),
  };
}

export function budgetToEnvFile(b: Budget): string {
  return (
    Object.entries(b)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n'
  );
}

/**
 * Non-secret connection facts published next to the budget (budget.env is read by the deployer
 * and the console, and takes precedence over their environment there). Secrets (the
 * platform_admin password, the Redis password) never go into this shared file: they stay in the
 * services' own environment.
 */
export function platformFactsEnv(env: Record<string, string | undefined>): string {
  const redisNodes = env.REDIS_NODES ?? 'redis:6381,redis:6382';
  if (!/^[A-Za-z0-9.-]+:\d{1,5}(,[A-Za-z0-9.-]+:\d{1,5})*$/.test(redisNodes)) {
    throw new Error('REDIS_NODES must be a comma-separated list of host:port');
  }
  return [
    `REDIS_NODES=${redisNodes}`,
    'PG_PRIMARY_HOST=pg',
    'PG_PRIMARY_PORT=5432',
    'PG_REPLICA_HOST=pg-replica',
    'PG_REPLICA_PORT=5433',
    'PG_PLATFORM_ADMIN_USER=platform_admin',
    'PG_APPS_GROUP_ROLE=appharbor_apps',
    '',
  ].join('\n');
}
