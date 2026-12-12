/**
 * The deployer: consumes platform_jobs (deploy / rollback / restart_app / delete_app / sync_repos),
 * polls GitHub, builds images, runs blue/green containers, switches the reverse proxy, ships
 * runtime logs to Redis and publishes its state in platform_status (component 'deployer').
 *
 * State machine of a deployment:
 *   queued -> building -> deploying -> live          (previous live deployment -> superseded)
 *                    \-> failed | cancelled          (previous live container keeps serving)
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { sql, type Selectable } from 'kysely';
import type { Redis } from 'ioredis';
import type { DB } from '../../db/client.js';
import type { DeployedAppsTable, DeploymentsTable } from '../../db/types.js';
import { decrypt, type KeyRing } from '../../lib/crypto.js';
import type { Logger } from '../../lib/logger.js';
import { buildAppEnv, checkMemoryBudget, type UserVar } from './app-env.js';
import { renderAppsCaddy, type ProxyControl, type RouteEntry } from './caddy.js';
import { DeploymentLog } from './deploy-log.js';
import type { DnsManager } from './dns.js';
import { dockerignoreFilter } from './dockerignore.js';
import { PLATFORM_DOCKERFILE, planBuild } from './dockerfile.js';
import { GithubError, type BranchHead, type RateInfo } from './github.js';
import { isHealthyStatus, type Prober } from './prober.js';
import type { PgProvisioner, RedisProvisioner } from './provision.js';
import { cleanLogLine, Redactor } from './redact.js';
import {
  LABEL_APP,
  LABEL_BUILD_CONFIG,
  LABEL_COLOR,
  LABEL_COMMIT,
  LABEL_DEPLOYMENT,
  allocateSubnet,
  resolveRunUser,
  type AppContainer,
  type Color,
  type ContainerRuntime,
} from './runtime.js';
import { extractTarGz, tarDirectory } from './tar.js';
import { DEPLOYER_JOB_KINDS, parseJobPayload, type DeployerJobKind } from '../shared/jobs.js';
import { APP_LOGS_TTL_SECONDS, appLogsKey, appLogsMetaKey } from '../shared/runtime-logs.js';
import { DEPLOYER_STATUS_COMPONENT, type DeployerStatus, type RepoError } from '../shared/status.js';
import {
  GITHUB_TOKEN_SETTING,
  appDbAad,
  appRedisAad,
  decryptEnvValue,
  getSetting,
} from '../shared/secrets.js';
import {
  SHA_RE,
  appContainerName,
  appImageRepo,
  appNetworkName,
  isValidHostname,
} from '../shared/validation.js';

export type App = Selectable<DeployedAppsTable>;
export type Deployment = Selectable<DeploymentsTable>;

export interface SourceHost {
  branchHead(repo: string, branch: string, token: string): Promise<BranchHead>;
  tarball(repo: string, sha: string, token: string, maxBytes: number): Promise<Readable>;
  rate: RateInfo;
}

export interface DeployerConfig {
  version: string;
  pollSeconds: number;
  buildTimeoutMs: number;
  buildConcurrency: number;
  jobConcurrency: number;
  healthTimeoutMs: number;
  drainMs: number;
  stopGraceSeconds: number;
  keepImages: number;
  maxTarballBytes: number;
  maxSourceBytes: number;
  workDir: string;
  nodeImage: string;
  appsCgroupParent: string;
  buildCgroupParent: string;
  pidsLimit: number;
  tmpfsMb: number;
  logsIntervalMs: number;
  logsLines: number;
  networkPool: string;
  networkPrefix: number;
  memBudgetMb: number;
  /** Container id/name of the deployer itself (joined to app networks to probe), null in tests. */
  selfContainer: string | null;
  jobPollMs?: number;
  /**
   * Hostnames served by the platform itself (PUBLIC_URL's host, CONSOLE_HOSTNAME): an app site
   * for one of them would take precedence over the app-host / console sites in Caddy.
   */
  reservedHostnames?: string[];
  /** Deadline for downloading + extracting the source tarball (default: buildTimeoutMs). */
  sourceTimeoutMs?: number;
  statusIntervalMs?: number;
  healthIntervalMs?: number;
  /** Cloudflare DNS: due-row loop (default 5 s) and full reconcile (default 10 min). */
  dnsIntervalMs?: number;
  dnsReconcileMs?: number;
}

export interface DeployerDeps {
  db: DB;
  redis: Redis | null;
  ring: KeyRing;
  runtime: ContainerRuntime;
  proxy: ProxyControl;
  github: SourceHost;
  pg: PgProvisioner | null;
  redisAcl: RedisProvisioner | null;
  prober: Prober;
  log: Logger;
  config: DeployerConfig;
  /** Cloudflare DNS + tunnel automation (null/absent: wildcard mode only). */
  dns?: DnsManager | null;
}

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

class Mutex {
  private p: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.p.then(fn);
    this.p = r.then(
      () => undefined,
      () => undefined,
    );
    return r;
  }
}

class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

const now = () => new Date();
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface JobRow {
  id: string;
  kind: DeployerJobKind;
  payload: unknown;
  requested_by: string;
}

interface RunningJob {
  job: JobRow;
  appId: string | null;
  ac: AbortController;
  requeue: boolean;
}

export class Deployer {
  private readonly db: DB;
  private readonly rt: ContainerRuntime;
  private readonly log: Logger;
  private readonly cfg: DeployerConfig;
  private readonly running = new Map<string, RunningJob>();
  private readonly buildSem: Semaphore;
  private readonly proxyLock = new Mutex();
  private readonly appRedactors = new Map<string, Redactor>();
  private stopping = false;
  private loops: Promise<void>[] = [];
  private readonly stopAc = new AbortController();
  private githubToken: string | null = null;
  readonly status: DeployerStatus;

  constructor(private readonly deps: DeployerDeps) {
    this.db = deps.db;
    this.rt = deps.runtime;
    this.log = deps.log;
    this.cfg = deps.config;
    this.buildSem = new Semaphore(this.cfg.buildConcurrency);
    const t = now().toISOString();
    this.status = {
      version: 1,
      started_at: t,
      heartbeat_at: t,
      docker: { ok: false, error: null },
      proxy: { ok: false, error: null },
      github: {
        state: 'unknown',
        message: null,
        checked_at: null,
        retry_at: null,
        rate_limit_remaining: null,
      },
      budget: { total_mb: this.cfg.memBudgetMb, used_mb: 0 },
      apps: {},
      warnings: [],
      running_jobs: [],
    };
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    await this.reconcile();
    const loop = (name: string, everyMs: number, fn: () => Promise<unknown>) =>
      (async () => {
        while (!this.stopping) {
          try {
            await fn();
          } catch (e) {
            this.log.error({ loop: name, err: errMsg(e) }, 'deployer loop iteration failed');
          }
          await sleep(everyMs, this.stopAc.signal);
        }
      })();
    this.loops.push(
      loop('jobs', this.cfg.jobPollMs ?? 2000, () => this.claimJobs()),
      loop('poll', this.cfg.pollSeconds * 1000, () => this.pollRepos()),
      loop('status', this.cfg.statusIntervalMs ?? 15_000, () => this.tick()),
    );
    if (this.cfg.logsIntervalMs > 0 && this.deps.redis)
      this.loops.push(loop('logs', this.cfg.logsIntervalMs, () => this.shipLogs()));
    if (this.deps.redisAcl)
      this.loops.push(loop('redis-acl', 300_000, () => this.deps.redisAcl!.reapplyAll()));
    this.loops.push(loop('build-cache', 6 * 3600_000, () => this.rt.pruneBuildCache()));
    this.loops.push(loop('deployment-logs', 6 * 3600_000, () => this.pruneDeploymentLogs()));
    const dns = this.deps.dns;
    if (dns) {
      // Never blocks deploys: its own loops, its own error handling (app_dns rows).
      this.loops.push(loop('dns', this.cfg.dnsIntervalMs ?? 5000, () => dns.processDue()));
      this.loops.push(loop('dns-reconcile', this.cfg.dnsReconcileMs ?? 600_000, () => dns.reconcile()));
    }
  }

