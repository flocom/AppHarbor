import { pino, type Logger } from 'pino';

/**
 * Structured JSON logger. Every request/job logger is a child carrying `slug` and `shop`
 * so each line can be filtered by app and store.
 */
export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: process.env.SERVICE_NAME ?? 'app-host' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'accessToken',
      'refreshToken',
      'access_token',
      'refresh_token',
      'client_secret',
      'req.headers.authorization',
      '*.accessToken',
      '*.refreshToken',
    ],
    censor: '[redacted]',
  },
  formatters: { level: (label) => ({ level: label }) },
});

export function scoped(
  slug: string | null,
  shop: string | null,
  extra: Record<string, unknown> = {},
): Logger {
  return logger.child({ slug, shop, ...extra });
}

export type { Logger };
