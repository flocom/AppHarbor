import { describe, expect, it } from 'vitest';
import {
  proxySignatureMessage,
  safeEqual,
  signLaunch,
  signProxy,
  signWebhook,
  verifyLaunchHmac,
  verifyProxySignature,
  verifyWebhookHmac,
} from '../../src/lib/hmac.js';

describe('safeEqual', () => {
  it('compares in constant time and handles length mismatch', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('webhook HMAC', () => {
  const body = Buffer.from(JSON.stringify({ id: 1, shop_domain: 'a.myshopify.com' }));
  it('accepts the base64 HMAC-SHA256 of the raw body', () => {
    expect(verifyWebhookHmac(body, signWebhook(body, 'secret'), 'secret')).toBe(true);
  });
  it('rejects wrong secret, tampered body, missing header', () => {
    const sig = signWebhook(body, 'secret');
    expect(verifyWebhookHmac(body, sig, 'other')).toBe(false);
    expect(verifyWebhookHmac(Buffer.from(body.toString() + ' '), sig, 'secret')).toBe(false);
    expect(verifyWebhookHmac(body, undefined, 'secret')).toBe(false);
    expect(verifyWebhookHmac(body, '', 'secret')).toBe(false);
  });
});

describe('app proxy signature', () => {
  it('matches the shopify.dev reference example', () => {
    // Example from shopify.dev "Authenticate app proxies" (shared secret "hush").
    const params = new URLSearchParams(
      'extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb',
    );
    expect(proxySignatureMessage(params)).toBe(
      'extra=1,2logged_in_customer_id=1path_prefix=/apps/awesome_reviewsshop=shop-name.myshopify.comtimestamp=1317327555',
    );
    expect(verifyProxySignature(params, 'hush')).toBe(true);
  });
  it('rejects tampering and malformed signatures', () => {
    const params = new URLSearchParams({ shop: 'a.myshopify.com', timestamp: '1', path_prefix: '/apps/x' });
    params.set('signature', signProxy(params, 's3cret'));
    expect(verifyProxySignature(params, 's3cret')).toBe(true);
    const tampered = new URLSearchParams(params);
    tampered.set('shop', 'evil.myshopify.com');
    expect(verifyProxySignature(tampered, 's3cret')).toBe(false);
    const bad = new URLSearchParams(params);
    bad.set('signature', 'zz');
    expect(verifyProxySignature(bad, 's3cret')).toBe(false);
    bad.delete('signature');
    expect(verifyProxySignature(bad, 's3cret')).toBe(false);
  });
  it('refuses a value that embeds another signed parameter (re-split forgery)', () => {
    // "a=1shop=evil..." concatenates to the same message as {a: '1', shop: 'evil...'}.
    const forged = new URLSearchParams({ a: '1shop=evil.myshopify.com', timestamp: '1' });
    forged.set('signature', signProxy(forged, 's3cret'));
    expect(verifyProxySignature(forged, 's3cret')).toBe(false);
  });
});

describe('launch HMAC', () => {
  it('verifies the embedded app launch query', () => {
    const q = new URLSearchParams({ shop: 'a.myshopify.com', host: 'abc', timestamp: '123', embedded: '1' });
    q.set('hmac', signLaunch(q, 'k'));
    expect(verifyLaunchHmac(q, 'k')).toBe(true);
    q.set('shop', 'b.myshopify.com');
    expect(verifyLaunchHmac(q, 'k')).toBe(false);
  });
});
