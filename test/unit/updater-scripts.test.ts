// Regression tests for scripts/auto-update.sh and scripts/lib/platform.sh. Each test extracts the
// functions it needs from the real scripts and runs them in bash (with the updater's
// `set -Eeuo pipefail`), with docker / curl replaced by shell stubs.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPTS = process.env.UPDATER_SCRIPTS_DIR ?? join(__dirname, '../../scripts');
const AUTO_UPDATE = readFileSync(join(SCRIPTS, 'auto-update.sh'), 'utf8');
const PLATFORM = readFileSync(join(SCRIPTS, 'lib/platform.sh'), 'utf8');

// The text of `name() {...}` / `name() (...)`: from its first line to the first line that is
// only `}` or `)` (the scripts are shfmt-formatted, so that line closes the function).
function fn(source: string, name: string): string {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${name}() {`) || l.startsWith(`${name}() (`));
  if (start < 0) throw new Error(`function ${name} not found`);
  const first = lines[start] ?? '';
  if (/; \}$/.test(first)) return first; // one-liner
  const end = lines.findIndex((l, i) => i > start && (l === '}' || l === ')'));
  return lines.slice(start, end + 1).join('\n');
}

function bash(script: string, env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-c', `set -Eeuo pipefail\n${script}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const LOGGING = `
ts() { echo T; }
log() { echo "LOG $*" >&2; }
warn() { echo "WARN $*" >&2; }
err() { echo "ERR $*" >&2; }
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('registry_tags (tag-tracked components: etcd, cloudflared)', () => {
  it('reads the tags of a Docker Hub repository under pipefail (big token answer)', () => {
    // Docker Hub answers the token request with a JWT of a few KB, twice (token + access_token):
    // a `grep | head -n 1` died of SIGPIPE there and errexit ended the function with no tags.
    const stub = `
JWT=$(head -c 200000 /dev/zero | tr '\\0' e)
curl() {
  local a
  for a in "$@"; do
    case $a in
      https://registry-1.docker.io/v2/)
        printf 'HTTP/2 401\\r\\nwww-authenticate: Bearer realm="https://auth.docker.io/token",service="registry.docker.io"\\r\\n\\r\\n'
        [[ $1 == -fsS ]] && return 22 # like curl: -f turns the 401 into exit code 22
        return 0 ;;
      https://auth.docker.io/token)
        printf '{"token":"%s","access_token":"%s","expires_in":300}' "$JWT" "$JWT"
        return 0 ;;
      https://registry-1.docker.io/v2/cloudflare/cloudflared/tags/list*)
        printf '{"name":"cloudflare/cloudflared","tags":["2026.11.2","2026.12.0"]}'
        return 0 ;;
    esac
  done
  return 7
}`;
    const r = bash(
      `${LOGGING}${stub}\n${fn(PLATFORM, 'registry_tags')}\nregistry_tags cloudflare/cloudflared`,
    );
    expect(r.code).toBe(0);
    expect(r.out.trim().split('\n')).toEqual(['2026.11.2', '2026.12.0']);
  });
});

describe('git_repo', () => {
  it('writes files readable by the non-root containers even under the units UMask=0077', () => {
    const repo = mkdtempSync(join(tmpdir(), 'updater-git-'));
    dirs.push(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', repo, ...args], {
        stdio: 'pipe',
      });
    git('init', '-q');
    writeFileSync(join(repo, 'Caddyfile'), ':8080\n');
    git('add', 'Caddyfile');
    git('commit', '-qm', 'init');
    unlinkSync(join(repo, 'Caddyfile'));
    // What a `git merge --ff-only` that rewrites the file does: git creates it again.
    const r = bash(`${LOGGING}${fn(AUTO_UPDATE, 'git_repo')}\numask 0077\ngit_repo checkout -- Caddyfile`, {
      REPO_DIR: repo,
    });
    expect(r.code).toBe(0);
    expect((statSync(join(repo, 'Caddyfile')).mode & 0o777).toString(8)).toBe('644');
  });
});

describe('ready_gate (app-host /readyz after /healthz)', () => {
  // ready_via_proxy is stubbed: READY lists the colours whose /readyz answers 200.
  const gate = (ready: string) =>
    bash(
      `${LOGGING}
SECONDS=0
READY_TIMEOUT=1
sleep() { :; }
show_logs() { :; }
ready_via_proxy() { [[ " $READY " == *" $1 "* ]]; }
${fn(AUTO_UPDATE, 'ready_gate')}
ready_gate app-host-blue`,
      { READY: ready },
    );

  it('passes a new colour that gets ready', () => {
    expect(gate('app-host-blue app-host-green').code).toBe(0);
  });

  it('fails a new colour that never gets ready while the other colour is ready', () => {
    const r = gate('app-host-green');
    expect(r.code).toBe(1);
    expect(r.err).toContain('cannot reach its data stores');
  });

  it('does not blame the image when neither colour is ready (data layer outage)', () => {
    const r = gate('');
    expect(r.code).toBe(0);
    expect(r.err).toContain('not blaming the image');
  });
});

describe('reap_leftovers (updater killed in the middle of a recreation)', () => {
  it('removes only the temporary <12 hex>_ containers compose left behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'updater-reap-'));
    dirs.push(dir);
    const rmLog = join(dir, 'rm.log');
    writeFileSync(rmLog, '');
    const r = bash(
      `${LOGGING}
dc() { printf '%s\\n' c-canonical c-leftover; }
docker() {
  case "$1 $2" in
    "inspect -f")
      case $4 in
        c-canonical) echo /updtest-app-host-green-1 ;;
        c-leftover) echo /d2aa95b61a84_updtest-app-host-green-1 ;;
      esac ;;
    "rm -f") echo "$3" >>"$RM_LOG" ;;
  esac
}
${fn(PLATFORM, 'reap_leftovers')}
reap_leftovers app-host-green`,
      { RM_LOG: rmLog },
    );
    expect(r.code).toBe(0);
    expect(readFileSync(rmLog, 'utf8')).toBe('c-leftover\n');
  });
});

describe('publish_component (what the console shows)', () => {
  const publish = (badLines: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'updater-bad-'));
    dirs.push(dir);
    const bad = join(dir, 'bad-images');
    writeFileSync(bad, badLines);
    return bash(
      `${LOGGING}
