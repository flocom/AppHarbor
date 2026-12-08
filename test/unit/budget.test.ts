import { describe, expect, it } from 'vitest';
import { budgetToEnvFile, computeBudget } from '../../src/lib/budget.js';

const GB = 1024 ** 3;

describe('resource budget', () => {
  it('sizes services on the budget, not on host RAM (24 GB / 4 cores Ampere, 40% / 50%)', () => {
    const b = computeBudget({ hostMemBytes: 24 * GB, hostCpus: 4, memoryPercent: 40, cpuPercent: 50 });
    expect(b.BUDGET_MEM_MB).toBe(Math.floor(24 * 1024 * 0.4)); // 9830
    expect(b.BUDGET_CPU).toBe(2);
    expect(b.PG_SHARED_BUFFERS_MB).toBe(Math.floor(b.BUDGET_MEM_MB * 0.25));
    expect(b.PG_EFFECTIVE_CACHE_SIZE_MB).toBe(Math.floor(b.BUDGET_MEM_MB * 0.5));
    expect(b.REDIS_MAXMEMORY_MB).toBe(Math.floor(b.BUDGET_MEM_MB * 0.1));
    // 2 CPUs split across the blue/green app-host instances.
    expect(b.APP_HOST_INSTANCES).toBe(2);
    expect(b.APP_HOST_WORKERS).toBe(1);
    // Everything together stays within the budget (both instances running at once).
    const total =
      b.PG_SHARED_BUFFERS_MB +
      b.REDIS_MAXMEMORY_MB +
      b.APP_HOST_MAX_OLD_SPACE_MB * b.APP_HOST_WORKERS * b.APP_HOST_INSTANCES +
      b.WORKER_MAX_OLD_SPACE_MB;
    expect(total).toBeLessThan(b.BUDGET_MEM_MB);
  });

  it('scales with the percentage', () => {
    const small = computeBudget({ hostMemBytes: 24 * GB, hostCpus: 4, memoryPercent: 20, cpuPercent: 25 });
    const big = computeBudget({ hostMemBytes: 24 * GB, hostCpus: 4, memoryPercent: 40, cpuPercent: 50 });
    expect(small.PG_SHARED_BUFFERS_MB).toBeLessThan(big.PG_SHARED_BUFFERS_MB);
    expect(small.BUDGET_CPU).toBe(1);
  });

  it('applies min bounds on tiny machines and max bounds on huge ones', () => {
    const tiny = computeBudget({ hostMemBytes: 1 * GB, hostCpus: 1, memoryPercent: 10, cpuPercent: 10 });
    expect(tiny.PG_SHARED_BUFFERS_MB).toBe(32);
    expect(tiny.REDIS_MAXMEMORY_MB).toBe(32);
    expect(tiny.PG_MAX_CONNECTIONS).toBe(20);
    expect(tiny.APP_HOST_WORKERS).toBe(1);
    const huge = computeBudget({ hostMemBytes: 512 * GB, hostCpus: 80, memoryPercent: 100, cpuPercent: 100 });
    expect(huge.PG_SHARED_BUFFERS_MB).toBe(8192);
    expect(huge.PG_MAX_CONNECTIONS).toBe(200);
    expect(huge.APP_HOST_WORKERS).toBe(8);
    expect(huge.PG_POOL_MAX * (huge.APP_HOST_WORKERS * huge.APP_HOST_INSTANCES + 1)).toBeLessThan(
      huge.PG_MAX_CONNECTIONS,
    );
  });

  it('splits the HTTP share across app-host instances', () => {
    const one = computeBudget({
      hostMemBytes: 24 * GB,
      hostCpus: 4,
      memoryPercent: 40,
      cpuPercent: 100,
      appHostInstances: 1,
    });
    const two = computeBudget({ hostMemBytes: 24 * GB, hostCpus: 4, memoryPercent: 40, cpuPercent: 100 });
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
  });
});
