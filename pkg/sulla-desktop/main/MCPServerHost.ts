// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * MCPServerHost — in-process MCP server that Claude Code (running inside the
 * Sulla VM) can call back into during a chat turn.
 *
 * Why this exists:
 *   Claude Code's CLI runs inside the Sulla VM and has no direct access to the
 *   live BaseThreadState of the graph that invoked it. Native functions like
 *   `execute_workflow` need to mutate `state.metadata.activeWorkflow` on the
 *   CALLING graph instance so the orchestrator's next cycle can take over.
 *
 *   Exposing those functions as MCP tools lets Claude call them mid-turn.
 *   Because this server runs inside the same Electron process as the graph,
 *   tool handlers can resolve the calling graph via a session token and
 *   mutate its metadata directly — no IPC, no serialization round-trip.
 *
 * Lifecycle:
 *   - Started once at app boot (main-process singleton).
 *   - Binds to 0.0.0.0 on a random high port; Lima's portForwards rule
 *     (hostIP 0.0.0.0, guestPortRange 1–65535) plus the VM's built-in
 *     `host.sulla.internal` DNS entry means the VM can reach it at
 *     `http://host.sulla.internal:<port>/mcp`.
 *   - Transport is stateless StreamableHTTP — one transport per request. We
 *     do NOT use MCP's own session mechanism; session-binding for tools (so
 *     a handler knows which graph it's running for) is layered on top via an
 *     Authorization: Bearer <sullaSessionId> header, added in Phase 2.
 *
 * Phase 1 (this file): only a `ping` tool is registered, which returns
 * `pong`. That's enough to verify the transport, CLI discovery, and the
 * Lima ↔ host network path before we wire in session binding.
 */

