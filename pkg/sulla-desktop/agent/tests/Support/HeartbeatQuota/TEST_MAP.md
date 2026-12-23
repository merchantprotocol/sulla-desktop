# Epic C — heartbeat weekly-quota regression map

Source for every story: Jonathon's frozen Feature Brief, 2026-12-22,
acceptance C1–C6 (`Memory/sulla/heartbeat-autopilot/ACCEPTANCE.md`).

| Story | User-visible loss if broken | Smallest behavioral test | Planned test surface |
|---|---|---|---|
| C1 | Heartbeat paces against the wrong provider or ignores the Budgeter pace. | Invoke the heartbeat wake entry point with distinct synthetic Claude/Codex quota and Budgeter values; assert its persisted decision names the provider actually selected and reflects that provider's quota and pace. | Heartbeat service spec, after the pacing branch publishes its injected API. |
| C2 | Under-budget weeks are not recovered, over-budget weeks are exhausted early, or operators cannot explain why. | Feed fresh snapshots below and above fair share through the pacer's public decision entry point; assert demand moves in the correct direction and the run-audit outcome retains the human-readable reason and pace fields. Separately exercise the audit upsert twice and prove omitted pace values preserve the first run's values via `COALESCE`. | Pacer unit spec plus `HeartbeatRunAuditModel` behavioral spec. |
| C3 | The last 5% is consumed days before reset, including through an early wake. | Give the public controller 96% used with more than 24h remaining, persist its pause, then issue an early wake with stale quota; assert no work is triggered until reset. | Heartbeat service spec using fake clock/settings/provider edges. |
| C4 | Missing telemetry is treated as unlimited and accelerates work. | Supply missing, expired, and out-of-window snapshots; assert steady demand (never accelerate), work size 1, and an explicit missing/stale reason. | Pacer unit spec. |
| C5 | Users see null or misleading quota freshness in `budget/status`. | Exercise the provider snapshot adapters with synthetic Claude and Codex responses, then invoke the budget-status tool; assert current-window `capturedAt`, `windowMinutes`, non-null Codex limits, and `live`/`estimated` labels are observable. | Provider-usage and budget-status behavioral specs after the freshness branch publishes its API. |
| C6 | Automatic pacing misses the weekly 85–95% landing band or exceeds 95% during realistic human use. | Drive the real pacer with `SimulatedWeekPlant` under seeded light, heavy, and two-burst profiles, a 36h stale gap, a mid-week reset, and a pause case. Assert 85–95% only when the physical throughput bound says reachable; assert at most 95% in every case. | Deterministic pacer simulation spec. |

## Reusable C6 plant contract

`SimulatedWeekPlant.ts` owns only the synthetic environment, not a duplicate
controller. It supplies fixed-clock snapshots, seeded `c * workSize` run cost
(`c` in 0.1–0.6%), hourly early wakes, integer provider quantization,
post-run capture lag, the three specified human profiles, an optional 36-hour
stale gap, and an optional reset jump. The callback must be the product pacer's
public decision entry point once its API is published.

Every resulting spec will carry the required Story / Asked / Catches header.
No spec will inspect source text, pin implementation details, or call a live
provider.
