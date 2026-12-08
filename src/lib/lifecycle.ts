/**
 * Process lifecycle for zero-downtime rolling updates.
 *
 * On SIGTERM a process first enters "draining": /healthz answers 503 so the reverse proxy stops
 * routing new requests to it, and responses carry `Connection: close` so keep-alive clients
 * reconnect to the other instance. Only after DRAIN_DELAY_MS does the HTTP server stop accepting
 * connections; in-flight requests are allowed to finish.
 */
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
