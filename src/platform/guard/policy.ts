/**
 * docker-guard policy: the only Docker Engine API calls the deployer may make. Everything not
 * explicitly allowed is denied (exec, attach, volumes, swarm, plugins, system, other containers...).
 *
 * Unlike a path-only socket proxy, request BODIES are validated: a container can only be created
 * hardened (no privileged mode, no bind mounts, no host namespaces, no devices, capabilities
 * dropped, non-root user, resource limits, on its own app network), and operations only target
 * AppHarbor app containers / images / networks (identified by labels and names).
 */
import { ipInCidr } from '../deployer/runtime.js';

export type Decision = { allow: true; buffer: boolean } | { allow: false; reason: string };

export interface GuardRequest {
  method: string;
  /** Normalised path without the /vX.Y prefix. */
  path: string;
  query: URLSearchParams;
  body: unknown; // parsed JSON for buffered requests, undefined otherwise
}

export interface GuardLookup {
  container(idOrName: string): Promise<{ name: string; labels: Record<string, string> } | null>;
  image(ref: string): Promise<{ labels: Record<string, string> } | null>;
  network(idOrName: string): Promise<{ name: string; labels: Record<string, string> } | null>;
}

export interface GuardConfig {
  /** Required CgroupParent / cgroupparent of app containers and builds ('' = must be absent). */
  appsCgroupParent: string;
  buildCgroupParent: string;
  networkPool: string;
  maxMemoryMb: number;
  /**
   * Compose project of the platform stack. When set, only platform containers of this
   * project (label com.docker.compose.project) may be attached to app networks, so a
   * second stack on the same daemon is never touched.
   */
  stackProject?: string;
}

const SLUG = '[a-z][a-z0-9-]{1,38}[a-z0-9]';
const CONTAINER_NAME_RE = new RegExp(`^/?appharbor-app-(${SLUG})-(blue|green)$`);
const IMAGE_TAG_RE = new RegExp(`^appharbor-app/(${SLUG}):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$`);
const NETWORK_RE = new RegExp(`^appnet-(${SLUG})$`);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_ID_RE = /^(sha256:)?[0-9a-f]{12,64}$/;

const LABEL_APP = 'appharbor.app';
const PRIVILEGED_LABELS = ['appharbor.role', 'appharbor.attachable', 'appharbor.attach-aliases'];

const deny = (reason: string): Decision => ({ allow: false, reason });
const allow = (buffer = false): Decision => ({ allow: true, buffer });

/** Requests whose JSON body must be buffered and validated before forwarding. */
export function needsBody(method: string, path: string): boolean {
  return (
    method === 'POST' &&
    (path === '/containers/create' ||
      path === '/networks/create' ||
      /^\/networks\/[^/]+\/(connect|disconnect)$/.test(path))
  );
}

const isEmpty = (v: unknown) =>
  v === undefined ||
  v === null ||
  v === false ||
  v === 0 ||
  v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);

/**
 * Keys of a JSON object decoded by dockerd into a Go struct. Go's encoding/json matches keys to
 * fields CASE-INSENSITIVELY (with Unicode folds such as U+017F -> "S") and the LAST occurrence
 * wins, while JSON.parse keeps "User" and "user" as two keys. So a key that is not exactly an
 * allowed field is refused when it is a case variant of one (even with an "empty" value:
 * {"User":"1000:1000","user":""} would run as the image's user), when it is not plain ASCII, or
 * when it carries a value. Unknown keys with empty values stay tolerated (zero-valued defaults).
 */
function onlyKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string): string | null {
  const folded = new Map([...allowed].map((a) => [a.toUpperCase(), a]));
  for (const [k, v] of Object.entries(obj)) {
    if (allowed.has(k)) continue;
    if (!/^[\x21-\x7e]+$/.test(k)) return `${where}: key ${JSON.stringify(k)} is not allowed`;
    const variant = folded.get(k.toUpperCase());
    if (variant) return `${where}.${k} is a case variant of ${variant} (not allowed)`;
    if (!isEmpty(v)) return `${where}.${k} is not allowed`;
  }
  return null;
}

