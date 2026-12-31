# Sulla Desktop Project Handoff

A concise orientation for new contributors and AI coding agents joining Sulla Desktop. Keep this guide evergreen and repo-owned; track open bugs, branches, and work in progress in issues or task notes.

> Follow [`AGENTS.md`](../AGENTS.md) for non-negotiable repository rules (GPL-2.0-or-later licensing, license headers, Server boundary, local single-arch builds, and pre-submit checks).

---

## 1. Product and scope

**What Sulla Desktop does:** Sulla Desktop is an Electron-based, local-first AI executive assistant and automation workbench (forked from Rancher Desktop for its VM/container foundation). Users describe recurring or one-off work in plain English; Sulla builds durable, checkpointed workflows, operates a built-in Chromium browser (`WebContentsView`), connects to 300+ integrations, runs scheduled/heartbeat background work, and executes tools inside an isolated virtual machine with an encrypted local vault.

**Who uses it:** Non-technical and technical operators automating repeatable knowledge work (inbox triage, invoice chasing, lead follow-up, portal reporting, briefings, projects) who want local data ownership, explicit approval checkpoints, and sandboxed execution, plus extension authors building workflows, skills, functions, recipes, and integrations.

**How Desktop relates to Sulla's other components:**

| Component | Relationship to this repo |
|---|---|
| **Sulla Desktop (this repo, GPL-2.0-or-later)** | The Electron app, local agent runtime, VM/container orchestrator, Desktop-mode service cores, and public interoperability contracts. |
| **Sulla Runtime (`sulla-runtime` VM)** | Native macOS VM host binary fetched into `resources/` (`just runtime`) that runs Docker and the local container stack (Postgres, Redis, Vault, Files, Accounts, Workflows, Threat Proxy, ephemeral agent sandboxes). |
| **Sulla Server (`praxeic/sulla-server`)** | Separately distributed, proprietary hosted/org server (Keycloak authority, hosted Vault, org console, entitlements). Desktop joins an org server only as an OIDC client; **never** copy Server-only code into this repo. |
| **Sulla Cloud / Relay & Sulla Mobile** | Desktop connects outbound to the relay (`services/sulla-relay`, [`docs/RELAY_PROTOCOL.md`](./RELAY_PROTOCOL.md)) for remote tool dispatch and mobile ↔ desktop chat sync without needing inbound network routes. |
| **Vendored shared core (`vendor/sulla-core/`)** | Pre-built tarballs for `@sulla/foundation` and `@sulla/domain` shared across products. Do not fork domain-owned logic locally (enforced by the architecture guard). |
| **Add-ons / Extensions** | User and marketplace skills, workflows, functions, recipes, and integrations loaded without modifying core ([`docs/extensions/build-first-addon.md`](./extensions/build-first-addon.md)). |

---

## 2. Code map

