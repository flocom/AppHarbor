/**
 * Redaction of secrets in build / deploy / runtime log lines before they are stored
 * (deployment_logs, Redis applogs:*) or logged.
 *
 * Every registered secret is replaced by "[redacted]", in its raw form and in the encodings it is
 * likely to show up in (URL-encoded, base64 for HTTP Basic auth). GitHub token shapes are always
 * redacted, registered or not.
 */
export const REDACTED = '[redacted]';

/** Secrets shorter than this are not redacted (they would turn every log line into noise). */
export const MIN_SECRET_LENGTH = 4;

const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g;
// Credentials embedded in URLs: scheme://user:password@host
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,128}):[^\s@/]{1,256}@/gi;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class Redactor {
  private secrets = new Set<string>();
  private re: RegExp | null = null;

  constructor(secrets: Iterable<string | null | undefined> = []) {
    for (const s of secrets) this.add(s);
  }

  add(secret: string | null | undefined): this {
    if (!secret || secret.length < MIN_SECRET_LENGTH) return this;
    const forms = new Set<string>([secret]);
    const enc = encodeURIComponent(secret);
    if (enc !== secret) forms.add(enc);
    const json = JSON.stringify(secret).slice(1, -1);
    if (json !== secret) forms.add(json);
    if (secret.length >= 8) {
      const raw = Buffer.from(secret);
      forms.add(raw.toString('base64').replace(/=+$/, ''));
      forms.add(raw.toString('base64url'));
      // Inside a larger blob ("user:<secret>" of HTTP Basic auth, a base64 env dump) the secret
      // starts at any of 3 byte offsets: keep only the characters that depend on the secret alone.
      for (let k = 0; k < 3; k++) {
        const b64 = Buffer.concat([Buffer.alloc(k), raw]).toString('base64');
        const core = b64.slice(k ? 4 : 0, 4 * Math.floor((k + raw.length) / 3));
        if (core.length >= 8) {
          forms.add(core);
          forms.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
        }
      }
    }
    for (const f of forms) if (f.length >= MIN_SECRET_LENGTH) this.secrets.add(f);
    this.re = null;
    return this;
  }

  get size(): number {
    return this.secrets.size;
  }

  redact(line: string): string {
    let out = line;
    if (this.secrets.size) {
      // Longest first so a secret containing another one is replaced whole.
      this.re ??= new RegExp(
        [...this.secrets]
          .sort((a, b) => b.length - a.length)
          .map(escapeRe)
          .join('|'),
        'g',
      );
      out = out.replace(this.re, REDACTED);
    }
    return out.replace(GITHUB_TOKEN_RE, REDACTED).replace(URL_CREDENTIALS_RE, `$1:${REDACTED}@`);
  }
}

/** Strip ANSI escape sequences and other control characters (except tab) from a log line. */
export function cleanLogLine(line: string, maxLength = 4096): string {
  // eslint-disable-next-line no-control-regex
  const s = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return s.length > maxLength ? `${s.slice(0, maxLength)}…` : s;
}
