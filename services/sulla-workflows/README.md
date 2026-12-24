# Sulla Workflows service

GPL-2.0-or-later workflow engine and local Desktop manager/runner image. The Desktop manager runs schedules and launches local ephemeral runners; runners authenticate to the manager, which issues a per-call tool capability for whichever Desktop tool the workflow invokes. Tool and child-workflow access is not limited to nodes declared in the workflow. Agent nodes poll job status until the agent completes, fails, or is stopped; they have no elapsed-time deadline. `SULLA_WORKFLOW_ROLE=manager|runner` selects these two local process roles; there is no server product mode in this service.

The manager and runner use the shared `packages/workflow-engine` and `packages/runtime-protocol` packages. Remote workflow records remain supported by Desktop's UI and model; this service executes only workflows whose location is `desktop`.

The manager waits up to 45 seconds for a newly started runner to acquire its execution lease. Set `SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS` to tune this per deployment; integer values are clamped to 5,000–300,000 ms, and malformed values use the 45,000 ms default.
