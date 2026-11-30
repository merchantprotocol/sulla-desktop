# Exact-image synthetic vault T1 run

This is a test-only launcher for C13–C15. It imports only the compiled vault modules baked into the exact CI image at `/app/services/sulla-vault/dist`; it never starts the production entrypoint. The launcher composes `VaultDatabaseConnector` through `connectDatabase()` so the actual `pg.Pool` (max 10, pool wait/query timing) is exercised against the throwaway Postgres created by `SyntheticPostgres`. `PGlite` is not used for T1.

## Preconditions and fail-closed gates

- Merge Part 1 and download the workflow artifact named `sulla-vault-base-image-<merge-commit-sha>` from the corresponding `Publish sulla-vault image` CI run. Its `sulla-vault-base-image.json` must have `schemaVersion: 1`, the matching full source SHA, both Linux platforms, and the exact vault OCI digest. Do not substitute a tag or a different run's artifact.
- Run from a Sulla VM agent container; `SullaToolRuntime` places PostgreSQL and the vault in the task container's network namespace (never host networking). A one-shot exact-digest image probe confirms the namespace inode matches the driver before PostgreSQL starts; the mounted launcher rechecks it.
- The driver refuses to reuse job-prefixed container names or occupied loopback ports. PostgreSQL uses a generated password, a unique `agent-job-…-postgres` name, a fresh database on tmpfs, and a pre-migration empty-table check. The vault refuses any database URL other than `smoke@127.0.0.1:55432/vault_smoke`.
- Synthetic upstream must be the generated HTTPS `api.openai.com:<ephemeral-port>` origin. The existing `TestOnlyUpstreamPolicy` is shared by both test compositions; it rejects every other origin before resolving it and pins the accepted hostname to `127.0.0.1` with the generated CA.
- Before any DB connection or migration, the image launcher verifies the image's baked `SULLA_VAULT_COMMIT_SHA`, Node 24, exact `NODE_OPTIONS`, `UV_THREADPOOL_SIZE=16`, the matching isolated network namespace, and `/sys/fs/cgroup/memory.max == 805306368`. Docker launches the vault with `--memory=768m`. If any check fails, no vault DB connection or API call proceeds.
- No `--restart` policy, production hook, source override, live vault, wallet, or provider credential is used. Tokens, DB password, TLS private key, and environment files exist only in the job scratch directory/container environment and are deleted during teardown. The load output contains only whitelisted timing/vitals fields plus aggregate synthetic metrics and image identity.

## Exact future command

After the PR is merged and its image artifact has been downloaded to a fresh scratch location, set `PART1_MERGE_SHA` to the exact `source.commit` in that artifact and `LOAD_JOB_ID` to the active Sulla load job ID. The script refuses a mismatched SHA, wrong platform, tag, or incomplete load configuration before pulling or starting containers.

```sh
services/sulla-vault/node_modules/.bin/tsx \
  --tsconfig services/sulla-vault/scripts/load/tsconfig.load.json \
  services/sulla-vault/scripts/load/run-image-load.ts \
  --metadata /mnt/worktrees/_scratch/$LOAD_JOB_ID/sulla-vault-base-image.json \
  --expected-commit "$PART1_MERGE_SHA" \
  --job-id "$LOAD_JOB_ID" \
  --concurrency 300 --hold-seconds 60 --body-kb 350 --cancel 100
```

Download the artifact to `/mnt/worktrees/_scratch/$LOAD_JOB_ID/sulla-vault-base-image.json` before invoking the command. That job scratch directory must contain only the artifact; the script creates its `runtime/` subdirectory, then removes the test runtime, artifact, and empty job directory after teardown. Check `MemAvailable` first (the existing guard requires 4 GiB) and run only once at a time. Expected elapsed time after the image is locally pulled and the adapter is ready is about 4–6 minutes; CI artifact publication/image pull and recovery from a failed preflight are excluded.

## Run results and cleanup

The final stdout JSON records the exact image ref/digest, baked commit SHA, cgroup limit, Node flags, PG pool counters, per-call stage timing for each of the 300 main streams, all captured 10-second vitals, cancellation/recovery/socket results, and `cleanup`. It does not capture arbitrary Docker logs. Keep only that sanitized report/timing/vitals output; do not archive the env files, certs, SQL, or credentials. The driver stops/removes only its exact job-prefixed vault/PostgreSQL containers, stops the synthetic upstream, closes all agents, and removes its scratch directory even on errors. A cleanup failure exits nonzero and the active job should re-run teardown for its exact prefix before another load.

The existing `pkg/sulla-desktop/agent/tests/**/*.spec.ts` CI path includes `ImageLoadSafety.spec.ts`; because that test imports the load preflight modules, the existing related-test selection exercises the digest, commit, cgroup, namespace, synthetic Postgres/upstream, and telemetry-redaction guards without adding workflow or production image changes. The vault image workflow's PR job still type-checks only production vault source; end-to-end image + real-Postgres + 768 MiB cgroup coverage is the explicit T1 run above, after the image artifact exists. The actual C14 bottleneck and C12 live-vault busy-period logs cannot be concluded by this adapter PR and require a later measured T1 run and separately authorized live-vault observation.
