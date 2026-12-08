# Theme app extension example (Demo Timer)

Example of how a storefront block reads the quota state written by the app host and reports usage.
Copy `blocks/countdown-timer.liquid` into the `blocks/` folder of a theme app extension in a Shopify CLI
project (`shopify app generate extension --template theme_app_extension`), then `shopify app deploy`.

## Reading the quota

When a shop exceeds a metric limit and `on_exceed.actions` contains `metafield`, the host writes a
**shop metafield** in the app-reserved namespace `$app`, key `quota`, type `json`:

```json
{ "blocked": true, "reason": "views", "until": "2027-01-01T00:00:00Z" }
```

In Liquid (the `$app` prefix only resolves inside your own extension):

```liquid
{% assign quota = shop.metafields["$app"].quota.value %}
{% if quota.blocked != true %} ...render the timer... {% endif %}
```

## Reporting usage

The block batches view events in the browser and POSTs them every ~10 s and on `pagehide`
(`navigator.sendBeacon`, falling back to `fetch` with `keepalive`) to the **app proxy**:

```
POST https://{shop-domain}/apps/demo-timer/usage
Content-Type: application/json

{ "events": [ { "metric": "views", "count": 3 } ] }
```

Shopify forwards it to `${PUBLIC_URL}/demo-timer/proxy/usage` and adds the signed query parameters
(`shop`, `timestamp`, `signature`, ...), which the host verifies. The `prefix`/`subpath` (`apps` /
`demo-timer`) come from the `[app_proxy]` section of `../shopify.app.toml.example`.

Usage counts are best-effort (ad blockers, closed tabs); the per-event `max_increment` and
`proxy.max_events_per_batch` settings in the app config cap abuse.
