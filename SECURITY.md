# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: **Security → Report a vulnerability** on this repository
(private vulnerability reporting). Include the affected component (app-host, worker, console,
mcp, deployer, docker-guard, scripts, CI), the version or image digest, the steps to reproduce and the
impact you expect. You will get an acknowledgement within a few days. Please give us a reasonable
time to ship a fix before disclosing the issue.

If the button is not available, open an issue that only asks for a private contact, without any
detail of the problem.

Only the latest image built from the default branch (`ghcr.io/flocom/appharbor:latest`) receives
security fixes.

## Threat model (summary)

The full model is in the README ("Security model", "Security model of the console", "Control
from claude.ai (MCP)", "Security of the deployer"). In short:

| Asset / boundary               | Threat                                                         | Main controls                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host and Docker daemon         | Escape from a deployed (untrusted) app                         | Only `docker-guard` holds the Docker socket and allows a strict list of API calls; app containers are non-root, read-only, without capabilities, with `no-new-privileges`, limits, no mounts, no published ports; host firewall blocks the host and 169.254.169.254                                                                                                                                                                                                    |
| Other tenants                  | One app reading another app's data                             | One Docker network per app; per-app PostgreSQL role and database; per-app Redis ACL user limited to `app:<slug>:*`                                                                                                                                                                                                                                                                                                                                                     |
| Console                        | Unauthorised administration                                    | Cloudflare Access JWT verification, then passkeys (WebAuthn) with step-up for sensitive actions, strict CSRF checks, rate limits, audit log; the console never talks to Docker                                                                                                                                                                                                                                                                                         |
| Remote MCP server (claude.ai)  | Stolen token, rogue client, prompt injection, consent phishing | OAuth 2.1 with PKCE S256, registration limited to allow-listed redirect URIs, consent and every sensitive action approved with a passkey in the console (behind Access), hashed single-use codes, 1 h access tokens, rotating refresh tokens with reuse detection, 30-day absolute expiry, revocation from the console, untrusted data wrapped, per-connector rate limits, every tool call audited; the MCP service holds no Docker socket and no superuser credential |
| Secrets                        | Leak through logs, the browser or the database                 | Secrets encrypted at rest (`TOKEN_ENCRYPTION_KEYS`), never returned to the browser, redacted from build / deploy / runtime logs; `.env` is mode 0600 and never committed                                                                                                                                                                                                                                                                                               |
| Shopify webhooks and requests  | Forged requests                                                | HMAC verification of webhooks and app proxy requests, session token (JWT) verification                                                                                                                                                                                                                                                                                                                                                                                 |
| Supply chain (image, CI, deps) | Tampered or vulnerable release reaching hosts                  | Actions pinned to commit SHAs, least-privilege workflow tokens, `npm ci --ignore-scripts`, `npm audit` on production dependencies, a 7-day delay on dependency updates, Trivy scan of both architectures, SBOM and provenance, cosign keyless signature verified by the updater before any rollout                                                                                                                                                                     |
| Availability                   | Bad release, resource exhaustion                               | Blue/green rollout with health checks and automatic rollback; memory budget and systemd slice; per-app PID, memory and CPU limits                                                                                                                                                                                                                                                                                                                                      |

Out of scope: the security of Cloudflare, GitHub and the cloud provider themselves, and code
inside the apps you deploy (it is isolated, not reviewed).

### Remote MCP server

The `mcp` service is the only control-plane endpoint reachable without Cloudflare Access (claude.ai
cannot pass Access). It is therefore built so that a token alone is never enough for anything
irreversible or secret:

- **What a stolen access token can do**: for at most 1 hour (or until revoked in the console,
  AI connectors), read the platform state (secret values stay masked), deploy, redeploy, roll
  back or restart apps, change non-secret settings and variables, create apps, check updates and
  start a backup. It **cannot** reveal or change a secret, delete an app, change an app's code
  source, touch the GitHub token, administrators or passkeys, apply updates, upgrade PostgreSQL or
  sign out sessions: those create an approval that only the connector's owner can approve with a
  passkey on the console. Deploying a ref that is neither the app's branch nor a commit it already
  ran (a fork commit, a pull-request head) and setting a variable that changes how the runtime
  starts (`NODE_OPTIONS`, `BASH_ENV`, `LD_*`, `*_PROXY`, `PYTHONPATH`, `JAVA_TOOL_OPTIONS`...) also
  need an approval: both would run attacker-chosen code with the app's secrets.
- **Limits**: JSON-RPC batches are refused (one HTTP request is one message), and a call that
  times out keeps its concurrency slot until it really ends.
- **Refresh tokens** rotate; presenting a used one (or a used authorization code) revokes the
  whole connector. A connector expires 30 days after consent whatever happens.
- **Rogue clients**: Dynamic Client Registration only accepts the exact allow-listed redirect
  URIs (claude.ai / claude.com callbacks), so codes can only be delivered there; loopback
  redirects are refused in production. Client metadata documents (CIMD) are not supported, so the
  server never fetches a URL chosen by a client.
- **Consent phishing**: someone can make you open a consent page for a client registered with the
  claude.ai callback. The page shows the client and the redirect host and warns that it grants
  control of the platform; only approve a connection you started yourself in claude.ai.
- **Prompt injection**: build and runtime logs, repository data, audit details and variable values
  are returned inside an explicit untrusted-data envelope, and the server instructions tell the
  model not to follow instructions found there. The passkey approval is the real barrier: an
  injected request still shows its exact parameters on the console before anything runs.
- **Residual risks**: the consent request is not bound to the browser that started it, so the
  phishing warning on the consent page is the barrier; secrets an app prints to its own logs are
  readable by the connector (redaction is pattern-based); the runtime variable list is a denylist;
  the `mcp` container is internet-facing and holds the token encryption keys and the `apphost`
  database role; a concurrent refresh by the same client is treated as reuse and revokes the
  connector (you reconnect); the per-connector rate limit fails closed if Redis is down, the
  per-IP limit fails open; a revealed secret transits through Anthropic's infrastructure and the
  conversation once you approve it.
