#!/opt/patroni/bin/python3
"""pgha: small, dependency-free helper around the Patroni REST API, used by
scripts/auto-update.sh, scripts/pg-backup.sh and scripts/pg-major-upgrade.sh through
`docker compose exec -T pg-N pgha <command>`.

Commands (exit 0 on success, 1 on failure/timeout, 2 on usage error):
  members                       one line per member: name<TAB>role<TAB>state<TAB>lag_bytes<TAB>timeline
  leader                        name of the current leader (exit 1 if none)
  status-json                   compact JSON summary (for the platform_status table)
  wait-healthy N TIMEOUT        until there is a running leader and N-1 streaming replicas with lag 0
  wait-streaming MEMBER TIMEOUT until MEMBER is a streaming replica with lag 0
  wait-sync MEMBER TIMEOUT      until MEMBER is the synchronous standby
  wait-leader MEMBER TIMEOUT    until MEMBER is the running leader
  set-sync on|off TIMEOUT       switch synchronous_mode and wait until it is applied
  set-param KEY VALUE           postgresql.parameters.KEY in the DCS (cluster-wide settings)
  switchover LEADER CANDIDATE TIMEOUT
                                planned switchover, waits for the candidate to lead and the old
                                leader to stream again

Unsafe calls use basic auth from PATRONI_RESTAPI_USERNAME / PATRONI_RESTAPI_PASSWORD (from the
container environment, never from argv). Talks to the local member's API (127.0.0.1:8008);
cluster-wide answers come from etcd, so any member can be asked.
"""

import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

API = os.environ.get("PGHA_API", "http://127.0.0.1:8008")


def _auth_header():
    user = os.environ.get("PATRONI_RESTAPI_USERNAME", "patroni")
    pw = os.environ.get("PATRONI_RESTAPI_PASSWORD", "")
    token = base64.b64encode(f"{user}:{pw}".encode()).decode()
    return {"Authorization": f"Basic {token}"}


def call(method, path, body=None, auth=False, timeout=10):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data else {}
    if auth:
        headers.update(_auth_header())
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode()
            return r.status, raw
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")


def cluster():
    status, raw = call("GET", "/cluster")
    if status != 200:
        raise RuntimeError(f"GET /cluster -> {status}")
    return json.loads(raw)


def members():
    try:
        return cluster().get("members", [])
    except Exception:  # noqa: BLE001 - API restarting: treat as "no information yet"
        return []


def lag_of(m):
    lag = m.get("lag", m.get("receive_lag"))
    return lag if isinstance(lag, int) else -1


def leader_name(ms):
    for m in ms:
        if m.get("role") in ("leader", "standby_leader") and m.get("state") == "running":
            return m["name"]
    return None


def is_streaming(m):
    return m.get("role") in ("replica", "sync_standby", "quorum_standby") and m.get("state") == "streaming"


def wait(pred, timeout, what):
    deadline = time.time() + float(timeout)
    last = None
    while time.time() < deadline:
        ms = members()
        if pred(ms):
            return 0
        snap = ";".join(f"{m.get('name')}={m.get('role')}/{m.get('state')}/{lag_of(m)}" for m in ms)
        if snap != last:
            print(f"pgha: waiting for {what}: {snap or 'no members visible'}", file=sys.stderr)
            last = snap
        time.sleep(1)
    print(f"pgha: timeout after {timeout}s waiting for {what}", file=sys.stderr)
    return 1


def cmd_members(_):
    for m in members():
        print(f"{m.get('name')}\t{m.get('role')}\t{m.get('state')}\t{lag_of(m)}\t{m.get('timeline', '')}")
    return 0


def cmd_leader(_):
    name = leader_name(members())
    if not name:
        return 1
    print(name)
    return 0


def cmd_status_json(_):
    ms = members()
    out = {
        "leader": leader_name(ms),
        "members": [
            {
                "name": m.get("name"),
                "role": m.get("role"),
                "state": m.get("state"),
                "lag_bytes": lag_of(m),
                "timeline": m.get("timeline"),
            }
            for m in ms
        ],
    }
    status, raw = call("GET", "/config")
    if status == 200:
        cfg = json.loads(raw)
        out["synchronous_mode"] = bool(cfg.get("synchronous_mode"))
        out["failsafe_mode"] = bool(cfg.get("failsafe_mode"))
    status, raw = call("GET", "/patroni")
    if status == 200:
        p = json.loads(raw)
        out["server_version"] = p.get("server_version")
        out["patroni_version"] = (p.get("patroni") or {}).get("version")
    print(json.dumps(out, separators=(",", ":")))
    return 0