| Path | Responsibility |
|---|---|
| [`pkg/sulla-desktop/pages/`](../pkg/sulla-desktop/pages/) & [`pkg/sulla-desktop/components/`](../pkg/sulla-desktop/components/) | Vue 3 renderer UI: Chat, Routines/Workflows (Vue Flow), Files, Vault, Integrations, Model Routing, Capture Studio, Browser Tabs, Calendar, Settings, and First-Run wizard. Supporting renderer state lives in `composables/`, `store/`, and `layouts/`. |
| [`background.ts`](../background.ts), [`pkg/sulla-desktop/sulla.ts`](../pkg/sulla-desktop/sulla.ts), [`pkg/sulla-desktop/main/`](../pkg/sulla-desktop/main/) & [`window/`](../pkg/sulla-desktop/window/) | Electron main process entrypoint, startup composition root (`SullaStartup`), IPC handlers, guest-IPC security guard, window/tab/vault `WebContentsView` managers, preload scripts, and host HTTP/WS servers (`ChatCompletionsServer` `:3000`, `HttpCommandServer` `:6107`, `TerminalServer` `:6108`, `DashboardServer` `:6120`, `MCPServerHost`). |
| [`pkg/sulla-desktop/backend/`](../pkg/sulla-desktop/backend/) | VM and container runtime management: `SullaRuntimeBackend` (macOS), experimental `LinuxDockerBackend` (rootless Docker), `MockBackend` (`SULLA_MOCK_BACKEND=1`), container drift reconciliation, Postgres `scram-sha-256` auth hardening, compose secret guards, and guest firewall rules for `sulla-threat-proxy`. |
| [`pkg/sulla-desktop/agent/`](../pkg/sulla-desktop/agent/) | Agent runtime and orchestration: `nodes/` (graph nodes), `app/` (Laravel-style `Services/`, `Repositories/`, `Providers/`, `Models/`, `ValueObjects/`), `languagemodels/` (LLM providers and model router), `tools/`, `integrations/`, `memory/`, `workflow/`, `database/` (`PostgresClient`, `RedisClient`, migrations), and `tests/` (`Unit/`, `Feature/`, `Characterization/`, `Support/`). |
| [`services/`](../services/) | Containerized Desktop-mode services built into local images (see `packaging/bundled-images.yaml`): `sulla-accounts`, `sulla-agent`, `sulla-files`, `sulla-files-fuse`, `sulla-postgres`, `sulla-relay`, `sulla-threat-proxy`, `sulla-tools`, `sulla-vault`, and `sulla-workflows`. `services/sulla-agents` is also in the tree but is not bundled, not in the runtime compose file and has no image workflow; do not assume it runs. |
| [`packages/`](../packages/) | Shared TypeScript packages and protocol contracts: workspace packages `workflow-engine`, `runtime-protocol`, and `relay-protocol`, plus `vault-crypto`, `vault-profiles`, and portable skeleton `agent-core`. |
| [`scripts/`](../scripts/) & [`vendor/sulla-core/`](../vendor/sulla-core/) | Dev runner (`dev.ts`), Webpack/Vue build (`build.ts`, `lib/build-utils.ts`), packaging/signing (`package.ts`, `sign.ts`), PR test runner (`test-pr.mjs`), license & architecture guards, single-arch image builder (`build-service-image.sh`), and vendored `@sulla/foundation` / `@sulla/domain` tarballs. |

Capture Studio sessions live under `~/sulla/captures` and are enrolled as the built-in local, unpaused `Recordings` tracked folder. Files shows each completed or recovered session as one `<sessionId>/` folder; `.in-progress/` is not indexed, and the older flat `Files/Recordings` items remain unchanged.

---

## 3. How to work locally

**Prerequisites** (verify against [`package.json`](../package.json)): Node.js `>=22.22.0` and Yarn `1.22.22`.

### Core commands

| Task | Command | Notes |
|---|---|---|
| Install dependencies | `yarn install` | On macOS cross-platform setups, `just install` uses `yarn install --ignore-platform`. |
| Launch dev app | `yarn dev` (or `just dev`) | Compiles preload, main, and CLI once, starts Vue dev server on `http://localhost:8888`, and spawns this checkout's Electron binary. |
| Full JS/UI build | `NODE_OPTIONS="--max-old-space-size=12288" yarn build` | Builds macOS native audio helpers (on darwin), renderer (`dist/app/`), preload (`resources/`), main (`dist/app/background.js`), and CLI permissions. |
| Launch built checkout | `yarn start` (or `npx electron .`) | Runs the already-built `dist/app/background.js` and renderer bundle from this checkout. |
| PR test gate (<60s) | `yarn test:pr` (or `just test-pr`) | Runs `scripts/architecture-guard/guard.mjs` + Vitest specs related to files changed vs `origin/main` (enforces a hard 60s timeout). |
| Full agent test suite | `yarn test:agent` | Runs all specs configured in [`vitest.agent.config.mts`](../vitest.agent.config.mts). |
| Focused Vitest spec | `yarn vitest run --config vitest.agent.config.mts <path/to/spec.ts>` | Fast feedback loop for a single spec. |
| Architecture guard | `node scripts/architecture-guard/guard.mjs` | Must pass on every PR (see [`ARCHITECTURE-GUARD.md`](../ARCHITECTURE-GUARD.md)). |
| License header scan | `node scripts/check-license-headers.mjs` | Required before submitting source changes. |
| Lint | `yarn lint:nofix` / `yarn lint:typescript:nofix` | `yarn lint` runs `--fix` across TypeScript, Go, and spelling. |
| Typecheck gates (CI) | `NODE_OPTIONS="--max-old-space-size=12288" node .github/scripts/typecheck-gate.mjs --project <tsconfig> --baseline .github/typecheck-baseline/<graph>.txt` | Three graphs: `tsconfig.agent-runtime-check.json` (`agent.txt`), `tsconfig.typecheck.json` (`main.txt`), `tsconfig.renderer-check.json` (`renderer.txt`). Also verify main bundle via `node scripts/ts-wrapper.js scripts/check-agent-production-bundle.ts`. |
| Build one service image | `scripts/build-service-image.sh <service>` | Host architecture only (`linux/arm64` on Apple Silicon). Never pass multi-arch lists locally. |
| Theme preview (no Electron) | `just theme-preview` | Dockerized renderer preview on `http://localhost:4174/?theme=studio-light&page=chat`. |

