-- appharbor:contract unique slug/hostname constraints replaced by partial unique indexes (zero-downtime safe, see below)
--
-- Slug reuse after a delete. A deleted app keeps its deployed_apps row (deployments, logs and
-- audit history stay attached to its id). Its slug and hostname are RELEASED (released_at set)
-- once the deployer has removed every resource named after the slug: containers, network,
-- images, Redis ACL user, runtime logs, AND its data (database + role dropped, Redis keys
-- purged). From then on a new app may take the same slug / hostname. A delete that keeps the
-- data never releases the slug (a new app would inherit the old database and Redis keys) until
-- the data is purged.
--
-- Why this contract step is safe during a zero-downtime update (the previous version keeps
-- running for a few seconds against this schema):
--  * The partial unique indexes are created BEFORE the old constraints are dropped, in the same
--    transaction: uniqueness among unreleased rows (every row the previous version knows about,
--    since only this version and the backfill below set released_at) is enforced at every instant.
--  * The previous version never reads released_at and never relies on the constraint NAMES
--    (it only maps any unique violation, SQLSTATE 23505, to "slug_taken"; the partial index
--    raises the same SQLSTATE).
--  * Only the deployer of this version releases slugs; the backfill only releases rows the
--    previous version already treats as deleted (deleted_at set, never looked up again).

ALTER TABLE deployed_apps ADD COLUMN IF NOT EXISTS released_at timestamptz;

-- A released row is always a deleted row.
ALTER TABLE deployed_apps DROP CONSTRAINT IF EXISTS deployed_apps_released_is_deleted;
ALTER TABLE deployed_apps
  ADD CONSTRAINT deployed_apps_released_is_deleted CHECK (released_at IS NULL OR deleted_at IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS deployed_apps_slug_unreleased_key
  ON deployed_apps (slug) WHERE released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deployed_apps_hostname_unreleased_key
  ON deployed_apps (hostname) WHERE released_at IS NULL;
ALTER TABLE deployed_apps DROP CONSTRAINT IF EXISTS deployed_apps_slug_key;
ALTER TABLE deployed_apps DROP CONSTRAINT IF EXISTS deployed_apps_hostname_key;

-- app_databases (db_name, role_name) and app_redis_users (username) stay UNIQUE over every row:
-- their rows are deleted when the database / ACL user is dropped, which a release requires, so a
-- new app with a reused slug always gets fresh credentials and can never adopt the old ones.

-- Approvals are bound to the app id they were requested for (a reused slug must not redirect an
-- approval to the new app). NULL for actions that target no app (and for approvals created by
-- the previous version: those are refused at execution when their action targets an app).
ALTER TABLE mcp_approvals ADD COLUMN IF NOT EXISTS app_id uuid;

-- Backfill: release the slugs of apps deleted before this migration that are PROVABLY fully
-- cleaned: a finished (done) delete_app job of that app with drop_database true whose result
-- says deleted, no database record, no Redis ACL user record, and no current deployment.
-- An app deleted while keeping its data is not released (purge its data to free the slug).
UPDATE deployed_apps a
   SET released_at = now()
 WHERE a.deleted_at IS NOT NULL
   AND a.released_at IS NULL
   AND a.current_deployment_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM app_databases d WHERE d.app_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM app_redis_users r WHERE r.app_id = a.id)
   AND EXISTS (
         SELECT 1 FROM platform_jobs j
          WHERE j.kind = 'delete_app'
            AND j.status = 'done'
            AND j.payload ->> 'app_id' = a.id::text
            AND j.payload -> 'drop_database' = 'true'::jsonb
            AND j.result -> 'deleted' = 'true'::jsonb);
