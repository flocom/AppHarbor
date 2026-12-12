import { describe, expect, it } from 'vitest';
import {
  budgetToEnvFile,
  computeBudget,
  DOCKER_GUARD_HEAP_MB,
  FIXED_SERVICES_MB,
  platformFactsEnv,
} from '../../src/lib/budget.js';

const GB = 1024 ** 3;
const REF = { hostMemBytes: 24 * GB, hostCpus: 4, memoryPercent: 40, cpuPercent: 50 };

describe('resource budget', () => {
  it('sizes services on the budget, not on host RAM (24 GB / 4 cores Ampere, 40% / 50%)', () => {
    const b = computeBudget(REF);
    expect(b.BUDGET_MEM_MB).toBe(Math.floor(24 * 1024 * 0.4)); // 9830
    expect(b.BUDGET_CPU).toBe(2);
    expect(b.PG_NODE_COUNT).toBe(2);
    expect(b.REDIS_NODE_COUNT).toBe(2);
    expect(b.PG_NODE_MEM_MB).toBe(Math.floor(b.BUDGET_MEM_MB * 0.12));
    expect(b.PG_SHARED_BUFFERS_MB).toBe(Math.floor(b.PG_NODE_MEM_MB * 0.3));
    expect(b.PG_EFFECTIVE_CACHE_SIZE_MB).toBe(Math.floor(b.PG_NODE_MEM_MB * 0.75));
    expect(b.REDIS_MAXMEMORY_MB).toBe(Math.floor(b.BUDGET_MEM_MB * 0.04));
    expect(b.APP_HOST_INSTANCES).toBe(2);
    expect(b.APP_HOST_WORKERS).toBe(1);
    // Platform + apps == budget, and apps keep a meaningful share on the reference host.
    expect(b.PLATFORM_MEM_MB + b.APPS_MEM_BUDGET_MB).toBe(b.BUDGET_MEM_MB);
    expect(b.APPS_MEM_BUDGET_MB).toBeGreaterThan(b.BUDGET_MEM_MB * 0.25);
  });

  it('accounts for every platform service in PLATFORM_MEM_MB', () => {
    const b = computeBudget(REF);
    const fixed = Object.values(FIXED_SERVICES_MB).reduce((a, c) => a + c, 0);
    const lowerBound =
      b.PG_NODE_COUNT * b.PG_NODE_MEM_MB +
      b.REDIS_NODE_COUNT * b.REDIS_MAXMEMORY_MB +
      b.APP_HOST_MAX_OLD_SPACE_MB * b.APP_HOST_WORKERS * b.APP_HOST_INSTANCES +
      b.WORKER_MAX_OLD_SPACE_MB +
      fixed;
    expect(b.PLATFORM_MEM_MB).toBeGreaterThan(lowerBound);
    // A third PG node costs exactly one more node allotment (+ Patroni overhead).
    const three = computeBudget({ ...REF, pgNodes: 3 });
    expect(three.PLATFORM_MEM_MB - b.PLATFORM_MEM_MB).toBe(b.PG_NODE_MEM_MB + 64);
    expect(three.APPS_MEM_BUDGET_MB).toBe(b.APPS_MEM_BUDGET_MB - (b.PG_NODE_MEM_MB + 64));
    // The control plane (deployer, console, MCP server, docker-guard) is accounted for: heaps +
    // Node base.
    expect(b.DEPLOYER_MAX_OLD_SPACE_MB).toBe(256);
    expect(b.CONSOLE_MAX_OLD_SPACE_MB).toBe(128);
    expect(b.MCP_MAX_OLD_SPACE_MB).toBe(128);
    const control =
      b.DEPLOYER_MAX_OLD_SPACE_MB +
      b.CONSOLE_MAX_OLD_SPACE_MB +
      b.MCP_MAX_OLD_SPACE_MB +
      DOCKER_GUARD_HEAP_MB +
      4 * 48;
    expect(b.PLATFORM_MEM_MB).toBeGreaterThan(lowerBound + control);
    // An extra reservation (other things in the slice) comes out of the apps' share.
    const extra = computeBudget({ ...REF, extraReservedMb: 256 });
    expect(b.APPS_MEM_BUDGET_MB - extra.APPS_MEM_BUDGET_MB).toBe(256);
    // Small hosts get smaller control-plane heaps.
    const small = computeBudget({ hostMemBytes: 4 * GB, hostCpus: 2, memoryPercent: 40, cpuPercent: 50 });
    expect(small.DEPLOYER_MAX_OLD_SPACE_MB).toBe(128);
    expect(small.CONSOLE_MAX_OLD_SPACE_MB).toBe(96);
    expect(small.MCP_MAX_OLD_SPACE_MB).toBe(96);
  });

  it('never returns a negative app budget', () => {
    const tiny = computeBudget({ hostMemBytes: 1 * GB, hostCpus: 1, memoryPercent: 10, cpuPercent: 10 });
    expect(tiny.APPS_MEM_BUDGET_MB).toBe(0);
  });

  it('scales with the percentage', () => {
    const small = computeBudget({ ...REF, memoryPercent: 20, cpuPercent: 25 });
    const big = computeBudget(REF);
    expect(small.PG_SHARED_BUFFERS_MB).toBeLessThan(big.PG_SHARED_BUFFERS_MB);
    expect(small.APPS_MEM_BUDGET_MB).toBeLessThan(big.APPS_MEM_BUDGET_MB);
    expect(small.BUDGET_CPU).toBe(1);
  });

  it('applies min bounds on tiny machines and max bounds on huge ones', () => {
    const tiny = computeBudget({ hostMemBytes: 1 * GB, hostCpus: 1, memoryPercent: 10, cpuPercent: 10 });
    expect(tiny.PG_NODE_MEM_MB).toBe(192);
    expect(tiny.PG_SHARED_BUFFERS_MB).toBe(57);
    expect(tiny.REDIS_MAXMEMORY_MB).toBe(32);
    expect(tiny.PG_MAX_CONNECTIONS).toBe(50);
    expect(tiny.APP_HOST_WORKERS).toBe(1);
    const huge = computeBudget({ hostMemBytes: 512 * GB, hostCpus: 80, memoryPercent: 100, cpuPercent: 100 });
    expect(huge.PG_SHARED_BUFFERS_MB).toBe(3686);
    expect(huge.PG_MAX_CONNECTIONS).toBe(400);
    expect(huge.APP_HOST_WORKERS).toBe(8);
    // Platform pools stay well under max_connections (room for per-app databases + replication).
    expect(huge.PG_POOL_MAX * (huge.APP_HOST_WORKERS * huge.APP_HOST_INSTANCES + 1)).toBeLessThanOrEqual(
      huge.PG_MAX_CONNECTIONS * 0.3,
    );
  });

  it('splits the HTTP share across app-host instances', () => {
    const one = computeBudget({ ...REF, cpuPercent: 100, appHostInstances: 1 });
    const two = computeBudget({ ...REF, cpuPercent: 100 });
    expect(one.APP_HOST_WORKERS).toBe(4);
    expect(two.APP_HOST_WORKERS).toBe(2);
    expect(two.APP_HOST_MAX_OLD_SPACE_MB).toBe(one.APP_HOST_MAX_OLD_SPACE_MB);
    expect(two.PG_POOL_MAX * (2 * 2 + 1)).toBeLessThan(two.PG_MAX_CONNECTIONS);
  });

  it('validates input and renders an env file', () => {
    expect(() =>
      computeBudget({ hostMemBytes: GB, hostCpus: 1, memoryPercent: 0, cpuPercent: 50 }),
    ).toThrow();
    expect(() =>
      computeBudget({ hostMemBytes: GB, hostCpus: 1, memoryPercent: 40, cpuPercent: 150 }),
    ).toThrow();
    const env = budgetToEnvFile(
      computeBudget({ hostMemBytes: 8 * GB, hostCpus: 2, memoryPercent: 40, cpuPercent: 50 }),
    );
    expect(env).toMatch(/^BUDGET_MEM_MB=3276$/m);
    expect(env).toMatch(/^REDIS_MAXMEMORY_MB=\d+$/m);
    expect(env).toMatch(/^APPS_MEM_BUDGET_MB=\d+$/m);
    expect(env).toMatch(/^PG_NODE_COUNT=2$/m);
  });

  it('publishes non-secret platform facts and rejects malformed node lists', () => {
    const facts = platformFactsEnv({});
    expect(facts).toMatch(/^REDIS_NODES=redis:6381,redis:6382$/m);
    expect(facts).toMatch(/^PG_PRIMARY_HOST=pg$/m);
    expect(facts).toMatch(/^PG_PLATFORM_ADMIN_USER=platform_admin$/m);
    expect(facts).not.toMatch(/PASSWORD/);
    expect(platformFactsEnv({ REDIS_NODES: 'a:1,b.c:6379' })).toMatch(/^REDIS_NODES=a:1,b.c:6379$/m);
    expect(() => platformFactsEnv({ REDIS_NODES: 'redis:6381\nEVIL=1' })).toThrow();
  });
});
