// Generic admin front for an app served by the Shopify App Host.
// Renders whatever plan, metrics and limits GET {base}/api/status returns.
// No build step, no framework: App Bridge (global `shopify`) + Polaris web components.

const $ = (id) => document.getElementById(id);

/** Base path of this app ("/{slug}"), injected by the server; falls back to the first URL segment. */
function basePath() {
  const meta = document.querySelector('meta[name="app-base-path"]')?.getAttribute('content') ?? '';
  if (meta && !meta.includes('{{')) return meta.replace(/\/+$/, '');
  const first = window.location.pathname.split('/').filter(Boolean)[0];
  return first ? `/${first}` : '';
}

const BASE = basePath();
const numberFormat = new Intl.NumberFormat(undefined);
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Same-origin call to the backend with a fresh session token.
 * App Bridge's global fetch also adds the header, but we set it explicitly.
 * On 401 + X-Shopify-Retry-Invalid-Session-Request: 1, retry once with a new token.
 */
async function api(path, init = {}, retried = false) {
  const token = await shopify.idToken();
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { Accept: 'application/json', ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
  });
  if (res.status === 401 && !retried && res.headers.get('X-Shopify-Retry-Invalid-Session-Request') === '1') {
    return api(path, init, true);
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') message = body.error;
      else if (body && typeof body.message === 'string') message = body.message;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, message);
  }
  return res.json();
}

// ---------- small DOM helpers (textContent only, never innerHTML) ----------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function show(node, visible) {
  node.hidden = !visible;
}