import type { Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import crypto from 'node:crypto';

import express, { type NextFunction, type Request, type Response } from 'express';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { toolRegistry } from '@pkg/agent/tools/registry';
import { domainMemoryToolManifests } from '@pkg/agent/tools/domainmemory/manifests';
import type { FieldSchema } from '@pkg/agent/tools/ToolTypes';
import { AgentDefinitionToolPolicy } from '@pkg/agent/services/AgentDefinitionToolPolicy';
import type { ContainerSessionLeases } from '@pkg/agent/services/ContainerSessionLeases';
import { agentContainerRuntimeRegistry, ContainerExecutionContextFactory, currentAgentContainerRuntime, type AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { activateWorkflowOnState } from '@pkg/agent/tools/workflow/execute_workflow';
import { registerGraphBrowserControllerMcp } from '@pkg/agent/utils/graphBrowserControllerMcp';
import {
  formatQuestionReceipt,
  normalizeQuestions,
  QuestionReceiptPolicy,
} from '@pkg/agent/tools/meta/askUserQuestionShared';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker';
import { ClaudeCodeVaultNotConnectedError, CLAUDE_CODE_VAULT_NOT_CONNECTED_MESSAGE } from '@pkg/agent/services/ProviderBridgeLeasePool';
import { isContainerLifecycleLost } from '@pkg/agent/languagemodels/cliFaultRecovery';
import { ClerkToolSessionResolver } from './ClerkToolSessionResolver';
import { TwilioToolSessionResolver } from './TwilioToolSessionResolver';
import { buildGraphToolHandler, resolveGraphToolSurface, type GraphToolCallResult } from './graphToolSurface';
import { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import { firstRunTracePath } from './firstRun/firstRunTraceFile';
import { DEFAULT_SESSION_TTL_MS, ToolSessionRegistry, type ToolSession } from './mcpToolSessions';
import Logging from '@pkg/utils/logging';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

const console = Logging.background;
const LOG = '[MCPServerHost]';

// Hostname the Sulla VM uses to reach the host it's running on. Lima adds
// this to the VM's /etc/hosts automatically.
const SULLA_HOST_DNS = 'host.sulla.internal';

// Sweep frequency for expired sessions. Fast enough that crashes don't leak
// sessions for long, slow enough that it's negligible overhead.
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;
/**
 * In-process execution-context `exp` of a lifecycle-bound launcher session.
 * The session itself never idles out (it ends only when its container
 * lifecycle revokes it); this finite value exists because every consumer of a
 * context requires a finite `exp`. It is never signed into a token.
 */
const LIFECYCLE_CONTEXT_TTL_MS = 365 * 24 * 60 * 60 * 1000;

// ── Session registry types ─────────────────────────────────────

/** Returned from registerSession; the caller gives `url` to Claude Code and
 *  calls revoke when the invocation finishes. */
export interface RegisteredSession {
  id:     string;
  url:    string;
  /** Authorization header value Claude Code should include: `Bearer <id>`. */
  header: string;
  revoke: () => void;
  prepareCliLease?: () => Promise<void>;
}

export interface AcquiredContainerSession {
  session:    RegisteredSession;
  /** True when bound to a live container lease issuer and reusable across turns. */
  persistent: boolean;
  /** True when an existing container-scoped session was rebound rather than newly minted. */
  reused:     boolean;
}

interface DynamicMcpToolRegistrar {
  registerTool(
    name: string,
    config: { description: string; inputSchema: Record<string, z.ZodTypeAny> },
    handler: (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<GraphToolCallResult>,
  ): unknown;
}

/** Converts declarative Sulla tool `schemaDef` records into Zod raw shapes for MCP `registerTool`. */
class McpToolSchemaConverter {
  toZodShape(schemaDef: Record<string, FieldSchema>): Record<string, z.ZodTypeAny> {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, spec] of Object.entries(schemaDef)) {
      if (!spec || typeof spec !== 'object') continue;
      shape[key] = this.fieldToZod(spec);
    }
    return shape;
  }

  private fieldToZod(spec: FieldSchema): z.ZodTypeAny {
    let schema: z.ZodTypeAny;
    const enumValues = Array.isArray(spec.enum) && spec.enum.length > 0 && spec.enum.every(v => typeof v === 'string')
      ? spec.enum as [string, ...string[]]
      : null;

    switch (spec.type) {
    case 'enum':
    case 'string':
      schema = enumValues ? z.enum(enumValues) : z.string();
      break;
    case 'number':
      schema = z.number();
      break;
    case 'boolean':
      schema = z.boolean();
      break;
    case 'array':
      schema = z.array(spec.items ? this.fieldToZod(spec.items) : z.any());
      break;
    case 'object':
      schema = spec.properties ? z.object(this.toZodShape(spec.properties)) : z.record(z.any());
      break;
    case 'any':
    default:
      schema = z.any();
      break;
    }

    if (spec.nullable) schema = schema.nullable();
    if (spec.optional) schema = schema.optional();
    if (spec.description) schema = schema.describe(spec.description);
    return schema;
  }
}

let hostInstance: MCPServerHost | null = null;

export function getMCPServerHost(): MCPServerHost {
  if (!hostInstance) hostInstance = new MCPServerHost();
  return hostInstance;
}
export class MCPServerHost {
  private static readonly MCP_ONLY_SUPPRESSED_TOOLS: ReadonlySet<string> = new Set([
    'ping',
    'sulla_session_info',
    'browse_tools',
    'execute_workflow',
    'ask_user_question',
    'sulla_tool',
    'browser_controller',
  ]);

  private readonly clerkSessions: ClerkToolSessionResolver;
  private readonly twilioSessions: TwilioToolSessionResolver;

  constructor(private readonly agentAwarenessPolicy = new AgentAwarenessPolicy()) {
    // This listener authenticates exclusively against its own live MCP session registry, never an installation key.
    this.clerkSessions = new ClerkToolSessionResolver(this, configuredVaultBrokerProvider, () => null, agentAwarenessPolicy);
    this.twilioSessions = new TwilioToolSessionResolver(this, configuredVaultBrokerProvider, () => null, agentAwarenessPolicy);
  }

  private httpServer: HttpServer | null = null;
  private port = 0;
  private starting: Promise<void> | null = null;

  private readonly sessions = new ToolSessionRegistry();
  private containerProviderSessions = new WeakMap<ContainerSessionLeases, Map<string, RegisteredSession>>();
  private readonly executionContexts = new ContainerExecutionContextFactory();
  private readonly containerToolPolicy = new AgentDefinitionToolPolicy();
  private readonly schemaConverter = new McpToolSchemaConverter();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  get running(): boolean {
    return this.httpServer !== null;
  }

  get listeningPort(): number {
    return this.port;
  }

  /**
   * URL Claude Code (inside the Sulla VM) should use to reach this server.
   */
  getVmReachableUrl(): string {
    if (!this.port) throw new Error(`${ LOG } not started`);
    return `http://${ SULLA_HOST_DNS }:${ this.port }/mcp`;
  }

  // ── Session registry ───────────────────────────────────────────

  /**
   * Bind a fresh session token to the calling graph's state. The returned
   * URL carries no secrets — the secret is the `header` value — so the URL
   * alone is safe to log. Pass the header to Claude Code in the MCP config
   * so every tool call carries proof of identity.
   *
   * Revoke as soon as the invocation finishes (finally block) to avoid
   * leaking references to a graph state that's no longer active.
   */
  registerSession(
    state: BaseThreadState,
    ttlMs: number = DEFAULT_SESSION_TTL_MS,
    binding?: AgentContainerRuntimeBinding,
    transportVersion?: '1' | '2',
  ): RegisteredSession {
    if (!this.port) throw new Error(`${ LOG } cannot register session: server not started`);
    const runtime = binding ?? currentAgentContainerRuntime();
    const leases = runtime && agentContainerRuntimeRegistry.sessionLeases(runtime);
    const contextTtl = Number.isFinite(ttlMs) ? ttlMs : LIFECYCLE_CONTEXT_TTL_MS;
    const id = this.sessions.register(state, ttlMs, this.containerExecutionContext(state, contextTtl, binding), transportVersion ?? leases?.transportVersion);

    return {
      id,
      url:    this.getVmReachableUrl(),
      header: `Bearer ${ id }`,
      prepareCliLease: leases ? () => leases.prepare(id) : undefined,
      revoke: () => {
        this.revokeSession(id);
        // Revocation takes effect synchronously, even if guest file cleanup must retry on renewal.
        if (leases) void leases.retire(id).catch(() => {});
      },
    };
  }

  /**
   * Register the launcher default session of an agent-container lifecycle.
   * It has no idle TTL and is never swept: it lives exactly as long as the
   * lifecycle, which revokes it on close and when its container is gone.
   */
  registerLifecycleSession(
    state: BaseThreadState,
    binding: AgentContainerRuntimeBinding,
    transportVersion?: '1' | '2',
  ): RegisteredSession {
    return this.registerSession(state, Number.POSITIVE_INFINITY, binding, transportVersion);
  }

  /**
   * Acquire a stable per-container, per-thread provider session (and its CLI
   * lease) so turns for each thread inside a persistent container (including
   * multiple concurrent domain writers sharing one container) reuse their own
   * `SULLA_TOOL_SESSION`, `LEASE_<SHA256>`, and MCP config without clobbering
   * other threads. Outside a live container lease lifecycle, or when `threadId`
   * is missing/empty, falls back to a fresh uncached per-turn session.
   */
  acquireContainerSession(
    state: BaseThreadState,
    ttlMs: number = DEFAULT_SESSION_TTL_MS,
    binding?: AgentContainerRuntimeBinding,
  ): AcquiredContainerSession {
    if (!this.port) throw new Error(`${ LOG } cannot register session: server not started`);
    const runtime = binding ?? currentAgentContainerRuntime();
    const leases = runtime && agentContainerRuntimeRegistry.sessionLeases(runtime);
    const threadId = typeof state?.metadata?.threadId === 'string' ? state.metadata.threadId.trim() : '';
    if (!leases || leases.isClosed || !threadId) {
      return { session: this.registerSession(state, ttlMs, binding), persistent: false, reused: false };
    }
    let byThread = this.containerProviderSessions.get(leases);
    const existing = byThread?.get(threadId);
    if (existing) {
      this.rebindSession(existing.id, state, ttlMs, binding);
      return { session: existing, persistent: true, reused: true };
    }
    const base = this.registerSession(state, ttlMs, binding);
    const session: RegisteredSession = {
      ...base,
      revoke: () => {
        const currentByThread = this.containerProviderSessions.get(leases);
        if (currentByThread?.get(threadId) === session) {
          currentByThread.delete(threadId);
          if (currentByThread.size === 0) this.containerProviderSessions.delete(leases);
        }
        base.revoke();
      },
    };
    if (!byThread) {
      byThread = new Map<string, RegisteredSession>();
      this.containerProviderSessions.set(leases, byThread);
    }
    byThread.set(threadId, session);
    return { session, persistent: true, reused: false };
  }

  /** Remove and revoke a single thread's cached container provider session (e.g. on domain writer reset/close). */
  releaseContainerSession(leases: ContainerSessionLeases, threadId: string): void {
    const key = typeof threadId === 'string' ? threadId.trim() : '';
    if (!key) return;
    const byThread = this.containerProviderSessions.get(leases);
    const existing = byThread?.get(key);
    if (!existing) return;
    byThread!.delete(key);
    if (byThread!.size === 0) this.containerProviderSessions.delete(leases);
    existing.revoke();
  }

  ownLauncherSession(id: string): () => boolean {
    return this.sessions.ownLauncher(id);
  }

  revokeSession(id: string): void {
    this.sessions.revoke(id);
  }

  /**
   * Re-point a session token at a new graph state and refresh its TTL. Used
   * when one process outlives a single graph run (Codex MCP sessions, agent
   * containers): it keeps a stable token (baked into its env and MCP config at
   * spawn), and each run re-binds it to that run's live state so sulla-native
   * tools mutate the correct (current) graph.
   *
   * A token that was reaped while its process sat idle is revived under the
   * same id — the process cannot pick up a replacement, so minting a new one
   * would leave every CLI/MCP call in the turn on "Expired tool session".
   * Keeps the session's own TTL unless one is passed.
   */
  rebindSession(id: string, state: BaseThreadState, ttlMs?: number, binding?: AgentContainerRuntimeBinding): boolean {
    // A lifecycle-bound launcher session keeps its unbounded lifetime across rebinds.
    const effectiveTtl = this.sessions.isLifecycleBound(id) ? LIFECYCLE_CONTEXT_TTL_MS : ttlMs ?? DEFAULT_SESSION_TTL_MS;
    const runtime = binding ?? currentAgentContainerRuntime();
    const version = runtime && (this.sessions.hasLauncherOwner(id)
      ? agentContainerRuntimeRegistry.launcherTransportVersion(runtime, id)
      : agentContainerRuntimeRegistry.sessionLeases(runtime)?.transportVersion);
    return this.sessions.rebind(id, state, ttlMs, this.containerExecutionContext(state, effectiveTtl, binding), version);
  }

  /** Bind CLI calls to the same live graph as their provider MCP session. */
  getToolSessionState(id: string): BaseThreadState | null {
    return this.sessions.get(id)?.state ?? null;
  }

  /** Resolve the complete verified session, including its execution identity. */
  getToolSession(id: string): ToolSession | null {
    return this.sessions.get(id);
  }

  peekToolSession(id: string): ToolSession | null {
    return this.sessions.peek(id);
  }

  watchToolSessionInvalidation(id: string, generation: string, listener: () => void): () => void {
    return this.sessions.watchInvalidation(id, generation, listener);
  }

  private resolveSession(req: Request): ToolSession | null {
    const auth = req.get('authorization') ?? req.get('Authorization');
    if (!auth) return null;
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (!match) return null;
    return this.sessions.get(match[1].trim());
  }

  async start(): Promise<void> {
    if (this.httpServer) return;
    if (this.starting) return this.starting;

    this.starting = (async () => {
      const app = express();
      app.use(express.json({ limit: '4mb' }));

      // Bearer-auth middleware for /mcp. The Bearer id maps to a registered
      // Sulla session, which in turn carries a reference to the calling
      // graph's live state. Unauthenticated calls are rejected before we
      // spin up any MCP machinery.
      const requireSession = (req: Request, res: Response, next: NextFunction): void => {
        const session = this.resolveSession(req);
        if (!session) {
          res.status(401).json({ error: 'invalid_or_expired_session' });
          return;
        }
        (req as any).sullaSession = session;
        next();
      };

      // A container shell child may request only a Claude Code bridge for the
      // exact live job bound to this existing MCP session. The response is
      // capability material, so it is never cached or logged here.
      app.post('/claude-code-bridge', requireSession, async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store, private');
        res.setHeader('Pragma', 'no-cache');
        const session = (req as any).sullaSession as ToolSession;
        const executionContext = session.executionContext;
        if (!session.containerBound || !executionContext?.pod_id) {
          res.status(403).json({ error: 'agent_container_session_required' });
          return;
        }
        try {
          const binding = agentContainerRuntimeRegistry.require(executionContext);
          const pool = agentContainerRuntimeRegistry.providerBridgePool(binding);
          if (!pool) {
            res.status(410).json({ error: 'agent_container_lifecycle_ended' });
            return;
          }
          const lease = await pool.lease('claude-code', undefined, 'container-shell-claude');
          // The request may have started while the job was live and completed
          // after its lifecycle unregistered the pool. Do not return a stale
          // capability to a session that no longer owns this lease.
          if (agentContainerRuntimeRegistry.providerBridgePool(binding) !== pool) {
            res.status(410).json({ error: 'agent_container_lifecycle_ended' });
            return;
          }
          const environment = lease.config.environment;
          const oauthCapability = environment.CLAUDE_CODE_OAUTH_TOKEN;
          const apiKeyCapability = environment.ANTHROPIC_API_KEY;
          if (oauthCapability) {
            res.json({
              baseUrl: lease.config.baseUrl,
              capability: oauthCapability,
              authMode: 'oauth',
              environmentVariable: 'CLAUDE_CODE_OAUTH_TOKEN',
            });
            return;
          }
          if (apiKeyCapability) {
            res.json({
              baseUrl: lease.config.baseUrl,
              capability: apiKeyCapability,
              authMode: 'api-key',
              environmentVariable: 'ANTHROPIC_API_KEY',
            });
            return;
          }
          res.status(503).json({ error: 'Claude Code vault bridge is unavailable' });
        } catch (error) {
          const errorRecord = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; reason?: unknown } : {};
          const safeName = typeof errorRecord.name === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(errorRecord.name)
            ? errorRecord.name
            : 'UnknownError';
          const safeCode = typeof errorRecord.code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(errorRecord.code)
            ? errorRecord.code
            : 'none';
          console.warn(`${ LOG } claude-code-bridge lease failed: name=${ safeName } code=${ safeCode }`);
          const reason = typeof errorRecord.reason === 'string' ? errorRecord.reason : '';
          let lifecycleEnded = isContainerLifecycleLost(error) ||
            reason === 'container_not_registered' || reason === 'container_owner_not_rehydrated';
          if (!lifecycleEnded && executionContext?.pod_id) {
            try {
              agentContainerRuntimeRegistry.require(executionContext);
            } catch (registryError) {
              const registryReason = registryError && typeof registryError === 'object'
                ? (registryError as { reason?: unknown }).reason
                : undefined;
              lifecycleEnded = registryReason === 'container_not_registered' || registryReason === 'container_owner_not_rehydrated';
            }
          }
          if (lifecycleEnded) {
            res.status(410).json({ error: 'agent_container_lifecycle_ended' });
            return;
          }
          res.status(503).json({ error: error instanceof ClaudeCodeVaultNotConnectedError
            ? CLAUDE_CODE_VAULT_NOT_CONNECTED_MESSAGE
            : 'Claude Code vault bridge is unavailable' });
        }
      });

      // Stateless StreamableHTTP — spin up a fresh server+transport per
      // request. This matches the pattern in the MCP SDK's own stateless
      // example and avoids having to correlate mcp-session-id headers
      // across requests when we don't need MCP's session feature.
      // Tool handlers close over the request's resolved session, so they
      // can reach straight into the calling graph's BaseThreadState.
      app.post('/mcp', requireSession, async (req: Request, res: Response) => {
        const session = (req as any).sullaSession as ToolSession;

        // A stateless transport cannot remember the initialize request when the
        // client's follow-up notification arrives on a new HTTP request. Newer
        // Claude Code clients require a successful acknowledgement here before
        // considering the connection ready. The notification has no payload to
        // process, so acknowledge it directly instead of handing it to a fresh,
        // uninitialized SDK transport (which rejects it with HTTP 400).
        if (req.body?.jsonrpc === '2.0' && req.body?.method === 'notifications/initialized') {
          res.sendStatus(202);
          return;
        }

        let step = 'build';
        try {
          const mcp = this.buildMcpServer(session);
          step = 'transport';
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on('close', () => {
            try { transport.close(); } catch { /* ignore */ }
            try { mcp.close(); } catch { /* ignore */ }
          });
          step = 'connect';
          await mcp.connect(transport);
          step = 'handle';
          await transport.handleRequest(req as any, res as any, req.body);
        } catch (err) {
          const thread = session?.state?.metadata?.threadId ?? 'unknown';
          console.error(`${ LOG } request failed at step=${ step } thread=${ thread }:`, (err as Error)?.stack ?? err);
          if (!res.headersSent) res.status(500).json({ error: 'mcp_server_error', step, message: (err as Error)?.message });
        }
      });

      // GET and DELETE are used for the stateful session dance. We're
      // stateless, so reject them cleanly so curl-probes get a meaningful
      // response instead of a hang.
      app.get('/mcp', (_req, res) => res.status(405).json({ error: 'method_not_allowed' }));
      app.delete('/mcp', (_req, res) => res.status(405).json({ error: 'method_not_allowed' }));

      app.get('/healthz', (_req, res) => res.json({ ok: true, port: this.port }));
      app.get('/diagnostics', (req, res) => {
        const session = this.resolveSession(req);
        res.json({
          ok:             true,
          port:           this.port,
          activeSessions: this.sessions.size,
          logPaths:       { 'first-run-trace': firstRunTracePath() },
          sessionValid:   session !== null,
          sessionMeta:    session ? {
            conversationId: session.state.metadata.conversationId ?? null,
            threadId:       session.state.metadata.threadId ?? null,
            wsChannel:      session.state.metadata.wsChannel ?? null,
          } : null,
        });
      });

      await new Promise<void>((resolve, reject) => {
        const server = app.listen(0, '0.0.0.0', () => {
          const addr = server.address() as AddressInfo | null;
          this.port = addr?.port ?? 0;
          this.httpServer = server;
          console.log(`${ LOG } listening on 0.0.0.0:${ this.port } — VM url ${ this.getVmReachableUrl() }`);
          resolve();
        });
        server.once('error', reject);
      });

      this.sweepTimer = setInterval(() => this.sessions.sweepExpired(), SESSION_SWEEP_INTERVAL_MS);
    })();

    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async stop(): Promise<void> {
    const s = this.httpServer;
    this.httpServer = null;
    this.port = 0;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.sessions.clear();
    this.containerProviderSessions = new WeakMap<ContainerSessionLeases, Map<string, RegisteredSession>>();
    if (!s) return;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
    });
  }

  // ── Server construction ────────────────────────────────────────

  /**
   * Build a fresh McpServer with session-scoped tools. Called once per
   * inbound HTTP request — tool handlers close over the resolved session,
   * so they have direct access to the calling graph's BaseThreadState.
   *
   * Phase 2: ping + sulla_session_info (probe tool). Real native tools
   * like execute_workflow land in Phase 3 following the same pattern.
   */
  private buildMcpServer(session: ToolSession): McpServer {
    const server = new McpServer(
      { name: 'sulla-native', version: '1.0.0' },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    server.registerTool(
      'ping',
      {
        description: 'Verify connectivity to the Sulla native MCP server. Returns "pong" on success.',
      },
      async () => ({
        content: [{ type: 'text' as const, text: 'pong' }],
      }),
    );

    // Probe tool for Phase 2 verification: echo back the session binding
    // so we can confirm the Authorization header resolved to the right
    // graph state before we ship real state-mutating tools. Does not
    // leak anything sensitive — only ids the user already controls.
    server.registerTool(
      'sulla_session_info',
      {
        description: 'Return metadata about the Sulla chat session that invoked you. Use this to confirm you are bound to the expected conversation before taking actions.',
      },
      async () => {
        const info = {
          conversationId: session.state.metadata.conversationId ?? null,
          threadId:       session.state.metadata.threadId ?? null,
          wsChannel:      session.state.metadata.wsChannel ?? null,
          hasActiveWorkflow: Boolean(session.state.metadata.activeWorkflow),
        };
        return { content: [{ type: 'text' as const, text: JSON.stringify(info, null, 2) }] };
      },
    );

    // MCP-only lockdown (e.g. domain memory writers): expose ONLY `ping`,
    // `sulla_session_info`, and each explicitly allowed tool directly with its
    // real JSON input schema. Suppress `execute_workflow`, `ask_user_question`,
    // `browse_tools`, generic `sulla_tool`, and `browser_controller`.
    if (session.state.metadata?.mcpOnlyTools === true) {
      this.registerMcpOnlyTools(server, session);
      return server;
    }

    // execute_workflow — the whole reason this bridge exists. Delegates to
    // the same activateWorkflowOnState function that the in-process
    // BaseTool version calls, so semantics stay identical. The mutation
    // lands on session.state.metadata.activeWorkflow, which is the live
    // state of the graph that spawned this Claude Code invocation — the
    // orchestrator picks it up on the next cycle.
    server.registerTool(
      'execute_workflow',
      {
        description: [
          'Activate a Sulla workflow playbook on the current chat session.',
          'After this returns, the orchestrating agent takes over and drives the workflow to completion — do not send further assistant messages about the workflow; the playbook will emit its own updates.',
          'Pass the workflow slug (filename without extension) shown in your system prompt as workflowId. Optionally pass a message to use as the trigger input; if omitted, the last user message in the conversation is used.',
          'Set resume=true only when the user explicitly asks to continue a previously interrupted workflow run.',
        ].join(' '),
        inputSchema: {
          workflowId: z.string().describe('Workflow slug from the system prompt, e.g. "daily-planning".'),
          message:    z.string().optional().describe('Trigger message. Defaults to the last user message if omitted.'),
          resume:     z.boolean().optional().describe('Resume from the most recent checkpoint for this workflow instead of starting fresh.'),
        },
      },
      async ({ workflowId, message, resume }, extra: { signal?: AbortSignal }) => {
        const result = await activateWorkflowOnState(session.state, {
          workflowId, message, resume, admissionSignal: extra?.signal,
        });
        return {
          content: [{ type: 'text' as const, text: result.responseString }],
          isError: !result.ok,
        };
      },
    );

    // ask_user_question — the session-bound Sulla decision tool. Claude's own
    // native AskUserQuestion is disabled, but this MCP tool uses the calling
    // graph state and the same parent-first route as the in-process/CLI tool:
    // a delegated child's plain question reaches its parent first. The saved
    // card is durable and this handler returns its receipt immediately.
    server.registerTool(
      'ask_user_question',
      {
        description: [
          'Save one or more persistent multiple-choice questions as a decision card. A delegated agent\'s question is routed to its direct parent first; any ancestor agent or the human may answer. Ancestors may also approve or deny approvals.',
          'Returns a saved-question receipt immediately without parking the asker or holding this tool call open. The answer arrives later as ordinary chat input. Do not infer a choice or repeat the question.',
          'Use this whenever the next step requires the user to choose. Continue independent work or end the turn naturally; do decision-dependent work only after the saved answer arrives as ordinary later user input.',
          'When the human answers an open plain question card in plain chat instead of clicking the card, call ask_user_question with resolveAnsweredInChat ({ decisionId, answerSummary }) to keep the inline card and Decide in sync (never for approvals or task: true cards).',
        ].join(' '),
        inputSchema: {
          questions: z.array(z.object({
            question:    z.string().describe('The full question text shown to the user.'),
            header:      z.string().optional().describe('Short label/chip shown above the question (≤ ~12 chars).'),
            multiSelect: z.boolean().optional().describe('Set true to let the user pick multiple options. Default false.'),
            task:        z.boolean().optional().describe('Set true when you need the user to DO something you cannot (run a command on their Mac, set a secret, sign in, approve something outside Sulla). Renders a task card with a Done button; options default to Done.'),
            command:     z.string().optional().describe('For a task: the exact shell command for the user to run, shown with a Copy button. Never include secret values.'),
            freeText:    z.boolean().optional().describe('Set true for an open-text question the user answers in their own words. Options become optional suggestions.'),
            options:     z.array(z.object({
              label:       z.string().describe('The option text the user selects.'),
              description: z.string().optional().describe('Optional one-line explanation of this option.'),
            })).optional().describe('2–4 distinct options the user can choose from. Optional for a task (defaults to Done) and for a freeText question.'),
          })).optional().describe('1–4 questions to save as decision cards. Plain delegated questions route to the parent first; tasks require the human. Mutually exclusive with resolveAnsweredInChat.'),
          resolveAnsweredInChat: z.object({
            decisionId:    z.string().describe('The decision id of the open plain question card that the human already answered in chat.'),
            answerSummary: z.string().optional().describe('Short plain-text summary of what the human answered in chat (capped at 1000 characters).'),
            answers:       z.array(z.object({
              question: z.string(),
              selected: z.array(z.string()),
            })).optional().describe('Structured per-question answers for multi-question cards.'),
          }).optional().describe('Mark an open plain question card in this conversation as answered in chat after the human replied directly in chat instead of clicking the card. Mutually exclusive with questions. Never applies to approvals, publish requests, or task: true cards.'),
          timeoutMs: z.number().optional().describe('Legacy compatibility field. Questions no longer expire while waiting for the user.'),
        },
      },
      async (
        { questions, resolveAnsweredInChat }: {
          questions?: Array<{
            question:     string;
            header?:      string;
            multiSelect?: boolean;
            task?:        boolean;
            command?:     string;
            freeText?:    boolean;
            options?:     Array<{ label: string; description?: string }>;
          }>;
          resolveAnsweredInChat?: {
            decisionId:    string;
            answerSummary?: string;
            answers?:       Array<{ question: string; selected: string[] }>;
          };
        },
        extra: { signal?: AbortSignal },
      ) => {
        // The claude-code MCP path bypasses BaseNode's in-loop tool filtering,
        // so honor the calling agent's allowlist here. `exec` grants the full
        // CLI catalog (including meta/ask_user_question), so an equivalent
        // session-bound MCP invocation is allowed too. Narrow background
        // agents without either capability must fail closed.
        const allow = (session.state.metadata as any).allowedToolNames;
        const mayAskQuestion = session.executionContext
          ? this.containerToolPolicy.allows(session.state.metadata, 'ask_user_question')
          : !Array.isArray(allow) || allow.length === 0 || allow.includes('ask_user_question') || allow.includes('exec');
        if (!mayAskQuestion) {
          return {
            content: [{ type: 'text' as const, text: 'ask_user_question is unavailable to this agent — it runs autonomously with no interactive chat attached. Proceed with your best judgment.' }],
            isError: true,
          };
        }

        if (resolveAnsweredInChat !== undefined && questions !== undefined) {
          return {
            content: [{ type: 'text' as const, text: 'ask_user_question: pass either `questions` or `resolveAnsweredInChat`, not both.' }],
            isError: true,
          };
        }

        if (resolveAnsweredInChat !== undefined) {
          const threadId = typeof session.state.metadata?.threadId === 'string' ? session.state.metadata.threadId.trim() : '';
          if (!threadId || (session.executionContext?.thread_id && session.executionContext.thread_id !== threadId)) {
            return {
              content: [{ type: 'text' as const, text: 'ask_user_question resolveAnsweredInChat requires a verified tool session.' }],
              isError: true,
            };
          }
          const { decisionService } = await import('@pkg/agent/services/DecisionService');
          const outcome = await decisionService.resolveQuestionInChat(threadId, {
            decisionId: resolveAnsweredInChat.decisionId,
            ...(resolveAnsweredInChat.answerSummary !== undefined ? { answerSummary: resolveAnsweredInChat.answerSummary } : {}),
            ...(resolveAnsweredInChat.answers !== undefined ? { answers: resolveAnsweredInChat.answers } : {}),
          });
          return {
            content: [{ type: 'text' as const, text: outcome.settled ? 'Question card marked answered in chat.' : (outcome.reason ?? 'Question card could not be resolved.') }],
            ...(outcome.settled ? {} : { isError: true }),
          };
        }

        if (questions === undefined) {
          return {
            content: [{ type: 'text' as const, text: 'ask_user_question: pass either `questions` or `resolveAnsweredInChat`.' }],
            isError: true,
          };
        }

        const { questions: normalized, error } = normalizeQuestions({ questions });
        if (error) {
          return { content: [{ type: 'text' as const, text: error }], isError: true };
        }

        const { decisionService } = await import('@pkg/agent/services/DecisionService');
        const stopSignals = [session.state.metadata.options?.abort?.signal, extra?.signal].filter((signal): signal is AbortSignal => !!signal);
        const { record } = await decisionService.requestQuestion({
          title:          normalized[0].question,
          questions:      normalized,
          conversationId: session.state.metadata.threadId,
          channel:        session.state.metadata.wsChannel || 'sulla-desktop',
          payload:        { askedVia: 'ask_user_question' },
        }, stopSignals.length ? AbortSignal.any(stopSignals) : undefined);
        // DecisionService saved and delivers this decision's one chat card; MCP returns the receipt only.
        return {
          content: [{ type: 'text' as const, text: formatQuestionReceipt(record.id, ['queued', 'processing'].includes(record.answerDelivery ?? ''), new QuestionReceiptPolicy().parentMayAnswer(record)) }],
        };
      },
    );

    // browse_tools — native discovery for the full sulla CLI catalog. Claude
    // Code otherwise only knows about the handful of tools registered above;
    // this gives the primary agent a first-class way to search the other
    // ~250 without any of them being individually registered as MCP tools —
    // dispatches in-process straight to the same ToolRegistry-backed worker
    // the CLI's `sulla meta/browse_tools` uses, so results (and the shell
    // invocations it hands back) are identical either way.
    server.registerTool(
      'browse_tools',
      {
        description: [
          'Discover available sulla CLI tools by category or keyword. Returns ready-to-run',
          '`sulla <category>/<tool>` commands with descriptions and parameter JSON.',
          'The commands it returns are NOT directly callable tools — you invoke each one by',
          'passing the full command string to your shell tool (`exec` or `Bash`, whichever',
          'this surface provides). NEVER call execute_workflow for anything listed here —',
          'execute_workflow is only for named Sulla workflows.',
          'Call this before assuming a capability is unavailable.',
        ].join(' '),
        inputSchema: {
          category: z.string().optional().describe('Tool category to list (e.g. docker, github, slack, redis, pg, calendar, vault, extensions, meta, agents, project, github, memory, observation).'),
          query:    z.string().optional().describe('Keyword to search tool names and descriptions across all categories.'),
        },
      },
      async ({ category, query }) => {
        const worker = await toolRegistry.createTool('browse_tools');
        worker.setState?.(session.state);
        const result = await worker.call({ category, query });
        return {
          content: [{ type: 'text' as const, text: typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? result.error ?? '') }],
          isError: !result.success,
        };
      },
    );

    // sulla_tool — a restricted tool surface projected provider-neutrally.
    // Host-bound sessions use the graph-stamped allowlist. Container sessions
    // use only an explicit custom-definition allowlist; graph-authored subsets
    // do not limit a container's CLI. Unrestricted containers keep the full
    // CLI catalog and get no projection.
    const projectionState = session.state;
    const containerProjection = !!session.executionContext;
    const definitionToolNames = containerProjection ? this.containerToolPolicy.definitionToolNames(projectionState.metadata) : null;
    const graphToolSurface = containerProjection
      ? (definitionToolNames
        ? this.agentAwarenessPolicy.filterToolNames(definitionToolNames, { agent_awareness: projectionState.metadata.agentAwareness })
        : null)
      : resolveGraphToolSurface(projectionState.metadata, this.agentAwarenessPolicy);
    if (graphToolSurface) {
      const dispatch = buildGraphToolHandler(
        graphToolSurface,
        name => toolRegistry.createTool(name),
        {
          state:               projectionState,
          executionContext:    session.executionContext,
          resolveClerkCaller:  (name, signal) => this.clerkSessions.resolveSession(session.id, name, signal, projectionState),
          resolveTwilioCaller: (name, signal) => this.twilioSessions.resolveSession(session.id, name, signal, projectionState),
          executionTarget:     name => toolRegistry.getExecutionTarget(name),
        },
        this.agentAwarenessPolicy,
      );
      server.registerTool(
        'sulla_tool',
        {
          description: [
            'Run one tool from this agent\'s configured tool surface and return its result.',
            'This is the canonical way to invoke Sulla tools for this agent — use it instead of',
            'shelling out to the `sulla` CLI (sandboxed runs cannot reach the CLI bridge at all).',
            'Pass the bare tool name and its JSON arguments.',
            graphToolSurface.includes('exec')
              ? 'You have the full Sulla tool catalog (git, github, project, …) — every tool browse_tools lists, including the same persistent ask_user_question action.'
              : `Allowed tools: ${ graphToolSurface.join(', ') }.`,
            'Use browse_tools to discover each tool\'s parameter JSON, then invoke it here.',
          ].join(' '),
          inputSchema: {
            tool: z.string().describe('Bare tool name from this agent\'s allowed tool surface, e.g. "github_get_pr" or "get_project_item".'),
            args: z.record(z.any()).optional().describe('JSON arguments for the tool, exactly as documented by browse_tools.'),
          },
        },
        dispatch,
      );
    }

    // Scheduled providers run inside the Sulla VM and cannot launch host-app-specific
    // controller binaries. Capability-enabled graphs receive this narrow
    // delegation to Sulla's real in-app WebContents browser. Ordinary chat,
    // API, Slack, and explicitly headless graphs do not see the tool at all.
    registerGraphBrowserControllerMcp(server, session.state);

    return server;
  }

  private registerMcpOnlyTools(server: McpServer, session: ToolSession): void {
    const projectionState = session.state;
    const containerProjection = !!session.executionContext;
    const definitionToolNames = containerProjection ? this.containerToolPolicy.definitionToolNames(projectionState.metadata) : null;
    const graphAllowed = resolveGraphToolSurface(projectionState.metadata, this.agentAwarenessPolicy);
    let candidateTools: string[];
    if (definitionToolNames && graphAllowed) {
      const graphSet = new Set(graphAllowed);
      candidateTools = definitionToolNames.filter(name => graphSet.has(name));
    } else if (definitionToolNames) {
      candidateTools = this.agentAwarenessPolicy.filterToolNames(definitionToolNames, { agent_awareness: projectionState.metadata.agentAwareness });
    } else {
      candidateTools = graphAllowed ?? [];
    }

    const directTools = candidateTools.filter(name =>
      name !== 'exec' && !MCPServerHost.MCP_ONLY_SUPPRESSED_TOOLS.has(name));
    if (directTools.length === 0) return;

    const dispatch = buildGraphToolHandler(
      directTools,
      name => toolRegistry.createTool(name),
      {
        state:               projectionState,
        executionContext:    session.executionContext,
        resolveClerkCaller:  (name, signal) => this.clerkSessions.resolveSession(session.id, name, signal, projectionState),
        resolveTwilioCaller: (name, signal) => this.twilioSessions.resolveSession(session.id, name, signal, projectionState),
        executionTarget:     name => toolRegistry.getExecutionTarget(name),
      },
      this.agentAwarenessPolicy,
    );

    const registrar = server as unknown as DynamicMcpToolRegistrar;
    for (const toolName of directTools) {
      const { description, inputSchema } = this.directToolMetadata(toolName);
      registrar.registerTool(
        toolName,
        { description, inputSchema },
        (args, extra) => dispatch({ tool: toolName, args: args ?? {} }, extra),
      );
    }
  }

  private directToolMetadata(toolName: string): { description: string; inputSchema: Record<string, z.ZodTypeAny> } {
    const manifest = domainMemoryToolManifests.find(entry => entry.name === toolName);
    const schemaDef = toolRegistry.getSchemaDef?.(toolName) ?? manifest?.schemaDef;
    const description = toolRegistry.getToolDescription?.(toolName) || manifest?.description || `Run the ${ toolName } tool.`;
    const inputSchema = schemaDef
      ? this.schemaConverter.toZodShape(schemaDef as Record<string, FieldSchema>)
      : {};
    return { description, inputSchema };
  }

  private containerExecutionContext(state: BaseThreadState, ttlMs: number, binding?: AgentContainerRuntimeBinding): ToolExecutionContext | undefined {
    return this.executionContexts.create(state, ttlMs, binding);
  }
}
