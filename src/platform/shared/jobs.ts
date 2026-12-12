/**
 * Control queue contract between the console (producer) and the deployer (consumer).
 *
 * The console never talks to Docker: it inserts rows in platform_jobs with enqueueJob() and
 * watches their status / result, the deployments rows and the deployment_logs. The deployer
 * claims queued jobs of the kinds below with FOR UPDATE SKIP LOCKED, one job per app at a time,
 * in id order.
 *
 * Payloads (validated here and again by the deployer):
 *   deploy       { app_id, ref? }            ref = branch name or commit SHA (default: app.branch)
 *   rollback     { app_id, deployment_id }   redeploy the image of a previous deployment
 *   restart_app  { app_id }                  blue/green restart on the current image (applies env changes)
 *   delete_app   { app_id, drop_database? }  remove route, containers, network, images, Redis ACL;
 *                                            database + role (and Redis keys) only if drop_database;
 *                                            then releases the slug if nothing named after it is
 *                                            left (data included). Also the "purge" of a deleted app
 *                                            that kept its data (drop_database true). Refused for an
 *                                            app whose slug is already released.
 *   sync_repos   { app_id? }                 poll GitHub now (all auto_deploy apps, or one app)
 *
 * Job lifecycle: queued -> running -> done | failed (result.error) | cancelled (the console may set
 * cancelled while still queued). result never contains secrets.
 */
import { sql } from 'kysely';
import { z } from 'zod';
import type { DB } from '../../db/client.js';

export const DEPLOYER_JOB_KINDS = ['deploy', 'rollback', 'restart_app', 'delete_app', 'sync_repos'] as const;
export type DeployerJobKind = (typeof DEPLOYER_JOB_KINDS)[number];

const uuid = z.uuid();

export const JobPayloadSchemas = {
  deploy: z
    .object({
      app_id: uuid,
      ref: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[A-Za-z0-9._/-]+$/)
        .optional(),
      /** Internal (set by the deployer's repo sync): the queued deployments row to run. */
      deployment_id: uuid.optional(),
      /** Internal: 'auto' for deploys triggered by the repo sync. Defaults to 'manual'. */
      trigger: z.enum(['auto', 'manual']).optional(),
      /** Set by the console: why the deploy was requested ('config' = env/settings change). */
      reason: z.enum(['create', 'manual', 'config']).optional(),
    })
    .strict(),
  rollback: z.object({ app_id: uuid, deployment_id: uuid }).strict(),
  restart_app: z.object({ app_id: uuid }).strict(),
  delete_app: z.object({ app_id: uuid, drop_database: z.boolean().optional() }).strict(),
  sync_repos: z.object({ app_id: uuid.optional() }).strict(),
} as const;

export type JobPayloads = { [K in DeployerJobKind]: z.infer<(typeof JobPayloadSchemas)[K]> };

export function parseJobPayload<K extends DeployerJobKind>(kind: K, payload: unknown): JobPayloads[K] {
  const schema = JobPayloadSchemas[kind] as unknown as z.ZodType<JobPayloads[K]>;
  const r = schema.safeParse(payload ?? {});
  if (!r.success)
    throw new Error(`invalid ${kind} payload: ${r.error.issues.map((i) => i.message).join('; ')}`);
  return r.data;
}

/**
 * Enqueue a deployer job. If an identical job (same kind and payload) is already queued, its id is
 * returned instead of inserting a duplicate (double clicks, repeated syncs).
 */
export async function enqueueJob<K extends DeployerJobKind>(
  db: DB,
  kind: K,
  payload: JobPayloads[K],
  requestedBy: string,
): Promise<{ id: string; deduplicated: boolean }> {
  const clean = parseJobPayload(kind, payload);
  const json = JSON.stringify(clean);
  const existing = await db
    .selectFrom('platform_jobs')
    .select('id')
    .where('kind', '=', kind)
    .where('status', '=', 'queued')
    .where(sql<boolean>`payload = ${json}::jsonb`)
    .executeTakeFirst();
  if (existing) return { id: String(existing.id), deduplicated: true };
  const row = await db
    .insertInto('platform_jobs')
    .values({ kind, payload: json, requested_by: requestedBy })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id: String(row.id), deduplicated: false };
}