> **Note on `justfile`:** Some older Jest recipes at the bottom of [`justfile`](../justfile) are legacy; [`package.json`](../package.json) and [`.github/workflows/agent-tests.yml`](../.github/workflows/agent-tests.yml) are the source of truth for current build and Vitest commands.

### Verifying the running app came from your checkout

1. **Clear the single-instance lock first.** `background.ts` calls `acquireSingleInstanceLock` on `userData`. If `/Applications/Sulla Desktop.app` or another checkout is already running, launching `yarn dev` or `yarn start` exits immediately with code `201` ("Another instance of Sulla Desktop is already running"). Quit any installed app before launching (`osascript -e 'quit app "Sulla Desktop"'` on macOS).
2. **Inspect the running Electron process path and arguments.**
   ```bash
   pgrep -fal Electron
   ```
   Under `yarn dev`, you must see `<your-checkout>/node_modules/electron/dist/...`, `<your-checkout>` as the app path argument, port `8888`, and `## Sulla Desktop Command Line Marker ##` — **not** `/Applications/Sulla Desktop.app`.
3. **Know what hot-reloads and what does not:**
   - Under `yarn dev`, Vue renderer changes (`pages/`, `components/`, `composables/`) hot-reload via `http://localhost:8888` (confirm in DevTools: `window.location.href` starts with `http://localhost:8888`).
   - Main-process, preload, `backend/`, and `agent/` changes are compiled once at startup by `buildMain()` / `buildPreload()`, so **restart `yarn dev`** to load edits there.
   - Under `yarn start` (`electron .`), nothing hot-reloads; verify `dist/app/background.js` timestamp matches a fresh `yarn build`.
4. **Confirm behavior directly from logs or UI:** Watch foreground `yarn dev` stdout or `~/Library/Logs/sulla-desktop` (on macOS) and verify a change you made actually runs.
5. **Isolated test instance (optional):** To run alongside a normal install without touching its `userData`, runtime directory, or default ports, launch with `SULLA_INSTANCE=firstrun-test` and `--sulla-test-instance` (see `pkg/sulla-desktop/utils/instance.ts`; ports are offset by `+10000`).

### Environment matrix: what each check requires