function humanize(key) {
  const s = String(key).replace(/[_-]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function fmt(n) {
  return typeof n === 'number' ? numberFormat.format(n) : String(n);
}

function fmtDate(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? dateFormat.format(d) : null;
}

// ---------- rendering ----------

let pricingUrl = null;

function statusTone(status) {
  switch (String(status ?? '').toUpperCase()) {
    case 'ACTIVE':
      return 'success';
    case 'PENDING':
    case 'ACCEPTED':
      return 'info';
    case 'FROZEN':
      return 'warning';
    case 'CANCELLED':
    case 'DECLINED':
    case 'EXPIRED':
      return 'critical';
    default:
      return 'auto';
  }
}

function renderPlan(data) {
  const plan = data.plan ?? {};
  const label = plan.label || humanize(plan.key ?? 'unknown');
  const badge = $('plan-badge');
  badge.textContent = label;
  show(badge, true);

  $('plan-label').textContent = label;
  const sub = plan.subscription;
  const status = $('plan-status');
  const test = $('plan-test');
  if (sub) {
    status.textContent = humanize(String(sub.status ?? 'unknown').toLowerCase());
    status.setAttribute('tone', statusTone(sub.status));
    show(status, true);
    show(test, Boolean(sub.test));
    const end = fmtDate(sub.currentPeriodEnd);
    const parts = [`Shopify plan: ${sub.name ?? label}`];
    if (end) parts.push(`current period ends ${end}`);
    $('plan-details').textContent = parts.join(' · ');
  } else {
    show(status, false);
    show(test, false);
    $('plan-details').textContent = 'No paid subscription. You are on the default plan.';
  }
  $('shop-domain').textContent = data.shop ? `Store: ${data.shop}` : '';
}

function progressTone(m) {
  if (m.exceeded || (typeof m.percent === 'number' && m.percent >= 100)) return 'critical';
  if (typeof m.percent === 'number' && m.percent >= 80) return 'warning';
  return 'auto';
}

function resetText(m) {
  if (m.reset === 'monthly') return m.period ? `Resets monthly (period ${m.period})` : 'Resets monthly';
  if (m.reset === 'daily') return m.period ? `Resets daily (period ${m.period})` : 'Resets daily';
  if (m.reset === 'never') return 'Does not reset';
  return m.period ? `Period ${m.period}` : '';
}

function renderUsage(data) {
  const list = $('usage-list');
  list.replaceChildren();
  const entries = Object.entries(data.usage ?? {});
  show($('usage-section'), entries.length > 0);

  for (const [key, m] of entries) {
    const label = m.label || humanize(key);
    const unlimited = m.limit === null || m.limit === undefined;
    const used = typeof m.used === 'number' ? m.used : 0;
    const amount = unlimited ? `${fmt(used)} / Unlimited` : `${fmt(used)} / ${fmt(m.limit)}`;
    const pct = !unlimited && typeof m.percent === 'number' ? ` (${Math.round(m.percent)}%)` : '';
    const tone = progressTone(m);

    const header = el(
      's-stack',
      { direction: 'inline', gap: 'small', alignItems: 'center', justifyContent: 'space-between' },
      [
        el('s-text', { type: 'strong' }, label),
        el('s-text', { tone: tone === 'auto' ? undefined : tone }, amount + pct),
      ],
    );

    const children = [header];
    if (!unlimited) {
      children.push(
        el('s-progress', {
          value: Math.min(used, m.limit),
          max: Math.max(m.limit, 1),
          tone,
          accessibilityLabel: `${label}: ${amount}${pct}`,
        }),
      );
    }
    const meta = [resetText(m)];
    if (!unlimited && typeof m.remaining === 'number')
      meta.push(`${fmt(Math.max(m.remaining, 0))} remaining`);
    if (m.exceeded) meta.push('Limit exceeded');
    children.push(el('s-text', { color: 'subdued' }, meta.filter(Boolean).join(' · ')));

    list.append(el('s-stack', { gap: 'small-200' }, children));
  }
}

function renderLimits(data) {
  const list = $('limits-list');
  list.replaceChildren();
  const metricKeys = new Set(Object.keys(data.usage ?? {}));
  const entries = Object.entries(data.limits ?? {}).filter(([k]) => !metricKeys.has(k));
  show($('limits-section'), entries.length > 0);
  for (const [key, value] of entries) {
    list.append(
      el('s-stack', { direction: 'inline', gap: 'small', justifyContent: 'space-between' }, [
        el('s-text', {}, humanize(key)),
        el('s-text', { type: 'strong' }, value === null || value === undefined ? 'Unlimited' : fmt(value)),
      ]),
    );
  }
}

function renderBanner(data) {
  const quota = data.quota ?? {};
  let message = data.banner?.message ?? null;
  if (!message && quota.blocked) {
    const until = fmtDate(quota.until);
    const what = quota.reason ? humanize(quota.reason) : 'Usage';
    message = `${what} limit reached for your plan${until ? ` until ${until}` : ''}. Upgrade to keep your app active.`;
  }
  $('quota-text').textContent = message ?? '';
  show($('quota-upgrade'), Boolean(pricingUrl));
  show($('quota-banner'), Boolean(message));
}

function render(data) {
  pricingUrl =
    typeof data.pricingUrl === 'string' && data.pricingUrl.startsWith('https://') ? data.pricingUrl : null;
  const changePlan = $('change-plan');
  if (pricingUrl) changePlan.removeAttribute('disabled');
  else changePlan.setAttribute('disabled', '');

  renderPlan(data);
  renderUsage(data);
  renderLimits(data);
  renderBanner(data);
}

// ---------- state ----------

function setLoading(loading, firstLoad) {
  const refresh = $('refresh');
  if (loading) refresh.setAttribute('loading', '');
  else refresh.removeAttribute('loading');
  if (firstLoad) show($('loading'), loading);
}

function showError(err) {
  let text = 'The app could not load your data. Please try again.';
  if (err instanceof ApiError) {
    if (err.status === 401)
      text = 'Your session could not be verified. Reload the page from the Shopify admin.';
    else if (err.status === 429) text = 'Too many requests. Please wait a moment and try again.';
    else if (err.status >= 500) text = 'The server is temporarily unavailable. Please try again in a moment.';
    else text = err.message;
  }
  $('error-text').textContent = text;
  show($('error-banner'), true);
}

let sessionReady = false;
let hasData = false;
let busy = false;

async function load() {
  if (busy) return;
  busy = true;
  const firstLoad = !hasData;
  setLoading(true, firstLoad);
  show($('error-banner'), false);
  try {
    if (!sessionReady) {
      await api('/auth/session', { method: 'POST' });
      sessionReady = true;
    }
    const data = await api('/api/status');
    render(data);
    hasData = true;
    show($('content'), true);
  } catch (err) {
    console.error(err);
    showError(err);
  } finally {
    setLoading(false, firstLoad);
    busy = false;
  }
}

function openPricing() {
  // Navigate the top-level admin window to the Shopify App Pricing page.
  if (pricingUrl) window.open(pricingUrl, '_top');
}

$('refresh').addEventListener('click', () => load());
$('retry').addEventListener('click', () => load());
$('change-plan').addEventListener('click', openPricing);
$('quota-upgrade').addEventListener('click', openPricing);

load();