const LOG_OPTS = new Set(['max-size', 'max-file', 'compress']);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function appContainer(lookup: GuardLookup, id: string): Promise<{ slug: string } | null> {
  if (!ID_RE.test(id)) return null;
  const c = await lookup.container(id);
  if (!c) return null;
  const m = CONTAINER_NAME_RE.exec(c.name);
  if (!m || c.labels[LABEL_APP] !== m[1]) return null;
  return { slug: m[1]! };
}

async function appImage(lookup: GuardLookup, ref: string): Promise<boolean> {
  if (!IMAGE_TAG_RE.test(ref) && !IMAGE_ID_RE.test(ref)) return false;
  const img = await lookup.image(ref);
  if (!img) return false;
  const slug = img.labels[LABEL_APP];
  if (!slug || !new RegExp(`^${SLUG}$`).test(slug)) return false;
  const m = IMAGE_TAG_RE.exec(ref);
  return !m || m[1] === slug;
}

const HOST_CONFIG_KEYS = new Set([
  'Memory',
  'MemoryReservation',
  'MemorySwap',
  'NanoCpus',
  'CpuShares',
  'CpuPeriod',
  'CpuQuota',
  'PidsLimit',
  'ReadonlyRootfs',
  'Tmpfs',
  'CapDrop',
  'CapAdd',
  'SecurityOpt',
  'RestartPolicy',
  'NetworkMode',
  'Init',
  'LogConfig',
  'CgroupParent',
  'OomScoreAdj',
  'Ulimits',
  'ShmSize',
  'Privileged',
  'AutoRemove',
]);

/** HostConfig keys whose mere presence changes behaviour, even with an "empty" value. */
const PRESENCE_FORBIDDEN = new Set(['MASKEDPATHS', 'READONLYPATHS']);

const CREATE_KEYS = new Set([
  'Image',
  'User',
  'Env',
  'Labels',
  'Cmd',
  'Entrypoint',
  'WorkingDir',
  'StopSignal',
  'StopTimeout',
  'ExposedPorts',
  'AttachStdin',
  'AttachStdout',
  'AttachStderr',
  'Tty',
  'OpenStdin',
  'StdinOnce',
  'HostConfig',
  'NetworkingConfig',
]);