  /** Graceful stop: running builds are cancelled and their jobs requeued; deploy phases finish. */
  async stop(timeoutMs: number): Promise<void> {
    this.stopping = true;
    this.stopAc.abort();
    for (const r of this.running.values()) {
      r.requeue = true;
      r.ac.abort();
    }
    const deadline = Date.now() + timeoutMs;
    while (this.running.size && Date.now() < deadline) await sleep(200);
    await Promise.race([Promise.allSettled(this.loops), sleep(Math.max(0, deadline - Date.now()))]);
    await this.writeStatus().catch(() => undefined);
  }

  get busy(): number {
    return this.running.size;
  }

  // ---------------------------------------------------------------- jobs

  /** Claim as many queued jobs as concurrency allows (one per app). */
  async claimJobs(): Promise<void> {
    while (!this.stopping && this.running.size < this.cfg.jobConcurrency) {
      const busyApps = [...this.running.values()].map((r) => r.appId).filter((a): a is string => !!a);
      const syncBusy = [...this.running.values()].some((r) => r.job.kind === 'sync_repos');
      const kinds = DEPLOYER_JOB_KINDS.filter((k) => !(k === 'sync_repos' && syncBusy));
      const r = await sql<JobRow>`
        UPDATE platform_jobs SET status = 'running', started_at = now()
        WHERE id = (
          SELECT id FROM platform_jobs
          WHERE status = 'queued'
            AND kind = ANY(${sql.val(kinds)}::text[])
            AND NOT (coalesce(payload ->> 'app_id', '') = ANY(${sql.val(busyApps)}::text[]))
          ORDER BY id
          FOR UPDATE SKIP LOCKED
          LIMIT 1)
        RETURNING id::text AS id, kind, payload, requested_by`.execute(this.db);
      const job = r.rows[0];
      if (!job) return;
      const appId =
        job.payload &&
        typeof job.payload === 'object' &&
        typeof (job.payload as { app_id?: unknown }).app_id === 'string'
          ? (job.payload as { app_id: string }).app_id
          : null;
      const run: RunningJob = { job, appId, ac: new AbortController(), requeue: false };
      this.running.set(job.id, run);
      void this.runJob(run)
        .catch((e) => this.log.error({ job_id: job.id, err: errMsg(e) }, 'job bookkeeping failed'))
        .finally(() => this.running.delete(job.id));
    }
  }

  private async runJob(run: RunningJob): Promise<void> {
    const { job } = run;
    const log = this.log.child({ job_id: job.id, kind: job.kind });
    log.info('job started');
    let result: Record<string, unknown> = {};
    let status: 'done' | 'failed' | 'queued' = 'done';
    try {
      result = (await this.dispatch(run)) ?? {};
    } catch (e) {
      if (e instanceof Cancelled && run.requeue) status = 'queued';
      else {
        status = 'failed';
        result = { error: cleanLogLine(new Redactor([this.githubToken]).redact(errMsg(e)), 1000) };
      }
    }
    if (status === 'queued') {
      await this.persist(log, () =>
        this.db
          .updateTable('platform_jobs')
          .set({ status: 'queued', started_at: null })
          .where('id', '=', job.id)
          .execute(),
      );
      log.info('job requeued (shutdown)');
      return;
    }
    await this.persist(log, () =>
      this.db
        .updateTable('platform_jobs')
        .set({ status, finished_at: now(), result: JSON.stringify(result) })
        .where('id', '=', job.id)
        .execute(),
    );
    log[status === 'done' ? 'info' : 'warn']({ result }, 'job finished');
  }

