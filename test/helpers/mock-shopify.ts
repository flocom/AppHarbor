/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Minimal Shopify simulator: token endpoint (token exchange + refresh) and Admin GraphQL
 * (installation query, metafieldsSet, metafieldsDelete). Base URL layout matches
 * SHOPIFY_API_BASE_OVERRIDE: {base}/{shop}/admin/...
 */
export interface MockState {
  calls: { shop: string; path: string; body: string; token?: string }[];
  subscriptions: Record<string, { id: string; name: string; status: string }[]>;
  metafields: Record<string, Record<string, { type: string; value: string }>>; // shop -> "ns.key"
  tokenCounter: number;
  rejectExchange: boolean;
  accessTtl: number;
  /** When set, every Admin GraphQL call answers this HTTP status. */
  graphqlStatus?: number;
}

export async function startMockShopify(): Promise<{
  url: string;
  state: MockState;
  close: () => Promise<void>;
}> {
  const state: MockState = {
    calls: [],
    subscriptions: {},
    metafields: {},
    tokenCounter: 0,
    rejectExchange: false,
    accessTtl: 3600,
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, shop = '', ...rest] = (req.url ?? '').split('/');
      const path = '/' + rest.join('/');
      const token = req.headers['x-shopify-access-token'] as string | undefined;
      state.calls.push({ shop, path, body, token });
      const json = (code: number, data: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (path === '/admin/oauth/access_token') {
        const form = new URLSearchParams(body);
        if (
          form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange' &&
          state.rejectExchange
        ) {
          return json(400, { error: 'invalid_subject_token' });
        }
        state.tokenCounter++;
        return json(200, {
          access_token: `shpat_${state.tokenCounter}`,
          scope: 'write_app_proxy',
          expires_in: state.accessTtl,
          refresh_token: `shprt_${state.tokenCounter}`,
          refresh_token_expires_in: 7776000,
        });
      }
      if (/^\/admin\/api\/\d{4}-\d{2}\/graphql\.json$/.test(path)) {
        if (state.graphqlStatus) return json(state.graphqlStatus, { errors: 'mock failure' });
        if (!token?.startsWith('shpat_')) return json(401, { errors: 'Invalid API key or access token' });
        const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, any> };
        if (query.includes('currentAppInstallation')) {
          return json(200, {
            data: {
              shop: { id: `gid://shopify/Shop/${shop.length}`, myshopifyDomain: shop },
              currentAppInstallation: {
                id: 'gid://shopify/AppInstallation/1',
                app: { handle: 'demo-timer' },
                activeSubscriptions: (state.subscriptions[shop] ?? []).map((s) => ({
                  ...s,
                  test: true,
                  trialDays: 0,
                  currentPeriodEnd: '2027-01-08T00:00:00Z',
                  createdAt: '2026-12-01T00:00:00Z',
                })),
              },
            },
          });
        }
        if (query.includes('metafieldsSet(')) {
          const mf = (state.metafields[shop] ??= {});
          for (const m of variables.metafields)
            mf[`${m.namespace}.${m.key}`] = { type: m.type, value: m.value };
          return json(200, {
            data: {
              metafieldsSet: {
                metafields: variables.metafields.map((m: any) => ({
                  id: 'gid://shopify/Metafield/1',
                  namespace: m.namespace,
                  key: m.key,
                })),
                userErrors: [],
              },
            },
          });
        }
        if (query.includes('metafieldsDelete(')) {
          const mf = (state.metafields[shop] ??= {});
          for (const m of variables.metafields) delete mf[`${m.namespace}.${m.key}`];
          return json(200, {
            data: { metafieldsDelete: { deletedMetafields: variables.metafields, userErrors: [] } },
          });
        }
        return json(200, { errors: [{ message: 'unknown operation in mock' }] });
      }
      json(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise((r) => server.close(() => r())) };
}
