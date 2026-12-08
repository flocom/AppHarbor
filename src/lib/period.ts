export type Reset = 'daily' | 'monthly' | 'never';

const pad = (n: number) => String(n).padStart(2, '0');

export function dayKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** Counter period identifier for a metric reset policy (all UTC). */
export function periodKey(reset: Reset, d: Date): string {
  if (reset === 'daily') return dayKey(d);
  if (reset === 'monthly') return monthKey(d);
  return 'all';
}

/** Start of the next period (when the counter resets), or null for 'never'. */
export function periodEnd(reset: Reset, d: Date): Date | null {
  if (reset === 'daily') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  if (reset === 'monthly') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return null;
}

export function previousMonthKey(d: Date): string {
  return monthKey(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)));
}
