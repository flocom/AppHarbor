/**
 * Secret redaction (pure). Used on everything the console displays that it did not produce
 * itself (runtime / build log lines, job results, component states) and on audit details,
 * as defence in depth: the deployer already redacts known values before storing them.
 */
const PATTERNS: [RegExp, string][] = [
  // GitHub tokens (classic, fine-grained, app/user-to-server, OAuth, refresh).
  [/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted]'],
  // Shopify access tokens / secrets.
  [/\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{16,}\b/g, '[redacted]'],
  // Slack, Stripe, AWS-style keys.
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  // PEM private keys.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[redacted private key]',
  ],
  // Authorization headers.
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  // Credentials in URLs: scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s@/]+@/gi, '$1:[redacted]@'],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted jwt]'],
  // KEY=value / "key": "value" where the key name looks secret.
  [
    /((?:^|[\s,{;&?"'])[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;&}]{3,})/gi,
    '$1[redacted]',
  ],
];

export function redactLine(line: string, extraSecrets: readonly string[] = []): string {
  let out = line;
  for (const s of extraSecrets) {
    if (s && s.length >= 6) out = out.split(s).join('[redacted]');
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

const SECRET_KEY_RE =
  /(secret|token|passw(or)?d|pwd|api[_-]?key|private[_-]?key|credential|authorization|cookie)/i;
const KEEP: ReadonlySet<string> = new Set(['is_secret', 'token_configured', 'keys', 'key']);

/**
 * Deep-copy a JSON-like value, replacing values under secret-looking keys and redacting strings.
 * `keepKeys` are never masked (e.g. "is_secret").
 */
export function redactObject(v: unknown, depth = 0, keepKeys: ReadonlySet<string> = KEEP): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof v === 'string') return redactLine(v);
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => redactObject(x, depth + 1, keepKeys));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (
        !keepKeys.has(k) &&
        SECRET_KEY_RE.test(k) &&
        val !== null &&
        typeof val !== 'boolean' &&
        typeof val !== 'number'
      )
        out[k] = '[redacted]';
      else out[k] = redactObject(val, depth + 1, keepKeys);
    }
    return out;
  }
  return v;
}
