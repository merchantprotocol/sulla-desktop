# Synthetic decision ranked-read benchmark

This replays the exact ranked SELECT from `HumanDecisionRepository.listRecent()` at `cb637103b` on both sides. It measures the **combined** change from the old 3-second poll interval to the 30-second reconciliation interval at `141224b24bd` and the indexes built by `DecisionReadIndexes.up` at `debded2f3e0efc9e3be83996fbf24a0492f89042`. It does not measure Electron IPC, push delivery, boot or recovery reads, other query paths, or live agent and database traffic. The 50 synthetic readers are a load model, not a claim about where the application polls.

## Run

From the repository root in a Sulla agent container, use Node 22.13 or later with the repo's existing `pg` dependency resolvable. Git must have the pinned index commit object locally. An integrated candidate SHA, SQL export, app credentials, and application installation are not needed.

```sh
node scripts/decisions-seq-scan-benchmark/benchmark.mjs --seed 20261202 --rows 50000 --minutes 1
node --test scripts/decisions-seq-scan-benchmark/benchmark.test.mjs
```

Both phases use 50 read-only sessions, 50,000 identical seeded rows, the baseline status and session indexes, and the same 60-second measurement window by default. Starts are staggered within each polling interval. The candidate runs the pinned migration against a dedicated client in autocommit before the workload starts. The baseline schedules 1,000 reads per minute; the candidate schedules 100.

Each phase runs on its own temporary `postgres:16-alpine` container, sharing only the agent container's network namespace. There are no published ports, app data mounts, persistent data volumes, or restart policies. PostgreSQL data lives in tmpfs. The runner verifies the randomly generated database and user names before creating the fixture, and attempts to remove the database container in `finally`. No external database target or user-supplied SQL is accepted.

Warm-up requests aren't counted. Replay sessions flush their statistics after each query and close before the collector samples the counters. The comparison rejects different fixture data, query hashes, result hashes or measurement windows. The primary counters are `human_decisions.seq_scan` and `human_decisions.seq_tup_read`; the report also includes index fetches and a database-level tuple count that includes PostgreSQL catalog reads.

## Recorded replay — 2026-12-02 UTC

PostgreSQL 16.16, seed `20261202`, 50,000 rows (2,500 open), 50 synthetic readers. Both phases returned the same 500 ordered records per request.

| `human_decisions` metric | Baseline: 3s, original indexes | Candidate: 30s, migration applied |
| --- | ---: | ---: |
| Actual elapsed | 61.084 s | 60.000 s |
| Ranked SELECT requests | 1,000 | 100 |
| Sequential scan starts | 2,879 | 0 |
| Sequential scan starts/min | 2,827.91 | 0 |
| Sequential tuples read | 50,000,000 | 0 |
| Sequential tuples read/min | 49,112,697.27 | 0 |
| Index scans | 0 | 100 |
| Heap tuples fetched through indexes | 0 | 50,000 |
| Client query latency, p95 | 565.43 ms | 33.99 ms |

Rates divide the raw counters by actual elapsed minutes; scan starts are PostgreSQL relation counters, not query counts. The candidate still fetched rows through the index. This one replay does not isolate the effects of polling and indexing or estimate production load.

- Dataset fingerprint: `1703dd5ff8b0800e3597554568f7a1ba`
- Ranked SQL SHA-256: `ce3b5825de519d7ce7d9520d09302c3686ccb910c320695f2e7d324283018262`
- Ordered result SHA-256: `6711778bd96e14caddfa73b0bb333dcf261e47eb35267fdf5843d20fa441c0cc`
- Migration source SHA-256: `0d3ccfd8c80f3de61a3e97b911c02e2f08e977e6a4cb5a4dc162d4fba57cf2d1`
