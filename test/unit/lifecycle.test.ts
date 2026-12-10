import { describe, expect, it } from 'vitest';
import { workerRestartDelay } from '../../src/lib/lifecycle.js';

describe('workerRestartDelay', () => {
  it('restarts an isolated crash after 1 s', () => {
    expect(workerRestartDelay([1_000_000], 1_000_000)).toBe(1000);
  });

  it('backs off exponentially on repeated deaths, capped at 30 s', () => {
    const deaths: number[] = [];
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      deaths.push(1_000 * i);
      delays.push(workerRestartDelay(deaths, 1_000 * i));
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it('forgets deaths older than a minute (and prunes them)', () => {
    const deaths = [0, 1000, 2000, 100_000];
    expect(workerRestartDelay(deaths, 100_000)).toBe(1000);
    expect(deaths).toEqual([100_000]);
  });
});
