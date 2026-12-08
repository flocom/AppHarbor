/**
 * ContainerRuntime backed by the Docker Engine API. Every request goes through docker-guard,
 * which re-validates it; the hardening below is also enforced there (defence in depth).
 */
import { BuildTraceRenderer } from './buildkit.js';
import { envToList } from './app-env.js';
import { DockerApiError, DockerClient, demuxLogs, jsonLines, readAll } from './docker-api.js';
import {
  LABEL_APP,
  LABEL_ATTACH_ALIASES,
  LABEL_ATTACHABLE,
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
} from './runtime.js';
import { appNetworkName } from '../shared/validation.js';

const filters = (f: Record<string, string[]>) => JSON.stringify(f);

interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Labels: Record<string, string> | null;
}

export class DockerRuntime implements ContainerRuntime {
  readonly client: DockerClient;

  /**
   * @param stackProject compose project of the platform stack: when set, data fronts and
   *   attachable platform containers are only discovered inside this project.
   */
  constructor(
    dockerHost: string,
    private readonly stackProject = '',
  ) {
    this.client = new DockerClient(dockerHost);
  }

  private platformLabels(label: string): string[] {
    return this.stackProject ? [label, `com.docker.compose.project=${this.stackProject}`] : [label];
  }

  async ping(): Promise<void> {
    const res = await this.client.raw({ path: '/_ping', versioned: false, timeoutMs: 5000 });
    await readAll(res);
    if (res.statusCode !== 200) throw new DockerApiError(res.statusCode ?? 0, 'docker ping failed');
  }

