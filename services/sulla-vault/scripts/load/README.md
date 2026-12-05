# Vault load harness (Part 1 + Part 2)

One entrypoint, two modes:

- **Part 2 (`--image`):** runs the break-it charter against the shipped Vault image's own startup and `dist/index.js`.
- **Part 1 (no `--image`):** the in-process synthetic Vault path; unchanged.

Run from the repository root with its normal dependencies already present (`tsx` from the root `node_modules`). The Part 2 runner requires Sulla's Docker tools plus the Docker CLI for cleanup; never run more than one heavy load on a machine.

## Derived test image, not a modified release image

For every Part 2 run, the harness locally builds `sulla-vault-loadtest:<commit12>-<name-prefix>` from the exact pinned `--image`:

```dockerfile
FROM ghcr.io/merchantprotocol/sulla-vault:sha-<commit>
COPY TestOnlyEgressPolicy.mjs /opt/loadtest/TestOnlyEgressPolicy.mjs
COPY TestOnlyEgressLoader.mjs /opt/loadtest/TestOnlyEgressLoader.mjs
COPY TestOnlyEgressPreload.mjs /opt/loadtest/TestOnlyEgressPreload.mjs
ENV NODE_OPTIONS="--max-old-space-size=256 --max-semi-space-size=2 --import=/opt/loadtest/TestOnlyEgressPreload.mjs"
```

It is never pushed, tagged `latest`, or written into `packaging/bundled-images.yaml`. The Vault test container has no `--entrypoint` or command override: the image's shipped entrypoint starts its normal `node dist/index.js`. Only the preload and loader are added in this disposable derived image.

The preload uses Node's `register()` ESM loader hook. The loader intercepts only the shipped `dist/localAuthority/UpstreamHttpClient.js` module and replaces both initial and connect-retry `resolvePinnedAddresses(...)` calls with a `TestOnlyEgressPolicy` check. The configured `LOADTEST_SYNTHETIC_UPSTREAM=api.openai.com:<port>` is the only private destination it pins to `127.0.0.1`; every other target still uses the shipped resolver and its private/loopback rejection. A mismatch with either pinned module hook fails closed. One startup line reports the allowlisted host:port, Node version and enforced 768 MiB limit; it never prints request bodies or credentials.

The container gets only generated test configuration: a fresh tmpfs-only synthetic PostgreSQL, synthetic TLS identity and upstream CA (`NODE_EXTRA_CA_CERTS`), synthetic Desktop service/bootstrap tokens, and `--vault-env` passthrough. The run keeps the 768 MiB memory cap and `--restart=no`. Do not add `--user` or `--cap-drop=ALL`; either can break the shipped privilege-dropping entrypoint.

## Exact commands

Run the same charter against main's pinned image **before** the epic image. These are the exact current pins: main's `packaging/bundled-images.yaml` uses `3d8725...`; `epic/vault-constraint-part2` at `454ea40171e` uses `8f88ad...`:

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc \
  --name-prefix vcp2-before-<job-id>
```

Run it against the pinned Part 2 epic image **after**:

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-8f88ad896cc4d592b2d32fe64f44167181158902 \
  --name-prefix vcp2-after-<job-id>
```

Repeat the epic run with its admission budget set low to exercise shedding (replace the key/value with the admission setting used by the epic image):

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-8f88ad896cc4d592b2d32fe64f44167181158902 \
  --name-prefix vcp2-shed-<job-id> \
  --vault-env SULLA_VAULT_MEMORY_BUDGET_BYTES=67108864
```

At epic head `454ea40171e`, the package pin is still `8f88ad896cc4d592b2d32fe64f44167181158902`, before the in-flight memory-admission change is included in a published image. The command is ready for that P2 image; until the pin advances to an image that reads `SULLA_VAULT_MEMORY_BUDGET_BYTES`, expect `no 503 seen` rather than treating the override as exercised.

One short smoke: 25 concurrent calls, one repeat, 20 KB bodies:

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc \
  --name-prefix vcp2-smoke-<job-id> \
  --concurrency 25 --repeats 1 --body-sizes 20 --cancel 5 \
  --hold-seconds 15 --normal-busy-concurrency 10
```

