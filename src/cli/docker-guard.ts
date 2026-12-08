/**
 * docker-guard entry point. Configuration (environment):
 *   DOCKER_GUARD_UPSTREAM   raw daemon socket (default /var/run/docker.sock, mounted read-only)
 *   DOCKER_GUARD_LISTEN     socket served to the deployer (default /run/docker-guard/docker.sock)
 *   DEPLOYER_APPS_CGROUP_PARENT / DEPLOYER_BUILD_CGROUP_PARENT / APPS_NETWORK_POOL
 *   DOCKER_GUARD_MAX_MEMORY_MB (default 16384)
 * Deliberately independent of src/config/env.ts: the guard needs no database or secrets.
 */
import { logger } from '../lib/logger.js';
import { createGuardServer, listenUnix } from '../platform/guard/server.js';

process.env.SERVICE_NAME ??= 'docker-guard';

const cgroup = (v: string | undefined) => {
  const s = (v ?? '').trim();
  if (s && !/^[A-Za-z0-9_.@:/-]{1,200}$/.test(s)) throw new Error('invalid cgroup parent');
  return s;
};
const stackProject = (v: string | undefined) => {
  const s = (v ?? '').trim();
  if (s && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(s)) throw new Error('invalid APPHARBOR_STACK_PROJECT');
  return s;
};
const pool = process.env.APPS_NETWORK_POOL ?? '10.213.0.0/16';
if (!/^\d+\.\d+\.\d+\.\d+\/\d{1,2}$/.test(pool)) throw new Error('invalid APPS_NETWORK_POOL');

const upstream = process.env.DOCKER_GUARD_UPSTREAM ?? '/var/run/docker.sock';
const listen = process.env.DOCKER_GUARD_LISTEN ?? '/run/docker-guard/docker.sock';
const server = createGuardServer({
  upstreamSocket: upstream,
  log: logger,
  config: {
    appsCgroupParent: cgroup(process.env.DEPLOYER_APPS_CGROUP_PARENT),
    buildCgroupParent: cgroup(process.env.DEPLOYER_BUILD_CGROUP_PARENT),
    networkPool: pool,
    maxMemoryMb: Number(process.env.DOCKER_GUARD_MAX_MEMORY_MB ?? 16384),
    stackProject: stackProject(process.env.APPHARBOR_STACK_PROJECT),
  },
});

listenUnix(server, listen, 0o600)
  .then(() => logger.info({ listen }, 'docker-guard listening'))
  .catch((e) => {
    logger.fatal({ err: (e as Error).message }, 'docker-guard failed to start');
    process.exit(1);
  });

const stop = () => {
  server.close();
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