export async function validateCreate(
  query: URLSearchParams,
  body: unknown,
  cfg: GuardConfig,
  lookup: GuardLookup,
): Promise<Decision> {
  for (const k of query.keys())
    if (k !== 'name' && k !== 'platform') return deny(`query parameter ${k} is not allowed`);
  const m = CONTAINER_NAME_RE.exec(query.get('name') ?? '');
  if (!m) return deny('container name must be appharbor-app-<slug>-<blue|green>');
  const [, slug, color] = m;
  if (!isObj(body)) return deny('invalid body');
  const bad = onlyKeys(body, CREATE_KEYS, 'body');
  if (bad) return deny(bad);
  if (body.Tty || body.OpenStdin || body.AttachStdin) return deny('interactive containers are not allowed');

  if (
    typeof body.Image !== 'string' ||
    !IMAGE_TAG_RE.test(body.Image) ||
    IMAGE_TAG_RE.exec(body.Image)![1] !== slug
  )
    return deny(`image must be appharbor-app/${slug}:<tag>`);
  if (!(await appImage(lookup, body.Image))) return deny('image is not an AppHarbor image of this app');

  const user = typeof body.User === 'string' ? /^(\d+):(\d+)$/.exec(body.User) : null;
  if (!user || Number(user[1]) === 0 || Number(user[2]) === 0)
    return deny('User must be a non-root numeric uid:gid');

  const labels = body.Labels;
  if (!isObj(labels) || labels[LABEL_APP] !== slug || labels['appharbor.color'] !== color)
    return deny('labels appharbor.app / appharbor.color must match the container name');
  for (const l of PRIVILEGED_LABELS) if (l in labels) return deny(`label ${l} is reserved`);
  if (body.Env !== undefined && (!Array.isArray(body.Env) || body.Env.some((e) => typeof e !== 'string')))
    return deny('invalid Env');

  const hc = body.HostConfig;
  if (!isObj(hc)) return deny('HostConfig is required');
  const badHc = onlyKeys(hc, HOST_CONFIG_KEYS, 'HostConfig');
  if (badHc) return deny(badHc);
  // Go tells a nil slice from an empty one: "MaskedPaths": [] (any case variant) is not "absent",
  // it REMOVES the default masks over /proc and /sys (verified on dockerd 29). Refuse the key.
  for (const k of Object.keys(hc))
    if (PRESENCE_FORBIDDEN.has(k.toUpperCase())) return deny(`HostConfig.${k} is not allowed`);
  if (hc.Privileged) return deny('privileged containers are not allowed');
  const mem = Number(hc.Memory);
  if (!Number.isInteger(mem) || mem < 32 * 1048576 || mem > cfg.maxMemoryMb * 1048576)
    return deny('HostConfig.Memory out of range');
  if (Number(hc.MemorySwap) !== mem) return deny('swap is not allowed (MemorySwap must equal Memory)');
  if (!(Number(hc.NanoCpus) > 0) && !(Number(hc.CpuQuota) > 0)) return deny('a CPU limit is required');
  const pids = Number(hc.PidsLimit);
  if (!Number.isInteger(pids) || pids < 1 || pids > 65_536)
    return deny('HostConfig.PidsLimit is required (1..65536)');
  if (!Array.isArray(hc.CapDrop) || !hc.CapDrop.some((c) => String(c).toUpperCase() === 'ALL'))
    return deny('CapDrop must contain ALL');
  if (!isEmpty(hc.CapAdd)) return deny('CapAdd is not allowed');
  const so = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt.map(String) : [];
  if (
    !so.some(
      (s) => s === 'no-new-privileges' || s === 'no-new-privileges:true' || s === 'no-new-privileges=true',
    )
  )
    return deny('SecurityOpt must contain no-new-privileges');
  for (const s of so)
    if (!/^no-new-privileges([:=]true)?$/.test(s)) return deny(`SecurityOpt ${s} is not allowed`);
  if (hc.NetworkMode !== `appnet-${slug}`) return deny(`NetworkMode must be appnet-${slug}`);
  if (hc.Tmpfs !== undefined) {
    if (!isObj(hc.Tmpfs)) return deny('invalid Tmpfs');
    for (const [p, opts] of Object.entries(hc.Tmpfs)) {
      if (p !== '/tmp') return deny('only /tmp may be a tmpfs');
      if (
        typeof opts !== 'string' ||
        /\bexec\b|\bsuid\b|\bdev\b/.test(opts.replace(/no(exec|suid|dev)/g, ''))
      )
        return deny('tmpfs options must not enable exec/suid/dev explicitly');
    }
  }
  const cg = typeof hc.CgroupParent === 'string' ? hc.CgroupParent : '';
  if (cg !== cfg.appsCgroupParent) return deny('CgroupParent must be the configured apps slice');
  if (hc.OomScoreAdj !== undefined && hc.OomScoreAdj !== null && Number(hc.OomScoreAdj) < 0)
    return deny('negative OomScoreAdj is not allowed');
  if (hc.ShmSize !== undefined && hc.ShmSize !== null && Number(hc.ShmSize) > 1024 * 1048576)
    return deny('ShmSize too large');
  if (hc.RestartPolicy !== undefined && hc.RestartPolicy !== null) {
    if (!isObj(hc.RestartPolicy)) return deny('invalid RestartPolicy');
    const badRp = onlyKeys(hc.RestartPolicy, new Set(['Name', 'MaximumRetryCount']), 'RestartPolicy');
    if (badRp) return deny(badRp);
    if (!['', 'no', 'always', 'unless-stopped', 'on-failure'].includes(String(hc.RestartPolicy.Name ?? '')))
      return deny('invalid RestartPolicy');
  }
  // Logs stay on the host and rotated: an app flooding stdout must not fill the disk, and no log
  // driver may ship them elsewhere.
  const lc = hc.LogConfig;
  if (!isObj(lc)) return deny('LogConfig is required');
  const badLc = onlyKeys(lc, new Set(['Type', 'Config']), 'LogConfig');
  if (badLc) return deny(badLc);
  if (lc.Type !== 'json-file' && lc.Type !== 'local')
    return deny('LogConfig.Type must be json-file or local');
  const lopts = lc.Config ?? {};
  if (!isObj(lopts)) return deny('invalid LogConfig.Config');
  for (const [k, v] of Object.entries(lopts))
    if (!LOG_OPTS.has(k) || typeof v !== 'string') return deny(`log option ${k} is not allowed`);
  if (lc.Type === 'json-file' && !/^\d+[kmg]?$/.test(String(lopts['max-size'] ?? '')))
    return deny('json-file logs need a max-size (rotation)');
  if (hc.Ulimits !== undefined && hc.Ulimits !== null) {
    if (!Array.isArray(hc.Ulimits)) return deny('invalid Ulimits');
    for (const u of hc.Ulimits) {
      if (!isObj(u)) return deny('invalid Ulimits');
      const badU = onlyKeys(u, new Set(['Name', 'Soft', 'Hard']), 'Ulimits');
      if (badU) return deny(badU);
    }
  }

  const nc = body.NetworkingConfig;
  if (nc !== undefined && nc !== null) {
    if (!isObj(nc)) return deny('invalid NetworkingConfig');
    const badNc = onlyKeys(nc, new Set(['EndpointsConfig']), 'NetworkingConfig');
    if (badNc) return deny(badNc);
    const ep = nc.EndpointsConfig;
    if (ep !== undefined && ep !== null) {
      if (!isObj(ep)) return deny('invalid EndpointsConfig');
      for (const [n, v] of Object.entries(ep)) {
        if (n !== `appnet-${slug}`) return deny('containers may only join their own app network');
        if (!isEmpty(v)) return deny('endpoint settings are not allowed');
      }
    }
  }
  return allow(true);
}

