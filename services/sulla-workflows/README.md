# Sulla Workflows service

GPL-2.0-or-later workflow engine and local Desktop manager/runner image. The Desktop manager runs schedules and launches local ephemeral runners; runners call Desktop tools through the scoped local capability API. `SULLA_WORKFLOW_ROLE=manager|runner` selects these two local process roles; there is no server product mode in this service.

The manager and runner use the shared `packages/workflow-engine` and `packages/runtime-protocol` packages. Remote workflow records remain supported by Desktop's UI and model; this service executes only workflows whose location is `desktop`.

## Schedule intervals, timezones, and recovery

`every-minutes` keeps the existing cron behavior for 1–59 minutes. Whole-hour intervals that evenly divide a day are also supported: 60, 120, 180, 240, 360, 480, 720, and 1440 minutes. For example, 240 minutes is armed as `0 */4 * * *` in UTC, anchored at UTC midnight rather than when the workflow was enabled. Other values are rejected with an `intervalMinutes` diagnostic and are not dispatched.

Supported whole-hour intervals use UTC even if an IANA timezone is configured, keeping their elapsed cadence at the selected interval across DST. Short intervals and hourly/daily/weekly/monthly schedules preserve their prior timezone rules: an explicit IANA timezone is authoritative, the manager defaults an empty timezone to UTC, and the in-process fallback defaults it to the owner's system timezone. The manager, fallback, and catch-up share one durable slot key: pre-existing short/calendar schedules with unambiguous IDs keep the legacy `schedule:<workflowId>:<nodeId>:<expected UTC instant>` form, while newly supported extended intervals and delimiter-bearing IDs use the versioned escaped `schedule:v2:` form. Cross-owner retries deduplicate only for the same workflow and never return another identity's execution ID.