  /**
   * Record a job's outcome even across a database outage longer than the pool's failover retry
   * window: a job must never stay 'running' while this process lives (the app stays busy, so no
   * other job of it starts meanwhile). On shutdown we give up; the next start fails the job.
   */
  private async persist(log: Logger, write: () => Promise<unknown>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await write();
        return;
      } catch (e) {
        if (this.stopping) throw e;
        log.error({ err: errMsg(e), attempt }, 'could not record the job outcome; retrying');
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)), this.stopAc.signal);
      }
    }
  }

  private async dispatch(run: RunningJob): Promise<Record<string, unknown> | void> {
    const { job } = run;
    switch (job.kind) {
      case 'deploy': {
        const p = parseJobPayload('deploy', job.payload);
        return this.handleDeploy(p, job.requested_by, run.ac.signal);
      }
      case 'rollback': {
        const p = parseJobPayload('rollback', job.payload);
        return this.handleRollback(p.app_id, p.deployment_id, job.requested_by, run.ac.signal);
      }
      case 'restart_app': {
        const p = parseJobPayload('restart_app', job.payload);
        return this.handleRestart(p.app_id, job.requested_by, run.ac.signal);
      }
      case 'delete_app': {
        const p = parseJobPayload('delete_app', job.payload);
        return this.handleDelete(p.app_id, p.drop_database === true);
      }
      case 'sync_repos': {
        const p = parseJobPayload('sync_repos', job.payload);
        return this.pollRepos(p.app_id ?? null);
      }
    }
  }

  private async loadApp(appId: string): Promise<App> {
    const app = await this.db
      .selectFrom('deployed_apps')
      .selectAll()
      .where('id', '=', appId)
      .executeTakeFirst();
    if (!app) throw new Error('app not found');
    if (app.deleted_at || app.status === 'deleting') throw new Error('app is deleted');
    return app;
  }

  private async token(): Promise<string> {
    const t = await getSetting(this.db, this.deps.ring, GITHUB_TOKEN_SETTING);
    if (!t) throw new Error('no GitHub token configured (platform_settings.github_token)');
    this.githubToken = t;
    return t;
  }

  async handleDeploy(
    p: {
      app_id: string;
      ref?: string;
      deployment_id?: string;
      trigger?: 'auto' | 'manual';
      reason?: 'create' | 'manual' | 'config';
    },
    requestedBy: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const app = await this.loadApp(p.app_id);
    // DNS is asynchronous and best effort: a Cloudflare problem never fails or delays a deploy.
    this.deps.dns
      ?.kick(app.id)
      .catch((e: unknown) => this.log.warn({ app: app.slug, err: errMsg(e) }, 'dns kick failed'));
    let dep: Deployment | undefined;
    if (p.deployment_id) {
      dep = await this.db
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', p.deployment_id)
        .where('app_id', '=', app.id)
        .where('status', '=', 'queued')
        .executeTakeFirst();
    }
    // A newer queued auto deploy of the same app makes this one pointless.
    if (dep && p.trigger === 'auto') {
      const newer = await this.db
        .selectFrom('deployments')
        .select('id')
        .where('app_id', '=', app.id)
        .where('status', '=', 'queued')
        .where('trigger', '=', 'auto')
        .where('id', '!=', dep.id)
        // Compare inside SQL: a JS Date drops the microseconds Postgres keeps.
        .where(sql<boolean>`created_at > (select d2.created_at from deployments d2 where d2.id = ${dep.id})`)
        .executeTakeFirst();
      if (newer) {
        await this.finishDeployment(dep.id, 'cancelled', 'superseded by a newer commit');
        return { deployment_id: dep.id, status: 'cancelled' };
      }
    }
    let sha = p.ref && /^[0-9a-f]{40}$/.test(p.ref) ? p.ref : null;
    let message: string | null = dep?.commit_message ?? null;
    if (!sha) {
      const head = await this.deps.github.branchHead(
        app.repo_full_name,
        p.ref ?? app.branch,
        await this.token(),
      );
      sha = head.sha;
      message = head.message;
    }
    if (!dep) {
      dep = await this.db
        .insertInto('deployments')
        .values({
          app_id: app.id,
          commit_sha: sha,
          commit_message: message,
          trigger: p.trigger ?? (p.reason === 'config' ? 'config' : 'manual'),
          requested_by: requestedBy,
          status: 'queued',
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    return this.runDeployment(app, dep, { sha, reuseImage: null, signal });
  }

  async handleRollback(appId: string, targetId: string, requestedBy: string, signal: AbortSignal) {
    const app = await this.loadApp(appId);
    const target = await this.db
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', targetId)
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (!target) throw new Error('deployment to roll back to not found for this app');
    if (!target.commit_sha && !target.image_ref) throw new Error('target deployment has no image or commit');
    const dep = await this.db
      .insertInto('deployments')
      .values({
        app_id: app.id,
        commit_sha: target.commit_sha,
        commit_message: target.commit_message,
        trigger: 'rollback',
        requested_by: requestedBy,
        rollback_of: target.id,
        status: 'queued',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return this.runDeployment(app, dep, { sha: target.commit_sha, reuseImage: target.image_ref, signal });
  }

  async handleRestart(appId: string, requestedBy: string, signal: AbortSignal) {
    const app = await this.loadApp(appId);
    const current = app.current_deployment_id
      ? await this.db
          .selectFrom('deployments')
          .selectAll()
          .where('id', '=', app.current_deployment_id)
          .executeTakeFirst()
      : undefined;
    if (!current) return this.handleDeploy({ app_id: app.id }, requestedBy, signal);
    const dep = await this.db
      .insertInto('deployments')
      .values({
        app_id: app.id,
        commit_sha: current.commit_sha,
        commit_message: current.commit_message,
        trigger: 'config',
        requested_by: requestedBy,
        status: 'queued',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return this.runDeployment(app, dep, { sha: current.commit_sha, reuseImage: current.image_ref, signal });
  }

  // ---------------------------------------------------------------- deploy pipeline

  private async appSecrets(app: App): Promise<{ vars: UserVar[]; redactor: Redactor }> {
    const rows = await this.db
      .selectFrom('app_env_vars')
      .select(['key', 'value_encrypted', 'is_secret'])
      .where('app_id', '=', app.id)
      .orderBy('key')
      .execute();
    const vars = rows.map((r) => ({
      key: r.key,
      value: decryptEnvValue(this.deps.ring, app.id, r.key, r.value_encrypted),
      is_secret: r.is_secret,
    }));
    const redactor = new Redactor([this.githubToken, ...vars.filter((v) => v.is_secret).map((v) => v.value)]);
    return { vars, redactor };
  }

  private buildConfigHash(app: App, sha: string): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          v: 1,
          sha,
          root_dir: app.root_dir,
          build_mode: app.build_mode,
          dockerfile_path: app.dockerfile_path,
          port: app.port,
          node_image: this.cfg.nodeImage,
        }),
      )
      .digest('hex')
      .slice(0, 32);
  }

  private async finishDeployment(id: string, status: 'failed' | 'cancelled', error: string | null) {
    await this.db
      .updateTable('deployments')
      .set({ status, error, finished_at: now() })
      .where('id', '=', id)
      .execute();
  }

  private checkSignal(signal: AbortSignal) {
    if (signal.aborted) throw new Cancelled();
  }

  async runDeployment(
    app: App,
    dep: Deployment,
    opts: { sha: string | null; reuseImage: string | null; signal: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const { vars, redactor } = await this.appSecrets(app);
    const dlog = await DeploymentLog.open(this.db, dep.id, redactor);
    const say = (line: string) => dlog.write('system', line);
    const previousStatus = app.status;
    await this.db
      .updateTable('deployments')
      .set({ status: 'building', started_at: now(), commit_sha: opts.sha ?? dep.commit_sha })
      .where('id', '=', dep.id)
      .execute();
    await this.db
      .updateTable('deployed_apps')
      .set({ status: 'deploying', updated_at: now() })
      .where('id', '=', app.id)
      .execute();
    let newContainer: string | null = null;
    try {
      // 1. Image
      const image = await this.obtainImage(app, dep, opts, dlog);
      this.checkSignal(opts.signal);

      // 2. Budget
      await this.db
        .updateTable('deployments')
        .set({ status: 'deploying', image_ref: image })
        .where('id', '=', dep.id)
        .execute();
      const live = await this.db
        .selectFrom('deployed_apps')
        .select(['id', 'memory_mb', 'current_deployment_id'])
        .where('deleted_at', 'is', null)
        .where('status', '!=', 'deleting')
        .execute();
      const budget = checkMemoryBudget(
        live.map((a) => ({ id: a.id, memory_mb: a.memory_mb, live: a.current_deployment_id !== null })),
        { id: app.id, memory_mb: app.memory_mb },
        this.cfg.memBudgetMb,
      );
      if (!budget.ok) throw new Error(budget.error);

      // 3. Data services
      let databaseUrl: string | undefined;
      let redisUrl: string | undefined;
      let redisPrefix: string | undefined;
      if (app.wants_database) {
        if (!this.deps.pg)
          throw new Error('app wants a database but PG_PLATFORM_ADMIN_PASSWORD is not configured');
        databaseUrl = (await this.deps.pg.ensure(app.id, app.slug)).url;
        say(`database ${app.slug} ready (DATABASE_URL)`);
      }
      if (app.wants_redis) {
        if (!this.deps.redisAcl)
          throw new Error('app wants Redis but the Redis provisioner is not configured');
        const r = await this.deps.redisAcl.ensure(app.id, app.slug);
        redisUrl = r.url;
        redisPrefix = r.prefix;
        say(`redis ACL user ready (key prefix ${r.prefix})`);
      }
      const built = buildAppEnv(vars, {
        slug: app.slug,
        hostname: app.hostname,
        port: app.port,
        deploymentId: dep.id,
        commitSha: opts.sha ?? dep.commit_sha,
        databaseUrl,
        redisUrl,
        redisKeyPrefix: redisPrefix,
      });
      for (const s of built.secrets) redactor.add(s);
      for (const u of [databaseUrl, redisUrl]) if (u) redactor.add(decodeURIComponent(new URL(u).password));
      this.appRedactors.set(app.id, redactor);
      if (built.ignored.length) say(`ignored reserved or invalid variables: ${built.ignored.join(', ')}`);

      // 4. Network
      const network = await this.ensureNetwork(app);
      this.checkSignal(opts.signal);

      // 5. Container (other color)
      const containers = (await this.rt.listAppContainers()).filter((c) => c.slug === app.slug);
      const current = containers.find(
        (c) => c.deploymentId === app.current_deployment_id && c.deploymentId !== null,
      );
      const color: Color = current?.color === 'blue' ? 'green' : 'blue';
      const name = appContainerName(app.slug, color);
      for (const stale of containers.filter((c) => c.name === name)) {
        say(`removing stale container ${stale.name}`);
        await this.rt.removeContainer(stale.id);
      }
      const img = await this.rt.inspectImage(image);
      if (!img) throw new Error(`image ${image} not found`);
      const user = resolveRunUser(img.user);
      newContainer = await this.rt.createContainer({
        name,
        image,
        env: built.env,
        user,
        memoryMb: app.memory_mb,
        cpuMillis: app.cpu_millis,
        pidsLimit: this.cfg.pidsLimit,
        tmpfsMb: this.cfg.tmpfsMb,
        readOnlyRootfs: !app.writable_rootfs,
        network,
        labels: {
          [LABEL_APP]: app.slug,
          [LABEL_COLOR]: color,
          [LABEL_DEPLOYMENT]: dep.id,
          ...(opts.sha ? { [LABEL_COMMIT]: opts.sha } : {}),
        },
        cgroupParent: this.cfg.appsCgroupParent,
      });
      await this.rt.startContainer(newContainer);
      dlog.write(
        'deploy',
        `started ${name} (user ${user}, ${app.memory_mb} MB, ${app.cpu_millis / 1000} CPU)`,
      );

      // 6. Health
      await this.waitHealthy(app, newContainer, network, opts.signal, dlog);
      dlog.write('deploy', `${name} is healthy`);
      this.checkSignal(opts.signal);

      // 7. Switch the proxy (the point of no return)
      await this.syncProxy({ slug: app.slug, upstream: `${name}:${app.port}` });
      dlog.write('deploy', `proxy now routes ${app.hostname} to ${name}`);
      await this.db.transaction().execute(async (trx) => {
        if (app.current_deployment_id && app.current_deployment_id !== dep.id)
          await trx
            .updateTable('deployments')
            .set({ status: 'superseded' })
            .where('id', '=', app.current_deployment_id)
            .where('status', '=', 'live')
            .execute();
        await trx
          .updateTable('deployments')
          .set({ status: 'live', finished_at: now(), image_ref: image, error: null })
          .where('id', '=', dep.id)
          .execute();
        await trx
          .updateTable('deployed_apps')
          .set({ status: 'live', current_deployment_id: dep.id, updated_at: now() })
          .where('id', '=', app.id)
          .execute();
      });
      newContainer = null; // now owned by the live state

      // 8. Drain and stop the previous color
      if (current) {
        dlog.write('deploy', `draining ${current.name} for ${Math.round(this.cfg.drainMs / 1000)} s`);
        await sleep(this.cfg.drainMs);
        await this.rt.stopContainer(current.id, this.cfg.stopGraceSeconds);
        await this.rt.removeContainer(current.id);
        dlog.write('deploy', `stopped ${current.name}`);
      }
      await this.pruneImages(app.slug).catch((e) => say(`image cleanup failed: ${errMsg(e)}`));
      say('deployment live');
      await dlog.flush();
      return { deployment_id: dep.id, status: 'live', image_ref: image };
    } catch (e) {
      const cancelled = e instanceof Cancelled;
      const message = cancelled ? 'cancelled (deployer shutting down)' : redactor.redact(errMsg(e));
      if (newContainer) {
        if (!cancelled) {
          const lines = await this.rt.containerLogs(newContainer, 60).catch(() => [] as string[]);
          if (lines.length) dlog.write('deploy', '--- last lines of the new container ---');
          for (const l of lines) dlog.write('deploy', l);
        }
        await this.rt.removeContainer(newContainer).catch(() => undefined);
      }
      dlog.write('system', cancelled ? 'deployment cancelled' : `deployment failed: ${message}`);
      await dlog.flush();
      await this.finishDeployment(dep.id, cancelled ? 'cancelled' : 'failed', message);
      const stillLive = await this.hasLiveContainer(app);
      await this.db
        .updateTable('deployed_apps')
        .set({
          status: stillLive
            ? 'live'
            : cancelled && previousStatus !== 'deploying'
              ? previousStatus
              : 'failed',
          updated_at: now(),
        })
        .where('id', '=', app.id)
        .execute();
      if (cancelled) throw e;
      throw new Error(message, { cause: e });
    }
  }

  private async obtainImage(
    app: App,
    dep: Deployment,
    opts: { sha: string | null; reuseImage: string | null; signal: AbortSignal },
    dlog: DeploymentLog,
  ): Promise<string> {
    if (opts.reuseImage) {
      const img = await this.rt.inspectImage(opts.reuseImage);
      if (img && img.labels[LABEL_APP] === app.slug) {
        dlog.write('system', `reusing image ${opts.reuseImage}`);
        return opts.reuseImage;
      }
      dlog.write('system', `image ${opts.reuseImage} is gone; rebuilding commit ${opts.sha ?? '?'}`);
    }
    const sha = opts.sha;
    if (!sha || !SHA_RE.test(sha) || sha.length !== 40) throw new Error('no commit to build');
    const tag = `${appImageRepo(app.slug)}:${sha.slice(0, 12)}`;
    const cfgHash = this.buildConfigHash(app, sha);
    const existing = await this.rt.inspectImage(tag);
    if (
      existing &&
      existing.labels[LABEL_BUILD_CONFIG] === cfgHash &&
      existing.labels[LABEL_APP] === app.slug
    ) {
      dlog.write('system', `image ${tag} already built for this commit and configuration; reusing it`);
      return tag;
    }
    return this.buildSem.run(async () => {
      this.checkSignal(opts.signal);
      const token = await this.token();
      dlog.redactor.add(token);
      const dir = join(this.cfg.workDir, dep.id);
      await rm(dir, { recursive: true, force: true });
      await mkdir(join(dir, 'src'), { recursive: true, mode: 0o700 });
      const started = Date.now();
      try {
        dlog.write('system', `fetching ${app.repo_full_name}@${sha.slice(0, 12)}`);
        const ex = await this.fetchSource(app, sha, token, join(dir, 'src'), opts.signal, dlog);
        dlog.write('system', `source extracted: ${ex.files} files, ${Math.round(ex.bytes / 1024)} KiB`);
        this.checkSignal(opts.signal);
        const plan = await planBuild({
          srcRoot: join(dir, 'src'),
          rootDir: app.root_dir,
          buildMode: app.build_mode,
          dockerfilePath: app.dockerfile_path,
          nodeImage: this.cfg.nodeImage,
          port: app.port,
        });
        if (plan.generated) {
          // Never write through whatever the repository put at that path (a symlink, say).
          const generatedPath = join(plan.contextDir, PLATFORM_DOCKERFILE);
          await rm(generatedPath, { force: true, recursive: true });
          await writeFile(generatedPath, plan.generated, { mode: 0o644, flag: 'wx' });
          dlog.write(
            'system',
            `no Dockerfile: building with the platform Node.js template (${PLATFORM_DOCKERFILE})`,
          );
          for (const l of plan.generated.split('\n')) if (l.trim()) dlog.write('build', `  ${l}`);
        } else dlog.write('system', `building with ${plan.dockerfile}`);
        const ignore = await readFile(join(plan.contextDir, '.dockerignore'), 'utf8').catch(() => null);
        const exclude = dockerignoreFilter(ignore, [plan.dockerfile, PLATFORM_DOCKERFILE]);
        await this.rt.build({
          context: tarDirectory(plan.contextDir, '', (rel) => exclude(rel)),
          dockerfile: plan.dockerfile,
          tag,
          labels: { [LABEL_APP]: app.slug, [LABEL_BUILD_CONFIG]: cfgHash, [LABEL_COMMIT]: sha },
          cgroupParent: this.cfg.buildCgroupParent,
          timeoutMs: this.cfg.buildTimeoutMs,
          signal: opts.signal,
          onLine: (l) => dlog.write('build', l),
        });
        dlog.write('system', `image ${tag} built in ${Math.round((Date.now() - started) / 1000)} s`);
        return tag;
      } catch (e) {
        if (opts.signal.aborted) throw new Cancelled();
        throw e;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  /**
   * Download and extract the tarball under one deadline: socket timeouts only catch silence,
   * not a body that trickles forever, and a stuck download would hold a build slot for good.
   */
  private async fetchSource(
    app: App,
    sha: string,
    token: string,
    dest: string,
    signal: AbortSignal,
    dlog: DeploymentLog,
  ) {
    const timeoutMs = this.cfg.sourceTimeoutMs ?? this.cfg.buildTimeoutMs;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let tgz: Readable | null = null;
    const onAbort = () =>
      tgz?.destroy(
        new Error(
          signal.aborted ? 'cancelled' : `source download timed out after ${Math.round(timeoutMs / 1000)} s`,
        ),
      );
    deadline.addEventListener('abort', onAbort, { once: true });
    try {
      tgz = await this.deps.github.tarball(app.repo_full_name, sha, token, this.cfg.maxTarballBytes);
      if (deadline.aborted) onAbort();
      return await extractTarGz(tgz, {
        dest,
        stripComponents: 1,
        maxBytes: this.cfg.maxSourceBytes,
        maxEntries: 200_000,
        onWarning: (w) => dlog.write('system', w),
      });
    } catch (e) {
      if (signal.aborted) throw new Cancelled();
      if (deadline.aborted)
        throw new Error(`source download timed out after ${Math.round(timeoutMs / 1000)} s`, { cause: e });
      throw e;
    } finally {
      deadline.removeEventListener('abort', onAbort);
      tgz?.destroy();
    }
  }

  private async waitHealthy(app: App, id: string, network: string, signal: AbortSignal, dlog: DeploymentLog) {
    const deadline = Date.now() + this.cfg.healthTimeoutMs;
    const self = this.cfg.selfContainer;
    if (self) await this.rt.connect(network, self);
    try {
      let consecutive = 0;
      let lastStatus: number | null | undefined;
      while (Date.now() < deadline) {
        this.checkSignal(signal);
        const st = await this.rt.inspectContainer(id);
        if (!st) throw new Error('container disappeared');
        if (!st.running || st.restartCount > 0)
          throw new Error(
            `container exited (code ${st.exitCode}${st.oomKilled ? ', killed: out of memory, raise memory_mb' : ''})`,
          );
        const ip = st.ips[network];
        const status = ip
          ? await this.deps.prober(
              { ip, port: app.port, hostname: app.hostname, path: app.healthcheck_path },
              3000,
            )
          : null;
        if (status !== lastStatus) {
          dlog.write('deploy', `health check ${app.healthcheck_path}: ${status ?? 'no response'}`);
          lastStatus = status;
        }
        if (isHealthyStatus(status)) {
          if (++consecutive >= 2) return;
        } else consecutive = 0;
        await sleep(this.cfg.healthIntervalMs ?? 1000, signal);
      }
      throw new Error(
        `not healthy after ${Math.round(this.cfg.healthTimeoutMs / 1000)} s (needs an HTTP status < 500 on port ${app.port}${app.healthcheck_path})`,
      );
    } finally {
      if (self) await this.rt.disconnect(network, self).catch(() => undefined);
    }
  }

  private async ensureNetwork(app: App): Promise<string> {
    const nets = await this.rt.listAppNetworks();
    const mine = nets.find((n) => n.slug === app.slug);
    let name: string;
    if (mine) name = mine.name;
    else {
      const subnet = allocateSubnet(
        this.cfg.networkPool,
        this.cfg.networkPrefix,
        nets.map((n) => n.subnet ?? '').filter(Boolean),
      );
      if (!subnet) throw new Error('APPS_NETWORK_POOL is exhausted');
      name = (await this.rt.ensureAppNetwork(app.slug, subnet)).name;
    }
    await this.attachPlatform(app, name);
    return name;
  }

  /** Connect the proxy and the data fronts the app needs to its network (idempotent). */
  private async attachPlatform(app: Pick<App, 'wants_database' | 'wants_redis'>, network: string) {
    for (const a of await this.rt.listAttachables())
      if (a.role === 'proxy') await this.rt.connect(network, a.id);
    const want = new Set<string>([
      ...(app.wants_database ? ['pg'] : []),
      ...(app.wants_redis ? ['redis'] : []),
    ]);
    for (const f of await this.rt.listDataFronts()) {
      const aliases = f.aliases.filter((x) => want.has(x));
      if (aliases.length) await this.rt.connect(network, f.id, aliases);
    }
  }

  private async hasLiveContainer(app: App): Promise<boolean> {
    const fresh = await this.db
      .selectFrom('deployed_apps')
      .select('current_deployment_id')
      .where('id', '=', app.id)
      .executeTakeFirst();
    if (!fresh?.current_deployment_id) return false;
    const cs = await this.rt.listAppContainers().catch(() => [] as AppContainer[]);
    return cs.some(
      (c) => c.slug === app.slug && c.deploymentId === fresh.current_deployment_id && c.state === 'running',
    );
  }

  /** Render routes for every app from the DB + live containers, then apply (serialised). */
  async syncProxy(override?: { slug: string; upstream: string | null }): Promise<void> {
    await this.proxyLock.run(async () => {
      const apps = await this.db
        .selectFrom('deployed_apps')
        .select(['slug', 'hostname', 'port', 'current_deployment_id'])
        .where('deleted_at', 'is', null)
        .where('status', '!=', 'deleting')
        .execute();
      const containers = await this.rt.listAppContainers();
      const reserved = new Set((this.cfg.reservedHostnames ?? []).map((h) => h.toLowerCase()));
      // One bad row must not take every app's routes down (renderAppsCaddy throws on it).
      const routable = apps.filter((a) => {
        const okHost = isValidHostname(a.hostname) && !reserved.has(a.hostname.toLowerCase());
        if (!okHost)
          this.log.error({ slug: a.slug, hostname: a.hostname }, 'refusing to route this hostname');
        return okHost;
      });
      const routes: RouteEntry[] = routable.map((a) => {
        if (override && override.slug === a.slug)
          return { hostname: a.hostname, upstream: override.upstream };
        const c = containers.find(
          (x) => x.slug === a.slug && x.deploymentId === a.current_deployment_id && a.current_deployment_id,
        );
        return { hostname: a.hostname, upstream: c && c.state === 'running' ? `${c.name}:${a.port}` : null };
      });
      const text = renderAppsCaddy(routes);
      if ((await this.deps.proxy.current()) === text) return;
      await this.deps.proxy.apply(text);
    });
  }

  private async pruneImages(slug: string): Promise<void> {
    const images = (await this.rt.listAppImages(slug)).sort((a, b) => b.created - a.created);
    const containers = (await this.rt.listAppContainers()).filter((c) => c.slug === slug);
    const inUse = new Set(containers.map((c) => c.image));
    const keep = new Set(images.slice(0, this.cfg.keepImages).map((i) => i.id));
    for (const img of images) {
      if (keep.has(img.id) || inUse.has(img.id) || img.tags.some((t) => inUse.has(t))) continue;
      for (const t of img.tags) await this.rt.removeImage(t);
      if (!img.tags.length) await this.rt.removeImage(img.id);
    }
  }

  /**
   * deployment_logs grows with every deploy (up to 20k lines each, auto deploys on every push):
   * keep the logs of the `keep` most recent deployments of each app, and of its live one.
   */
  async pruneDeploymentLogs(keep = 25): Promise<void> {
    const r = await sql`
      DELETE FROM deployment_logs l
      USING (
        SELECT id FROM (
          SELECT d.id, row_number() OVER (PARTITION BY d.app_id ORDER BY d.created_at DESC, d.id DESC) AS rn
          FROM deployments d
          WHERE NOT EXISTS (SELECT 1 FROM deployed_apps a WHERE a.current_deployment_id = d.id)
        ) ranked
        WHERE rn > ${keep}
      ) old
      WHERE l.deployment_id = old.id`.execute(this.db);
    if (r.numAffectedRows) this.log.info({ lines: Number(r.numAffectedRows) }, 'pruned old deployment logs');
  }

  // ---------------------------------------------------------------- delete

  /**
   * Delete an app (delete_app job), or purge the data of an app deleted earlier while keeping it
   * (same job with drop_database true: the cleanup is idempotent).
   *
   * Everything below is named after the slug. That is only safe while the slug belongs to this
   * app: an unreleased row owns its slug exclusively (partial unique index, migration 0006). Once
   * released, the slug may belong to a NEW app, so a replayed or retried job for this (old) app id
   * must not touch anything: it is refused.
   *
   * When nothing named after the slug is left (data included), the slug is released.
   */
  async handleDelete(appId: string, dropDatabase: boolean): Promise<Record<string, unknown>> {
    const app = await this.db
      .selectFrom('deployed_apps')
      .selectAll()
      .where('id', '=', appId)
      .executeTakeFirst();
    if (!app) throw new Error('app not found');
    if (app.released_at)
      throw new Error(
        'refused: this app was already deleted and its slug released (it may belong to another app now); nothing was touched',
      );
    await this.db
      .updateTable('deployed_apps')
      .set({ status: 'deleting', deleted_at: app.deleted_at ?? now(), auto_deploy: false, updated_at: now() })
      .where('id', '=', app.id)
      .where('released_at', 'is', null)
      .execute();
    await this.db
      .updateTable('platform_jobs')
      .set({ status: 'cancelled', finished_at: now(), result: JSON.stringify({ error: 'app deleted' }) })
      .where('status', '=', 'queued')
      .where(sql<boolean>`payload ->> 'app_id' = ${app.id}`)
      .execute();
    await this.db
      .updateTable('deployments')
      .set({ status: 'cancelled', finished_at: now(), error: 'app deleted' })
      .where('app_id', '=', app.id)
      .where('status', '=', 'queued')
      .execute();
    await this.syncProxy();
    for (const c of (await this.rt.listAppContainers()).filter((x) => x.slug === app.slug)) {
      await this.rt.stopContainer(c.id, this.cfg.stopGraceSeconds).catch(() => undefined);
      await this.rt.removeContainer(c.id);
    }
    await this.rt.removeAppNetwork(app.slug);
    for (const img of await this.rt.listAppImages(app.slug)) {
      for (const t of img.tags) await this.rt.removeImage(t).catch(() => undefined);
      await this.rt.removeImage(img.id).catch(() => undefined);
    }
    let redisRemoved = false;
    if (this.deps.redisAcl) {
      await this.deps.redisAcl.remove(app.id, app.slug, dropDatabase);
      redisRemoved = true;
    }
    let databaseDropped = false;
    const hasDb = await this.db
      .selectFrom('app_databases')
      .select('db_name')
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (dropDatabase && hasDb) {
      if (!this.deps.pg)
        throw new Error('cannot drop the database: PG_PLATFORM_ADMIN_PASSWORD is not configured');
      await this.deps.pg.drop(app.id, app.slug);
      databaseDropped = true;
    }
    if (this.deps.redis)
      await this.deps.redis.del(appLogsKey(app.slug), appLogsMetaKey(app.slug)).catch(() => undefined);
    await this.db
      .updateTable('deployed_apps')
      .set({ current_deployment_id: null, updated_at: now() })
      .where('id', '=', app.id)
      .execute();
    delete this.status.apps[app.id];
    this.appRedactors.delete(app.id);

    // Cloudflare: only the records commented with THIS app id and the ingress rule the platform
    // added (if no live app uses the hostname). A failure is reported, never blocks the delete:
    // the DNS reconcile loop removes orphans of deleted apps later.
    let dns: Record<string, unknown> | undefined;
    if (this.deps.dns) {
      try {
        dns = await this.deps.dns.removeApp(app);
      } catch (e) {
        dns = { error: errMsg(e).slice(0, 300), note: 'will be retried by the DNS reconcile loop' };
        this.log.warn({ app: app.slug, err: errMsg(e) }, 'cloudflare cleanup failed');
      }
    }

    const left = await this.slugLeftovers(app);
    let released = false;
    if (!left.length) {
      const r = await this.db
        .updateTable('deployed_apps')
        .set({ released_at: now(), updated_at: now() })
        .where('id', '=', app.id)
        .where('released_at', 'is', null)
        .where('deleted_at', 'is not', null)
        .executeTakeFirst();
      released = Number(r.numUpdatedRows) === 1;
    }
    const dataKept = left.filter((l) => l === 'database' || l === 'redis_keys');
    return {
      deleted: true,
      database_dropped: databaseDropped,
      database_kept: !!hasDb && !databaseDropped ? hasDb.db_name : null,
      redis_acl_removed: redisRemoved,
      redis_keys_kept: left.includes('redis_keys'),
      slug_released: released,
      ...(released ? {} : { reserved_by: left }),
      ...(dns ? { dns } : {}),
      note: released
        ? `slug ${app.slug} released: a new app may use it (and ${app.hostname})`
        : dataKept.length
          ? `data kept: slug ${app.slug} stays reserved until the data is purged (purge the deleted app's data to free it)`
          : `some resources named after ${app.slug} are left (${left.join(', ')}): slug stays reserved; run the purge again`,
    };
  }

  /**
   * What is still named after the app's slug. Empty = the slug can be handed to a new app
   * without it inheriting anything (containers, network, images, database / role, Redis ACL user
   * or keys, runtime logs). When a data service cannot be checked, its leftovers are assumed.
   */
  private async slugLeftovers(app: App): Promise<string[]> {
    const left: string[] = [];
    if ((await this.rt.listAppContainers()).some((c) => c.slug === app.slug)) left.push('containers');
    if ((await this.rt.listAppNetworks()).some((n) => n.slug === app.slug)) left.push('network');
    if ((await this.rt.listAppImages(app.slug)).length) left.push('images');
    const dbRow = await this.db
      .selectFrom('app_databases')
      .select('app_id')
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (dbRow || (this.deps.pg && (await this.deps.pg.exists(app.slug)))) left.push('database');
    const aclRow = await this.db
      .selectFrom('app_redis_users')
      .select('app_id')
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (aclRow) left.push('redis_acl');
    if (this.deps.redisAcl ? await this.deps.redisAcl.hasKeys(app.slug) : app.wants_redis)
      left.push('redis_keys');
    if (this.deps.redis && (await this.deps.redis.exists(appLogsKey(app.slug), appLogsMetaKey(app.slug))))
      left.push('runtime_logs');
    return left;
  }

  // ---------------------------------------------------------------- repository polling

  async pollRepos(onlyAppId: string | null = null): Promise<Record<string, unknown>> {
    const gh = this.status.github;
    const retryAt = gh.retry_at ? Date.parse(gh.retry_at) : 0;
    if (gh.state === 'rate_limited' && retryAt > Date.now())
      return { skipped: 'rate_limited', retry_at: gh.retry_at };
    let token: string | undefined;
    try {
      token = await getSetting(this.db, this.deps.ring, GITHUB_TOKEN_SETTING);
    } catch {
      Object.assign(gh, {
        state: 'invalid_token',
        message: 'the stored token does not decrypt (key ring changed?)',
      });
      return { skipped: 'invalid_token' };
    }
    if (!token) {
      Object.assign(gh, {
        state: 'missing_token',
        message: 'no GitHub token configured',
        checked_at: now().toISOString(),
      });
      return { skipped: 'missing_token' };
    }
    this.githubToken = token;
    let q = this.db
      .selectFrom('deployed_apps')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('status', 'not in', ['paused', 'deleting']);
    q = onlyAppId ? q.where('id', '=', onlyAppId) : q.where('auto_deploy', '=', true);
    const apps = await q.orderBy('slug').execute();
    let triggered = 0;
    for (const app of apps) {
      const st = (this.status.apps[app.id] ??= {
        slug: app.slug,
        container: null,
        repo_error: null,
        last_polled_sha: null,
      });
      try {
        const head = await this.deps.github.branchHead(app.repo_full_name, app.branch, token);
        st.repo_error = null;
        st.last_polled_sha = head.sha;
        Object.assign(gh, { state: 'ok', message: null, retry_at: null });
        const changed = head.sha !== app.last_seen_sha;
        await this.db
          .updateTable('deployed_apps')
          .set({ last_checked_at: now(), ...(changed && app.auto_deploy ? { last_seen_sha: head.sha } : {}) })
          .where('id', '=', app.id)
          .execute();
        if (changed && app.auto_deploy) {
          const dep = await this.db
            .insertInto('deployments')
            .values({
              app_id: app.id,
              commit_sha: head.sha,
              commit_message: head.message,
              trigger: 'auto',
              requested_by: 'deployer',
              status: 'queued',
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          await this.db
            .insertInto('platform_jobs')
            .values({
              kind: 'deploy',
              payload: JSON.stringify({
                app_id: app.id,
                ref: head.sha,
                deployment_id: dep.id,
                trigger: 'auto',
              }),
              requested_by: 'deployer',
            })
            .execute();
          triggered++;
          this.log.info({ slug: app.slug, sha: head.sha.slice(0, 12) }, 'new commit detected; deploy queued');
        }
      } catch (e) {
        if (!(e instanceof GithubError)) throw e;
        if (e.kind === 'invalid_token' || e.kind === 'rate_limited' || e.kind === 'network') {
          Object.assign(gh, {
            state: e.kind === 'network' ? 'error' : e.kind,
            message: e.message,
            retry_at: e.retryAt?.toISOString() ?? null,
          });
          break; // global condition: stop this round
        }
        const code: RepoError['code'] =
          e.kind === 'not_found' || e.kind === 'forbidden' || e.kind === 'unprocessable' ? e.kind : 'http';
        st.repo_error = { code, message: e.message, at: now().toISOString() };
        await this.db
          .updateTable('deployed_apps')
          .set({ last_checked_at: now() })
          .where('id', '=', app.id)
          .execute();
      }
    }
    gh.checked_at = now().toISOString();
    gh.rate_limit_remaining = this.deps.github.rate.remaining;
    return { apps: apps.length, triggered, github: gh.state };
  }

  // ---------------------------------------------------------------- reconcile / status / logs

  /** Startup reconciliation: interrupted work, orphan containers / networks / images, proxy routes. */
  async reconcile(): Promise<void> {
    const interrupted = await this.db
      .updateTable('platform_jobs')
      .set({
        status: 'failed',
        finished_at: now(),
        result: JSON.stringify({ error: 'interrupted by a deployer restart' }),
      })
      .where('status', '=', 'running')
      .where('kind', 'in', [...DEPLOYER_JOB_KINDS])
      .returning('id')
      .execute();
    await this.db
      .updateTable('deployments')
      .set({ status: 'failed', finished_at: now(), error: 'interrupted by a deployer restart' })
      .where('status', 'in', ['building', 'deploying'])
      .execute();
    if (interrupted.length) this.log.warn({ jobs: interrupted.length }, 'marked interrupted jobs failed');

    const apps = await this.db.selectFrom('deployed_apps').selectAll().execute();
    const active = new Map(
      apps.filter((a) => !a.deleted_at && a.status !== 'deleting').map((a) => [a.slug, a]),
    );
    const containers = await this.rt.listAppContainers();
    const orphans: AppContainer[] = [];
    for (const c of containers) {
      const app = active.get(c.slug);
      const keep = app && app.current_deployment_id && c.deploymentId === app.current_deployment_id;
      if (!keep) {
        orphans.push(c);
        continue;
      }
      if (c.state !== 'running') {
        this.log.warn({ container: c.name }, 'live container not running; starting it');
        await this.rt.startContainer(c.id).catch((e) => this.log.error({ err: errMsg(e) }, 'start failed'));
      }
    }
    // Interrupted mid-switch, the proxies may still route to a container the database does not
    // consider live: point them back at the live containers BEFORE removing anything.
    await this.syncProxy().catch((e) =>
      this.log.error({ err: errMsg(e) }, 'proxy sync before orphan cleanup failed'),
    );
    for (const c of orphans) {
      this.log.warn({ container: c.name }, 'removing orphan app container');
      await this.rt.stopContainer(c.id, 5).catch(() => undefined);
      await this.rt.removeContainer(c.id).catch((e) => this.log.error({ err: errMsg(e) }, 'remove failed'));
    }
    for (const n of await this.rt.listAppNetworks()) {
      const app = active.get(n.slug);
      if (!app) {
        this.log.warn({ network: n.name }, 'removing orphan app network');
        await this.rt
          .removeAppNetwork(n.slug)
          .catch((e) => this.log.error({ err: errMsg(e) }, 'network removal failed'));
      } else
        await this.attachPlatform(app, n.name).catch((e) =>
          this.log.error({ err: errMsg(e) }, 'attach failed'),
        );
    }
    for (const img of await this.rt.listAppImages()) {
      const slug = img.labels[LABEL_APP];
      if (slug && !active.has(slug))
        for (const t of img.tags.length ? img.tags : [img.id])
          await this.rt.removeImage(t).catch(() => undefined);
    }
    const after = await this.rt.listAppContainers();
    for (const app of active.values()) {
      if (app.status !== 'deploying') continue;
      const live = after.some(
        (c) =>
          c.slug === app.slug && c.deploymentId === app.current_deployment_id && app.current_deployment_id,
      );
      await this.db
        .updateTable('deployed_apps')
        .set({ status: live ? 'live' : app.current_deployment_id ? 'failed' : 'new' })
        .where('id', '=', app.id)
        .execute();
    }
    try {
      await this.syncProxy();
      this.status.proxy = { ok: true, error: null };
    } catch (e) {
      this.status.proxy = { ok: false, error: errMsg(e) };
      this.log.error({ err: errMsg(e) }, 'proxy sync failed at startup');
    }
    if (this.deps.pg) this.status.warnings = await this.deps.pg.audit();
  }

  /**
   * Jobs / deployments marked running in the database that this process is not running (a
   * bookkeeping write that never landed): fail them instead of leaving them running forever.
   * Only one deployer is active (advisory lock), so anything not in this.running is stale.
   */
  private async failStaleWork(): Promise<void> {
    const ids = [...this.running.keys()];
    const busyApps = [...this.running.values()].map((r) => r.appId).filter((a): a is string => !!a);
    const grace = sql<Date>`now() - interval '5 minutes'`;
    const jobs = await this.db
      .updateTable('platform_jobs')
      .set({
        status: 'failed',
        finished_at: now(),
        result: JSON.stringify({ error: 'lost by the deployer (no longer running)' }),
      })
      .where('status', '=', 'running')
      .where('kind', 'in', [...DEPLOYER_JOB_KINDS])
      .where('started_at', '<', grace)
      .where(sql<boolean>`NOT (id::text = ANY(${sql.val(ids)}::text[]))`)
      .returning('id')
      .execute();
    const deps = await this.db
      .updateTable('deployments')
      .set({ status: 'failed', finished_at: now(), error: 'interrupted (lost by the deployer)' })
      .where('status', 'in', ['building', 'deploying'])
      .where(sql<boolean>`coalesce(started_at, created_at) < ${grace}`)
      .where(sql<boolean>`NOT (app_id::text = ANY(${sql.val(busyApps)}::text[]))`)
      .returning('id')
      .execute();
    if (jobs.length || deps.length)
      this.log.warn({ jobs: jobs.length, deployments: deps.length }, 'failed stale running work');
  }

  /** Periodic: health of dependencies, proxy attachment of live app networks, status row. */
  async tick(): Promise<void> {
    await this.failStaleWork().catch((e) => this.log.error({ err: errMsg(e) }, 'stale work sweep failed'));
    try {
      await this.rt.ping();
      this.status.docker = { ok: true, error: null };
    } catch (e) {
      this.status.docker = { ok: false, error: errMsg(e) };
    }
    try {
      await this.deps.proxy.ping?.();
      this.status.proxy = { ok: true, error: null };
    } catch (e) {
      this.status.proxy = { ok: false, error: errMsg(e) };
    }
    const apps = await this.db
      .selectFrom('deployed_apps')
      .select(['id', 'slug', 'memory_mb', 'current_deployment_id', 'wants_database', 'wants_redis', 'status'])
      .where('deleted_at', 'is', null)
      .where('status', '!=', 'deleting')
      .execute();
    if (this.status.docker.ok) {
      const containers = await this.rt.listAppContainers();
      const nets = new Set((await this.rt.listAppNetworks()).map((n) => n.slug));
      for (const a of apps) {
        const st = (this.status.apps[a.id] ??= {
          slug: a.slug,
          container: null,
          repo_error: null,
          last_polled_sha: null,
        });
        const c = containers.find(
          (x) => x.slug === a.slug && x.deploymentId === a.current_deployment_id && a.current_deployment_id,
        );
        st.slug = a.slug;
        st.container = c
          ? {
              name: c.name,
              color: c.color ?? 'blue',
              state: c.state,
              healthy: c.state === 'running' ? null : false,
            }
          : null;
        // The proxy may have been recreated (auto-update): re-attach it to every live app network.
        if (c && nets.has(a.slug))
          await this.attachPlatform(a, appNetworkName(a.slug)).catch(() => undefined);
      }
      for (const id of Object.keys(this.status.apps))
        if (!apps.some((a) => a.id === id)) delete this.status.apps[id];
    }
    this.status.budget = {
      total_mb: this.cfg.memBudgetMb,
      used_mb: apps.filter((a) => a.current_deployment_id).reduce((s, a) => s + a.memory_mb, 0),
    };
    await this.writeStatus();
  }

  async writeStatus(): Promise<void> {
    this.status.heartbeat_at = now().toISOString();
    this.status.running_jobs = [...this.running.values()].map((r) => `${r.job.kind}#${r.job.id}`);
    if (this.deps.dns) this.status.cloudflare = this.deps.dns.status;
    const state = JSON.stringify(this.status);
    await this.db
      .insertInto('platform_status')
      .values({ component: DEPLOYER_STATUS_COMPONENT, state, updated_at: now() })
      // Merge (top-level keys): the host updater writes its image/health keys into the same row.
      .onConflict((oc) =>
        oc
          .column('component')
          .doUpdateSet({ state: sql<string>`platform_status.state || excluded.state`, updated_at: now() }),
      )
      .execute();
  }

  /** Copy the last N log lines of every live container into Redis (redacted). */
  async shipLogs(): Promise<void> {
    const redis = this.deps.redis;
    if (!redis) return;
    const apps = await this.db
      .selectFrom('deployed_apps')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('current_deployment_id', 'is not', null)
      .execute();
    const containers = await this.rt.listAppContainers();
    for (const app of apps) {
      const c = containers.find((x) => x.slug === app.slug && x.deploymentId === app.current_deployment_id);
      if (!c) continue;
      let red = this.appRedactors.get(app.id);
      if (!red) {
        red = await this.runtimeRedactor(app);
        this.appRedactors.set(app.id, red);
      }
      const lines = (await this.rt.containerLogs(c.id, this.cfg.logsLines)).map((l) =>
        red.redact(cleanLogLine(l)),
      );
      const key = appLogsKey(app.slug);
      const meta = appLogsMetaKey(app.slug);
      const m = redis.multi().del(key);
      if (lines.length) m.rpush(key, ...lines);
      await m
        .expire(key, APP_LOGS_TTL_SECONDS)
        .del(meta)
        .hset(meta, {
          container: c.name,
          color: c.color ?? '',
          deployment_id: c.deploymentId ?? '',
          updated_at: now().toISOString(),
          lines: String(lines.length),
        })
        .expire(meta, APP_LOGS_TTL_SECONDS)
        .exec();
    }
  }

  /** Redactor with every secret an app's container knows (env secrets, db / redis passwords). */
  private async runtimeRedactor(app: App): Promise<Redactor> {
    const { redactor } = await this.appSecrets(app);
    const db = await this.db
      .selectFrom('app_databases')
      .select('password_encrypted')
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (db) redactor.add(decrypt(this.deps.ring, db.password_encrypted, appDbAad(app.id)));
    const rd = await this.db
      .selectFrom('app_redis_users')
      .select('password_encrypted')
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (rd) redactor.add(decrypt(this.deps.ring, rd.password_encrypted, appRedisAad(app.id)));
    return redactor;
  }
}