| Check / workflow | Live VM? | Postgres / Redis? | Signed-in account / secrets? |
|---|---|---|---|
| `check-license-headers.mjs`, `architecture-guard/guard.mjs`, `lint:nofix`, typecheck gates, `check-agent-production-bundle.ts` | No | No | No |
| Unit specs in `yarn test:pr` / `vitest.agent.config.mts` | No | No (`UnexpectedNetworkGuard` blocks real `fetch`) | No |
| DB-backed `Feature` / `Characterization` specs (`yarn test:agent`) | No | Yes: `SULLA_TEST_DATABASE_URL` pointing to Postgres 16 + pgvector (`GlobalTestDatabase.ts` creates/drops an isolated schema) | No |
| Relay integration specs (`RelayRequestLedger`, `RelayServiceRuntime`, `RelayToolWire`) | No | Yes: `SULLA_TEST_REDIS_URL` (Redis 7; skipped if unset) | No |
| `just theme-preview` / `just vault-upgrade-smoke` | No (needs local Docker) | Managed by the script/container | No |
| UI/main dev work without containers | Optional (`SULLA_MOCK_BACKEND=1` uses `MockBackend`) | No | No |
| Full Desktop flows (Postgres `:30116`, Redis `:30117`, WS Hub `:30118`, Vault `:30135`, Files, Accounts `:3020`, Threat Proxy, Workflows, `just pg-conn`, `scripts/qa/*`) | **Yes** (`sulla-runtime` VM + `just runtime` / `just assets`; use `SULLA_BUNDLE_SKIP=all` for fast dev builds without downloading heavy bundles) | Inside VM | Only for cloud/OAuth flows |
| Live Chat / LLM runs (`just chat`), OAuth integrations, Cloud/Relay sync, Org join | Yes (for full agent/tool flows) | Inside VM | **Yes** (AI provider OAuth or API key, or local `llama-server`; `SULLA_RELAY_URL` + `SULLA_RELAY_DEVICE_TOKEN` for relay; org server URL for join) |
| Signed macOS installer (`just build-mac`, `just verify-mac-signing`) | No | No | **Yes** (Developer ID Application certificate in login keychain) |

**Go toolchain for `just build-mac`:** packaging builds the bundled Tailscale binaries with the exact Go version pinned in `packaging/tailscale-version.json` (`goVersion`, currently 1.27.4). Homebrew's `go` usually tracks a newer patch, so install the pinned SDK once: `go install golang.org/dl/go1.27.4@latest && go1.27.4 download`. The bundler checks `$SULLA_TAILSCALE_GO`, then `~/sdk/go<version>/bin/go`, then `go<version>` on `PATH` or in `~/go/bin`, then plain `go`, and uses the first one whose `go env GOVERSION` matches exactly.

---

## 4. Where to verify details & key design decisions

### Reference documentation

- **Root & build:** [`README.md`](../README.md), [`package.json`](../package.json), [`AGENTS.md`](../AGENTS.md), [`ARCHITECTURE-GUARD.md`](../ARCHITECTURE-GUARD.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), [`justfile`](../justfile)
- **Architecture & runtime:**
  - [`docs/development/agent_graph/graph_message_flow.md`](./development/agent_graph/graph_message_flow.md) — current `InputHandlerNode` → `AgentNode` / `HeartbeatNode` graph flow (the old multi-stage planner/critic nodes were removed)
  - [`docs/development/ports-reference.md`](./development/ports-reference.md) — host ports (`3000`, `6107`, `6108`, `6120`) and VM-forwarded `301xx` ports
  - [`docs/development/database-architecture.md`](./development/database-architecture.md) — Postgres (`30116`), Redis (`30117`), `scram-sha-256` service secret, and schema models
  - [`docs/development/tools.md`](./development/tools.md) & [`docs/development/websocket-hub.md`](./development/websocket-hub.md) — tool registry and internal WS pub/sub
  - [`docs/accounts-contract.md`](./accounts-contract.md) — Desktop-mode identity broker (`:3020`) and trust boundaries
  - [`docs/RELAY_PROTOCOL.md`](./RELAY_PROTOCOL.md) — binding Mobile ↔ Desktop relay v2 protocol