const BUILD_QUERY = new Set([
  't',
  'dockerfile',
  'version',
  'labels',
  'buildargs',
  'pull',
  'nocache',
  'rm',
  'forcerm',
  'q',
  'cgroupparent',
  'platform',
  'target',
  'memory',
  'memswap',
  'cpushares',
  'cpuperiod',
  'cpuquota',
]);

export function validateBuild(query: URLSearchParams, cfg: GuardConfig): Decision {
  for (const k of query.keys()) if (!BUILD_QUERY.has(k)) return deny(`build parameter ${k} is not allowed`);
  const tags = query.getAll('t');
  if (tags.length !== 1) return deny('exactly one tag (t) is required');
  const m = IMAGE_TAG_RE.exec(tags[0]!);
  if (!m) return deny('tag must be appharbor-app/<slug>:<tag>');
  let labels: unknown;
  try {
    labels = JSON.parse(query.get('labels') ?? 'null');
  } catch {
    return deny('invalid labels');
  }
  if (!isObj(labels) || labels[LABEL_APP] !== m[1]) return deny(`labels must contain ${LABEL_APP}=${m[1]}`);
  for (const l of PRIVILEGED_LABELS) if (l in labels) return deny(`label ${l} is reserved`);
  const df = query.get('dockerfile') ?? 'Dockerfile';
  if (df.startsWith('/') || df.split('/').includes('..') || /[\0\\]/.test(df))
    return deny('invalid dockerfile path');
  if ((query.get('cgroupparent') ?? '') !== cfg.buildCgroupParent)
    return deny('cgroupparent must be the configured build slice');
  return allow(false);
}