${fn(PLATFORM, 'json_str')}
${fn(PLATFORM, 'json_bool')}
${fn(PLATFORM, 'platform_is_bad')}
${fn(PLATFORM, 'publish_component')}
short() { local id=\${1#sha256:}; printf '%s' "\${id:0:12}"; }
component_health() { echo healthy; }
status_put() { printf '%s' "$2"; }
declare -A CHK_CUR_VER=([app-host]='') CHK_CUR_DIGEST=([app-host]=sha256:aaaa) CHK_CUR_REF=([app-host]=r:latest)
declare -A CHK_NEW_VER=([app-host]=latest) CHK_NEW_DIGEST=([app-host]=sha256:bbbbbbbbbbbbbbbb) CHK_NEW_REF=([app-host]=r:latest)
declare -A CHK_AVAIL=([app-host]=1) CHK_NOTE=([app-host]='')
publish_component app-host`,
      { BAD_FILE: bad },
    );
  };

  it('offers a new image as an update', () => {
    const r = publish('');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ update_available: true, check_note: '' });
  });

  it('does not offer an image that failed before (every run skips it)', () => {
    const r = publish('sha256:bbbbbbbbbbbbbbbb T failed-at=app-host-blue\n');
    expect(r.code).toBe(0);
    const s = JSON.parse(r.out);
    expect(s.update_available).toBe(false);
    expect(s.available_digest).toBe('sha256:bbbbbbbbbbbbbbbb');
    expect(s.check_note).toContain('failed before');
  });
});

describe('redis_wait_sync (Redis rolling update under live writes)', () => {
  // A fake replication pair: every INFO call is one more instant; the master's offset grows by
  // WRITES at each instant (live traffic, Sentinel hello messages), and the replica has applied
  // everything the master had LAG instants earlier. Each `redis_cli_node` call is a separate
  // `docker compose exec`, so the master and the replica are never read at the same instant.
  const wait = (writes: number, lag: number, link = 'up') => {
    const dir = mkdtempSync(join(tmpdir(), 'updater-redis-'));
    dirs.push(dir);
    return bash(
      `${LOGGING}
sleep() { :; }
CLOCK=${join(dir, 'clock')}
echo 0 >"$CLOCK"
redis_cli_node() {
  local now
  now=$(( $(cat "$CLOCK") + 1 ))
  echo "$now" >"$CLOCK"
  if [[ $1 == redis-1 ]]; then
    printf 'role:master\\nmaster_repl_offset:%s\\n' $(( 1000 + now * WRITES ))
  else
    printf 'role:slave\\nmaster_link_status:%s\\nslave_repl_offset:%s\\n' "$LINK" $(( 1000 + (now - LAG) * WRITES ))
  fi
}
${fn(PLATFORM, 'redis_wait_sync')}
redis_wait_sync redis-2 redis-1 2`,
      { WRITES: String(writes), LAG: String(lag), LINK: link },
    );
  };

  it('accepts a replica in sync while the master keeps taking writes', () => {
    const r = wait(7, 0);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });

  it('accepts an idle pair', () => {
    expect(wait(0, 0).code).toBe(0);
  });

  it('refuses a replica that stays behind', () => {
    const r = wait(7, 3);
    expect(r.code).toBe(1);
    expect(r.err).toContain('did not catch up');
  });

  it('refuses a replica whose link to the master is down', () => {
    expect(wait(0, 0, 'down').code).toBe(1);
  });
});

describe('platform_run applies a changed haproxy.cfg (hitless reload)', () => {
  // haproxy.cfg is bind-mounted (directory mount): a `git pull` changes the file the running
  // instances see, but HAProxy keeps the configuration it loaded at start. With an up-to-date
  // image nothing recreates it, so the change must be applied by a reload (SIGUSR2).
  const run = (opts: { state?: 'same' | 'other' | 'none'; valid?: boolean; checkOnly?: boolean } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'updater-haproxy-'));
    dirs.push(dir);
    execFileSync('mkdir', ['-p', join(dir, 'repo/docker/haproxy'), join(dir, 'state')]);
    const cfg = join(dir, 'repo/docker/haproxy/haproxy.cfg');
    writeFileSync(cfg, 'global\n\tmaster-worker\n# new\n');
    const sha = execFileSync('sha256sum', [cfg], { encoding: 'utf8' }).split(' ')[0]!;
    const state = join(dir, 'state/haproxy-cfg.sha256');
    if (opts.state === 'same') writeFileSync(state, `${sha}\n`);
    if (opts.state === 'other') writeFileSync(state, 'f00\n');
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    const r = bash(
      `${LOGGING}
sleep() { :; }
declare -A COMP_SERVICES=([haproxy]='haproxy-1 haproxy-2') CHK_AVAIL=() CHK_CUR_VER=() CHK_NOTE=()
REPO_DIR=${join(dir, 'repo')} STATE_DIR=${join(dir, 'state')} DRY_RUN=0 FORCE=0
CALLS=${calls}
ensure_db_roles() { :; }
publish_component() { :; }
set_step() { :; }
config_reset() { :; }
check_component() { CHK_AVAIL[$1]=0; CHK_CUR_VER[$1]=3.2.9; CHK_NOTE[$1]=; }
container_of() { echo "id-$1"; }
result_add() { echo "RESULT $*" >>"$CALLS"; }
wait_healthy() { echo "healthy? $1" >>"$CALLS"; }
dc() {
  echo "dc $*" >>"$CALLS"
  if [[ $1 == exec && $VALID == 0 ]]; then return 1; fi
  return 0
}
${fn(AUTO_UPDATE, 'file_sha')}
${PLATFORM.includes('haproxy_cfg_sync() {') ? fn(PLATFORM, 'haproxy_cfg_sync') : ''}
${fn(PLATFORM, 'platform_run')}
platform_run ${opts.checkOnly ? 1 : 0} haproxy`,
      { VALID: opts.valid === false ? '0' : '1' },
    );
    const lines = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
    const saved = spawnSync('cat', [state], { encoding: 'utf8' }).stdout.trim() || null;
    return { ...r, lines, sha, saved };
  };
  const reloads = (lines: string[]) => lines.filter((l) => l.startsWith('dc kill -s USR2'));

  it('reloads both instances, one at a time, after checking the new file in each', () => {
    const r = run({ state: 'other' });
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => l.startsWith('dc exec -T haproxy-'))).toHaveLength(2);
    expect(reloads(r.lines)).toEqual(['dc kill -s USR2 haproxy-1', 'dc kill -s USR2 haproxy-2']);
    // the second instance is reloaded only once the first one is healthy again
    const i1 = r.lines.indexOf('dc kill -s USR2 haproxy-1');
    expect(r.lines.indexOf('healthy? haproxy-1')).toBeGreaterThan(i1);
    expect(r.lines.indexOf('healthy? haproxy-1')).toBeLessThan(r.lines.indexOf('dc kill -s USR2 haproxy-2'));
    expect(r.saved).toBe(r.sha);
  });

  it('reloads once when no state exists yet (first run after the upgrade that ships the file)', () => {
    const r = run({ state: 'none' });
    expect(reloads(r.lines)).toHaveLength(2);
    expect(r.saved).toBe(r.sha);
  });

  it('does nothing when the file is the one already applied', () => {
    const r = run({ state: 'same' });
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => l.startsWith('dc '))).toEqual([]);
  });

  it('keeps the running configuration when the new file is refused (haproxy -c)', () => {
    const r = run({ state: 'other', valid: false });
    expect(reloads(r.lines)).toEqual([]);
    expect(r.lines.some((l) => l.startsWith('RESULT haproxy failed'))).toBe(true);
    expect(r.saved).toBe('f00');
  });

  it('never reloads in check-only mode', () => {
    const r = run({ state: 'other', checkOnly: true });
    expect(reloads(r.lines)).toEqual([]);
  });
});
