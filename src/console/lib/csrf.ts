/**
 * CSRF defence in depth (pure). The session cookie is SameSite=Strict; on top of that:
 *  - every state-changing request (not GET/HEAD) must come from the console's own origin:
 *    `Origin` equal to the expected origin, or — when a browser omits Origin — Sec-Fetch-Site
 *    "same-origin";
 *  - every /api request must carry `X-Requested-With: XMLHttpRequest` (a custom header cannot
 *    be sent cross-site without a CORS preflight, which the console never answers);
 *  - request bodies must be JSON (no form posts).
 */
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_HEADER_VALUE = 'XMLHttpRequest';

export type CsrfVerdict = 'ok' | 'bad_origin' | 'missing_header' | 'bad_content_type';

const SAFE = new Set(['GET', 'HEAD']);

export function checkCsrf(input: {
  method: string;
  path: string;
  expectedOrigin: string;
  origin?: string | undefined;
  secFetchSite?: string | undefined;
  requestedWith?: string | undefined;
  contentType?: string | undefined;
  hasBody?: boolean;
}): CsrfVerdict {
  const method = input.method.toUpperCase();
  const isApi = input.path === '/api' || input.path.startsWith('/api/');
  if (!SAFE.has(method)) {
    if (input.origin !== undefined) {
      if (input.origin !== input.expectedOrigin) return 'bad_origin';
    } else if (input.secFetchSite !== 'same-origin') {
      return 'bad_origin';
    }
    if (input.hasBody && !/^application\/json(\s*;|$)/i.test(input.contentType ?? ''))
      return 'bad_content_type';
  } else if (input.secFetchSite && !['same-origin', 'none'].includes(input.secFetchSite) && isApi) {
    // A cross-site GET to the API (e.g. <script src>): refuse even though it could not read it.
    return 'bad_origin';
  }
  if (isApi && input.requestedWith !== CSRF_HEADER_VALUE) return 'missing_header';
  return 'ok';
}
