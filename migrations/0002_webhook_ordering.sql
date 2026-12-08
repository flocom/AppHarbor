-- 0002: webhook ordering + processing lease.
-- triggered_at: X-Shopify-Triggered-At, used to ignore stale/out-of-order deliveries
--   (e.g. a retried app/uninstalled arriving after a reinstall).
-- claimed_at: when a processor claimed the event (lease for stuck-event detection).
ALTER TABLE webhook_events ADD COLUMN triggered_at timestamptz;
ALTER TABLE webhook_events ADD COLUMN claimed_at timestamptz;