  async listAppContainers(): Promise<AppContainer[]> {
    const list = await this.client.json<ContainerSummary[]>({
      path: '/containers/json',
      query: { all: 1, filters: filters({ label: [LABEL_APP] }) },
    });
    return list.map((c) => {
      const labels = c.Labels ?? {};
      const color = labels[LABEL_COLOR];
      return {
        id: c.Id,
        name: (c.Names[0] ?? '').replace(/^\//, ''),
        slug: labels[LABEL_APP] ?? '',
        color: color === 'blue' || color === 'green' ? color : null,
        deploymentId: labels[LABEL_DEPLOYMENT] ?? null,
        image: c.Image,
        state: c.State,
      };
    });
  }

  async inspectContainer(id: string): Promise<ContainerState | null> {
    const r = await this.client.json<{
      State: { Running: boolean; Status: string; ExitCode: number; OOMKilled: boolean };
      RestartCount: number;
      NetworkSettings: { Networks: Record<string, { IPAddress: string }> | null };
    } | null>({ path: `/containers/${encodeURIComponent(id)}/json` }, [404]);
    if (!r || !r.State) return null;
    const ips: Record<string, string> = {};
    for (const [n, v] of Object.entries(r.NetworkSettings.Networks ?? {}))
      if (v.IPAddress) ips[n] = v.IPAddress;
    return {
      running: r.State.Running,
      status: r.State.Status,
      restartCount: r.RestartCount,
      exitCode: r.State.ExitCode,
      oomKilled: r.State.OOMKilled,
      ips,
    };
  }

  async createContainer(s: AppContainerSpec): Promise<string> {
    const body = {
      Image: s.image,
      User: s.user,
      Env: envToList(s.env),
      Labels: s.labels,
      AttachStdin: false,
      Tty: false,
      OpenStdin: false,
      HostConfig: {
        Memory: s.memoryMb * 1024 * 1024,
        MemorySwap: s.memoryMb * 1024 * 1024, // no swap
        NanoCpus: s.cpuMillis * 1_000_000,
        PidsLimit: s.pidsLimit,
        ReadonlyRootfs: s.readOnlyRootfs,
        Tmpfs: { '/tmp': `rw,nosuid,nodev,size=${s.tmpfsMb}m,mode=1777` },
        CapDrop: ['ALL'],
        CapAdd: [],
        SecurityOpt: ['no-new-privileges:true'],
        Privileged: false,
        RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
        NetworkMode: s.network,
        Init: true,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        ...(s.cgroupParent ? { CgroupParent: s.cgroupParent } : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [s.network]: {} } },
    };
    const r = await this.client.json<{ Id: string }>({
      method: 'POST',
      path: '/containers/create',
      query: { name: s.name },
      body,
    });
    return r.Id;
  }

  async startContainer(id: string): Promise<void> {
    await this.client.json({ method: 'POST', path: `/containers/${encodeURIComponent(id)}/start` }, [304]);
  }

  async stopContainer(id: string, graceSeconds: number): Promise<void> {
    await this.client.json(
      {
        method: 'POST',
        path: `/containers/${encodeURIComponent(id)}/stop`,
        query: { t: graceSeconds },
        timeoutMs: (graceSeconds + 30) * 1000,
      },
      [304, 404],
    );
  }

  async removeContainer(id: string): Promise<void> {
    await this.client.json(
      {
        method: 'DELETE',
        path: `/containers/${encodeURIComponent(id)}`,
        query: { force: 1, v: 1 },
        timeoutMs: 60_000,
      },
      [404],
    );
  }

  async containerLogs(id: string, tail: number): Promise<string[]> {
    const res = await this.client.raw({
      path: `/containers/${encodeURIComponent(id)}/logs`,
      query: { stdout: 1, stderr: 1, tail, timestamps: 1, follow: 0 },
      timeoutMs: 15_000,
    });
    const buf = await readAll(res, 16 * 1024 * 1024);
    if ((res.statusCode ?? 0) >= 400) return [];
    // "<RFC3339Nano timestamp> <text>" -> "<ISO timestamp> <stream> <text>"
    return demuxLogs(buf).map(({ stream, line }) => {
      const i = line.indexOf(' ');
      const ts = i > 0 ? Date.parse(line.slice(0, i)) : NaN;
      return Number.isNaN(ts)
        ? `${new Date().toISOString()} ${stream} ${line}`
        : `${new Date(ts).toISOString()} ${stream} ${line.slice(i + 1)}`;
    });
  }

  async build(req: BuildRequest): Promise<{ imageId: string }> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('build timed out')), req.timeoutMs);
    const onAbort = () => ac.abort(req.signal?.reason ?? new Error('build cancelled'));
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const renderer = new BuildTraceRenderer();
    let imageId = '';
    let error = '';
    try {
      const res = await this.client.raw({
        method: 'POST',
        path: '/build',
        query: {
          version: '2',
          t: req.tag,
          dockerfile: req.dockerfile,
          labels: JSON.stringify(req.labels),
          rm: 1,
          forcerm: 1,
          ...(req.cgroupParent ? { cgroupparent: req.cgroupParent } : {}),
        },
        headers: { 'Content-Type': 'application/x-tar' },
        body: req.context,
        signal: ac.signal,
        timeoutMs: req.timeoutMs + 5000,
      });
      if ((res.statusCode ?? 0) >= 400) {
        const msg = (await readAll(res)).toString('utf8').slice(0, 2000);
        let m = msg;
        try {
          m = (JSON.parse(msg) as { message?: string }).message ?? msg;
        } catch {
          /* raw */
        }
        throw new DockerApiError(res.statusCode ?? 0, `build rejected: ${m}`);
      }
      for await (const ev of jsonLines(res)) {
        if (ev.id === 'moby.buildkit.trace' && typeof ev.aux === 'string') {
          for (const l of renderer.render(ev.aux)) req.onLine(l);
        } else if (ev.id === 'moby.image.id' && ev.aux && typeof ev.aux === 'object') {
          imageId = String((ev.aux as { ID?: string }).ID ?? '');
        } else if (typeof ev.error === 'string') {
          error = ev.error;
        } else if (typeof ev.stream === 'string') {
          for (const l of ev.stream.split('\n')) if (l.trim()) req.onLine(l);
        }
      }
      for (const l of renderer.flush()) req.onLine(l);
    } catch (e) {
      if (ac.signal.aborted)
        throw ac.signal.reason instanceof Error ? ac.signal.reason : new Error('build aborted');
      throw e;
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
    if (error) throw new Error(`build failed: ${error}`);
    if (!imageId) {
      const img = await this.inspectImage(req.tag);
      if (!img) throw new Error('build finished without an image');
      imageId = img.id;
    }
    return { imageId };
  }

  async inspectImage(ref: string): Promise<ImageDetails | null> {
    const r = await this.client.json<{
      Id: string;
      Config: { User?: string; Labels?: Record<string, string> | null };
    } | null>({ path: `/images/${encodeURIComponent(ref)}/json` }, [404]);
    if (!r || !r.Id) return null;
    return { id: r.Id, user: r.Config?.User ?? '', labels: r.Config?.Labels ?? {} };
  }

  async listAppImages(slug?: string): Promise<AppImage[]> {
    const list = await this.client.json<
      { Id: string; RepoTags: string[] | null; Created: number; Labels: Record<string, string> | null }[]
    >({
      path: '/images/json',
      query: { filters: filters({ label: [slug ? `${LABEL_APP}=${slug}` : LABEL_APP] }) },
    });
    return list.map((i) => ({
      id: i.Id,
      tags: (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>'),
      created: i.Created,
      labels: i.Labels ?? {},
    }));
  }

  async removeImage(ref: string): Promise<void> {
    await this.client.json(
      { method: 'DELETE', path: `/images/${encodeURIComponent(ref)}`, timeoutMs: 120_000 },
      [404, 409],
    );
  }

  async pruneBuildCache(): Promise<void> {
    // Keep a bounded cache (applies to the whole builder; only BuildKit cache, never images).
    await this.client.json({
      method: 'POST',
      path: '/build/prune',
      query: { 'keep-storage': 2 * 1024 * 1024 * 1024 },
      timeoutMs: 300_000,
    });
  }

  async ensureAppNetwork(slug: string, subnet: string): Promise<{ name: string; subnet: string }> {
    const name = appNetworkName(slug);
    const existing = await this.inspectNetwork(name);
    if (existing) return { name, subnet: existing.subnet ?? subnet };
    await this.client.json(
      {
        method: 'POST',
        path: '/networks/create',
        body: {
          Name: name,
          Driver: 'bridge',
          Internal: false, // apps need egress (Shopify APIs)
          Attachable: false,
          EnableIPv6: false,
          IPAM: { Driver: 'default', Config: [{ Subnet: subnet }] },
          Options: { 'com.docker.network.bridge.enable_icc': 'true' },
          Labels: { [LABEL_APP]: slug },
        },
      },
      [],
    );
    return { name, subnet };
  }

  private async inspectNetwork(name: string): Promise<{ id: string; subnet: string | null } | null> {
    const r = await this.client.json<{ Id: string; IPAM?: { Config?: { Subnet?: string }[] } } | null>(
      { path: `/networks/${encodeURIComponent(name)}` },
      [404],
    );
    if (!r || !r.Id) return null;
    return { id: r.Id, subnet: r.IPAM?.Config?.[0]?.Subnet ?? null };
  }

  async listAppNetworks(): Promise<{ name: string; slug: string; subnet: string | null }[]> {
    const list = await this.client.json<
      { Name: string; Labels: Record<string, string> | null; IPAM?: { Config?: { Subnet?: string }[] } }[]
    >({ path: '/networks', query: { filters: filters({ label: [LABEL_APP] }) } });
    return list
      .filter((n) => n.Name.startsWith('appnet-'))
      .map((n) => ({
        name: n.Name,
        slug: n.Labels?.[LABEL_APP] ?? '',
        subnet: n.IPAM?.Config?.[0]?.Subnet ?? null,
      }));
  }

  async removeAppNetwork(slug: string): Promise<void> {
    const name = appNetworkName(slug);
    const r = await this.client.json<{ Containers?: Record<string, { Name: string }> } | null>(
      { path: `/networks/${encodeURIComponent(name)}` },
      [404],
    );
    if (!r) return;
    // Detach platform containers (proxy, data fronts, deployer) before removing.
    for (const id of Object.keys(r.Containers ?? {})) await this.disconnect(name, id).catch(() => undefined);
    await this.client.json({ method: 'DELETE', path: `/networks/${encodeURIComponent(name)}` }, [404]);
  }

  async connect(network: string, container: string, aliases: string[] = []): Promise<void> {
    try {
      await this.client.json({
        method: 'POST',
        path: `/networks/${encodeURIComponent(network)}/connect`,
        body: { Container: container, EndpointConfig: aliases.length ? { Aliases: aliases } : {} },
      });
    } catch (e) {
      if (
        e instanceof DockerApiError &&
        (e.status === 403 || e.status === 409) &&
        /already exists|already attached/i.test(e.message)
      )
        return;
      throw e;
    }
  }

  async disconnect(network: string, container: string): Promise<void> {
    await this.client.json(
      {
        method: 'POST',
        path: `/networks/${encodeURIComponent(network)}/disconnect`,
        body: { Container: container, Force: true },
      },
      [404, 403],
    );
  }

  async listDataFronts(): Promise<DataFront[]> {
    const list = await this.client.json<ContainerSummary[]>({
      path: '/containers/json',
      query: { filters: filters({ label: this.platformLabels(LABEL_ATTACH_ALIASES), status: ['running'] }) },
    });
    return list.map((c) => ({
      id: c.Id,
      name: (c.Names[0] ?? '').replace(/^\//, ''),
      aliases: (c.Labels?.[LABEL_ATTACH_ALIASES] ?? '')
        .split(',')
        .map((a) => a.trim())
        .filter((a) => /^[a-z][a-z0-9-]{0,62}$/.test(a)),
    }));
  }

  async listAttachables(): Promise<{ id: string; name: string; role: string }[]> {
    const list = await this.client.json<ContainerSummary[]>({
      path: '/containers/json',
      query: {
        filters: filters({ label: this.platformLabels(`${LABEL_ATTACHABLE}=true`), status: ['running'] }),
      },
    });
    return list.map((c) => ({
      id: c.Id,
      name: (c.Names[0] ?? '').replace(/^\//, ''),
      role: c.Labels?.['appharbor.role'] ?? '',
    }));
  }
}
