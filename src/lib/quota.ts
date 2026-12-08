import type { AppConfig } from '../config/app-schema.js';
import { periodEnd, periodKey } from './period.js';

export interface MetricUsage {
  metric: string;
  label: string;
  used: number;
  limit: number | null;
  remaining: number | null;
  percent: number | null;
  period: string;
  reset: 'daily' | 'monthly' | 'never';
  exceeded: boolean;
  resetsAt: string | null;
}

export interface QuotaEvaluation {
  blocked: boolean;
  reason: string | null;
  until: string | null;
  metrics: MetricUsage[];
}

/** Resolve the effective plan key: a configured plan, else the app's default plan. */
export function effectivePlanKey(config: AppConfig, planKey: string | null | undefined): string {
  return planKey && config.plans[planKey] ? planKey : config.default_plan;
}

/**
 * Pure quota computation. A metric is exceeded when used >= limit (limit null = unlimited,
 * limit 0 = not included in the plan). The block reason is the first exceeded metric (config
 * order) and `until` is when its counter resets (null for never-resetting metrics).
 */
export function evaluateQuota(
  config: AppConfig,
  planKey: string | null | undefined,
  usage: Record<string, number>,
  now: Date,
): QuotaEvaluation {
  const plan = config.plans[effectivePlanKey(config, planKey)]!;
  const metrics: MetricUsage[] = [];
  for (const [metric, m] of Object.entries(config.metrics)) {
    const limit = metric in plan.limits ? (plan.limits[metric] ?? null) : null;
    const used = Math.max(0, Math.floor(usage[metric] ?? 0));
    const exceeded = limit !== null && used >= limit;
    const end = periodEnd(m.reset, now);
    metrics.push({
      metric,
      label: m.label ?? metric,
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
      percent: limit === null ? null : limit === 0 ? 100 : Math.min(100, Math.round((used / limit) * 100)),
      period: periodKey(m.reset, now),
      reset: m.reset,
      exceeded,
      resetsAt: end ? end.toISOString() : null,
    });
  }
  const first = metrics.find((m) => m.exceeded);
  return { blocked: !!first, reason: first?.metric ?? null, until: first?.resetsAt ?? null, metrics };
}
