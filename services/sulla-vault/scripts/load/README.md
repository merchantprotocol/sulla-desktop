# Vault load harness (Part 1 + Part 2)

One entrypoint, two modes:

- **Part 2 (image-backed break-it charter):** pass `--image`. Runs the full charter against a disposable container started from a pinned `sulla-vault` image, with a synthetic HTTPS upstream and a tmpfs-only synthetic PostgreSQL.
- **Part 1 (in-process synthetic Vault):** omit `--image`. Unchanged.

Run from the repository root with the repository's normal dependencies already present (`tsx` from the root `node_modules`). The runner talks to Docker only through `sulla docker/*`. Run one heavy load at a time per machine.

## Exact commands

Before run (main's pinned image, from `packaging/bundled-images.yaml`):

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc \
  --name-prefix vcp2-before-<job-id>
```

After run (the epic image; same command, different pin and prefix; add the admission budget once the admission work names its variable):

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-<epic-commit-40-hex> \
  --name-prefix vcp2-after-<job-id>
```

Shedding probe (low admission budget; repeat `--vault-env` for more settings):

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-<epic-commit-40-hex> \
  --name-prefix vcp2-shed-<job-id> \
  --vault-env <ADMISSION_BUDGET_KEY>=<low-value>
```

Smoke (25 concurrent, 1 repeat, 20 KB; proves the harness end to end):

```sh
node_modules/.bin/tsx services/sulla-vault/scripts/load/test-load.ts \
  --image ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc \
  --name-prefix vcp2-smoke-<job-id> \
  --concurrency 25 --repeats 1 --body-sizes 20 --cancel 5 --hold-seconds 15 --normal-busy-concurrency 10
```

After any run: `sulla docker/ps '{"all":true,"format":"{{.Names}}"}' | grep vcp2` must print nothing.

### Options

| Flag | Default | Meaning |
|---|---|---|
| `--image` | (required for Part 2) | `ghcr.io/merchantprotocol/sulla-vault:sha-<40 hex>` or `@sha256:<digest>`; floating tags are refused |
| `--expected-commit` | from the SHA tag | Required for digest pins; checked against the commit baked into the image |
| `--name-prefix` | (required with `--image`) | Prefix for every container this run creates; use the job id |
| `--concurrency` | 300 | Concurrent provider streams per wave |
| `--body-sizes` | `20,350` | Request body sizes in KB; each size runs `--repeats` waves |
| `--repeats` | 3 | Waves per body size |
| `--cancel` | 100 | Mid-stream cancels per wave |
| `--hold-seconds` | 30 | How long the synthetic upstream holds each stream open |
| `--normal-busy-concurrency` | 30 | Size of the P8-proxy "normal busy" wave |
| `--unlock-timeout-seconds` | 5 | Calls must succeed within this many seconds of unlock |
| `--vault-env KEY=VALUE` | none | Repeatable passthrough to the Vault's environment. Values are never printed. Keys that would change the Vault's database, tokens, TLS, keys, secrets, ports, mode, audit sink, UID/GID, `NODE_OPTIONS`, `UV_THREADPOOL_SIZE` or `SULLA_LOAD_*` are refused |

## What one run does

1. **Baseline:** 5 status + 5 credential-injected calls; every success must carry the initial credential's fingerprint.
2. **Normal busy (P8 proxy):** about 30 concurrent mixed calls (vault/list-equivalent website metadata listing, credential-injected broker execute, desktop status) while sampling the Vault's live `pgPoolWaiting`/`pgPoolIdle` every 25 ms. Reports `pgPoolWaiting` p95/max, `pgPoolIdle` min, failures, `deadline_exceeded` and timeout counts.
3. **Waves:** for each body size and repeat, `--concurrency` provider streams, 10 tool-execute + 10 status calls alongside, then `--cancel` mid-stream cancels of streams the upstream is actively serving.
4. **Mid-load actions** (during the first wave, while its streams are still open):
   - **rotate:** no call started after the change may reach the upstream with the old credential's fingerprint; successes must carry the new one.
   - **revoke** and **policy deny:** no call after the change may succeed or reach the upstream; then recovery with a fresh value must succeed.
   - **lock / unlock:** every call while locked must fail with a locked error within 1 s and never reach the upstream; after unlock, the seconds to the first success are reported and must be within `--unlock-timeout-seconds`.
   - **malformed and oversized bodies:** both must get a 4xx; concurrent status and tool-execute p95 must stay at or under 500 ms.
5. **Shedding:** every 503 is counted with its time-to-503 and `Retry-After` value. When 503s occur: `Retry-After` must be valid (seconds or HTTP-date), time-to-503 p95 must be at or under 100 ms, at least one admitted in-flight call must complete, and one call after the wave drains must be admitted again (readmission time reported). **A Vault without admission control (the base image) is reported as `no 503 seen`, not as a failure.**

## Output

A JSON report on stdout, then a short text table. The JSON includes:

- `normalBusyP8Proxy.pgPoolPressure`: `pgPoolWaitingP95`, `pgPoolWaitingMax`, `pgPoolIdleMin`, plus `deadlineExceededCalls` and `timeoutCalls`.
- `vaultTelemetry` (parsed from the Vault's own `[VaultCallTiming]` and `[VaultVitals]` lines in `docker logs`): DB pool wait p50/p95/max, credential lookup p50/p95, cache hit/miss counters if present, upstream-headers and total p50/p95, peak RSS.
- `container.duringRun`: restart count, exit code and OOM state from `docker inspect` before the harness stops the Vault (any of these fails the run).
- `shedding`: 503 count, worst-wave time-to-503 p95, every `Retry-After` value, in-flight completion and readmission per wave.
- `credentialAndLockActions`: every call before and after each change, with only request ID, status, error code and the SHA-256 fingerprint the upstream received.
- `assertions.failures`: every acceptance failure observed. Safety checks (stale credential, served while revoked/locked, secret leak) stop the run immediately; performance findings are recorded and set exit code 1 so before/after numbers stay comparable.

## Safety and hygiene

- **Synthetic secrets only.** Every synthetic credential contains a random `SYNTHETIC_SECRET_MARKER_<hex>`. The synthetic upstream stores only `sha256:` fingerprints of the `Authorization` value it received. On exit, the runner scans the Vault's container logs, the upstream's log and its own event log plus report for the marker and fails, naming only the log source, if it is found.
- **Containers:** every container (Vault, PostgreSQL, one-shot `psql` and namespace probes) is named `<name-prefix>-*`, uses `--restart=no`, joins the runner's network namespace (no named network) and stores PostgreSQL data on tmpfs (no volume). The Vault runs with the shipped image's 768 MiB memory limit. Cleanup runs once on success, failure, Ctrl-C or SIGTERM: stop and remove the Vault and PostgreSQL, then force-remove anything still carrying the prefix, verify none remain, and delete the run's scratch folder under `/mnt/worktrees/_scratch/<name-prefix>`.
- **Entrypoint:** the image's own entrypoint runs unchanged (root setup, then its privilege drop to the given UID:GID). The earlier `--user` + `--cap-drop=ALL` launcher broke that privilege drop; it is gone. Only `--security-opt=no-new-privileges` is added.
- **No test-only preload.** No `NODE_OPTIONS --import` hook is used. Instead the container command is a mounted, read-only launcher (`ImageVaultLauncher.mjs`) that imports the image's own built `dist` modules and starts from the image's own `loadConfig()`, so every setting passed with `--vault-env` takes effect.

### Why a launcher is still needed

The production entrypoint (`dist/index.js`) correctly refuses upstream targets that resolve to loopback or private addresses. The synthetic upstream must listen on loopback inside the test namespace, so the real entrypoint cannot reach it. The launcher replaces only that target validation (`TestOnlyUpstreamPolicy` routes the one `api.openai.com` origin to the synthetic listener), wraps the process in a deny-by-default socket boundary (`TestOnlyEgressBoundary`: only the synthetic upstream and the run's own PostgreSQL), and verifies the pinned image commit, Node runtime flags, network namespace and enforced 768 MiB cgroup before it opens the database.

**Caveat for before/after comparisons:** the launcher composes the server from `dist/app.js` (`VaultApplication`) with its own HTTPS server. Anything the image wires only in `dist/index.js` (server-level timeouts, connection limits, admission attached to the raw server rather than the Express app) is not exercised. If Part 2 puts admission or limits there, move it into `VaultApplication` or extend the launcher before trusting the shedding numbers.
