import { describe, expect, it } from 'vitest';
import { decide, type GuardConfig, type GuardLookup } from '../../src/platform/guard/policy.js';

const cfg: GuardConfig = {
  appsCgroupParent: '',
  buildCgroupParent: '',
  networkPool: '10.213.0.0/16',
  maxMemoryMb: 16384,
};

const containers: Record<string, { name: string; labels: Record<string, string> }> = {
  app1: { name: 'appharbor-app-shop-blue', labels: { 'appharbor.app': 'shop', 'appharbor.color': 'blue' } },
  proxy: { name: 'stack-proxy-1', labels: { 'appharbor.attachable': 'true', 'appharbor.role': 'proxy' } },
  pg: { name: 'stack-postgres-1', labels: { 'appharbor.attach-aliases': 'pg' } },
  stackProxy: {
    name: 'stack-proxy-1',
    labels: { 'appharbor.attachable': 'true', 'com.docker.compose.project': 'stack' },
  },
  foreignPg: {
    name: 'ha-pg-1',
    labels: { 'appharbor.attach-aliases': 'pg', 'com.docker.compose.project': 'ha' },
  },
  other: { name: 'stack-app-host-blue-1', labels: {} },
  fake: { name: 'evil', labels: { 'appharbor.app': 'shop' } },
};
const lookup: GuardLookup = {
  container: async (id) => containers[id] ?? null,
  image: async (ref): Promise<{ labels: Record<string, string> } | null> =>
    ref.startsWith('appharbor-app/shop:')
      ? { labels: { 'appharbor.app': 'shop' } }
      : ref === 'appharbor-app/shop2:x'
        ? { labels: {} }
        : null,
  network: async (n) => (n === 'appnet-shop' ? { name: n, labels: { 'appharbor.app': 'shop' } } : null),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- free-form Docker API bodies mutated by table tests
type Body = any;

const q = (s = '') => new URLSearchParams(s);
const req = (method: string, path: string, query = '', body?: unknown) =>
  decide({ method, path, query: q(query), body }, cfg, lookup);

const goodCreate = () => ({
  Image: 'appharbor-app/shop:abc123',
  User: '10001:10001',
  Env: ['A=1'],
  Labels: { 'appharbor.app': 'shop', 'appharbor.color': 'green', 'appharbor.deployment': 'd' },
  HostConfig: {
    Memory: 512 * 1048576,
    MemorySwap: 512 * 1048576,
    NanoCpus: 500_000_000,
    PidsLimit: 512,
    ReadonlyRootfs: true,
    Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=128m,mode=1777' },
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: ['no-new-privileges:true'],
    Privileged: false,
    RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
    NetworkMode: 'appnet-shop',
    Init: true,
    LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
  },
  NetworkingConfig: { EndpointsConfig: { 'appnet-shop': {} } },
});

const create = (mut: (b: ReturnType<typeof goodCreate>) => void, name = 'appharbor-app-shop-green') => {
  const b = goodCreate();
  mut(b);
  return req('POST', '/containers/create', `name=${name}`, b);
};

describe('docker-guard policy', () => {
  it('allows the hardened create the deployer sends', async () => {
    expect(await create(() => undefined)).toEqual({ allow: true, buffer: true });
  });

  it.each([
    ['privileged', (b: Body) => (b.HostConfig.Privileged = true)],
    ['bind mounts', (b: Body) => (b.HostConfig.Binds = ['/:/host'])],
    ['mounts', (b: Body) => (b.HostConfig.Mounts = [{ Type: 'bind', Source: '/', Target: '/h' }])],
    ['devices', (b: Body) => (b.HostConfig.Devices = [{ PathOnHost: '/dev/sda' }])],
    ['host pid', (b: Body) => (b.HostConfig.PidMode = 'host')],
    ['host network', (b: Body) => (b.HostConfig.NetworkMode = 'host')],
    ['other app network', (b: Body) => (b.HostConfig.NetworkMode = 'appnet-other')],
    ['cap add', (b: Body) => (b.HostConfig.CapAdd = ['SYS_ADMIN'])],
    ['caps kept', (b: Body) => (b.HostConfig.CapDrop = ['NET_RAW'])],
    ['seccomp unconfined', (b: Body) => b.HostConfig.SecurityOpt.push('seccomp=unconfined')],
    ['no no-new-privileges', (b: Body) => (b.HostConfig.SecurityOpt = [])],
    ['root user', (b: Body) => (b.User = '0:0')],
    ['named user', (b: Body) => (b.User = 'root')],
    ['no memory limit', (b: Body) => (b.HostConfig.Memory = 0)],
    ['no pids limit', (b: Body) => delete b.HostConfig.PidsLimit],
    ['swap', (b: Body) => (b.HostConfig.MemorySwap = -1)],
    ['published ports', (b: Body) => (b.HostConfig.PortBindings = { '80/tcp': [{ HostPort: '80' }] })],
    ['foreign image', (b: Body) => (b.Image = 'alpine:latest')],
    ['other app image', (b: Body) => (b.Image = 'appharbor-app/other:1')],
    ['reserved label', (b: Body) => (b.Labels['appharbor.attachable'] = 'true')],
    ['label mismatch', (b: Body) => (b.Labels['appharbor.app'] = 'other')],
    ['extra endpoint', (b: Body) => (b.NetworkingConfig.EndpointsConfig['appnet-other'] = {})],
    ['runtime', (b: Body) => (b.HostConfig.Runtime = 'sysbox')],
    ['volumes', (b: Body) => (b.Volumes = { '/data': {} })],
    ['cgroup parent', (b: Body) => (b.HostConfig.CgroupParent = '/')],
    ['tty', (b: Body) => (b.Tty = true)],
  ])('denies %s', async (_n, mut) => {
    expect((await create(mut)).allow).toBe(false);
  });

  // dockerd decodes bodies with Go's encoding/json: keys match struct fields case-insensitively
  // and the LAST occurrence wins, so {"User":"1000:1000","user":""} runs as the image's user.
  // Verified against dockerd 29: an "empty" case variant silently overrides the validated value.
  it.each([
    ['user override (root)', (b: Body) => (b.user = '')],
    ['memory override', (b: Body) => (b.HostConfig.memory = 0)],
    ['memory swap override', (b: Body) => (b.HostConfig.memorySwap = 0)],
    ['cap drop override', (b: Body) => (b.HostConfig.capDrop = [])],
    ['security opt override', (b: Body) => (b.HostConfig.securityopt = [])],
    ['network mode override', (b: Body) => (b.HostConfig.NETWORKMODE = '')],
    ['cgroup parent override', (b: Body) => (b.HostConfig.cgroupParent = '')],
    ['pids override', (b: Body) => (b.HostConfig.pidsLimit = 0)],
    ['read-only override', (b: Body) => (b.HostConfig.readonlyRootfs = false)],
    ['host config override', (b: Body) => (b.hostConfig = {})],
    ['networking override', (b: Body) => (b.networkingConfig = null)],
    ['unicode fold (long s)', (b: Body) => (b.HostConfig['\u017fecurityOpt'] = [])],
    ['log driver via case variant', (b: Body) => (b.HostConfig.LogConfig.type = 'syslog')],
    ['log driver options', (b: Body) => (b.HostConfig.LogConfig.Config = { 'syslog-address': 'tcp://x:1' })],
    ['restart policy extra key', (b: Body) => (b.HostConfig.RestartPolicy.name = 'always')],
    [
      'ulimit extra key',
      (b: Body) => (b.HostConfig.Ulimits = [{ Name: 'nofile', Soft: 1, Hard: 1, name: 'x' }]),
    ],
    ['swap left to the daemon default', (b: Body) => delete b.HostConfig.MemorySwap],
    ['no log rotation', (b: Body) => (b.HostConfig.LogConfig = { Type: 'json-file', Config: {} })],
    // Go nil vs empty slice: [] removes the default /proc and /sys masks (verified on dockerd 29).
    ['masked paths emptied', (b: Body) => (b.HostConfig.MaskedPaths = [])],
    ['read-only paths emptied', (b: Body) => (b.HostConfig.ReadonlyPaths = [])],
    ['masked paths emptied (case variant)', (b: Body) => (b.HostConfig.maskedpaths = [])],
    ['read-only paths null', (b: Body) => (b.HostConfig.READONLYPATHS = null)],
  ])('denies the case-variant / nested bypass: %s', async (_n, mut) => {
    expect((await create(mut)).allow).toBe(false);
  });

  it('denies case-variant overrides in network bodies', async () => {
    const base = (): Body => ({
      Name: 'appnet-shop',
      Driver: 'bridge',
      IPAM: { Driver: 'default', Config: [{ Subnet: '10.213.0.0/26' }] },
      Labels: { 'appharbor.app': 'shop' },
    });
    const ipam = base();
    ipam.ipam = {}; // daemon would allocate outside APPS_NETWORK_POOL (host firewall bypass)
    expect((await req('POST', '/networks/create', '', ipam)).allow).toBe(false);
    const sub = base();
    sub.IPAM.Config[0].subnet = '';
    expect((await req('POST', '/networks/create', '', sub)).allow).toBe(false);
    expect(
      (await req('POST', '/networks/appnet-shop/connect', '', { Container: 'proxy', container: 'other' }))
        .allow,
    ).toBe(false);
  });

  it('denies unexpected container names and query parameters', async () => {
    expect((await create(() => undefined, 'evil')).allow).toBe(false);
    expect((await create(() => undefined, 'appharbor-app-shop-blue')).allow).toBe(false); // color label mismatch
    expect(
      (await req('POST', '/containers/create', 'name=appharbor-app-shop-green&x=1', goodCreate())).allow,
    ).toBe(false);
  });

  it('limits container operations to app containers', async () => {
    expect((await req('POST', '/containers/app1/stop', 't=30')).allow).toBe(true);
    expect((await req('DELETE', '/containers/app1', 'force=1')).allow).toBe(true);
    expect((await req('GET', '/containers/app1/logs', 'tail=10')).allow).toBe(true);
    expect((await req('GET', '/containers/app1/logs', 'follow=1')).allow).toBe(false);
    expect((await req('POST', '/containers/app1/exec', '', {})).allow).toBe(false);
    expect((await req('POST', '/containers/app1/attach')).allow).toBe(false);
    expect((await req('POST', '/containers/other/stop')).allow).toBe(false);
    expect((await req('DELETE', '/containers/fake')).allow).toBe(false); // label without matching name
    expect((await req('POST', '/containers/proxy/kill')).allow).toBe(false);
  });

  it('denies everything else', async () => {
    for (const [m, p] of [
      ['POST', '/exec/x/start'],
      ['POST', '/volumes/create'],
      ['POST', '/images/create'],
      ['POST', '/swarm/init'],
      ['GET', '/info'],
      ['POST', '/system/prune'],
      ['POST', '/containers/prune'],
      ['POST', '/plugins/pull'],
      ['DELETE', '/images/alpine:latest'],
    ] as const)
      expect((await req(m, p)).allow, `${m} ${p}`).toBe(false);
    expect((await req('GET', '/_ping')).allow).toBe(true);
    expect((await req('GET', '/version')).allow).toBe(true);
  });

  it('images: only app images', async () => {
    expect((await req('GET', `/images/${encodeURIComponent('appharbor-app/shop:abc')}/json`)).allow).toBe(
      true,
    );
    expect((await req('DELETE', `/images/${encodeURIComponent('appharbor-app/shop:abc')}`)).allow).toBe(true);
    expect((await req('DELETE', `/images/appharbor-app/shop2:x`)).allow).toBe(false); // no label
  });

  it('builds: tag, labels and dangerous options', async () => {
    const labels = encodeURIComponent(JSON.stringify({ 'appharbor.app': 'shop' }));
    expect(
      (
        await req(
          'POST',
          '/build',
          `t=appharbor-app/shop:abc&labels=${labels}&version=2&dockerfile=Dockerfile`,
        )
      ).allow,
    ).toBe(true);
    expect((await req('POST', '/build', `t=alpine:latest&labels=${labels}`)).allow).toBe(false);
    expect((await req('POST', '/build', `t=appharbor-app/shop:abc`)).allow).toBe(false);
    expect(
      (await req('POST', '/build', `t=appharbor-app/shop:abc&labels=${labels}&remote=https://x`)).allow,
    ).toBe(false);
    expect(
      (await req('POST', '/build', `t=appharbor-app/shop:abc&labels=${labels}&networkmode=host`)).allow,
    ).toBe(false);
    expect(
      (await req('POST', '/build', `t=appharbor-app/shop:abc&labels=${labels}&dockerfile=../x`)).allow,
    ).toBe(false);
    expect(
      (await req('POST', '/build', `t=appharbor-app/shop:abc&t=appharbor-app/shop:b&labels=${labels}`)).allow,
    ).toBe(false);
  });

  it('networks: own subnets, own names, permitted members', async () => {
    const net = (mut: (b: Body) => void = () => undefined) => {
      const b: Body = {
        Name: 'appnet-shop',
        Driver: 'bridge',
        IPAM: { Driver: 'default', Config: [{ Subnet: '10.213.0.0/26' }] },
        Labels: { 'appharbor.app': 'shop' },
      };
      mut(b);
      return req('POST', '/networks/create', '', b);
    };
    expect((await net()).allow).toBe(true);
    expect((await net((b) => (b.IPAM.Config[0].Subnet = '172.17.0.0/16'))).allow).toBe(false);
    expect((await net((b) => (b.Driver = 'macvlan'))).allow).toBe(false);
    expect((await net((b) => (b.Name = 'backend'))).allow).toBe(false);
    expect((await net((b) => (b.Options = { 'com.docker.network.bridge.name': 'docker0' }))).allow).toBe(
      false,
    );
    expect((await req('POST', '/networks/appnet-shop/connect', '', { Container: 'proxy' })).allow).toBe(true);
    expect(
      (
        await req('POST', '/networks/appnet-shop/connect', '', {
          Container: 'pg',
          EndpointConfig: { Aliases: ['pg'] },
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await req('POST', '/networks/appnet-shop/connect', '', {
          Container: 'pg',
          EndpointConfig: { Aliases: ['redis'] },
        })
      ).allow,
    ).toBe(false);
    expect((await req('POST', '/networks/appnet-shop/connect', '', { Container: 'other' })).allow).toBe(
      false,
    );
    expect(
      (
        await req('POST', '/networks/appnet-shop/connect', '', {
          Container: 'proxy',
          EndpointConfig: { IPAddress: '1.2.3.4' },
        })
      ).allow,
    ).toBe(false);
    expect((await req('POST', '/networks/backend/connect', '', { Container: 'app1' })).allow).toBe(false);
    expect((await req('DELETE', '/networks/appnet-shop')).allow).toBe(true);
    expect((await req('DELETE', '/networks/backend')).allow).toBe(false);
  });

  it('lets the deployer inspect an app tag that does not exist yet, nothing else', async () => {
    expect((await req('GET', '/images/appharbor-app/newapp:abc/json')).allow).toBe(true);
    expect((await req('DELETE', '/images/appharbor-app/newapp:abc')).allow).toBe(false);
    expect((await req('GET', '/images/node:22/json')).allow).toBe(false);
    expect((await req('GET', '/images/appharbor-app/shop2:x/json')).allow).toBe(false); // exists, wrong labels
  });

  it('scopes platform containers to the stack compose project when configured', async () => {
    const scoped: GuardConfig = { ...cfg, stackProject: 'stack' };
    const connect = (c: string) =>
      decide(
        { method: 'POST', path: '/networks/appnet-shop/connect', query: q(), body: { Container: c } },
        scoped,
        lookup,
      );
    expect((await connect('stackProxy')).allow).toBe(true);
    expect((await connect('app1')).allow).toBe(true); // own app container: no project label needed
    const foreign = await connect('foreignPg');
    expect(foreign.allow).toBe(false);
    expect(!foreign.allow && foreign.reason).toMatch(/another compose project/);
    expect((await connect('proxy')).allow).toBe(false); // unlabeled attachable outside the stack
  });
});
