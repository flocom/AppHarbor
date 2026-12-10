# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: **Security → Report a vulnerability** on this repository
(private vulnerability reporting). Include the affected component (app-host, worker, console,
deployer, docker-guard, scripts, CI), the version or image digest, the steps to reproduce and the
impact you expect. You will get an acknowledgement within a few days. Please give us a reasonable
time to ship a fix before disclosing the issue.

If the button is not available, open an issue that only asks for a private contact, without any
detail of the problem.

Only the latest image built from the default branch (`ghcr.io/flocom/appharbor:latest`) receives
security fixes.

## Threat model (summary)

The full model is in the README ("Security model", "Security model of the console", "Security of
the deployer"). In short:

| Asset / boundary               | Threat                                         | Main controls                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host and Docker daemon         | Escape from a deployed (untrusted) app         | Only `docker-guard` holds the Docker socket and allows a strict list of API calls; app containers are non-root, read-only, without capabilities, with `no-new-privileges`, limits, no mounts, no published ports; host firewall blocks the host and 169.254.169.254                                |
| Other tenants                  | One app reading another app's data             | One Docker network per app; per-app PostgreSQL role and database; per-app Redis ACL user limited to `app:<slug>:*`                                                                                                                                                                                 |
| Console                        | Unauthorised administration                    | Cloudflare Access JWT verification, then passkeys (WebAuthn) with step-up for sensitive actions, strict CSRF checks, rate limits, audit log; the console never talks to Docker                                                                                                                     |
| Secrets                        | Leak through logs, the browser or the database | Secrets encrypted at rest (`TOKEN_ENCRYPTION_KEYS`), never returned to the browser, redacted from build / deploy / runtime logs; `.env` is mode 0600 and never committed                                                                                                                           |
| Shopify webhooks and requests  | Forged requests                                | HMAC verification of webhooks and app proxy requests, session token (JWT) verification                                                                                                                                                                                                             |
| Supply chain (image, CI, deps) | Tampered or vulnerable release reaching hosts  | Actions pinned to commit SHAs, least-privilege workflow tokens, `npm ci --ignore-scripts`, `npm audit` on production dependencies, a 7-day delay on dependency updates, Trivy scan of both architectures, SBOM and provenance, cosign keyless signature verified by the updater before any rollout |
| Availability                   | Bad release, resource exhaustion               | Blue/green rollout with health checks and automatic rollback; memory budget and systemd slice; per-app PID, memory and CPU limits                                                                                                                                                                  |

Out of scope: the security of Cloudflare, GitHub and the cloud provider themselves, and code
inside the apps you deploy (it is isolated, not reviewed).