export async function validateNetworkCreate(body: unknown, cfg: GuardConfig): Promise<Decision> {
  if (!isObj(body)) return deny('invalid body');
  const bad = onlyKeys(
    body,
    new Set([
      'Name',
      'Driver',
      'Internal',
      'Attachable',
      'EnableIPv6',
      'IPAM',
      'Options',
      'Labels',
      'CheckDuplicate',
    ]),
    'body',
  );
  if (bad) return deny(bad);
  const m = NETWORK_RE.exec(String(body.Name ?? ''));
  if (!m) return deny('network name must be appnet-<slug>');
  if ((body.Driver ?? 'bridge') !== 'bridge') return deny('only bridge networks');
  if (body.Attachable || body.EnableIPv6) return deny('Attachable / IPv6 not allowed');
  if (!isObj(body.Labels) || body.Labels[LABEL_APP] !== m[1])
    return deny(`label ${LABEL_APP} must be ${m[1]}`);
  for (const l of PRIVILEGED_LABELS) if (l in body.Labels) return deny(`label ${l} is reserved`);
  if (body.Options !== undefined && body.Options !== null) {
    if (!isObj(body.Options)) return deny('invalid Options');
    for (const [k, v] of Object.entries(body.Options))
      if (k !== 'com.docker.network.bridge.enable_icc' || v !== 'true')
        return deny(`network option ${k} not allowed`);
  }
  const ipam = body.IPAM;
  if (!isObj(ipam) || !Array.isArray(ipam.Config) || ipam.Config.length !== 1)
    return deny('one IPAM subnet is required');
  const badIpam = onlyKeys(ipam, new Set(['Driver', 'Config']), 'IPAM');
  if (badIpam || (ipam.Driver ?? 'default') !== 'default') return deny('invalid IPAM');
  const conf = ipam.Config[0];
  if (!isObj(conf) || onlyKeys(conf, new Set(['Subnet']), 'IPAM.Config'))
    return deny('only IPAM.Config.Subnet is allowed');
  const sub = String(conf.Subnet ?? '');
  const sm = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(sub);
  const poolBits = Number(cfg.networkPool.split('/')[1]);
  if (!sm || Number(sm[2]) < poolBits || Number(sm[2]) > 29 || !ipInCidr(sm[1]!, cfg.networkPool))
    return deny('subnet must be inside APPS_NETWORK_POOL');
  return allow(true);
}

