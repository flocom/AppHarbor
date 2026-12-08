/** Strict myshopify.com domain check. Never trust a shop value that hasn't passed this AND a signature check. */
const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export function isValidShopDomain(shop: unknown): shop is string {
  return typeof shop === 'string' && SHOP_RE.test(shop);
}

/** "my-store.myshopify.com" -> "my-store" (store handle used in admin.shopify.com URLs). */
export function storeHandle(shop: string): string {
  return shop.replace(/\.myshopify\.com$/, '');
}

export function pricingPlansUrl(shop: string, appHandle: string): string {
  return `https://admin.shopify.com/store/${encodeURIComponent(storeHandle(shop))}/charges/${encodeURIComponent(appHandle)}/pricing_plans`;
}
