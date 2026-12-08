/**
 * The container runtime abstraction used by the deployer. DockerRuntime implements it against
 * the Docker Engine API (through docker-guard); FakeRuntime (test/helpers) implements it in memory
 * so the deploy state machine can be tested without Docker.
 */
import { APP_UID } from './dockerfile.js';

export type Color = 'blue' | 'green';

export const LABEL_APP = 'appharbor.app';
export const LABEL_COLOR = 'appharbor.color';
export const LABEL_DEPLOYMENT = 'appharbor.deployment';
export const LABEL_BUILD_CONFIG = 'appharbor.build-config';
export const LABEL_COMMIT = 'appharbor.commit';
export const LABEL_ATTACH_ALIASES = 'appharbor.attach-aliases';
export const LABEL_ATTACHABLE = 'appharbor.attachable';

export interface AppContainer {
  id: string;
  name: string;
  slug: string;
  color: Color | null;
  deploymentId: string | null;
  image: string;
  state: string; // created | running | restarting | exited | dead | paused
}

export interface ContainerState {
  running: boolean;
  status: string;
  restartCount: number;
  exitCode: number;
  oomKilled: boolean;
  /** IPv4 address on each attached network. */
  ips: Record<string, string>;
}

export interface AppImage {
  id: string;
  tags: string[];
  created: number; // unix seconds
  labels: Record<string, string>;
}

export interface ImageDetails {
  id: string;
  user: string;
  labels: Record<string, string>;
}

export interface AppContainerSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  user: string; // numeric uid:gid
  memoryMb: number;
  cpuMillis: number;
  pidsLimit: number;
  tmpfsMb: number;
  readOnlyRootfs: boolean;
  network: string;
  labels: Record<string, string>;
  cgroupParent: string;
}

export interface BuildRequest {
  context: AsyncIterable<Buffer>;
  dockerfile: string; // path inside the context
  tag: string;
  labels: Record<string, string>;
  cgroupParent: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onLine: (line: string) => void;
}

export interface DataFront {
  id: string;
  name: string;
  aliases: string[];
}

export interface ContainerRuntime {
  ping(): Promise<void>;
  listAppContainers(): Promise<AppContainer[]>;
  inspectContainer(id: string): Promise<ContainerState | null>;
  createContainer(spec: AppContainerSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string, graceSeconds: number): Promise<void>;
  removeContainer(id: string): Promise<void>;
  /** Last `tail` lines, each formatted "<ISO-8601 timestamp> <stdout|stderr> <text>". */
  containerLogs(id: string, tail: number): Promise<string[]>;

  build(req: BuildRequest): Promise<{ imageId: string }>;
  inspectImage(ref: string): Promise<ImageDetails | null>;
  listAppImages(slug?: string): Promise<AppImage[]>;
  removeImage(ref: string): Promise<void>;
  pruneBuildCache(): Promise<void>;

  /** Create (or reuse) the per-app network; returns its subnet. */
  ensureAppNetwork(slug: string, subnet: string): Promise<{ name: string; subnet: string }>;
  listAppNetworks(): Promise<{ name: string; slug: string; subnet: string | null }[]>;
  removeAppNetwork(slug: string): Promise<void>;
  /** Connect a container (by id or name) to a network, optionally with DNS aliases. Idempotent. */
  connect(network: string, container: string, aliases?: string[]): Promise<void>;
  disconnect(network: string, container: string): Promise<void>;
  /** Platform containers labelled appharbor.attach-aliases (database / redis fronts). */
  listDataFronts(): Promise<DataFront[]>;
  /** Containers labelled appharbor.attachable=true (the reverse proxy). */
  listAttachables(): Promise<{ id: string; name: string; role: string }[]>;
}

/**
 * Runtime user of an app container. Root is never allowed: images without USER (or with a name
 * we cannot resolve) run as APP_UID; a numeric "uid[:gid]" is honoured when non-zero; "node"
 * (official Node images) is uid/gid 1000.
 */
export function resolveRunUser(imageUser: string): string {
  const u = imageUser.trim();
  if (u === 'node' || u === 'node:node') return '1000:1000';
  const m = /^(\d+)(?::(\d+))?$/.exec(u);
  if (m) {
    const uid = Number(m[1]);
    const gid = m[2] === undefined ? uid : Number(m[2]);
    if (uid > 0 && gid > 0 && uid < 2 ** 31 && gid < 2 ** 31) return `${uid}:${gid}`;
  }
  return `${APP_UID}:${APP_UID}`;
}

/** Next subnet of size /prefix inside pool not in `used` (all IPv4 CIDRs). */
export function allocateSubnet(pool: string, prefix: number, used: string[]): string | null {
  const [base, bitsS] = pool.split('/') as [string, string];
  const bits = Number(bitsS);
  if (prefix < bits) return null;
  const toInt = (ip: string) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const toIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  const poolStart = toInt(base) - (toInt(base) % 2 ** (32 - bits));
  const size = 2 ** (32 - prefix);
  const usedRanges = used
    .filter((c) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(c))
    .map((c) => {
      const [ip, b] = c.split('/') as [string, string];
      const s = toInt(ip) - (toInt(ip) % 2 ** (32 - Number(b)));
      return [s, s + 2 ** (32 - Number(b))] as const;
    });
  for (let start = poolStart; start + size <= poolStart + 2 ** (32 - bits); start += size) {
    if (!usedRanges.some(([s, e]) => start < e && s < start + size)) return `${toIp(start)}/${prefix}`;
  }
  return null;
}

/** Is an IPv4 address inside a CIDR? */
export function ipInCidr(ip: string, cidr: string): boolean {
  const [base, b] = cidr.split('/') as [string, string];
  const toInt = (x: string) => x.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const size = 2 ** (32 - Number(b));
  const start = toInt(base) - (toInt(base) % size);
  const n = toInt(ip);
  return n >= start && n < start + size;
}
