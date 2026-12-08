/**
 * HTTP health probe of an app container, run by the deployer (not Docker HEALTHCHECK: app images
 * may not ship curl/wget). Any response with status < 500 counts as healthy: Shopify apps answer
 * 302/401/404 on most paths when no shop session is present.
 */
import http from 'node:http';

export interface ProbeTarget {
  ip: string;
  port: number;
  hostname: string;
  path: string;
}

/** Returns the HTTP status, or null on connection error / timeout. */
export type Prober = (t: ProbeTarget, timeoutMs: number) => Promise<number | null>;

export const httpProber: Prober = (t, timeoutMs) =>
  new Promise((resolve) => {
    const req = http.request(
      {
        host: t.ip,
        port: t.port,
        path: t.path,
        method: 'GET',
        headers: {
          Host: t.hostname,
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': t.hostname,
          'User-Agent': 'appharbor-healthcheck',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? null);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });

export const isHealthyStatus = (s: number | null): boolean => s !== null && s >= 100 && s < 500;