Verify nothing with that prefix or derived image tag remains (substitute the exact smoke job id):

```sh
set -euo pipefail
PREFIX='vcp2-smoke-<job-id>'
TAG="sulla-vault-loadtest:3d8725dbe68f-${PREFIX}"
CONTAINERS="$(docker ps -a --format '{{.Names}}')"
NETWORKS="$(docker network ls --format '{{.Name}}')"
VOLUMES="$(docker volume ls --format '{{.Name}}')"
IMAGES="$(docker image ls --format '{{.Repository}}:{{.Tag}}')"
if printf '%s\n' "$CONTAINERS" | awk -v prefix="${PREFIX}-" 'index($0, prefix) == 1 { found=1 } END { exit !found }'; then
  echo 'job-prefixed containers remain' >&2; exit 1
fi
if printf '%s\n' "$NETWORKS" | awk -v prefix="${PREFIX}-" 'index($0, prefix) == 1 { found=1 } END { exit !found }'; then
  echo 'job-prefixed networks remain' >&2; exit 1
fi
if printf '%s\n' "$VOLUMES" | awk -v prefix="${PREFIX}-" 'index($0, prefix) == 1 { found=1 } END { exit !found }'; then
  echo 'job-prefixed volumes remain' >&2; exit 1
fi
if printf '%s\n' "$IMAGES" | grep -Fxq "$TAG"; then
  echo 'derived test image remains' >&2; exit 1
fi
```

The harness runs the same scoped cleanup in `finally`, on `SIGINT` and on `SIGTERM`: remove only this run's prefixed containers, networks and volumes; then run `docker rmi -f <derived-tag>`; verify each resource is gone; and remove the run scratch directory. Existing prefixed resources or a colliding derived tag are refused before creation and are never removed as if they were ours.

## Options

