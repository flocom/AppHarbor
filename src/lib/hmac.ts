import { createHmac, timingSafeEqual } from 'node:crypto';

/** Constant-time string comparison (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // Still burn a comparison to keep timing uniform.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Webhooks: X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(secret, raw body)). */
export function verifyWebhookHmac(
  rawBody: Buffer | string,
  headerHmac: string | null | undefined,
  secret: string,
): boolean {
  if (!headerHmac) return false;
  const digest = createHmac('sha256', secret).update(rawBody).digest('base64');
  return safeEqual(digest, headerHmac.trim());
}

export function signWebhook(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

/**
 * App proxy: `signature` = hex HMAC-SHA256 over the other query params, each rendered as
 * "key=value" (multiple values joined with ","), sorted, and concatenated WITHOUT separator.
 */
export function proxySignatureMessage(params: URLSearchParams): string {
  const grouped = new Map<string, string[]>();
  for (const [k, v] of params) {
    if (k === 'signature') continue;
    const arr = grouped.get(k) ?? [];
    arr.push(v);
    grouped.set(k, arr);
  }
  return [...grouped.entries()]
    .map(([k, vs]) => `${k}=${vs.join(',')}`)
    .sort()
    .join('');
}

export function signProxy(params: URLSearchParams, secret: string): string {
  return createHmac('sha256', secret).update(proxySignatureMessage(params)).digest('hex');
}

const PROXY_RESERVED_IN_VALUE = /(?:shop|timestamp|logged_in_customer_id|path_prefix|signature)=/;

export function verifyProxySignature(params: URLSearchParams, secret: string): boolean {
  const sig = params.get('signature');
  if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  // Shopify concatenates "k=v" pairs WITHOUT separators, so a value embedding another signed
  // parameter ("x=1shop=evil.myshopify.com") could be re-split into a forged parameter set.
  // Legitimate requests never carry these names inside a value: refuse them.
  for (const [k, v] of params) {
    if (k === 'signature') continue;
    if (PROXY_RESERVED_IN_VALUE.test(v)) return false;
  }
  return safeEqual(signProxy(params, secret), sig.toLowerCase());
}

/**
 * Embedded app launch / OAuth style query HMAC: hex HMAC-SHA256 over "k=v&k=v" (sorted,
 * excluding `hmac` and `signature`). Used only to decide the CSP frame-ancestors shop.
 */
export function launchHmacMessage(params: URLSearchParams): string {
  const pairs: string[] = [];
  const keys = [...new Set([...params.keys()])].filter((k) => k !== 'hmac' && k !== 'signature').sort();
  for (const k of keys) {
    const vals = params.getAll(k);
    pairs.push(`${k}=${vals.length > 1 ? JSON.stringify(vals) : vals[0]}`);
  }
  return pairs.join('&');
}

export function verifyLaunchHmac(params: URLSearchParams, secret: string): boolean {
  const h = params.get('hmac');
  if (!h || !/^[0-9a-f]{64}$/i.test(h)) return false;
  const digest = createHmac('sha256', secret).update(launchHmacMessage(params)).digest('hex');
  return safeEqual(digest, h.toLowerCase());
}

export function signLaunch(params: URLSearchParams, secret: string): string {
  return createHmac('sha256', secret).update(launchHmacMessage(params)).digest('hex');
}
