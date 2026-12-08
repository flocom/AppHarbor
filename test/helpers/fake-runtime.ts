/**
 * In-memory ContainerRuntime, source host, proxy and prober for the deployer state machine tests.
 * The behaviour of a built image comes from a file BEHAVIOUR in the source tree:
 *   healthy (default) -> HTTP 200, unhealthy -> HTTP 503, crash -> container exits.
 */
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import type { ProxyControl } from '../../src/platform/deployer/caddy.js';
import type { SourceHost } from '../../src/platform/deployer/deployer.js';
import { GithubError, type BranchHead } from '../../src/platform/deployer/github.js';
import type { ProbeTarget, Prober } from '../../src/platform/deployer/prober.js';
import {
  LABEL_APP,
  LABEL_COLOR,
  LABEL_DEPLOYMENT,
  type AppContainer,
  type AppContainerSpec,
  type AppImage,
  type BuildRequest,
  type ContainerRuntime,
  type ContainerState,
  type DataFront,
  type ImageDetails,
} from '../../src/platform/deployer/runtime.js';
import { tarFromEntries } from '../../src/platform/deployer/tar.js';

type Behaviour = 'healthy' | 'unhealthy' | 'crash';

interface FakeContainer {
  id: string;
  name: string;
  spec: AppContainerSpec;
  running: boolean;
  created: boolean;
  ip: string;
  behaviour: Behaviour;
  networks: Set<string>;
}

let seq = 0;

export class FakeRuntime implements ContainerRuntime {
  containers = new Map<string, FakeContainer>();
  images = new Map<
    string,
    { id: string; labels: Record<string, string>; behaviour: Behaviour; created: number; user: string }
  >();
  networks = new Map<string, { slug: string; subnet: string; members: Map<string, string[]> }>();
  builds: string[] = [];
  attachables = [{ id: 'proxy-id', name: 'proxy', role: 'proxy' }];
  fronts: DataFront[] = [{ id: 'pg-id', name: 'postgres', aliases: ['pg'] }];
  /** Extra build output (e.g. to check redaction). */
  buildEcho: string[] = [];

  async ping() {}

