/**
 * Minimal GitHub REST client used server-side by the console. The token never leaves the
 * server: the browser only sees the derived metadata (owner login, expiry, permissions hint).
 */
export const GITHUB_API = 'https://api.github.com';

export interface TokenInfo {
  valid: boolean;
  login: string | null;
  tokenType: 'fine-grained' | 'classic' | 'other';
  /** From the `github-authentication-token-expiration` header (ISO), null = no expiry / unknown. */
  expiresAt: string | null;
  /** Classic tokens only (X-OAuth-Scopes). Fine-grained tokens do not expose their permissions. */
  scopes: string[] | null;
  repoCount: number;
  checkedAt: string;
  error: string | null;
}

export interface RepoSummary {
  full_name: string;
  private: boolean;
  default_branch: string;
  updated_at: string | null;
  description: string | null;
}

export function tokenType(token: string): TokenInfo['tokenType'] {
  if (token.startsWith('github_pat_')) return 'fine-grained';
  if (token.startsWith('ghp_')) return 'classic';
  return 'other';
}

/** "2026-03-10 18:34:21 UTC" -> ISO string. */
export function parseGithubExpiration(h: string | null): string | null {
  if (!h) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{2}:?\d{2})?$/.exec(h.trim());
  if (!m) return null;
  const tz = !m[3] || m[3] === 'UTC' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export class GithubClient {
  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly base: string = GITHUB_API,
  ) {}

  private req(token: string, path: string): Promise<Response> {
    return this.fetchImpl(`${this.base}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'appharbor-console',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** GET /user + GET /user/repos?per_page=1: the token works and can see at least one repository. */
  async inspectToken(token: string, now = new Date()): Promise<TokenInfo> {
    const info: TokenInfo = {
      valid: false,
      login: null,
      tokenType: tokenType(token),
      expiresAt: null,
      scopes: null,
      repoCount: 0,
      checkedAt: now.toISOString(),
      error: null,
    };
    let res: Response;
    try {
      res = await this.req(token, '/user');
    } catch {
      info.error = 'GitHub API unreachable';
      return info;
    }
    info.expiresAt = parseGithubExpiration(res.headers.get('github-authentication-token-expiration'));
    const scopes = res.headers.get('x-oauth-scopes');
    if (scopes !== null)
      info.scopes = scopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (res.status === 401) {
      info.error = 'token rejected by GitHub (invalid, expired or revoked)';
      return info;
    }
    if (!res.ok) {
      info.error = `GitHub /user returned HTTP ${res.status}`;
      return info;
    }
    const user = (await res.json().catch(() => ({}))) as { login?: unknown };
    info.login = typeof user.login === 'string' ? user.login.slice(0, 100) : null;
    try {
      const r2 = await this.req(token, '/user/repos?per_page=1');
      if (!r2.ok) {
        info.error = `GitHub /user/repos returned HTTP ${r2.status}`;
        return info;
      }
      const repos = (await r2.json().catch(() => [])) as unknown[];
      info.repoCount = Array.isArray(repos) ? repos.length : 0;
    } catch {
      info.error = 'GitHub API unreachable';
      return info;
    }
    if (info.repoCount < 1) {
      info.error = 'the token cannot see any repository (grant it read access to your app repositories)';
      return info;
    }
    info.valid = true;
    return info;
  }

  async listRepos(token: string): Promise<RepoSummary[]> {
    const res = await this.req(token, '/user/repos?per_page=100&sort=updated');
    if (!res.ok) throw new Error(`GitHub /user/repos returned HTTP ${res.status}`);
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) return [];
    return body
      .map((r) => r as Record<string, unknown>)
      .filter((r) => typeof r.full_name === 'string')
      .map((r) => ({
        full_name: String(r.full_name),
        private: Boolean(r.private),
        default_branch: typeof r.default_branch === 'string' ? r.default_branch : 'main',
        updated_at: typeof r.updated_at === 'string' ? r.updated_at : null,
        description: typeof r.description === 'string' ? r.description.slice(0, 200) : null,
      }));
  }
}