- **Service & package READMEs:**
  - [`services/sulla-accounts/README.md`](../services/sulla-accounts/README.md) — Desktop-only Accounts core + adapter API v1
  - [`services/sulla-agents/README.md`](../services/sulla-agents/README.md) — Desktop agent definition service & worker transport protocol (not bundled or run by default; see the service map above)
  - [`services/sulla-vault/README.md`](../services/sulla-vault/README.md) & [`services/sulla-vault/LOCAL_DESKTOP_AUTHORITY.md`](../services/sulla-vault/LOCAL_DESKTOP_AUTHORITY.md) — Argon2id + XChaCha20-Poly1305 Desktop vault (`:30135`)
  - [`services/sulla-workflows/README.md`](../services/sulla-workflows/README.md) — local `manager`/`runner` workflow execution
  - [`services/sulla-relay/README.md`](../services/sulla-relay/README.md) — outbound WebSocket tool relay & Redis verification
  - [`services/sulla-threat-proxy/README.md`](../services/sulla-threat-proxy/README.md) — transparent mitmdump egress scanner for agent containers
  - [`services/sulla-files/OPERATIONS.md`](../services/sulla-files/OPERATIONS.md) — Sulla Files storage, sync, and backups
  - [`packages/agent-core/README.md`](../packages/agent-core/README.md) — portable ES2022 turn-runner skeleton (not yet wired into Desktop)

### Design decisions that are hard to infer from code

1. **Startup import order is load-bearing.** In [`background.ts`](../background.ts), `@pkg/main/ipcGuestGuard` **must** remain the very first import so it patches `ipcMain` before any module registers a handler as an import side effect; early registrations (`sullaFilesTls`, `firstRunTrace`, `toolDecisionPortRegistration`) must also precede agent/main initialization (without `toolDecisionPortRegistration`, approval-gated tools refuse to run). In [`pkg/sulla-desktop/sulla.ts`](../pkg/sulla-desktop/sulla.ts), `@pkg/window` must be imported first to avoid circular-init errors.
2. **Browser-tab security boundary.** Built-in browser tabs run arbitrary websites in `WebContentsView` under a dedicated session partition (`BROWSER_SESSION_PARTITION`). `ipcGuestGuard.ts` blocks guest senders from every privileged `ipcMain` channel except a tiny validated allowlist.
3. **OOP rebuild & architecture guard.** New production code must use classes (`Services/`, `Repositories/`, `Providers/`), avoid new module-scope mutable state, keep raw SQL inside `Repositories/` / `Models/` / `migrations/`, stay under 400 lines per file, and never add to `architecture-guard.allowlist.json` or expand frozen legacy files (`architecture-guard.config.json`).
4. **Hard 60-second PR test budget & baseline typecheck gates.** `scripts/test-pr.mjs` kills the process group at 60s (exit `124`); optimize slow tests rather than raising the cap. CI typechecks against `.github/typecheck-baseline/*.txt` so pre-existing errors don't block PRs while any newly introduced diagnostic fails CI.
5. **No default database password & fail-closed egress.** Postgres uses a per-install random `sullaServicePassword` (`scram-sha-256`) on network ports, and `ComposeSecretGuard` rejects `POSTGRES_HOST_AUTH_METHOD=trust` (use `just pg-conn` over the local container socket for manual `psql`). Agent containers route HTTP/HTTPS through `sulla-threat-proxy` (`:8890`) via guest firewall rules (`threatProxyEgress.ts`) so models cannot bypass scanning by unsetting proxy env vars; when scanning is enabled, proxy outage fails closed.
6. **Filesystem path single source of truth.** Derive host paths only through [`pkg/sulla-desktop/utils/paths.ts`](../pkg/sulla-desktop/utils/paths.ts) (and `agent/utils/sullaPaths.ts`), not ad-hoc `os.homedir()` calls. `altAppHome` (`~/.sulla-desktop-data`, wiped on factory reset) is intentionally separate from `sullaDesktopCodebase` (`~/.sulla-desktop`).
7. **Vault migration history is append-only.** `services/sulla-vault` runs only in `desktop` mode, but hosted-era migration files (`004`–`008`, `012`, `015`, `016`) remain intentionally because installed Desktops have already recorded them in their migration chain.
8. **Relay frames route strictly by `conversationId`.** Per [`docs/RELAY_PROTOCOL.md`](./RELAY_PROTOCOL.md), both peers persist before transmitting, treat the relay as a dumb lossy pipe, and route strictly by the frame's `conversationId` — never by whichever UI tab is open.
9. **Rancher Desktop ancestry.** Legacy identifiers such as `rd-engine.json`, `k8smanager`, and `HttpCommandServer` remain from the Rancher Desktop fork; inspect current source and tests whenever older docs disagree with the code.
