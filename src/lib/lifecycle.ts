/**
 * Process lifecycle for zero-downtime rolling updates.
 *
 * On SIGTERM a process first enters "draining": /healthz answers 503 to the reverse proxy's
 * health probe (requests carrying DRAIN_PROBE_HEADER) so it stops routing new requests to it,
 * and responses carry `Connection: close` so keep-alive clients reconnect to the other instance.
 * Only after DRAIN_DELAY_MS does the HTTP server stop accepting connections; in-flight requests
 * are allowed to finish.
 *
 * Other callers of /healthz and /readyz (external monitors going through the proxy, the
 * container healthcheck) keep getting the instance's real health while it drains: otherwise the
 * requests the proxy still routes here before its next probe (up to one probe interval) would
 * surface the drain to clients as 503s.
 */
export const DRAIN_PROBE_HEADER = 'x-drain-probe';

let draining = false;

export function isDraining(): boolean {
  return draining;
}

export function startDraining(): void {
  draining = true;
}

/** Test helper. */
export function resetLifecycleForTests(): void {
  draining = false;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Delay before the cluster primary re-forks a dead HTTP worker: 1 s for an isolated crash,
 * doubling for each other death in the last minute (capped at 30 s), so a worker that dies at
 * startup (bad config, missing secret, OOM) does not turn into a hot fork loop.
 * `recentDeaths` is pruned in place to the last minute and must include the current death.
 */
export function workerRestartDelay(recentDeaths: number[], now = Date.now()): number {
  while (recentDeaths.length && now - recentDeaths[0]! > 60_000) recentDeaths.shift();
  const n = Math.max(1, recentDeaths.length);
  return Math.min(30_000, 1_000 * 2 ** (n - 1));
}