  async listAppContainers(): Promise<AppContainer[]> {
    return [...this.containers.values()].map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.spec.labels[LABEL_APP] ?? '',
      color: (c.spec.labels[LABEL_COLOR] as 'blue' | 'green') ?? null,
      deploymentId: c.spec.labels[LABEL_DEPLOYMENT] ?? null,
      image: c.spec.image,
      state: c.running ? 'running' : 'exited',
    }));
  }

  async inspectContainer(id: string): Promise<ContainerState | null> {
    const c = this.containers.get(id);
    if (!c) return null;
    const ips: Record<string, string> = {};
    for (const n of c.networks) ips[n] = c.ip;
    return {
      running: c.running,
      status: c.running ? 'running' : 'exited',
      restartCount: 0,
      exitCode: c.running ? 0 : 1,
      oomKilled: false,
      ips,
    };
  }

  async createContainer(spec: AppContainerSpec): Promise<string> {
    if ([...this.containers.values()].some((c) => c.name === spec.name))
      throw new Error(`name ${spec.name} in use`);
    const img = this.images.get(spec.image);
    if (!img) throw new Error('no such image');
    const id = `c${++seq}`;
    this.containers.set(id, {
      id,
      name: spec.name,
      spec,
      running: false,
      created: true,
      ip: `10.213.0.${seq}`,
      behaviour: img.behaviour,
      networks: new Set([spec.network]),
    });
    return id;
  }

  /** Test helper: add a foreign / orphan container. */
  addContainer(name: string, labels: Record<string, string>, image = 'x'): string {
    const id = `c${++seq}`;
    this.containers.set(id, {
      id,
      name,
      spec: {
        name,
        image,
        env: {},
        user: '1:1',
        memoryMb: 64,
        cpuMillis: 100,
        pidsLimit: 10,
        tmpfsMb: 8,
        readOnlyRootfs: true,
        network: 'x',
        labels,
        cgroupParent: '',
      },
      running: true,
      created: true,
      ip: `10.213.0.${seq}`,
      behaviour: 'healthy',
      networks: new Set(),
    });
    return id;
  }

  async startContainer(id: string) {
    const c = this.containers.get(id);
    if (!c) throw new Error('no such container');
    c.running = c.behaviour !== 'crash';
  }
  async stopContainer(id: string) {
    const c = this.containers.get(id);
    if (c) c.running = false;
  }
  async removeContainer(id: string) {
    this.containers.delete(id);
  }
  async containerLogs(id: string, tail: number): Promise<string[]> {
    const c = this.containers.get(id);
    if (!c) return [];
    const lines = [
      `2026-12-08T10:00:00.000Z stdout listening on ${c.spec.env.PORT}`,
      `2026-12-08T10:00:00.000Z stderr db=${c.spec.env.DATABASE_URL ?? 'none'} secret=${c.spec.env.SHOPIFY_API_SECRET ?? ''}`,
    ];
    if (c.behaviour === 'crash') lines.push('2026-12-08T10:00:01.000Z stderr Error: boom');
    return lines.slice(-tail);
  }

  async build(req: BuildRequest): Promise<{ imageId: string }> {
    const chunks: Buffer[] = [];
    for await (const c of req.context) chunks.push(c);
    const text = Buffer.concat(chunks).toString('latin1');
    const m = /BEHAVIOUR=(healthy|unhealthy|crash)/.exec(text);
    if (/BUILD=fail/.test(text)) {
      req.onLine('#1 ERROR: npm ci exited with 1');
      throw new Error('build failed: process "/bin/sh -c npm ci" did not complete successfully');
    }
    for (const l of this.buildEcho) req.onLine(l);
    req.onLine(`#1 [build 1/2] FROM node`);
    const id = `sha256:${(++seq).toString(16).padStart(64, '0')}`;
    this.images.set(req.tag, {
      id,
      labels: req.labels,
      behaviour: (m?.[1] as Behaviour) ?? 'healthy',
      created: seq,
      user: '',
    });
    this.builds.push(req.tag);
    return { imageId: id };
  }

  async inspectImage(ref: string): Promise<ImageDetails | null> {
    const i = this.images.get(ref);
    return i ? { id: i.id, user: i.user, labels: i.labels } : null;
  }
  async listAppImages(slug?: string): Promise<AppImage[]> {
    return [...this.images.entries()]
      .filter(([, i]) => (slug ? i.labels[LABEL_APP] === slug : !!i.labels[LABEL_APP]))
      .map(([tag, i]) => ({ id: i.id, tags: [tag], created: i.created, labels: i.labels }));
  }
  async removeImage(ref: string) {
    for (const [tag, i] of this.images) if (tag === ref || i.id === ref) this.images.delete(tag);
  }
  async pruneBuildCache() {}

  async ensureAppNetwork(slug: string, subnet: string) {
    const name = `appnet-${slug}`;
    if (!this.networks.has(name)) this.networks.set(name, { slug, subnet, members: new Map() });
    return { name, subnet: this.networks.get(name)!.subnet };
  }
  async listAppNetworks() {
    return [...this.networks.entries()].map(([name, n]) => ({ name, slug: n.slug, subnet: n.subnet }));
  }
  async removeAppNetwork(slug: string) {
    this.networks.delete(`appnet-${slug}`);
  }
  async connect(network: string, container: string, aliases: string[] = []) {
    const n = this.networks.get(network);
    if (!n) throw new Error(`no network ${network}`);
    n.members.set(container, aliases);
  }
  async disconnect(network: string, container: string) {
    this.networks.get(network)?.members.delete(container);
  }
  async listDataFronts() {
    return this.fronts;
  }
  async listAttachables() {
    return this.attachables;
  }

  prober(): Prober {
    return async (t: ProbeTarget) => {
      const c = [...this.containers.values()].find((x) => x.ip === t.ip && x.running);
      if (!c) return null;
      return c.behaviour === 'healthy' ? 200 : 503;
    };
  }
}

export class FakeProxy implements ProxyControl {
  text = '';
  applied: string[] = [];
  fail = false;
  async apply(t: string) {
    if (this.fail) throw new Error('caddy refused');
    this.text = t;
    this.applied.push(t);
  }
  async current() {
    return this.text;
  }
  async ping() {}
}

export class FakeGithub implements SourceHost {
  rate = { remaining: 4999, reset: null };
  heads = new Map<string, BranchHead>(); // "repo@branch"
  trees = new Map<string, Record<string, string>>(); // sha -> files
  error: GithubError | null = null;
  tokens: string[] = [];

  push(repo: string, branch: string, files: Record<string, string>, message = 'commit'): string {
    const sha = (Math.random().toString(16).slice(2) + Date.now().toString(16)).padEnd(40, 'a').slice(0, 40);
    this.trees.set(sha, files);
    this.heads.set(`${repo}@${branch}`, { sha, message });
    return sha;
  }

  async branchHead(repo: string, branch: string, token: string) {
    this.tokens.push(token);
    if (this.error) throw this.error;
    const h = this.heads.get(`${repo}@${branch}`);
    if (!h) throw new GithubError('not_found', `${repo}@${branch} not found or not visible to the token`);
    return h;
  }

  async tarball(_repo: string, sha: string) {
    const files = this.trees.get(sha);
    if (!files) throw new GithubError('not_found', 'no such commit');
    const entries = [
      { path: `repo-${sha.slice(0, 7)}/` },
      ...Object.entries(files).map(([p, c]) => ({ path: `repo-${sha.slice(0, 7)}/${p}`, content: c })),
    ];
    return Readable.from([gzipSync(tarFromEntries(entries))]);
  }
}