def cmd_wait_healthy(a):
    n, timeout = int(a[0]), a[1]

    def ok(ms):
        if not leader_name(ms):
            return False
        reps = [m for m in ms if is_streaming(m) and lag_of(m) == 0]
        return len(reps) >= n - 1

    return wait(ok, timeout, f"a leader and {n - 1} streaming replica(s)")


def cmd_wait_streaming(a):
    member, timeout = a[0], a[1]
    return wait(
        lambda ms: any(m.get("name") == member and is_streaming(m) and lag_of(m) == 0 for m in ms),
        timeout,
        f"{member} streaming with lag 0",
    )


def cmd_wait_sync(a):
    member, timeout = a[0], a[1]
    return wait(
        lambda ms: any(m.get("name") == member and m.get("role") == "sync_standby" and m.get("state") == "streaming" for m in ms),
        timeout,
        f"{member} as synchronous standby",
    )


def cmd_wait_leader(a):
    member, timeout = a[0], a[1]
    return wait(lambda ms: leader_name(ms) == member, timeout, f"{member} as leader")


def cmd_set_sync(a):
    on = a[0] in ("on", "true", "1")
    timeout = a[1] if len(a) > 1 else "60"
    status, raw = call("PATCH", "/config", {"synchronous_mode": on}, auth=True)
    if status != 200:
        print(f"pgha: PATCH /config -> {status} {raw[:200]}", file=sys.stderr)
        return 1
    if on:
        # Applied once a streaming replica is promoted to sync_standby (if there is one).
        def applied(ms):
            reps = [m for m in ms if is_streaming(m)]
            return not reps or any(m.get("role") == "sync_standby" for m in reps)
    else:
        def applied(ms):
            return not any(m.get("role") == "sync_standby" for m in ms)
    rc = wait(applied, timeout, f"synchronous_mode={'on' if on else 'off'} applied")
    if rc == 0 and not on:
        # The role flag flips in the DCS slightly before the primary reloads
        # synchronous_standby_names; leave it one HA loop.
        time.sleep(6)
    return rc


def cmd_set_param(a):
    key, value = a[0], a[1]
    status, raw = call("PATCH", "/config", {"postgresql": {"parameters": {key: value}}}, auth=True)
    if status != 200:
        print(f"pgha: PATCH /config -> {status} {raw[:200]}", file=sys.stderr)
        return 1
    return 0


def cmd_switchover(a):
    leader, candidate, timeout = a[0], a[1], a[2]
    status, raw = call("POST", "/switchover", {"leader": leader, "candidate": candidate}, auth=True, timeout=60)
    if status not in (200, 202):
        print(f"pgha: POST /switchover -> {status} {raw[:300]}", file=sys.stderr)
        return 1
    print(f"pgha: switchover accepted: {raw.strip()[:200]}", file=sys.stderr)
    if wait(lambda ms: leader_name(ms) == candidate, timeout, f"{candidate} as leader"):
        return 1
    return wait(
        lambda ms: any(m.get("name") == leader and is_streaming(m) for m in ms),
        timeout,
        f"{leader} streaming from {candidate}",
    )


COMMANDS = {
    "members": (cmd_members, 0),
    "leader": (cmd_leader, 0),
    "status-json": (cmd_status_json, 0),
    "wait-healthy": (cmd_wait_healthy, 2),
    "wait-streaming": (cmd_wait_streaming, 2),
    "wait-sync": (cmd_wait_sync, 2),
    "wait-leader": (cmd_wait_leader, 2),
    "set-sync": (cmd_set_sync, 1),
    "set-param": (cmd_set_param, 2),
    "switchover": (cmd_switchover, 3),
}


def main(argv):
    if len(argv) < 2 or argv[1] not in COMMANDS:
        print(__doc__, file=sys.stderr)
        return 2
    fn, nargs = COMMANDS[argv[1]]
    args = argv[2:]
    if len(args) < nargs:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        return fn(args)
    except Exception as e:  # noqa: BLE001
        print(f"pgha: {argv[1]} failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
