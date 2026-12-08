import { z } from 'zod';

/**
 * Schema of one app declaration: apps/<slug>.json or apps/<slug>.yaml.
 * Secrets are NEVER in the file: `client_secret_env` names the env var holding it.
 */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const API_VERSION_RE = /^\d{4}-(01|04|07|10)$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

export const MetricSchema = z.strictObject({
  label: z.string().min(1).max(80).optional(),
  /** When the counter resets. Monthly = calendar month (UTC). */
  reset: z.enum(['daily', 'monthly', 'never']).default('monthly'),
  /** Upper bound on one event's `count` in an ingestion batch (anti-abuse). */
  max_increment: z.number().int().positive().max(1_000_000).default(1000),
});

export const PlanSchema = z.strictObject({
  label: z.string().min(1).max(80).optional(),
  /**
   * How this plan is recognised from Shopify App Pricing:
   *  - `shopify_plan_names`: AppSubscription.name values (GraphQL, case-insensitive)
   *  - `shopify_plan_handles`: `plan_handle` from the app_subscriptions/update webhook
   * The default plan (no active subscription) typically leaves both empty.
   */
  shopify_plan_names: z.array(z.string().min(1)).default([]),
  shopify_plan_handles: z.array(z.string().min(1)).default([]),
  /**
   * Limits for this plan. Keys that match a declared metric are enforced quotas
   * (null = unlimited); other keys are static limits exposed to the front (e.g. products: 25).
   */
  limits: z.record(z.string().regex(KEY_RE), z.number().int().nonnegative().nullable()).default({}),
});

export const ExceedActionSchema = z.enum(['metafield', 'banner', 'log']);

export const AppConfigSchema = z
  .strictObject({
    $schema: z.string().optional(),
    slug: z.string().regex(SLUG_RE, 'slug must be lowercase letters, digits and dashes (max 40)'),
    name: z.string().min(1).max(120),
    client_id: z.string().min(8).max(128),
    client_secret_env: z.string().regex(ENV_NAME_RE, 'client_secret_env must be an UPPER_SNAKE env var name'),
    /** App handle used in https://admin.shopify.com/store/{store}/charges/{app_handle}/pricing_plans */
    app_handle: z.string().regex(/^[a-z0-9-]{1,80}$/),
    api_version: z.string().regex(API_VERSION_RE, 'api_version must look like 2026-10'),
    scopes: z
      .array(z.string().regex(/^(read|write|unauthenticated_read|unauthenticated_write)_[a-z_]+$/))
      .default([]),
    default_plan: z.string().regex(KEY_RE),
    plans: z
      .record(z.string().regex(KEY_RE), PlanSchema)
      .refine((p) => Object.keys(p).length > 0, 'at least one plan'),
    metrics: z.record(z.string().regex(KEY_RE), MetricSchema).default({}),
    on_exceed: z
      .strictObject({
        actions: z.array(ExceedActionSchema).min(1).default(['banner']),
        metafield: z
          .strictObject({
            namespace: z
              .string()
              .regex(/^\$app(:[a-z0-9_-]{1,40})?$/, 'namespace must be in the app-reserved "$app" space'),
            key: z.string().regex(/^[a-z0-9_-]{2,64}$/),
          })
          .default({ namespace: '$app', key: 'quota' }),
        banner_message: z
          .string()
          .max(300)
          .default('You have reached your plan limit. Upgrade to keep your app active.'),
      })
      .default({
        actions: ['banner'],
        metafield: { namespace: '$app', key: 'quota' },
        banner_message: 'You have reached your plan limit. Upgrade to keep your app active.',
      }),
    proxy: z
      .strictObject({
        rate_limit_per_minute: z.number().int().positive().max(100_000).default(120),
        max_events_per_batch: z.number().int().positive().max(1000).default(100),
      })
      .default({ rate_limit_per_minute: 120, max_events_per_batch: 100 }),
    api: z
      .strictObject({ rate_limit_per_minute: z.number().int().positive().max(100_000).default(300) })
      .default({ rate_limit_per_minute: 300 }),
    /** Static front directory, relative to APPS_DIR. Default "<slug>/web". */
    web_dir: z
      .string()
      .regex(/^[a-zA-Z0-9_./-]+$/)
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    if (!cfg.plans[cfg.default_plan]) {
      ctx.addIssue({
        code: 'custom',
        path: ['default_plan'],
        message: `default_plan "${cfg.default_plan}" is not a declared plan`,
      });
    }
    if (cfg.web_dir && (cfg.web_dir.includes('..') || cfg.web_dir.startsWith('/'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['web_dir'],
        message: 'web_dir must be relative to APPS_DIR without ".."',
      });
    }
    const seenNames = new Map<string, string>();
    const seenHandles = new Map<string, string>();
    for (const [key, plan] of Object.entries(cfg.plans)) {
      for (const n of plan.shopify_plan_names) {
        const k = n.toLowerCase();
        if (seenNames.has(k))
          ctx.addIssue({
            code: 'custom',
            path: ['plans', key],
            message: `plan name "${n}" also used by "${seenNames.get(k)}"`,
          });
        seenNames.set(k, key);
      }
      for (const h of plan.shopify_plan_handles) {
        if (seenHandles.has(h))
          ctx.addIssue({
            code: 'custom',
            path: ['plans', key],
            message: `plan handle "${h}" also used by "${seenHandles.get(h)}"`,
          });
        seenHandles.set(h, key);
      }
    }
  });

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type PlanConfig = z.infer<typeof PlanSchema>;
export type MetricConfig = z.infer<typeof MetricSchema>;

/** A validated config plus runtime-resolved values. */
export interface LoadedApp {
  config: AppConfig;
  /** Resolved from process.env[config.client_secret_env]. */
  secret: string;
  /** Absolute path of the static front. */
  webDir: string;
  file: string;
  hash: string;
}