| Flag | Default | Meaning |
|---|---|---|
| `--image` | required for Part 2 | Pinned `ghcr.io/merchantprotocol/sulla-vault:sha-<40 hex>` or immutable `@sha256:<64 hex>` base image. |
| `--expected-commit` | from SHA tag | Required for digest pins; checked against the normal Vault startup build-identity log. |
| `--name-prefix` | required with `--image` | Unique prefix for containers and run-local derived image. |
| `--concurrency` | 300 | Concurrent provider streams per wave. |
| `--body-sizes` | `20,350` | Request body sizes in KB; each size runs `--repeats` waves. |
| `--repeats` | 3 | Waves per body size. |
| `--cancel` | 100 | Mid-stream cancels per wave. |
| `--hold-seconds` | 30 | How long the synthetic upstream holds each stream. |
| `--normal-busy-concurrency` | 30 | Size of the P8 proxy wave. |
| `--vault-env KEY=VALUE` | none | Repeatable Vault setting passthrough; values are never printed. Database, identity, TLS, port, `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, threadpool and test-only egress allowlist settings remain harness-owned. |

## What the run does and what its fields mean

The JSON report has a root `measurementLabel` and labels every P1–P3 evidence group as `measured on test image sulla-vault-loadtest built FROM <base image ref>@<commit SHA>`. The `before` command uses main's pin; the `after` and `shed` commands use the epic pin.

| Acceptance | Report fields | Meaning |
|---|---|---|
| **P1 — DB pool / credential reads** | `acceptanceEvidence.P1`, `vaultTelemetry.dbPoolWait`, `vaultTelemetry.credentialLookup` | Measurements come from the shipped Vault's `[VaultCallTiming]` lines. Pool wait and credential lookup p50/p95/max are milliseconds; no launcher-composed API is used. |
| **P2 — large bodies survive** | `acceptanceEvidence.P2.waves`, `peakRssBytes`, `container.duringRun` | Each body-size/repeat wave records success/503/other statuses, cancellations and request sizes. Peak RSS comes from shipped `[VaultVitals]` logs; restart count, exit and OOM state detect a dead test Vault. |
| **P3 — shed, don't die** | `acceptanceEvidence.P3.shedding`, top-level `shedding` | Counts real 503s, their time-to-503 p95, every `Retry-After`, in-flight completions and post-drain readmission. `no 503 seen` is explicitly distinct from a failed harness run. |
| **P5 — locked means locked** | `acceptanceEvidence.P5.lockedCallEvidence`, `credentialAndLockActions` | Calls during lock must fail fast as locked and must not carry a credential fingerprint; recovery latency and post-unlock calls are included. |
| **P7 — no secret leaks** | `acceptanceEvidence.P7.secretMarkerLeaked`, `assertions.failures`, `cleanup` | The unique synthetic marker is scanned in Vault, upstream and runner logs; the report contains no marker or raw credential. Reaching a report means the scan found no leak. |
| **P8 — normal busy proxy** | `acceptanceEvidence.P8.normalBusy`, `normalBusyP8Proxy.pgPoolPressure` | Mixes metadata, credential-injected execute and status calls. Pool samples come only from new Vault `[VaultVitals]` lines; `sampledMetrics` and the percentile `count` show how many actual samples were available. An empty count is `n/a`, not zero pressure. |

The normal `VaultVitals` sampler logs every 10 seconds. If a short P8 wave contains no new sample, its pool pressure is reported as `n/a`; no repeated stale metric is passed off as a new sample. `requestReceivedToUpstreamConnectMs` is unavailable on the shipped entrypoint because the harness-only ingress timing route is intentionally not installed; latency fields sourced from actual Vault call timings remain available.

## CI and local verification

The focused characterization coverage has three acceptance areas: (1) exact preload allowlisting for initial and connect-retry resolution plus fallback to the production resolver (including startup validation of Node flags and the memory cap), (2) private/loopback rejection by `ValidatedUpstreamResolver` without preload, and (3) a generated Dockerfile/tag/cleanup list that cannot point at `latest` or packaging. A separate cleanup behavior check proves that only this run's containers, networks, volumes and image are removed. Areas 1 and 3 fail against the prior launcher, which had no derived-image builder or preload hook; the cleanup test fails if its scoped cleanup API is missing or wrong. Area 2 is intentionally a control that also passes on the prior code; it goes red if the shipped resolver's private-address guard is removed. Keep them fast; the per-PR budget is 60 seconds.

| CI check | What it proves / disposition |
|---|---|
| `agent-tests` | Runs the focused Vault characterization specs with agent tests; required green on the final PR head. |
| `Vault quick typecheck` | Type-checks the changed Vault load-harness sources; required green. |
| `architecture-guard`, `license-scan`, `changes` | Repository boundary, source headers/license and change metadata checks; required green. |
| `image` | Image workflow; must be read on the final head, but this PR does not edit the packaged image pin. |
| `typecheck`, `agent-tests-full` | Known red on the main base; compare against the same-base run and do not attribute unchanged failures to this PR. |
| `CLA` | Skipped by repository workflow selection for this PR. |

Read every check on the final PR head. Local focused Vitest runs and deliberate-break runs were not run in the worker because the sparse checkout has no `node_modules`; CI is the executable test path. Areas 1 and 3 fail against the old launcher (missing preload/derived-image behavior); the private-address control deliberately passes the old code and would fail only if its production guard were removed.

Do not run a local full test suite, full typecheck or build. A Docker smoke may run only where the Sulla Docker tools and Docker CLI work; it uses synthetic resources only. The smoke was not run in this worker because no Docker CLI is available here. No real Vault container, Vault data, Desktop process, host Mac or production image is touched.