export async function validateConnect(
  network: string,
  op: 'connect' | 'disconnect',
  body: unknown,
  lookup: GuardLookup,
  stackProject = '',
): Promise<Decision> {
  const nm = NETWORK_RE.exec(network);
  if (!nm) return deny('only appnet-* networks');
  const net = await lookup.network(network);
  if (!net || net.labels[LABEL_APP] !== nm[1]) return deny('not an AppHarbor app network');
  if (!isObj(body)) return deny('invalid body');
  const target = String(body.Container ?? '');
  if (!ID_RE.test(target)) return deny('invalid container');
  const c = await lookup.container(target);
  if (!c) return deny('container not found');
  const isOwnApp = c.labels[LABEL_APP] === nm[1] && CONTAINER_NAME_RE.test(c.name);
  const isAttachable = c.labels['appharbor.attachable'] === 'true';
  const fronts = (c.labels['appharbor.attach-aliases'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!isOwnApp && !isAttachable && !fronts.length) return deny('container may not join app networks');
  if (!isOwnApp && stackProject && c.labels['com.docker.compose.project'] !== stackProject)
    return deny('container belongs to another compose project');
  if (op === 'disconnect') {
    const badD = onlyKeys(body, new Set(['Container', 'Force']), 'body');
    return badD ? deny(badD) : allow(true);
  }
  const badC = onlyKeys(body, new Set(['Container', 'EndpointConfig']), 'body');
  if (badC) return deny(badC);
  if (body.EndpointConfig !== undefined && body.EndpointConfig !== null) {
    if (!isObj(body.EndpointConfig)) return deny('invalid EndpointConfig');
    const badE = onlyKeys(body.EndpointConfig, new Set(['Aliases']), 'EndpointConfig');
    if (badE) return deny(badE);
    const aliases = body.EndpointConfig.Aliases;
    if (aliases !== undefined && aliases !== null) {
      if (!Array.isArray(aliases)) return deny('invalid Aliases');
      for (const a of aliases)
        if (!fronts.includes(String(a))) return deny(`alias ${String(a)} is not allowed for this container`);
    }
  }
  return allow(true);
}

/** The policy. */
export async function decide(req: GuardRequest, cfg: GuardConfig, lookup: GuardLookup): Promise<Decision> {
  const { method, path, query } = req;
  const seg = path
    .split('/')
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));

  if ((method === 'GET' || method === 'HEAD') && (path === '/_ping' || path === '/version')) return allow();
  if (method === 'GET' && path === '/containers/json') return allow();
  if (method === 'POST' && path === '/containers/create') return validateCreate(query, req.body, cfg, lookup);
  if (seg[0] === 'containers' && seg.length >= 2 && seg.length <= 3) {
    const app = await appContainer(lookup, seg[1]!);
    if (!app) return deny('not an AppHarbor app container');
    const op = seg[2];
    if (seg.length === 2 && method === 'DELETE') return allow();
    if (method === 'GET' && op === 'json') return allow();
    if (method === 'GET' && op === 'logs') {
      const f = query.get('follow');
      return f === '1' || f === 'true' ? deny('follow is not allowed') : allow();
    }
    if (method === 'POST' && ['start', 'stop', 'restart', 'kill', 'wait'].includes(op ?? '')) return allow();
    return deny(`container operation ${method} ${op ?? ''} is not allowed`);
  }
  if (method === 'GET' && path === '/images/json') return allow();
  if (seg[0] === 'images' && seg.length >= 2) {
    // Image references contain "/" (appharbor-app/<slug>:<tag>): rebuild the reference.
    const last = seg[seg.length - 1];
    const ref = method === 'GET' && last === 'json' ? seg.slice(1, -1).join('/') : seg.slice(1).join('/');
    // Inspecting an app tag that does not exist (yet) is harmless: Docker answers 404. This is how
    // the deployer learns that an image must be built.
    if (method === 'GET' && last === 'json' && IMAGE_TAG_RE.test(ref) && !(await lookup.image(ref)))
      return allow();
    if (!(await appImage(lookup, ref))) return deny('not an AppHarbor app image');
    if (method === 'GET' && last === 'json') return allow();
    if (method === 'DELETE' && last !== 'json') return allow();
    return deny('image operation not allowed');
  }
  if (method === 'POST' && path === '/build') return validateBuild(query, cfg);
  if (method === 'POST' && path === '/build/prune') {
    for (const k of query.keys())
      if (k !== 'keep-storage' && k !== 'filters') return deny(`prune parameter ${k} not allowed`);
    return allow();
  }
  if (method === 'GET' && path === '/networks') return allow();
  if (method === 'POST' && path === '/networks/create') return validateNetworkCreate(req.body, cfg);
  if (seg[0] === 'networks' && seg.length === 2) {
    if (method === 'GET')
      return NETWORK_RE.test(seg[1]!) || ID_RE.test(seg[1]!) ? allow() : deny('invalid network');
    if (method === 'DELETE') {
      const nm = NETWORK_RE.exec(seg[1]!);
      const net = nm ? await lookup.network(seg[1]!) : null;
      return net && net.labels[LABEL_APP] === nm![1]
        ? allow()
        : deny('only AppHarbor app networks may be removed');
    }
  }
  if (
    method === 'POST' &&
    seg[0] === 'networks' &&
    seg.length === 3 &&
    (seg[2] === 'connect' || seg[2] === 'disconnect')
  )
    return validateConnect(seg[1]!, seg[2], req.body, lookup, cfg.stackProject ?? '');
  return deny(`${method} ${path} is not allowed by docker-guard`);
}
