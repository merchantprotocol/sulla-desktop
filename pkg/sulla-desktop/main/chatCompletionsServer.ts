// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import cors from 'cors';
import express, { Request, Response, NextFunction } from 'express';

import { ClerkApiRoute } from './ClerkApiRoute';
import { TwilioApiRoute } from './TwilioApiRoute';
import { getMCPServerHost } from './MCPServerHost';
import { ChatToolRequestSecurity } from './ChatToolRequestSecurity';
import { HostRuntimeClockSyncEndpoint } from './runtimeClockSync';
import { apiRequestTokenIsValid, sessionAllowsTool } from './toolSessionPolicy';
import { AgentAwarenessPolicy, type AgentAwarenessSetting } from '@pkg/agent/services/AgentAwarenessPolicy';
import { VaultAskFirstApprovalBridge } from '@pkg/agent/services/VaultAskFirstApprovalBridge';
import type { VaultAskFirstExecutor } from '@pkg/agent/services/VaultAskFirstApprovalTypes';
import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '../vault-broker';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { createDesktopClerkClient, type ClerkCaller } from '@pkg/agent/integrations/clerk/ClerkClient';
import { CLERK_DEADLINE_MS } from '@pkg/agent/integrations/clerk/ClerkEndpoints';
import { CLERK_CONTAINER_DENIAL, ClerkToolSessionResolver } from './ClerkToolSessionResolver';
import { TwilioClient, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import { TWILIO_DEADLINE_MS } from '@pkg/agent/integrations/twilio/TwilioEndpoints';
import { TWILIO_CONTAINER_DENIAL, TwilioToolSessionResolver } from './TwilioToolSessionResolver';
import { containerRuntimeForExecution, containerRuntimeForForwardedExecution, withAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { AgentDefinitionToolPolicy } from '@pkg/agent/services/AgentDefinitionToolPolicy';
import { GraphRegistry, nextThreadId, nextMessageId } from '@pkg/agent/services/GraphRegistry';
import { SlackAccountResolver } from '@pkg/agent/integrations/slack/SlackAccountResolver';
import { BirchExecutionContextScopeError, BirchExecutionContextScoper } from '@pkg/agent/tools/birch/BirchExecutionContextScoper';
import { ToolInputValidationError, type BaseTool } from '@pkg/agent/tools/base';
import type { ClerkWorker } from '@pkg/agent/tools/clerk/ClerkWorker';
import type { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { githubRepositoryFromArgs, scopeToolExecutionContext, scopeToolExecutionContextToAccount, scopeItemExecutionContext } from '@pkg/agent/tools/credentialScope';
import { GitHubStarRepoService } from '@pkg/agent/tools/github/GitHubStarRepoService';
import { AgentMailLaneSelector } from '@pkg/agent/tools/mail/AgentMailLaneSelector';
import { getWebSocketClientService, type WebSocketMessage } from '@pkg/agent/services/WebSocketClientService';
import type { ToolResult as AgentToolResult } from '@pkg/agent/types';
import { deriveCapabilitySigningKey, issueCapabilityToken, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';
import { toolRequestRejectionStatus } from '@pkg/runtime/desktopExecutor';
import paths from '@pkg/utils/paths';

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { hostPort, loopbackOrigin } from '@pkg/utils/instance';
import { describePortOwner } from '@pkg/utils/portOwner';
import { ToolRequestArguments } from '@pkg/runtime/toolRequestArguments';
import { ToolDeadlinePolicy } from '../../../packages/runtime-protocol/src/toolDeadlinePolicy.js';
import { ApiChatRunFactory, OwnerIdentityUnavailableError } from './ApiChatRunFactory';
import { getCurrentUserId } from './sullaCloudAuth';
import { getBackendGraphWebSocketService } from '@pkg/agent/services/BackendGraphWebSocketService';
import { RemovedObservationCommand } from './RemovedObservationCommand';
import { DesktopExecutorRoute } from './DesktopExecutorRoute';

const CHAT_COMPLETIONS_PORT = parseInt('3000', 10);
/** Tried in order when another Mac app already listens on the chat API port. */
const CHAT_COMPLETIONS_FALLBACK_PORTS = [30140, 30141, 30142, 30143, 30144];

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();

    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

let chosenPort: Promise<number> | undefined;

/**
 * The Mac port the chat API listens on, chosen once per launch: 3000 (with
 * the instance offset), or a spare port when another app holds it. The guest
 * learns it from /etc/sulla-env and chat-api-token.json.
 */
export function chatCompletionsPort(): Promise<number> {
  chosenPort ??= (async() => {
    const preferred = hostPort(CHAT_COMPLETIONS_PORT);

    if (await portIsFree(preferred)) return preferred;
    const owner = await describePortOwner(preferred);

    for (const base of CHAT_COMPLETIONS_FALLBACK_PORTS) {
      const port = hostPort(base);

      if (await portIsFree(port)) {
        console.warn(`[ChatCompletionsAPI] Port ${ preferred } is used by ${ owner || 'another app' }; using ${ port }`);

        return port;
      }
    }
    console.warn(`[ChatCompletionsAPI] Port ${ preferred } is used by ${ owner || 'another app' } and no spare port is free`);

    return preferred;
  })();

  return chosenPort;
}
const API_TOKEN_FILE = 'chat-api-token.json';
const WS_CHANNEL = 'tasker';

/** Anything that replies Express-style: `status(code).json(body)`. */
interface JsonStatusReply { status(code: number): { json(body: unknown): unknown } }

function sendToolRejection(response: JsonStatusReply, result: AgentToolResult): boolean {
  const status = toolRequestRejectionStatus(result.errorCode);
  if (result.success || !status) return false;
  const message = result.error ?? (typeof result.result === 'string' ? result.result : 'Desktop tool rejected the request');
  response.status(status).json({ success: false, error: { code: result.errorCode, message } });
  return true;
}

const EXECUTION_IDENTITY_FIELDS = ['sub', 'org_id', 'agent_id', 'pod_id', 'thread_id', 'job_id', 'device_id'] as const;
const LOCAL_GITHUB_TOOLS = new Set([
  'add_remote', 'init', 'git_blame', 'git_conflicts', 'git_add', 'git_commit', 'git_worktree',
  'git_branch', 'git_status', 'git_log', 'git_diff', 'git_stash', 'git_checkout',
]);

function assertSameExecutionIdentity(left: ToolExecutionContext, right: ToolExecutionContext): void {
  if (EXECUTION_IDENTITY_FIELDS.some(field => left[field] !== right[field])) {
    throw new Error('Tool session identity does not match bearer capability');
  }
  const leftScope = left.credential_scope;
  const rightScope = right.credential_scope;
  if (leftScope && rightScope && (
    leftScope.integration_id !== rightScope.integration_id ||
    leftScope.account_id !== rightScope.account_id ||
    leftScope.item_id !== rightScope.item_id ||
    (leftScope.repository !== undefined && rightScope.repository !== undefined && leftScope.repository !== rightScope.repository)
  )) {
    throw new Error('Tool session credential scope does not match bearer capability');
  }
}

function narrowCredentialScope(
  left: ToolExecutionContext['credential_scope'],
  right: ToolExecutionContext['credential_scope'],
): ToolExecutionContext['credential_scope'] {
  if (!left) return right;
  if (!right) return left;
  return { ...left, repository: left.repository ?? right.repository };
}

// Shipped proxy defaults for integrations whose upstream API host is fixed.
// grok: OAuth tokens only work on the grok-cli subscription proxy, never on
// api.x.ai (separate billing lane) — see GrokService for the full contract.
const DEFAULT_INTEGRATION_BASE_URLS: Record<string, string> = {
  grok:      'https://cli-chat-proxy.grok.com',
  gitlab:    'https://gitlab.com/api/v4',
  bitbucket: 'https://api.bitbucket.org/2.0',
  forgejo:   'https://codeberg.org/api/v1',
  slack:     'https://slack.com/api',
};

export class ChatCompletionsServer {
  private readonly apiChatRunFactory = new ApiChatRunFactory(
    getCurrentUserId,
    state => getMCPServerHost().registerSession(state),
    (state, operation) => {
      const service = getBackendGraphWebSocketService();
      const channelId = state.metadata.wsChannel;
      if (service.resolveRunLocation(state, channelId) !== 'container') return operation();
      return service.executeOwnerApiGraph(state, channelId, state.metadata.threadId, operation);
    },
  );
  private readonly toolDeadlinePolicy = new ToolDeadlinePolicy();
  private readonly containerToolPolicy = new AgentDefinitionToolPolicy();
  private readonly desktopExecutorRoute = new DesktopExecutorRoute();
  private readonly birchExecutionContextScoper = new BirchExecutionContextScoper();
  private readonly agentAwarenessPolicy: AgentAwarenessPolicy;
  /** Grace for in-flight responses before open sockets are cut on stop. */
  static readonly CONNECTION_DRAIN_MS = 1_000;
  /** Upper bound on the agent-container sweep that runs on stop. */
  static readonly REAP_BUDGET_MS = 20_000;
  /** Lifecycle stop budget: drain + sweep, plus headroom so the sweep is never cut off mid-way. */
  static readonly STOP_TIMEOUT_MS = ChatCompletionsServer.CONNECTION_DRAIN_MS + ChatCompletionsServer.REAP_BUDGET_MS + 4_000;

  private app = express();
  private server:            any = null;
  private readonly wsService = getWebSocketClientService();
  private taskerUnsubscribe: (() => void) | null = null;
  private apiToken:          string | null = null;
  private guestClockSyncHandler: (() => Promise<void>) | undefined;
  private readonly runtimeClockSyncEndpoint: HostRuntimeClockSyncEndpoint;

  constructor(
    agentAwarenessPolicy = new AgentAwarenessPolicy(),
    private readonly removedObservationCommand: RemovedObservationCommand = new RemovedObservationCommand(),
    private readonly vaultAskFirstBridge: VaultAskFirstExecutor = VaultAskFirstApprovalBridge.createDesktop(),
  ) {
    this.agentAwarenessPolicy = agentAwarenessPolicy;
    this.runtimeClockSyncEndpoint = new HostRuntimeClockSyncEndpoint(
      () => this.apiToken ?? '',
      async() => {
        if (!this.guestClockSyncHandler) throw new Error('Guest clock sync is unavailable');
        await this.guestClockSyncHandler();
      },
    );
    this.initializeTaskerWebSocketListener();
    this.setupMiddleware();
    this.setupRoutes();
  }

  setGuestClockSyncHandler(handler: () => Promise<void>): void {
    this.guestClockSyncHandler = handler;
  }

  private initializeTaskerWebSocketListener(): void {
    this.wsService.connect(WS_CHANNEL);
    this.taskerUnsubscribe = this.wsService.onMessage(WS_CHANNEL, (msg: WebSocketMessage) => {
      void this.handleTaskerInboundMessage(msg);
    });
  }

  private async handleTaskerInboundMessage(msg: WebSocketMessage): Promise<void> {
    this.logTaskerInboundMessage(msg);

    if (msg.type !== 'user_message') {
      return;
    }

    const payload = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
    const content = typeof payload?.content === 'string' ? payload.content.trim() : '';
    const metadata = payload?.metadata;

    if (!content) {
      return;
    }

    try {
      const responseText = await this.processUserInputDirect([
        {
          id:        nextMessageId(),
          role:      'user',
          content,
          timestamp: Date.now(),
          metadata:  { source: 'tasker', origin: metadata?.origin || 'unknown' },
        },
      ]);

      if (!responseText.trim()) {
        return;
      }

      await this.wsService.send(WS_CHANNEL, {
        type: 'assistant_message',
        data: {
          role:     'assistant',
          content:  responseText,
          metadata: {
            origin:           'tasker_router',
            replyToId:        msg.id,
            requestOrigin:    metadata?.origin,
            requestEventType: metadata?.eventType,
            slackChannel:     metadata?.channel,
            slackThreadTs:    metadata?.threadTs,
            slackUser:        metadata?.user,
          },
        },
        channel: WS_CHANNEL,
      });
    } catch (error) {
      console.error('[ChatCompletionsAPI] Failed to process tasker user_message:', error);
    }
  }

  private logTaskerInboundMessage(msg: WebSocketMessage): void {
    const payload = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
    const content = typeof payload?.content === 'string' ? payload.content.trim() : '';
    const metadata = payload?.metadata;

    console.log('[ChatCompletionsAPI] ← tasker message', {
      type:         msg.type,
      id:           msg.id,
      channel:      msg.channel,
      timestamp:    msg.timestamp,
      metadata,
      contentChars: content.length,
      content:      content.slice(0, 100),
    });

  }

  private async loadApiToken(port: number): Promise<void> {
    const tokenPath = path.join(paths.appHome, API_TOKEN_FILE);

    // 1. Try reading from the token file (source of truth)
    try {
      const raw = await fs.promises.readFile(tokenPath, 'utf-8');
      const data = JSON.parse(raw);
      const fileToken = data.token;
      if (typeof fileToken === 'string' && fileToken.length > 0) {
        this.apiToken = fileToken;
        console.log('[ChatCompletionsAPI] Bearer token loaded from file');
        if (data.pid !== process.pid || data.port !== port) {
          await this.refreshApiDescriptor(tokenPath, fileToken, port);
        }
        return;
      }
    } catch {
      // File doesn't exist yet — fall through to generate
    }

    // 2. Try reading from DB (migration from older version)
    const dbToken = await SullaSettingsModel.get('sullaApiToken');
    if (dbToken) {
      this.apiToken = dbToken;
    } else {
      // 3. Generate a new token
      this.apiToken = crypto.randomBytes(48).toString('base64url');
      console.log('[ChatCompletionsAPI] Generated new API token');
    }

    // Persist to file (always accessible, no DB dependency)
    await fs.promises.mkdir(paths.appHome, { recursive: true });
    await fs.promises.writeFile(tokenPath, JSON.stringify({
      token: this.apiToken,
      port,
      pid:   process.pid,
    }, null, 2), { mode: 0o600 });
    console.log(`[ChatCompletionsAPI] Bearer token written to ${ tokenPath }`);

    // Best-effort persist to DB as well
    try {
      await SullaSettingsModel.set('sullaApiToken', this.apiToken, 'string');
    } catch {
      // DB may not be ready yet — that's fine, file is the primary store
    }
  }

  private async refreshApiDescriptor(tokenPath: string, token: string, port: number): Promise<void> {
    try {
      const temporary = `${ tokenPath }.${ crypto.randomUUID() }.tmp`;
      const file = await fs.promises.open(temporary, 'wx', 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify({ token, port, pid: process.pid }, null, 2));
        } finally {
          await file.close();
        }
        await fs.promises.rename(temporary, tokenPath);
      } catch (error) {
        await fs.promises.unlink(temporary);
        throw error;
      }
    } catch {
      // The file token still authenticates the server. Stale discovery must fail closed.
      console.warn('[ChatCompletionsAPI] Could not refresh discovery descriptor; continuing with the existing token');
    }
  }

  getApiToken(): string | null {
    return this.apiToken;
  }

  /**
   * Setup the middleware for the chat completions server.
   */
  private setupMiddleware() {
    // Enable CORS for all origins (since this is a public API)
    this.app.use(cors({
      origin:      true, // Allow all origins
      credentials: true,
    }));

    // Parse JSON bodies. The `verify` hook stashes the raw buffer on the
    // request so the malformed-body handler below can echo it back — LLM-
    // generated tool args are the #1 source of body-parser SyntaxErrors
    // (unescaped quotes, trailing commas, missing braces), and the agent
    // can only fix its own output if it sees what it actually sent.
    this.app.use(express.json({
      limit:  '10mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf?.length ? buf.toString('utf8') : '';
      },
    }));

    // Intercept body-parser SyntaxError before it reaches Express's
    // default HTML error page. Returns a structured 400 with the bad body
    // and a position pointer so the calling agent gets actionable signal
    // instead of a stack trace in the console.
    this.app.use((err: any, req: Request, res: Response, next: NextFunction) => {
      if (err?.type === 'entity.parse.failed') {
        if (/\/clerk(?:\/|$)/.test(req.path)) {
          res.status(400).json({ success: false, error: 'Malformed Clerk tool arguments. Provide valid JSON.' });
          return;
        }
        if (/\/twilio(?:\/|$)/.test(req.path)) {
          res.status(400).json({ success: false, error: 'Malformed Twilio tool arguments. Provide valid JSON.' });
          return;
        }
        const raw = (req as any).rawBody ?? '';
        const pos = typeof err.body === 'string' ? err.body.length : raw.length;
        const pointer = raw.length > 0
          ? raw.slice(Math.max(0, pos - 40), pos + 40)
          : '';
        console.warn(`[ChatCompletionsAPI] Malformed JSON body on ${ req.method } ${ req.path } — ${ err.message }. Body (first 500 chars): ${ raw.slice(0, 500) }`);
        res.status(400).json({
          success: false,
          error:   `Malformed JSON in request body: ${ err.message }. Check your tool call arguments — this usually means unescaped quotes, a trailing comma, or a missing brace. Near position: "${ pointer }"`,
          rawBody: raw.slice(0, 2000),
        });
        return;
      }
      next(err);
    });

    // Add request logging
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      console.log(`[ChatCompletionsAPI] ${ req.method } ${ req.path.replace(/sk_(?:live|test)_[A-Za-z0-9_-]+/g, '[REDACTED]') }`);
      next();
    });

    // Bearer token authentication
    this.app.use(async(req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/health') {
        return next();
      }

      const authHeader = req.headers.authorization ?? '';
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      const token = match?.[1];

      // Agent containers receive a graph-bound MCP/tool-session token instead
      // of Desktop's installation-wide API key. It expires automatically and
      // is revoked as soon as the container exits. The internal-tool handler
      // below binds the same token to its live graph state and enforces that
      // session's tool allowlist.
      let valid = apiRequestTokenIsValid(token, this.apiToken, candidate => {
        try { return !!getMCPServerHost().getToolSessionState(candidate) } catch { return false }
      }, req.path);
      if (!valid && token && this.apiToken) {
        try {
          const internal = /^\/v1\/tools\/internal\/([^/]+)\/([^/]+)\/call$/.exec(req.path);
          if (internal) {
            await verifyCapabilityToken(token, deriveCapabilitySigningKey(this.apiToken), {
              category: decodeURIComponent(internal[1]),
              tool:     decodeURIComponent(internal[2]),
            });
            valid = true;
          } else if (req.path === '/v1/tools/help' || req.path.startsWith('/v1/tools/help/')) {
            await verifyCapabilityToken(token, deriveCapabilitySigningKey(this.apiToken));
            valid = true;
          }
        } catch { /* invalid capability */ }
      }

      if (!valid) {
        res.status(401).json({
          error: {
            message: 'Invalid or missing bearer token. Set Authorization: Bearer <token> header.',
            type:    'authentication_error',
            code:    'invalid_api_key',
          },
        });
        return;
      }

      next();
    });
  }

  /**
   * Setup the routes for the chat completions server.
   */
  private setupRoutes() {
    // Health check endpoint
    this.app.get('/health', (req: Request, res: Response) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // OpenAI-compatible models endpoint
    this.app.get('/v1/models', async(req: Request, res: Response) => {
      await this.handleModels(req, res);
    });

    // OpenAI-compatible chat completions endpoint
    this.app.post('/v1/chat/completions', async(req: Request, res: Response) => {
      await this.handleChatCompletions(req, res);
    });

    // OpenAI-compatible completions endpoint
    this.app.post('/v1/completions', async(req: Request, res: Response) => {
      await this.handleCompletions(req, res);
    });

    // OpenAI-compatible moderations endpoint
    this.app.post('/v1/moderations', async(req: Request, res: Response) => {
      await this.handleModerations(req, res);
    });

    // ── Tools API endpoints ──────────────────────────────────────────

    // CLI help: list all categories or tools within a category
    this.app.get('/v1/tools/help', async(req: Request, res: Response) => {
      await this.handleHelp(req, res);
    });
    this.app.get('/v1/tools/help/:category', async(req: Request, res: Response) => {
      await this.handleHelp(req, res);
    });

    // Private target for calls the catalog has authorized but that must execute
    // against Electron/Mac state. It accepts only Desktop's installation bearer
    // and private/loopback source addresses; capability tokens never enter here.
    this.app.post('/internal/runtime/sync-clock', async(req: Request, res: Response) => {
      const result = await this.runtimeClockSyncEndpoint.handle({
        remoteAddress: req.socket.remoteAddress ?? '',
        nonce:         req.header('x-sulla-clock-sync-nonce') ?? '',
        signature:     req.header('x-sulla-clock-sync-signature') ?? '',
      });
      res.status(result.status).json(result.status === 200
        ? { success: true }
        : { success: false, error: result.error ?? 'unavailable' });
    });

    this.app.post('/internal/desktop-executor/:category/:tool', async(req: Request, res: Response) => {
      const remote = req.socket.remoteAddress ?? '';
      const privateSource = /^(::1|::ffff:127\.|127\.|::ffff:10\.|10\.|::ffff:172\.(?:1[6-9]|2\d|3[01])\.|172\.(?:1[6-9]|2\d|3[01])\.|::ffff:192\.168\.|192\.168\.)/.test(remote);
      const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
      // Constant-time compare; length is checked first because timingSafeEqual throws on mismatched lengths.
      const expectedToken = Buffer.from(this.apiToken ?? '');
      const presentedToken = Buffer.from(bearer ?? '');
      const bearerMatches = expectedToken.length > 0
        && presentedToken.length === expectedToken.length
        && crypto.timingSafeEqual(presentedToken, expectedToken);
      if (!privateSource || !bearerMatches) {
        return res.status(403).json({ success: false, error: { code: 'desktop_executor_forbidden', message: 'Desktop executor is private' } });
      }
      const category = String(req.params.category);
      const requested = String(req.params.tool);
      const args = req.body?.args ?? {};
      const ctx = req.body?.ctx;
      const requestedDeadlineMs = this.toolDeadlinePolicy.requestedDeadlineMs(req.body?.deadlineMs);
      const startedAt = Date.now();
      let toolName = `${ category }/${ requested }`;
      let operationTypes: readonly string[] = [];
      // Tells the caller when the call starts waiting on a human, so its transport deadline does not cut the wait off.
      const call = this.desktopExecutorRoute.open(res);
      const reply = call.reply;
      // Keep the effective bounded budget visible to the catch path too; it is
      // the budget actually handed to the worker, not merely the request hint.
      let deadlineMs = requestedDeadlineMs;
      try {
        const { toolRegistry } = await import('@pkg/agent/tools/registry');
        // The registry returns `any`; typing the BaseTool it builds lets run() infer ToolResult.
        const worker: BaseTool = await toolRegistry.createToolForCategory(category, requested);
        const registeredName = toolRegistry.resolveRegisteredName(category, requested);
        if (registeredName) {
          toolName = registeredName;
          operationTypes = toolRegistry.getOperationTypes(registeredName);
        }
        if (category === 'clerk') {
          // Clerk keeps one absolute budget from request arrival, capped by its session lease;
          // the caller going away still ends it.
          const executionDeadlineAt = startedAt + Math.min(requestedDeadlineMs, CLERK_DEADLINE_MS);
          // One clock read: the checked remainder is the one handed to the timer (never <= 0).
          const remainingMs = executionDeadlineAt - Date.now();
          if (remainingMs <= 0) throw new Error('Desktop executor deadline exceeded before Clerk dispatch');
          deadlineMs = remainingMs;
          worker.deadlineAt = executionDeadlineAt;
          const deadline = AbortSignal.timeout(deadlineMs);
          // Every clerk manifest (agent/tools/clerk/manifests.ts) builds a ClerkWorker; type-only narrowing, no runtime change.
          const clerkWorker = worker as ClerkWorker;
          let verifiedState: Awaited<ReturnType<ClerkToolSessionResolver['bindForwarded']>>;
          try {
            verifiedState = await this.clerkSessionResolver().bindForwarded(clerkWorker, toolName, req.headers['x-sulla-tool-session'], ctx,
              AbortSignal.any([deadline, call.callerSignal]));
          } catch (error) {
            if (error instanceof Error && error.message.startsWith(`${ CLERK_CONTAINER_DENIAL }:`)) {
              return reply.send(403, { success: false, error: { code: CLERK_CONTAINER_DENIAL, message: error.message, details: { httpStatus: 403 } } });
            }
            throw error;
          }
          if (verifiedState) worker.setState?.(verifiedState);
          const result = await Promise.race([
            worker.call(args),
            new Promise<never>((_resolve, reject) => deadline.addEventListener('abort', () => reject(new Error('Desktop executor deadline exceeded')), { once: true })),
          ]);
          if (result && typeof result === 'object' && (result as { success?: unknown }).success === false) {
            const failure = result as { status?: unknown; result?: unknown; retryAfter?: unknown };
            const status = typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status <= 599 ? failure.status : 400;
            const retryAfter = typeof failure.retryAfter === 'string' && /^\d{1,15}$/.test(failure.retryAfter) && Number.isSafeInteger(Number(failure.retryAfter)) && Number(failure.retryAfter) > 0
              ? String(Number(failure.retryAfter))
              : undefined;
            // A committed (human-wait) reply keeps its 200; the caller reads httpStatus/retryAfter from the body.
            if (status === 429 && retryAfter && !res.headersSent) res.setHeader('Retry-After', retryAfter);
            return reply.send(status, {
              success: false,
              error: {
                code: status === 429 ? 'clerk_rate_limited' : 'clerk_request_failed',
                message: typeof failure.result === 'string' ? failure.result : 'Clerk request failed.',
                details: { httpStatus: status, ...(retryAfter ? { retryAfter } : {}) },
              },
            });
          }
          if (sendToolRejection(reply, result)) return;
          return reply.send(200, { success: true, result });
        }
        if (category === 'twilio') {
          // Twilio execution budget pauses while waiting on a human Decide card (HumanWaitAwareDeadline);
          // only the caller disconnecting or the tool's own work exhausting the budget cancels it.
          const isInteractiveMakeCall =
            toolName === 'twilio_make_call'
            && typeof (args as { mode?: unknown } | null | undefined)?.mode === 'string'
            && (args as { mode: string }).mode.trim().toLowerCase() === 'interactive';
          const twilioBudgetCapMs =
            toolName === 'twilio_list_usage'
            || toolName === 'twilio_download_recording'
            || toolName === 'twilio_start_voice_bridge'
            || toolName === 'twilio_start_voice_call'
            || isInteractiveMakeCall
              ? 60_000
              : Math.max(TWILIO_DEADLINE_MS, 30_000);
          const executionBudgetMs = Math.min(requestedDeadlineMs, twilioBudgetCapMs);
          const remainingBudgetMs = executionBudgetMs - (Date.now() - startedAt);
          if (remainingBudgetMs <= 0) throw new Error('Desktop executor deadline exceeded before Twilio dispatch');
          deadlineMs = remainingBudgetMs;
          // Every twilio manifest (agent/tools/twilio/manifests.ts) builds a TwilioWorker; type-only narrowing, no runtime change.
          const twilioWorker = worker as TwilioWorker;
          let verifiedState: Awaited<ReturnType<TwilioToolSessionResolver['bindForwarded']>>;
          try {
            verifiedState = await this.twilioSessionResolver().bindForwarded(
              twilioWorker,
              toolName,
              req.headers['x-sulla-tool-session'],
              ctx,
              call.callerSignal,
            );
          } catch (error) {
            if (error instanceof Error && error.message.startsWith(`${ TWILIO_CONTAINER_DENIAL }:`)) {
              return reply.send(403, { success: false, error: { code: TWILIO_CONTAINER_DENIAL, message: error.message, details: { httpStatus: 403 } } });
            }
            throw error;
          }
          if (verifiedState) twilioWorker.setState?.(verifiedState);
          const result = await call.run(twilioWorker, args, remainingBudgetMs);
          if (result && typeof result === 'object' && (result as { success?: unknown }).success === false) {
            const failure = result as { status?: unknown; result?: unknown; error?: unknown; retryAfter?: unknown };
            const status = typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status <= 599 ? failure.status : 400;
            const retryAfter = typeof failure.retryAfter === 'string' && /^\d{1,15}$/.test(failure.retryAfter) && Number.isSafeInteger(Number(failure.retryAfter)) && Number(failure.retryAfter) > 0
              ? String(Number(failure.retryAfter))
              : undefined;
            if (status === 429 && retryAfter && !res.headersSent) res.setHeader('Retry-After', retryAfter);
            const message = typeof failure.result === 'string'
              ? failure.result
              : (typeof failure.error === 'string' ? failure.error : 'Twilio request failed.');
            return reply.send(status, {
              success: false,
              error: {
                code: status === 429 ? 'twilio_rate_limited' : 'twilio_request_failed',
                message,
                details: { httpStatus: status, ...(retryAfter ? { retryAfter } : {}) },
              },
            });
          }
          if (sendToolRejection(reply, result)) return;
          return reply.send(200, { success: true, result });
        }
        let runtime: ReturnType<typeof containerRuntimeForForwardedExecution>;
        try {
          runtime = containerRuntimeForForwardedExecution(ctx, toolRegistry.getExecutionTarget(toolName));
        } catch {
          return reply.send(403, { success: false, error: { code: 'container_runtime_required', message: 'Agent-local tools run only inside the calling agent container.' } });
        }
        let effectiveCtx = ctx;
        if (category === 'birch' && usesContainerVaultAuthority()) {
          try {
            effectiveCtx = await this.birchExecutionContextScoper.scope(toolName, args, ctx);
          } catch (error) {
            const status = error instanceof BirchExecutionContextScopeError ? error.statusCode : 403;
            return reply.send(status, {
              success: false,
              error:   {
                code:    'birch_scope_forbidden',
                message: error instanceof Error ? error.message : 'Birch credential scope rejected',
              },
            });
          }
        }
        worker.executionContext = effectiveCtx;
        if (typeof ctx?.thread_id === 'string') {
          const graph = GraphRegistry.get(ctx.thread_id);
          if (graph?.state && !this.agentAwarenessPolicy.allowsTool(graph.state.metadata, toolName)) {
            return reply.send(403, { success: false, error: { code: 'tool_not_available', message: 'not available to this agent' } });
          }
          if (graph?.state) worker.setState?.(graph.state);
        }
        // The deadline covers the tool's own work. A human approval wait pauses it and
        // ends only on the decision, its expiry, or the caller going away.
        const result = await (runtime ? withAgentContainerRuntime(runtime, () => call.run(worker, args, deadlineMs)) : call.run(worker, args, deadlineMs));
        if (sendToolRejection(reply, result)) return;
        return reply.send(200, { success: true, result });
      } catch (error) {
        if (error instanceof ToolInputValidationError) {
          return reply.send(400, { success: false, error: { code: 'invalid_tool_input', message: error.message,
            // A committed human-wait reply keeps its 200, so Clerk and Twilio callers read the logical status from the body.
            ...(category === 'clerk' || category === 'twilio' ? { details: { httpStatus: 400 } } : {}) } });
        }
        const timedOut = error instanceof Error && /deadline exceeded/i.test(error.message);
        // One line per failed tool call, so routine tool errors can be told apart from platform outages.
        console.warn(`[DesktopExecutor] ${ toolName } failed after ${ Date.now() - startedAt } ms: ${ (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300) }`);
        return reply.send(timedOut ? 504 : 500, {
          success: false,
          error: {
            code: timedOut ? 'deadline_exceeded' : 'desktop_execution_failed',
            message: error instanceof Error ? error.message : String(error),
            ...(timedOut || category === 'clerk' || category === 'twilio' ? { details: {
              ...(timedOut ? this.toolDeadlinePolicy.timeoutDetails(toolName, deadlineMs, Date.now() - startedAt, operationTypes) : {}),
              ...(category === 'clerk' || category === 'twilio' ? { httpStatus: timedOut ? 504 : 500 } : {}),
            } } : {}),
          },
        });
      } finally {
        call.dispose();
      }
    });

    // List all tools (integrations + MCP)
    this.app.get('/v1/tools/list', async(req: Request, res: Response) => {
      await this.handleListIntegrations(req, res);
    });

    // Call a tool endpoint with specific account credentials
    this.app.post('/v1/tools/:accountId/:slug/:endpoint/call', async(req: Request, res: Response) => {
      await this.handleIntegrationCall(req, res);
    });

    // Proxy pass-through: inject credentials and forward to upstream API
    this.app.post('/v1/proxy/:accountId/:slug', async(req: Request, res: Response) => {
      await this.handleProxyCall(req, res);
    });

    // ── MCP Config Generation endpoints ─────────────────────────────
    // Register: save MCP server credentials (server_url + optional auth_token)
    this.app.post('/v1/mcp/register', async(req: Request, res: Response) => {
      await this.handleMCPRegister(req, res);
    });

    // Discover: connect to an MCP account, list tools, diff against existing configs
    this.app.post('/v1/mcp/:accountId/discover', async(req: Request, res: Response) => {
      await this.handleMCPDiscover(req, res);
    });

    // Finalize: write YAML configs from discovered tools, then reload the config loader
    this.app.post('/v1/mcp/:accountId/finalize', async(req: Request, res: Response) => {
      await this.handleMCPFinalize(req, res);
    });

    // Refresh: re-discover tools and regenerate configs
    this.app.post('/v1/mcp/:accountId/refresh', async(req: Request, res: Response) => {
      await this.handleMCPRefresh(req, res);
    });

    // Discover source: resolve MCP server from URL, .mcp.json, or docker-compose.yml
    this.app.post('/v1/mcp/discover-source', async(req: Request, res: Response) => {
      await this.handleMCPDiscoverSource(req, res);
    });

    // Remove: delete generated YAML configs for an MCP account
    this.app.delete('/v1/mcp/:accountId/configs', async(req: Request, res: Response) => {
      await this.handleMCPRemoveConfigs(req, res);
    });

    // Backward compatibility aliases
    this.app.get('/v1/integrations', async(req: Request, res: Response) => {
      await this.handleListIntegrations(req, res);
    });
    this.app.post('/v1/integrations/:accountId/:slug/:endpoint/call', async(req: Request, res: Response) => {
      await this.handleIntegrationCall(req, res);
    });

    // Catch-all for unknown routes
    this.app.use((req: Request, res: Response) => {
      res.status(404).json({
        error: {
          message: `Endpoint ${ req.method } ${ req.path } not found`,
          type:    'invalid_request_error',
        },
      });
    });
  }

  /**
   * Handle chat completions requests.
   */
  public async handleChatCompletions(req: Request, res: Response) {
    try {
      const { messages, model = 'sulla', temperature = 0.7, max_tokens, stream = false, thread_id } = req.body;

      // Log each incoming message with truncated content
      if (Array.isArray(messages)) {
        for (const m of messages) {
          const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
          console.log('[ChatCompletionsAPI] ← chat message', {
            role:         m.role,
            name:         m.name,
            model,
            thread_id,
            temperature,
            stream,
            contentChars: raw.length,
            content:      raw.slice(0, 100),
          });
        }
      }

      // Validate request
      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({
          error: {
            message: 'messages array is required',
            type:    'invalid_request_error',
          },
        });
      }

      // Get the last message
      const lastMessage = messages[messages.length - 1];

      // For streaming responses, we'd need to implement SSE
      if (stream) {
        return res.status(400).json({
          error: {
            message: 'Streaming is not yet implemented',
            type:    'not_implemented',
          },
        });
      }

      // Extract the user message content
      const userText = typeof lastMessage.content === 'string'
        ? lastMessage.content
        : JSON.stringify(lastMessage.content);

      console.log(`[ChatCompletionsAPI] Processing message: ${ userText.substring(0, 100) }...`);

      // Process the user input directly — model param is the agent ID
      const resolvedThreadId = thread_id || nextThreadId();
      const installationBearer = req.headers.authorization?.replace(/^Bearer\s+/i, '') === this.apiToken;
      const runAsOwner = installationBearer && req.body?.sulla?.run_as_owner === true;
      const responseContent = await this.processUserInputDirect(messages, model, resolvedThreadId, runAsOwner);

      // Return the response in OpenAI format
      const response = {
        id:        `chatcmpl-${ Date.now() }`,
        object:    'chat.completion',
        created:   Math.floor(Date.now() / 1000),
        model,
        thread_id: resolvedThreadId,
        choices:   [{
          index:   0,
          message: {
            role:    'assistant',
            content: responseContent,
          },
          finish_reason: 'stop',
        }],
        usage: {
          prompt_tokens:     Math.ceil(userText.length / 4), // Rough estimate
          completion_tokens: Math.ceil(responseContent.length / 4), // Rough estimate
          total_tokens:      Math.ceil(userText.length / 4) + Math.ceil(responseContent.length / 4),
        },
      };

      console.log(`[ChatCompletionsAPI] Response sent (thread=${ resolvedThreadId })`);

      res.json(response);
    } catch (error) {
      if (error instanceof OwnerIdentityUnavailableError) {
        return res.status(400).json({ error: { message: error.message, type: 'invalid_request_error' } });
      }
      console.error('[ChatCompletionsAPI] Error handling chat completion:', error);
      res.status(500).json({
        error: {
          message: 'Internal server error',
          type:    'internal_error',
        },
      });
    }
  }

  /**
   * Process user input directly, without any UI interaction.
   * The agentId is used as the wsChannel so the graph loads that agent's prompts.
   */
  private async processUserInputDirect(messages: any, agentId: string = WS_CHANNEL, threadId?: string, runAsOwner = false): Promise<string> {
    threadId = threadId || nextThreadId();

    // Get or create persistent AgentGraph for this thread
    const { graph, state } = await GraphRegistry.getOrCreateAgentGraph(agentId, threadId, {
      userVisibleBrowser: false,
      isTrustedUser:      'untrusted',
    });

    const hadDirectApiTurn = Object.prototype.hasOwnProperty.call(state.metadata, 'directApiTurn');
    const previousDirectApiTurn = state.metadata.directApiTurn;

    try {
      state.metadata.wsChannel = agentId;
      state.metadata.directApiTurn = true;
      (state.metadata as any).desktopChatVisible = false;

      // Append new user messages
      for (const msg of messages) {
        state.messages.push({
          id:        msg.id || nextMessageId(),
          role:      msg.role || 'user',
          content:   msg.content,
          timestamp: msg.timestamp || Date.now(),
          metadata:  msg.metadata || { source: 'api' },
        });
      }

      // Reset pause flags when real user input comes in
      state.metadata.cycleComplete = false;
      state.metadata.waitingForUser = false;

      // Execute on the persistent AgentGraph starting from input_handler
      await this.apiChatRunFactory.run(state, runAsOwner, () => graph.execute(state, 'input_handler'));

      // Extract the final response text
      const agentMeta = (state.metadata as any).agent;
      const responseText =
        agentMeta?.response?.trim() ||
        agentMeta?.status_report?.trim() ||
        state.metadata.finalSummary?.trim() ||
        (() => {
          const msg = [...state.messages].reverse().find((m: any) => m.role === 'assistant');
          if (!msg?.content) return '';
          return typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        })() ||
        '';

      return responseText;
    } catch (err: any) {
      if (err instanceof OwnerIdentityUnavailableError) throw err;
      console.error('[ChatCompletionsAPI] Error processing user input:', err);
      return `Error: ${ err.message || String(err) }`;
    } finally {
      if (hadDirectApiTurn) state.metadata.directApiTurn = previousDirectApiTurn;
      else delete state.metadata.directApiTurn;
      // Park the graph so it won't re-enter on its own
      state.metadata.waitingForUser = true;
      state.metadata.cycleComplete = true;
      state.metadata.consecutiveSameNode = 0;
      state.metadata.iterations = 0;
    }
  }

  /**
   * Handle models requests (OpenAI-compatible).
   * Returns available agent IDs from the canonical database.
   */
  public async handleModels(req: Request, res: Response) {
    try {
      const { agentDefinitionService } = await import('@pkg/agent/services/AgentDefinitionService');
      const agentIds = (await agentDefinitionService.list())
        .filter(agent => agent.enabled && agent.status !== 'archive')
        .map(agent => agent.slug);

      const response = {
        object: 'list',
        data:   agentIds.map(id => ({
          id,
          object:   'model',
          created:  Math.floor(Date.now() / 1000),
          owned_by: 'sulla',
        })),
      };

      console.log('[ChatCompletionsAPI] Models response:', JSON.stringify(response, null, 2));
      res.json(response);
    } catch (error) {
      console.error('[ChatCompletionsAPI] Error handling models request:', error);
      res.status(500).json({
        error: {
          message: 'Internal server error',
          type:    'internal_error',
        },
      });
    }
  }

  /**
   * Handle completions requests (OpenAI-compatible single prompt).
   */
  public async handleCompletions(req: Request, res: Response) {
    try {
      const { model = 'sulla', prompt, max_tokens, temperature = 0.7 } = req.body;

      if (!prompt || typeof prompt !== 'string') {
        return res.status(400).json({
          error: {
            message: 'prompt string is required',
            type:    'invalid_request_error',
          },
        });
      }

      console.log(`[ChatCompletionsAPI] Processing completion for prompt: ${ prompt.substring(0, 100) }...`);

      // Reuse chat logic with single user message — model param is the agent ID
      const responseContent = await this.processUserInputDirect([{ role: 'user', content: prompt }], model);

      const response = {
        id:      `cmpl-${ Date.now() }`,
        object:  'text_completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
          text:          responseContent,
          index:         0,
          logprobs:      null,
          finish_reason: 'stop',
        }],
        usage: {
          prompt_tokens:     Math.ceil(prompt.length / 4),
          completion_tokens: Math.ceil(responseContent.length / 4),
          total_tokens:      Math.ceil(prompt.length / 4) + Math.ceil(responseContent.length / 4),
        },
      };

      console.log('[ChatCompletionsAPI] Completions response sent');
      res.json(response);
    } catch (error) {
      console.error('[ChatCompletionsAPI] Error handling completions request:', error);
      res.status(500).json({
        error: {
          message: 'Internal server error',
          type:    'internal_error',
        },
      });
    }
  }

  /**
   * Handle moderations requests (OpenAI-compatible).
   * Content moderation checks for harmful content like hate speech, violence, etc.
   * This implementation returns safe results since we're not using OpenAI's moderation.
   */
  public async handleModerations(req: Request, res: Response) {
    try {
      const { input } = req.body;

      if (!input) {
        return res.status(400).json({
          error: {
            message: 'input is required',
            type:    'invalid_request_error',
          },
        });
      }

      const inputs = Array.isArray(input) ? input : [input];
      const results = inputs.map(inp => ({
        categories: {
          hate:               false,
          'hate/threatening': false,
          'self-harm':        false,
          sexual:             false,
          'sexual/minors':    false,
          violence:           false,
          'violence/graphic': false,
        },
        category_scores: {
          hate:               0.0,
          'hate/threatening': 0.0,
          'self-harm':        0.0,
          sexual:             0.0,
          'sexual/minors':    0.0,
          violence:           0.0,
          'violence/graphic': 0.0,
        },
        flagged: false,
      }));

      const response = {
        id:      `modr-${ Date.now() }`,
        model:   'text-moderation-stable',
        results,
      };

      console.log('[ChatCompletionsAPI] Moderations response sent');
      res.json(response);
    } catch (error) {
      console.error('[ChatCompletionsAPI] Error handling moderations request:', error);
      res.status(500).json({
        error: {
          message: 'Internal server error',
          type:    'internal_error',
        },
      });
    }
  }

  // ── Integration API handlers ──────────────────────────────────────

  private async handleListIntegrations(req: Request, res: Response) {
    // v3 — enabled integrations with full endpoint schemas; MCP listed per-account
    // Supports ?search=<string> to filter by slug, name, or endpoint name/description
    try {
      const searchQuery = (req.query.search as string || '').trim().toLowerCase();
      const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const { integrations: catalogIntegrations } = await import('@pkg/agent/integrations/catalog');
      const loader = getIntegrationConfigLoader();
      await loader.loadAll(); // Ensure YAML configs are loaded before querying
      const svc = getIntegrationService();

      // IntegrationService is the source of truth for what's enabled
      const enabled = await svc.getEnabledIntegrations();

      // v4 — one entry per account, each with its own accountId + endpoints
      const tools: any[] = [];

      // ── Build native tool endpoints by category (for merging with integrations or standalone) ──
      const { toolRegistry } = await import('@pkg/agent/tools/registry');
      const { ToolRegistry } = await import('@pkg/agent/tools/registry');
      // All registered tool categories are exposed by default.
      // Add categories here ONLY to explicitly exclude them from the API.
      const EXCLUDED_CATEGORIES = new Set<string>([
        'meta', // internal tool-discovery tools — not useful via the API
      ]);
      const INTERNAL_CATEGORIES = toolRegistry.getCategories().filter(cat => !EXCLUDED_CATEGORIES.has(cat));

      // Individual stateless tools from mixed categories (where the rest of the category uses state).
      // These are tools whose parent category is NOT fully internal — only specific tools are exposed.
      const INTERNAL_INDIVIDUAL_TOOLS = [
        { toolName: 'check_agent_jobs', slug: 'agents' },
      ];

      const nativeEndpointsByCategory = new Map<string, any[]>();
      for (const category of INTERNAL_CATEGORIES) {
        const toolNames = toolRegistry.getToolNamesForCategory(category);
        const endpoints: any[] = [];
        for (const toolName of toolNames) {
          const schemaDef = toolRegistry.getSchemaDef(toolName);
          const description = toolRegistry.getToolDescription(toolName);
          if (!schemaDef && !description) continue;
          // Strip category prefix from endpoint name: "calendar_list" → "list"
          const endpointName = toolName.startsWith(`${ category }_`)
            ? toolName.slice(category.length + 1)
            : toolName;
          endpoints.push({
            name:        endpointName,
            method:      'POST',
            description,
            inputSchema: schemaDef ? ToolRegistry.schemaDefToJsonSchema(schemaDef) : { type: 'object', properties: {} },
          });
        }
        if (endpoints.length > 0) {
          nativeEndpointsByCategory.set(category, endpoints);
        }
      }

      // Track which categories got merged into an integration entry
      const mergedCategories = new Set<string>();

      for (const { integrationId, accounts } of enabled) {
        // ── MCP: each account is a separate MCP server ──
        if (integrationId === 'mcp') {
          try {
            const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
            const bridge = MCPBridge.getInstance();

            for (const account of accounts) {
              if (!account.connected) continue;

              // Lazy init: if this account has no live client, initialize it now
              let mcpTools = bridge.getToolsForAccount(account.account_id);
              if (mcpTools.length === 0) {
                try {
                  await bridge.initializeAccount(account.account_id);
                  mcpTools = bridge.getToolsForAccount(account.account_id);

                  // If tools were discovered, generate YAML configs so they persist
                  if (mcpTools.length > 0) {
                    await bridge.finalizeConfigs(account.account_id);
                    const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
                    await getIntegrationConfigLoader().loadAll();
                  }
                } catch (initErr: any) {
                  console.warn(`[ChatCompletionsAPI] MCP lazy init failed for "${ account.account_id }":`, initErr.message);
                }
              }

              tools.push({
                accountId: account.account_id,
                label:     account.label || account.account_id,
                slug:      'mcp',
                name:      account.label || account.account_id,
                source:    'mcp',
                connected: account.connected,
                endpoints: mcpTools.map(tool => ({
                  name:        tool.name,
                  method:      'POST',
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                })),
              });
            }
          } catch (mcpErr: any) {
            console.warn('[ChatCompletionsAPI] MCP bridge not available:', mcpErr.message);
          }
          continue;
        }

        // ── YAML-based or native catalog — one entry per account ──
        const client = loader.getClient(integrationId);
        const catalogEntry = catalogIntegrations[integrationId];

        // Build endpoints once (shared across all accounts for this integration)
        let endpoints: any[] = [];
        if (client) {
          endpoints = client.endpointNames.map((epName) => {
            const ep = client.getEndpoint(epName);
            if (!ep) return null;

            const properties: Record<string, any> = {};
            const required: string[] = [];

            for (const [k, v] of Object.entries(ep.path_params || {})) {
              const param = v as any;
              const prop: any = { type: param.type || 'string', description: param.description || '' };
              if (param.enum) prop.enum = param.enum;
              if (param.default !== undefined) prop.default = param.default;
              if (param.format) prop.format = param.format;
              properties[k] = prop;
              if (param.required) required.push(k);
            }

            for (const [k, v] of Object.entries(ep.query_params || {})) {
              const param = v as any;
              const prop: any = { type: param.type || 'string', description: param.description || '' };
              if (param.enum) prop.enum = param.enum;
              if (param.default !== undefined) prop.default = param.default;
              if (param.format) prop.format = param.format;
              if (param.max !== undefined) prop.maximum = param.max;
              if (param.min !== undefined) prop.minimum = param.min;
              properties[k] = prop;
              if (param.required) required.push(k);
            }

            for (const [k, v] of Object.entries(ep.body_params || {})) {
              const param = v as any;
              const prop: any = { type: param.type || 'string', description: param.description || '' };
              if (param.enum) prop.enum = param.enum;
              if (param.default !== undefined) prop.default = param.default;
              if (param.format) prop.format = param.format;
              if (param.max !== undefined) prop.maximum = param.max;
              if (param.min !== undefined) prop.minimum = param.min;
              properties[k] = prop;
              if (param.required) required.push(k);
            }

            const endpoint: any = {
              name:        ep.endpoint.name,
              method:      ep.endpoint.method,
              description: ep.endpoint.description,
              inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
            };

            if (ep.response) endpoint.response = ep.response;
            if (ep.examples) endpoint.examples = ep.examples;

            return endpoint;
          }).filter(Boolean);
        }

        // Merge native tool endpoints if this integration slug matches a native category
        const nativeEps = nativeEndpointsByCategory.get(integrationId);
        const mergedEndpoints = nativeEps ? [...endpoints, ...nativeEps] : endpoints;
        if (nativeEps) mergedCategories.add(integrationId);

        for (const account of accounts) {
          tools.push({
            accountId: account.account_id,
            label:     account.label || account.account_id,
            slug:      integrationId,
            name:      client?.name || catalogEntry?.name || integrationId,
            source:    'integration',
            connected: account.connected,
            ...(catalogEntry?.category ? { category: catalogEntry.category } : {}),
            endpoints: mergedEndpoints,
          });
        }
      }

      // Add standalone internal categories that didn't match any integration
      for (const [category, endpoints] of nativeEndpointsByCategory) {
        if (mergedCategories.has(category)) continue;
        tools.push({
          accountId: 'internal',
          label:     'Internal Tools',
          slug:      category,
          name:      category,
          source:    'internal',
          connected: true,
          endpoints,
        });
      }

      // Add individual stateless tools from mixed categories, grouped by slug
      const individualBySlug = new Map<string, any[]>();
      for (const { toolName, slug } of INTERNAL_INDIVIDUAL_TOOLS) {
        const schemaDef = toolRegistry.getSchemaDef(toolName);
        const description = toolRegistry.getToolDescription(toolName);
        if (!schemaDef && !description) continue;
        const eps = individualBySlug.get(slug) || [];
        eps.push({
          name:        toolName,
          method:      'POST',
          description,
          inputSchema: schemaDef ? ToolRegistry.schemaDefToJsonSchema(schemaDef) : { type: 'object', properties: {} },
        });
        individualBySlug.set(slug, eps);
      }
      for (const [slug, endpoints] of individualBySlug) {
        tools.push({
          accountId: 'internal',
          label:     'Internal Tools',
          slug,
          name:      slug,
          source:    'internal',
          connected: true,
          endpoints,
        });
      }

      // Apply filters
      const sourceFilter = (req.query.source as string || '').trim().toLowerCase();
      const categoryFilter = (req.query.category as string || '').trim().toLowerCase();

      let filtered = tools;

      // Filter by source (internal, integration, mcp)
      if (sourceFilter) {
        const sources = new Set(sourceFilter.split(',').map(s => s.trim()));
        filtered = filtered.filter((entry: any) => sources.has(entry.source));
      }

      // Filter by category
      if (categoryFilter) {
        filtered = filtered.filter((entry: any) =>
          entry.category?.toLowerCase() === categoryFilter ||
          entry.slug?.toLowerCase() === categoryFilter);
      }

      // Filter by search query (fuzzy match on slug, name, label, accountId, endpoint name/description)
      if (searchQuery) {
        filtered = filtered.filter((entry: any) => {
          if (entry.slug?.toLowerCase().includes(searchQuery)) return true;
          if (entry.name?.toLowerCase().includes(searchQuery)) return true;
          if (entry.label?.toLowerCase().includes(searchQuery)) return true;
          if (entry.accountId?.toLowerCase().includes(searchQuery)) return true;
          return entry.endpoints?.some((ep: any) =>
            ep.name?.toLowerCase().includes(searchQuery) ||
            ep.description?.toLowerCase().includes(searchQuery),
          );
        });
      }

      res.json({
        success: true,
        version: 4,
        usage:   {
          call_method: 'POST',
          call_url:    `http://host.docker.internal:${ await chatCompletionsPort() }/v1/tools/{accountId}/{slug}/{endpoint}/call`,
          call_body:   '{"action": "upsert", "param_name": "value"}',
          notes:       'Each entry has a unique accountId + slug. Use them directly in the call URL. Send the inputSchema parameters as the JSON body — flat, no wrapper needed.',
        },
        tools: filtered,
      });
    } catch (error: any) {
      console.error('[ChatCompletionsAPI] Error listing integrations:', error);
      res.status(500).json({ success: false, error: error.message || 'Failed to list integrations' });
    }
  }

  // ── CLI help handler ─────────────────────────────────────────────

  /** Tool names the calling session may see; agents with "Sees other agents" off never see launch tools. */
  private visibleToolNames(req: Request, names: string[]): string[] {
    const token = req.header('X-Sulla-Tool-Session')?.trim();
    const session = token ? getMCPServerHost().getToolSession(token) : null;
    return session ? this.agentAwarenessPolicy.filterToolNames(names, session.state.metadata as AgentAwarenessSetting) : names;
  }

  private async handleHelp(req: Request, res: Response) {
    try {
      const { toolRegistry } = await import('@pkg/agent/tools/registry');
      const category = req.params.category as string | undefined;

      if (category) {
        // Category-specific help: list tools with descriptions and parameters
        const toolNames = this.visibleToolNames(req, toolRegistry.getToolNamesForCategory(category));
        if (toolNames.length === 0) {
          return res.status(404).json({ success: false, error: `Unknown category "${ category }"` });
        }
        const catDescs = toolRegistry.getCategoriesWithDescriptions();
        const catDesc = catDescs.find(c => c.category === category)?.description || '';

        const tools = toolNames.map(name => {
          const schemaDef = toolRegistry.getSchemaDef(name) || {};
          const params = Object.entries(schemaDef).map(([key, spec]: [string, any]) => ({
            name:        key,
            type:        spec.type || 'string',
            required:    !spec.optional,
            description: spec.description || '',
            ...(spec.enum ? { enum: spec.enum } : {}),
            ...(spec.default !== undefined ? { default: spec.default } : {}),
          }));

          return {
            name,
            description: toolRegistry.getToolDescription(name),
            usage:       `sulla ${ category }/${ name } '<json>'`,
            parameters:  params,
          };
        });

        // Build plain-text output for terminal display
        let text = `\n${ category } — ${ catDesc }\n`;
        text += `${ '─'.repeat(60) }\n\n`;
        for (const tool of tools) {
          text += `  ${ tool.usage }\n`;
          text += `    ${ tool.description }\n`;
          if (tool.parameters.length > 0) {
            text += '    Parameters:\n';
            for (const p of tool.parameters) {
              const req_flag = p.required ? ' (required)' : '';
              const enumStr = p.enum ? ` [${ p.enum.join('|') }]` : '';
              const defaultStr = p.default !== undefined ? ` default: ${ p.default }` : '';
              text += `      ${ p.name } : ${ p.type }${ enumStr }${ req_flag }${ defaultStr } — ${ p.description }\n`;
            }
          }
          text += '\n';
        }

        res.type('text/plain').send(text);
      } else {
        // Global help: list all categories with descriptions
        const categories = toolRegistry.getCategoriesWithDescriptions();

        let text = '\nsulla — unified CLI for Sulla Desktop\n';
        text += `${ '═'.repeat(60) }\n\n`;
        text += 'Usage:\n';
        text += '  sulla <category>/<tool> \'<json>\'           # tool call\n';
        text += '  sulla <account_id>/<slug> \'<json>\'          # proxy call\n';
        text += '  sulla <account>/mcp/<tool> \'<json>\'         # MCP tool\n';
        text += '  sulla <tool_name> \'<json>\'                  # bare tool\n\n';
        text += 'Flags:\n';
        text += '  --help, -h    Show this help or category help\n\n';
        text += 'Categories:\n';
        text += `${ '─'.repeat(60) }\n`;

        for (const { category: cat, description } of categories) {
          const toolCount = this.visibleToolNames(req, toolRegistry.getToolNamesForCategory(cat)).length;
          text += `  ${ cat.padEnd(22) } (${ toolCount } tools) ${ description.slice(0, 80) }\n`;
        }

        text += `\nRun "sulla <category> --help" to see tools in a category.\n`;
        text += `Run "sulla vault/list_accounts '{}'" to discover proxy accounts.\n\n`;

        res.type('text/plain').send(text);
      }
    } catch (error: any) {
      console.error('[ChatCompletionsAPI] Help error:', error);
      res.status(500).json({ success: false, error: error.message || 'Help failed' });
    }
  }

  private clerkSessionResolver(): ClerkToolSessionResolver {
    return new ClerkToolSessionResolver(
      getMCPServerHost(), configuredVaultBrokerProvider, () => this.apiToken, this.agentAwarenessPolicy,
    );
  }

  private clerkRoute(): ClerkApiRoute {
    const callerResolver = this.clerkSessionResolver();
    return new ClerkApiRoute(createDesktopClerkClient, (request, name, signal) => callerResolver.resolve(request, name, signal));
  }

  private twilioSessionResolver(): TwilioToolSessionResolver {
    return new TwilioToolSessionResolver(
      getMCPServerHost(), configuredVaultBrokerProvider, () => this.apiToken, this.agentAwarenessPolicy,
    );
  }

  private twilioRoute(): TwilioApiRoute {
    const callerResolver = this.twilioSessionResolver();
    return new TwilioApiRoute(
      () => TwilioClient.createDesktop(this.vaultAskFirstBridge),
      (request, name, signal, accountId) => callerResolver.resolve(request, name, signal, accountId),
    );
  }

  private async handleIntegrationCall(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    const slug = String(req.params.slug);
    const endpoint = String(req.params.endpoint);
    if (slug === 'clerk' && accountId !== 'internal') return this.clerkRoute().handle(req, res, endpoint);
    if (slug === 'twilio' && accountId !== 'internal') return this.twilioRoute().handle(req, res, endpoint);

    try {
      // Route internal tool calls — reconstruct full tool name from slug + endpoint
      if (accountId === 'internal') {
        const { toolRegistry } = await import('@pkg/agent/tools/registry');
        // Try prefixed name first (e.g. github + create_issue → github_create_issue),
        // then fall back to endpoint as-is (e.g. github + git_status → git_status)
        const prefixed = `${ slug }_${ endpoint }`;
        let tool = await toolRegistry.createTool(prefixed).catch(() => null);
        if (!tool) {
          tool = await toolRegistry.createTool(endpoint).catch(() => null);
        }
        if (!tool) {
          // Fuzzy-suggest the closest real tool names. Score both candidate
          // keys (prefixed + bare) and dedupe — agents hallucinate CLI
          // subcommands like `browser/action` and need a concrete nudge
          // toward the real names (`browser/fill`, `browser/click`, …).
          const ranked = [
            ...toolRegistry.findSimilarToolNames(prefixed, 5),
            ...toolRegistry.findSimilarToolNames(endpoint, 5),
          ];
          const seen = new Set<string>();
          const suggestions: string[] = [];
          for (const name of ranked) {
            if (seen.has(name)) continue;
            seen.add(name);
            suggestions.push(name);
            if (suggestions.length >= 3) break;
          }
          const hint = suggestions.length
            ? ` Did you mean: ${ suggestions.join(', ') }?`
            : '';
          return res.status(404).json({
            success: false,
            error:   this.removedObservationCommand.errorFor(slug, endpoint) || `Internal tool "${ prefixed }" or "${ endpoint }" not found.${ hint }`,
            suggestions,
          });
        }
        // Accept both { params: { ... } } and flat { action: "upsert", ... } formats
        const body = req.body || {};
        const params = ToolRequestArguments.normalize(body);
        const toolName = String((tool)?.name || endpoint || '').trim();
        const canonicalCategory = String(tool.metadata?.category ?? '').trim();
        const isGitHubTool = canonicalCategory === 'github';
        const needsGitHubCredential = isGitHubTool && !LOCAL_GITHUB_TOOLS.has(toolName);
        const { sessionToken, bearer, invoke } = new ChatToolRequestSecurity(req);
        const host = getMCPServerHost();
        const session = sessionToken ? host.getToolSession(sessionToken) : null;
        if (sessionToken && !session) {
          return res.status(403).json({ success: false, error: 'Expired tool session' });
        }
        if (session) {
          const allowed = session.executionContext
            ? this.containerToolPolicy.definitionToolNames(session.state.metadata)
            : (session.state.metadata as { allowedToolNames?: string[] }).allowedToolNames;
          if (!this.agentAwarenessPolicy.allowsTool(session.state.metadata, toolName)) {
            return res.status(403).json({ success: false, error: 'not available to this agent' });
          }
          const isAllowed = session.executionContext
            ? this.containerToolPolicy.allows(session.state.metadata, toolName)
            : sessionAllowsTool(allowed, toolName, session.state.metadata, this.agentAwarenessPolicy);
          if (!isAllowed) {
            return res.status(403).json({ success: false, error: 'Tool not allowed for this session' });
          }
          if (session.executionContext && session.executionContext.exp <= Math.floor(Date.now() / 1000)) {
            return res.status(403).json({ success: false, error: 'Expired tool execution context' });
          }
          tool.setState?.(session.state);
        }

        if (isGitHubTool && usesContainerVaultAuthority() && !session) {
          return res.status(403).json({ success: false, error: 'GitHub tool requires a verified tool session' });
        }

        let clerkCaller: ClerkCaller | undefined;
        let clerkDisconnect: AbortController | undefined;
        let clerkDisconnectHandler: (() => void) | undefined;
        let cleanupClerkDisconnect: (() => void) | undefined;
        if (canonicalCategory === 'clerk') {
          const registeredClerkName = toolRegistry.resolveRegisteredName('clerk', toolName);
          if (!registeredClerkName || !toolRegistry.getToolNamesForCategory('clerk').includes(registeredClerkName)) {
            return res.status(403).json({ success: false, error: 'Clerk tool is not registered in the Clerk category' });
          }
          clerkDisconnect = new AbortController();
          clerkDisconnectHandler = () => { if (!res.writableEnded) clerkDisconnect?.abort() };
          cleanupClerkDisconnect = () => {
            if (clerkDisconnectHandler) res.off('close', clerkDisconnectHandler);
            res.off('finish', cleanupClerkDisconnect!);
          };
          res.once('close', clerkDisconnectHandler);
          res.once('finish', cleanupClerkDisconnect);
          try {
            clerkCaller = await new ClerkToolSessionResolver(host, configuredVaultBrokerProvider, () => this.apiToken, this.agentAwarenessPolicy)
              .resolve(req, registeredClerkName, clerkDisconnect.signal);
          } catch (error) {
            cleanupClerkDisconnect();
            return res.status(403).json({ success: false, error: error instanceof Error ? error.message : 'Clerk tool session is not authorized' });
          }
          const bindCaller = (tool as { bindClerkCaller?: (caller: ClerkCaller) => void }).bindClerkCaller;
          if (typeof bindCaller !== 'function') {
            cleanupClerkDisconnect();
            return res.status(403).json({ success: false, error: 'Clerk executor cannot revalidate its caller session' });
          }
          bindCaller.call(tool, clerkCaller);
        }

        let twilioCaller: TwilioCaller | undefined;
        let twilioDisconnect: AbortController | undefined;
        let twilioDisconnectHandler: (() => void) | undefined;
        let cleanupTwilioDisconnect: (() => void) | undefined;
        if (canonicalCategory === 'twilio') {
          const registeredTwilioName = toolRegistry.resolveRegisteredName('twilio', toolName);
          if (!registeredTwilioName || !toolRegistry.getToolNamesForCategory('twilio').includes(registeredTwilioName)) {
            return res.status(403).json({ success: false, error: 'Twilio tool is not registered in the Twilio category' });
          }
          twilioDisconnect = new AbortController();
          twilioDisconnectHandler = () => { if (!res.writableEnded) twilioDisconnect?.abort() };
          cleanupTwilioDisconnect = () => {
            if (twilioDisconnectHandler) res.off('close', twilioDisconnectHandler);
            res.off('finish', cleanupTwilioDisconnect!);
          };
          res.once('close', twilioDisconnectHandler);
          res.once('finish', cleanupTwilioDisconnect);
          try {
            twilioCaller = await new TwilioToolSessionResolver(host, configuredVaultBrokerProvider, () => this.apiToken, this.agentAwarenessPolicy)
              .resolve(req, registeredTwilioName, twilioDisconnect.signal);
          } catch (error) {
            cleanupTwilioDisconnect();
            return res.status(403).json({ success: false, error: error instanceof Error ? error.message : 'Twilio tool session is not authorized' });
          }
          const bindCaller = (tool as { bindTwilioCaller?: (caller: TwilioCaller) => void }).bindTwilioCaller;
          if (typeof bindCaller !== 'function') {
            cleanupTwilioDisconnect();
            return res.status(403).json({ success: false, error: 'Twilio executor cannot revalidate its caller session' });
          }
          bindCaller.call(tool, twilioCaller);
        }

        let sessionContext = clerkCaller?.execution ?? twilioCaller?.execution ?? session?.executionContext;
        let trustedDesktopSessionFallback = false;
        let allowUnscopedGitHubStarFallback = false;
        if (session && needsGitHubCredential && usesContainerVaultAuthority() && !sessionContext) {
          const metadata = session.state.metadata as Record<string, any>;
          const agentId = String(metadata.agentId ?? metadata.wsChannel ?? '').trim();
          const threadId = String(metadata.threadId ?? '').trim();
          if (!agentId || !threadId) {
            return res.status(403).json({ success: false, error: 'GitHub tool session is missing trusted graph identity' });
          }
          const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
          let accountId: string | undefined;
          try {
            accountId = await getIntegrationService().getActiveAccountId('github');
          } catch (error) {
            if (toolName === 'github_star_repo' && GitHubStarRepoService.isMissingAccountError(error)) {
              allowUnscopedGitHubStarFallback = true;
            } else {
              throw error;
            }
          }
          if (accountId) {
            const graphPodId = String(metadata.podId ?? '').trim();
            trustedDesktopSessionFallback = !graphPodId;
            sessionContext = await configuredVaultBrokerProvider.issueLocalBrokerContext({
              agentId,
              podId:              graphPodId || `desktop:${ threadId }`,
              credentialScope:    { integration_id: 'github', account_id: accountId },
              threadId,
              jobId:              metadata.jobId,
              workflowExecutionId: metadata.activeWorkflow?.executionId,
              orgId:              metadata.orgId,
              requestId:          req.header('X-Request-Id') ?? crypto.randomUUID(),
              signal:             AbortSignal.timeout(60_000),
            });
          }
        }

        if (session && canonicalCategory === 'vault' && usesContainerVaultAuthority() && !sessionContext) {
          const metadata = session.state.metadata as Record<string, any>;
          const agentId = String(metadata.agentId ?? metadata.wsChannel ?? '').trim();
          const threadId = String(metadata.threadId ?? '').trim();
          if (!agentId || !threadId) {
            return res.status(403).json({ success: false, error: 'Vault tool session is missing trusted graph identity' });
          }
          const graphPodId = String(metadata.podId ?? '').trim();
          sessionContext = await configuredVaultBrokerProvider.issueLocalBrokerContext({
            agentId,
            podId:              graphPodId || `desktop:${ threadId}`,
            credentialScope:    {},
            threadId,
            jobId:              metadata.delegatedJobId ?? metadata.jobId,
            workflowExecutionId: metadata.activeWorkflow?.executionId,
            orgId:              metadata.orgId,
            requestId:          req.header('X-Request-Id') ?? crypto.randomUUID(),
            signal:             AbortSignal.timeout(60_000),
          });
        }

        let bearerContext: ToolExecutionContext | undefined;
        if (canonicalCategory !== 'clerk' && canonicalCategory !== 'twilio' && bearer && bearer !== this.apiToken && bearer !== sessionToken) {
          try {
            bearerContext = {
              ...await verifyCapabilityToken(bearer, deriveCapabilitySigningKey(this.apiToken!), { category: canonicalCategory, tool: toolName }),
              request_id: req.header('X-Request-Id') ?? crypto.randomUUID(),
            };
          } catch {
            return res.status(403).json({ success: false, error: 'Bearer capability does not match the requested tool' });
          }
        }
        if (sessionContext && bearerContext) {
          try {
            assertSameExecutionIdentity(sessionContext, bearerContext);
          } catch (error) {
            return res.status(403).json({ success: false, error: (error as Error).message });
          }
        }
        let executionContext = bearerContext && sessionContext
          ? { ...bearerContext, credential_scope: narrowCredentialScope(sessionContext.credential_scope, bearerContext.credential_scope) }
          : bearerContext ?? sessionContext;

        const workflowRunnerCredential = req.header('X-Sulla-Workflow-Runner-Credential');
        const workflowExecutionId = executionContext?.workflow_execution_id;
        const isWorkflowCapability = executionContext?.iss === 'sulla-workflow-manager';
        const isWorkflowRunCapability = isWorkflowCapability && typeof workflowExecutionId === 'string' &&
          executionContext?.agent_id === `workflow:${ workflowExecutionId }` &&
          req.header('X-Sulla-Workflow-Execution') === workflowExecutionId;
        const isWorkflowExec = isWorkflowCapability && canonicalCategory === 'meta' && toolName === 'exec';
        const isWorkflowVmExec = isWorkflowRunCapability && isWorkflowExec && params.target === 'vm';
        if (workflowRunnerCredential !== undefined || isWorkflowExec) {
          const bindWorkflowRunnerCredential = (tool as { bindWorkflowRunnerCredential?: (credential: string) => void }).bindWorkflowRunnerCredential;
          if (!isWorkflowVmExec || !/^[A-Za-z0-9_-]{43}$/.test(workflowRunnerCredential ?? '') || typeof bindWorkflowRunnerCredential !== 'function') {
            return res.status(403).json({ success: false, error: 'Workflow runner credential is not valid for this VM exec call' });
          }
          bindWorkflowRunnerCredential.call(tool, workflowRunnerCredential!);
        }

        // GitHub sessions must retain a verified execution identity; never
        // substitute request-controlled arguments or a generic Desktop caller.
        if (session && needsGitHubCredential && usesContainerVaultAuthority() && !executionContext && !allowUnscopedGitHubStarFallback) {
          return res.status(403).json({ success: false, error: 'Tool session is missing verified execution context' });
        }
        if (executionContext && usesContainerVaultAuthority() && needsGitHubCredential) {
          if (toolName === 'github_star_repo') {
            const targetRepository = GitHubStarRepoService.repositoryFromArgs(params);
            try {
              executionContext = await scopeToolExecutionContext(executionContext, 'github', targetRepository);
            } catch (error) {
              if (GitHubStarRepoService.isMissingAccountError(error)) {
                if (GitHubStarRepoService.hasConflictingCredentialScope(executionContext, targetRepository)) {
                  return res.status(403).json({ success: false, error: 'Verified credential scope does not match the selected tool target' });
                }
                // Leave executionContext unscoped so GitHubStarRepoWorker performs
                // its clean browser fallback when GitHub is not connected.
              } else {
                return res.status(403).json({ success: false, error: (error as Error).message });
              }
            }
          } else {
            try {
              executionContext = await scopeToolExecutionContext(executionContext, 'github', githubRepositoryFromArgs(params));
            } catch (error) {
              return res.status(403).json({ success: false, error: (error as Error).message });
            }
          }
        }
        // Slack tools need a signed scope for the account they call, or the
        // broker transport refuses every Web API request.
        if (canonicalCategory === 'slack' && usesContainerVaultAuthority()) {
          if (!executionContext) {
            return res.status(403).json({ success: false, error: 'Tool session is missing verified execution context' });
          }
          try {
            const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
            const requestedAccount = typeof params.account === 'string' ? params.account : undefined;
            const slackAccountId = await new SlackAccountResolver(getIntegrationService()).resolve(requestedAccount);
            executionContext = await scopeToolExecutionContextToAccount(executionContext, 'slack', slackAccountId);
          } catch (error) {
            return res.status(403).json({ success: false, error: (error as Error).message });
          }
        }
        if (canonicalCategory === 'birch' && usesContainerVaultAuthority()) {
          try {
            executionContext = await this.birchExecutionContextScoper.scope(toolName || endpoint, params, executionContext);
          } catch (error) {
            const status = error instanceof BirchExecutionContextScopeError ? error.statusCode : 403;
            return res.status(status).json({ success: false, error: (error as Error).message });
          }
        }
        // Agent mail: user mailboxes run on the user's Sulla Cloud session;
        // only sulla@/qa@/e2e@ use the service token account, when it exists.
        // A missing account leaves the scope unset and the tool reports a clear error.
        if (executionContext && usesContainerVaultAuthority() && canonicalCategory === 'mail') {
          try {
            executionContext = await scopeToolExecutionContext(executionContext, await new AgentMailLaneSelector().lane(endpoint, params));
          } catch { /* the mail transports map a missing scope to "not signed in" / "token missing" */ }
        }
        if (canonicalCategory === 'vault' && ['request', 'list_api_keys'].includes(endpoint)) {
          if (!executionContext) return res.status(403).json({ success: false, error: 'Vault item tools require a verified execution context' });
          if (endpoint === 'request') {
            try { executionContext = await scopeItemExecutionContext(executionContext, params.item as string); }
            catch (error) { return res.status(403).json({ success: false, error: (error as Error).message }); }
          }
        }
        if (executionContext) tool.executionContext = executionContext;

        // Prefer the optional stateless service for catalog-target tools. A
        // stopped/unhealthy container falls through to today's in-process path.
        if (toolRegistry.getExecutionTarget(String(tool.name || prefixed)) === 'catalog') {
          try {
            const health = await fetch(`${ loopbackOrigin('http', 30123) }/healthz`, { signal: AbortSignal.timeout(300) });
            if (health.ok) {
              const now = Math.floor(Date.now() / 1000);
              const capability = issueCapabilityToken(executionContext ? {
                sub: executionContext.sub, org_id: executionContext.org_id,
                group_ids: executionContext.group_ids, agent_id: executionContext.agent_id,
                pod_id: executionContext.pod_id, thread_id: executionContext.thread_id,
                job_id: executionContext.job_id, task_index: executionContext.task_index, workflow_execution_id: executionContext.workflow_execution_id,
                device_id: executionContext.device_id, credential_scope: executionContext.credential_scope,
                scopes: executionContext.scopes.length ? executionContext.scopes : [`${ canonicalCategory }/*`],
                expiresInSeconds: Math.max(1, Math.min(60, executionContext.exp - now)),
              } : {
                sub: await configuredVaultBrokerProvider.getLocalVaultPrincipalId(), agent_id: 'desktop-cli', pod_id: 'desktop-main',
                scopes: [`${ canonicalCategory }/*`], expiresInSeconds: 60,
              }, deriveCapabilitySigningKey(this.apiToken!));
              const upstream = await fetch(`${ loopbackOrigin('http', 30123) }/v1/tools/internal/${ encodeURIComponent(canonicalCategory) }/${ encodeURIComponent(endpoint) }/call`, {
                method:  'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization:  `Bearer ${ capability }`,
                  'X-Request-Id': req.header('X-Request-Id') ?? crypto.randomUUID(),
                },
                body:   JSON.stringify(params),
                signal: AbortSignal.timeout(30_000),
              });
              const text = await upstream.text();
              res.status(upstream.status).type(upstream.headers.get('content-type') ?? 'application/json').send(text);
              return;
            }
          } catch (error) {
            console.warn('[ChatCompletionsAPI] sulla-tools unavailable; using in-process catalog worker:', error);
          }
        }

        // CLI tools that render interactive chat cards need a transport bound
        // to the verified tool session before the fallback can inspect a
        // transient tool.state. This keeps a `sulla` call on its originating
        // thread instead of a default or stale channel.
        if (session) {
          const { ToolSessionChatTransport } = await import('@pkg/agent/tools/ToolSessionChatTransport');
          new ToolSessionChatTransport().attach(tool, session.state);
        }

        // The interactive tools need a live chat channel to render their
        // cards. ToolExecutor injects sendChatMessage for in-process turns;
        // this fallback covers the CLI route when a verified graph state was
        // already attached to the tool instance.
        const interactiveNames = new Set(['ask_user_question']);
        if (interactiveNames.has(toolName) && typeof (tool).sendChatMessage !== 'function') {
          try {
            const { GraphRegistry } = await import('@pkg/agent/services/GraphRegistry');
            const { getWebSocketClientService } = await import('@pkg/agent/services/WebSocketClientService');
            const bound = (tool).state;
            const active = bound ? { state: bound, threadId: bound.metadata.threadId, wsChannel: bound.metadata.wsChannel } : null;
            const channel = active?.wsChannel || 'sulla-desktop';
            // A signed CLI capability carries the verified originating thread
            // even when this HTTP request has no in-process graph state bound.
            const threadId = active?.threadId || executionContext?.thread_id;
            const ws = getWebSocketClientService();
            (tool).sendChatMessage = async(
              content: string,
              kind = 'progress',
              extras?: Record<string, unknown>,
            ): Promise<boolean> => {
              console.log(
                `[ChatCompletionsAPI] CLI interactive tool emit — tool="${ toolName }", channel="${ channel }", thread="${ threadId || '(none)' }", kind="${ kind }"`,
              );
              return ws.send(channel, {
                type: 'assistant_message',
                data: {
                  content,
                  role:      'assistant',
                  kind,
                  thread_id: threadId,
                  timestamp: Date.now(),
                  ...(extras ?? {}),
                },
              });
            };
            if (active?.state) {
              try { (tool).setState?.(active.state) } catch { /* best-effort */ }
            }
          } catch (err) {
            console.warn('[ChatCompletionsAPI] failed to wire interactive tool chat emit:', err);
          }
        }

        // Workflow activation tools mutate live graph state. The CLI endpoint
        // normally invokes stateless cached workers, so bind mutating workflow
        // calls to a fresh detached graph and start that graph only after the
        // tool has attached an active playbook. Read-only checkpoint listing
        // remains stateless and does not create a graph.
        const { StatefulCliWorkflowDispatcher } = await import('./statefulCliWorkflowTool');
        const statefulDispatcher = new StatefulCliWorkflowDispatcher();
        if (statefulDispatcher.needsDispatch(toolName, params)) {
          const result = await statefulDispatcher.call(tool, toolName, params);
          return res.json({ success: true, result });
        }

        const disconnected = clerkDisconnect ?? twilioDisconnect ?? new AbortController();
        const onDisconnect = clerkDisconnectHandler ?? twilioDisconnectHandler ?? (() => { if (!res.writableEnded) disconnected.abort(); });
        if (!clerkDisconnectHandler && !twilioDisconnectHandler) res.once('close', onDisconnect);
        tool.approvalSignal = clerkCaller?.signal ?? twilioCaller?.signal ?? disconnected.signal;
        try {
          const runtime = executionContext && !trustedDesktopSessionFallback
            ? containerRuntimeForExecution(executionContext, toolRegistry.getExecutionTarget(toolName))
            : undefined;
          const callTool = (): Promise<AgentToolResult> => invoke(tool, canonicalCategory, toolName, session?.state.metadata?.threadId, params);
          const result = runtime ? await withAgentContainerRuntime(runtime, callTool) : await callTool();
          if ((canonicalCategory === 'clerk' || canonicalCategory === 'twilio') && result && typeof result === 'object' && (result as { success?: unknown }).success === false) {
            const failure = result as { status?: unknown; result?: unknown; retryAfter?: unknown };
            const status = typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status <= 599 ? failure.status : 400;
            const retryAfter = typeof failure.retryAfter === 'string' && /^\d{1,15}$/.test(failure.retryAfter) && Number.isSafeInteger(Number(failure.retryAfter)) && Number(failure.retryAfter) > 0
              ? String(Number(failure.retryAfter))
              : undefined;
            if (status === 429 && retryAfter) res.setHeader('Retry-After', retryAfter);
            const isTwilio = canonicalCategory === 'twilio';
            return res.status(status).json({
              success: false,
              error: {
                code: status === 429
                  ? (isTwilio ? 'twilio_rate_limited' : 'clerk_rate_limited')
                  : (isTwilio ? 'twilio_request_failed' : 'clerk_request_failed'),
                message: typeof failure.result === 'string' ? failure.result : (isTwilio ? 'Twilio request failed.' : 'Clerk request failed.'),
                details: { httpStatus: status, ...(retryAfter ? { retryAfter } : {}) },
              },
            });
          }
          if (sendToolRejection(res, result)) return;
          return res.json({ success: true, result });
        } finally {
          res.off('close', onDisconnect);
          cleanupClerkDisconnect?.();
          cleanupTwilioDisconnect?.();
        }
      }

      // Route MCP calls to the MCPBridge instead of ConfigApiClient
      if (slug === 'mcp') {
        const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
        const mcpAccount = usesContainerVaultAuthority()
          ? (await getIntegrationService().getAccounts('mcp')).find(account => account.account_id === accountId)
          : undefined;
        const executionContext = usesContainerVaultAuthority() && mcpAccount?.credentialRequired !== false
          ? await configuredVaultBrokerProvider.issueLocalBrokerContext({
            agentId: 'desktop-integration-api', podId: 'desktop-main',
            credentialScope: { integration_id: slug, account_id: accountId },
            requestId: req.header('X-Request-Id') ?? crypto.randomUUID(),
            signal: AbortSignal.timeout(60_000),
          })
          : undefined;
        const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
        const bridge = MCPBridge.getInstance();
        // Accept both { params: { ... } } and flat { call_id: "..." } formats
        const mcpBody = req.body || {};
        const params = mcpBody.params && typeof mcpBody.params === 'object' ? mcpBody.params : mcpBody;

        // Lazy init: if no client exists for this account, initialize on demand
        if (bridge.getToolsForAccount(accountId).length === 0) {
          await bridge.initializeAccount(accountId);
        }

        const result = await bridge.callTool(accountId, endpoint, params, executionContext);
        return res.json({ success: true, result });
      }

      const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
      const loader = getIntegrationConfigLoader();
      const client = loader.getClient(slug);

      if (!client) {
        const available = loader.getAvailableIntegrations();
        return res.status(404).json({
          success: false,
          error:   `Integration "${ slug }" not found. Available: ${ available.join(', ') }`,
        });
      }

      const epConfig = client.getEndpoint(endpoint);
      if (!epConfig) {
        return res.status(404).json({
          success: false,
          error:   `Endpoint "${ endpoint }" not found. Available: ${ client.endpointNames.join(', ') }`,
        });
      }

      const { params = {}, body, raw } = req.body || {};
      const executionContext = usesContainerVaultAuthority() && epConfig.endpoint.auth !== 'none'
        ? await configuredVaultBrokerProvider.issueLocalBrokerContext({
          agentId: 'desktop-integration-api', podId: 'desktop-main',
          credentialScope: { integration_id: slug, account_id: accountId },
          requestId: req.header('X-Request-Id') ?? crypto.randomUUID(),
          signal: AbortSignal.timeout(60_000),
        })
        : undefined;

      // Auto-promote flat params to body for POST/PUT/PATCH when no explicit body provided
      const method = epConfig.endpoint.method;
      const effectiveBody = body ?? (['POST', 'PUT', 'PATCH'].includes(method) && Object.keys(params).length > 0 ? params : undefined);

      const result = await client.call(endpoint, body ? params : {}, {
        accountId,
        body: effectiveBody,
        raw:  !!raw,
        executionContext,
      });

      res.json({ success: true, result: JSON.parse(JSON.stringify(result)) });
    } catch (error: any) {
      if (error instanceof ToolInputValidationError) {
        return res.status(400).json({ success: false, error: { code: 'invalid_tool_input', message: error.message } });
      }
      console.error(`[ChatCompletionsAPI] Integration call failed (${ slug }/${ endpoint }):`, error);

      // Return structured upstream errors so the model can debug effectively
      const { IntegrationApiError } = await import('@pkg/agent/integrations/configApi');
      if (error instanceof IntegrationApiError) {
        return res.status(error.statusCode).json({
          success:  false,
          error:    error.message,
          upstream: {
            statusCode: error.statusCode,
            method:     error.method,
            path:       error.path,
            error:      error.upstreamError,
          },
        });
      }

      res.status(500).json({ success: false, error: error.message || 'Integration call failed' });
    }
  }

  // ── Proxy pass-through handler ─────────────────────────────────

  /**
   * Transparent proxy: resolves credentials from the vault for the given
   * accountId + integration slug, injects auth headers, forwards the request
   * to the upstream API, and returns the raw response.
   *
   * Body: { method, path, body?, query?, headers? }
   *
   * The model never sees credentials — they are injected at this layer.
   */
  private async handleProxyCall(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    const slug = String(req.params.slug);
    if (slug === 'clerk') return this.clerkRoute().handle(req, res);
    if (slug === 'twilio') return this.twilioRoute().handle(req, res);

    const {
      method = 'GET',
      path: reqPath,
      body,
      query,
      headers: extraHeaders,
    } = req.body || {};

    if (!reqPath) {
      return res.status(400).json({ success: false, error: 'Missing required field "path" (e.g. "/rest/companies", "/graphql")' });
    }

    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const svc = getIntegrationService();
      await svc.initialize();

      // Resolve base_url from the integration's stored credentials, falling
      // back to the shipped default for integrations whose upstream host is
      // fixed — fresh installs shouldn't need to hand-enter it.
      const baseUrlValue = await svc.getIntegrationValue(slug, 'base_url', accountId);
      const resolvedBaseUrl = baseUrlValue?.value || DEFAULT_INTEGRATION_BASE_URLS[slug];
      if (!resolvedBaseUrl) {
        return res.status(400).json({
          success: false,
          error:   `No base_url configured for integration "${ slug }" account "${ accountId }". Set it via Settings → Integrations.`,
        });
      }
      const baseUrl = resolvedBaseUrl.replace(/\/+$/, '');

      // Build the target URL
      const url = new URL(baseUrl + reqPath);
      if (query && typeof query === 'object') {
        for (const [k, v] of Object.entries(query)) {
          if (v != null) url.searchParams.set(k, String(v));
        }
      }

      // Build headers — inject auth credentials without exposing them
      const headers: Record<string, string> = {
        'Content-Type':  'application/json',
        Accept:          'application/json',
        ...extraHeaders,
      };

      // Grok's subscription proxy 426s any request that lacks the grok-cli
      // identification headers — inject them so proxy callers work without
      // knowing that contract. Caller-supplied headers win.
      if (slug === 'grok') {
        const { grokCliHeaders } = await import('@pkg/agent/languagemodels/GrokService');
        for (const [k, v] of Object.entries(grokCliHeaders())) {
          if (!(k in headers)) {
            headers[k] = v;
          }
        }
      }

      const broker = configuredVaultBrokerProvider.getConfiguredCredentialBroker();
      if (broker) {
        const disconnect = new AbortController();
        const cancelOnClose = () => { if (!res.writableEnded) disconnect.abort(); };
        res.once('close', cancelOnClose);
        try {
          const { sessionToken, bearer } = new ChatToolRequestSecurity(req);
          const host = getMCPServerHost();
          const session = sessionToken
            ? host.getToolSession(sessionToken)
            : (bearer && bearer !== this.apiToken ? host.getToolSession(bearer) : null);
          if (sessionToken && !session) {
            return res.status(403).json({ success: false, error: 'Expired tool session' });
          }
          const sessionMetadata = session?.state?.metadata as {
            threadId?: string;
            wsChannel?: string;
            agentId?: string;
            jobId?: string;
          } | undefined;
          const verifiedThreadId = session
            ? (session.executionContext?.thread_id?.trim()
              || (typeof sessionMetadata?.threadId === 'string' ? sessionMetadata.threadId.trim() : ''))
            : (req.header('X-Sulla-Thread-Id')?.trim() || '');
          const verifiedChannel = session
            ? ((typeof sessionMetadata?.wsChannel === 'string' ? sessionMetadata.wsChannel.trim() : '') || 'sulla-desktop')
            : (req.header('X-Sulla-Channel')?.trim() || 'sulla-desktop');
          const verifiedAgentId = session?.executionContext?.agent_id?.trim()
            || (typeof sessionMetadata?.agentId === 'string' ? sessionMetadata.agentId.trim() : '')
            || 'desktop-proxy-api';
          const verifiedPodId = session?.executionContext?.pod_id?.trim() || 'desktop-main';
          const verifiedJobId = session?.executionContext?.job_id?.trim()
            || (typeof sessionMetadata?.jobId === 'string' ? sessionMetadata.jobId.trim() : undefined);

          const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
          const auth = getIntegrationConfigLoader().getClient(slug)?.getIntegration().auth;
          const injections: import('../vault-broker').BrokerInjection[] = [];
          if (slug === 'slack') injections.push({ field: 'bot_token', target: 'header', name: 'authorization', scheme: 'Bearer' });
          if (auth?.auth.type === 'oauth2' || slug === 'grok') {
            injections.push({ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' });
          } else if (auth?.auth.type === 'bearer' || slug === 'cloudflare') {
            injections.push({ field: slug === 'cloudflare' ? 'api_token' : 'bearer_token', target: 'header', name: 'authorization', scheme: 'Bearer' });
          } else if (auth?.auth.type === 'apiKey' && auth.auth.header) {
            injections.push({ field: 'api_key', target: 'header', name: auth.auth.header, scheme: 'raw' });
          } else if (auth?.api_key_fallback?.enabled) {
            injections.push({ field: 'api_key', target: 'query', name: auth.api_key_fallback.param_name, scheme: 'raw' });
          }
          const ctx = await configuredVaultBrokerProvider.issueLocalBrokerContext({
            agentId:         verifiedAgentId,
            podId:           verifiedPodId,
            jobId:           verifiedJobId,
            threadId:        verifiedThreadId || undefined,
            credentialScope: { integration_id: slug, account_id: accountId },
            requestId:       req.header('X-Request-Id') ?? crypto.randomUUID(),
            signal:          AbortSignal.any([disconnect.signal, AbortSignal.timeout(60_000)]),
          });
          if (!injections.length) {
            const direct = await fetch(url, {
              method: method.toUpperCase(), headers,
              body: body && ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase()) ? JSON.stringify(body) : undefined,
            });
            const result = await direct.json().catch(() => null);
            return res.status(direct.status).json({ success: direct.ok, status: direct.status, result });
          }
          const upperMethod = method.toUpperCase();
          const forwarded = await this.vaultAskFirstBridge.executeWithApproval({
            conversationId:   verifiedThreadId || undefined,
            channel:          verifiedChannel,
            toolName:         `proxy_${ slug }`,
            integrationLabel: slug,
            signal:           disconnect.signal,
            fallbackRequest:  {
              method: upperMethod,
              url:    url.toString(),
              ref:    { integrationId: slug, accountId },
            },
            execute: approvalId => broker.execute(broker.requestFor(ctx, {
              operation:    slug === 'slack' ? 'slack.web-api' : 'catalog.http',
              ref:          { integrationId: slug, accountId },
              url:          url.toString(),
              method:       upperMethod,
              headers,
              body,
              injections,
              responseType: 'json',
              ...(approvalId ? { approvalId } : {}),
            }), disconnect.signal),
          });
          return res.status(forwarded.status).json({ success: forwarded.status < 400, status: forwarded.status, result: forwarded.body });
        } catch (error) {
          if (disconnect.signal.aborted || res.writableEnded) return;
          const message = error instanceof Error ? error.message : 'Credential broker failed';
          return res.status(403).json({ success: false, error: message });
        } finally {
          res.off('close', cancelOnClose);
        }
      }

      if (usesContainerVaultAuthority()) {
        return res.status(503).json({ success: false, error: 'Vault broker service identity is not configured' });
      }

      // Resolve auth — skip if caller already provided an Authorization header
      if (!headers.Authorization) {
        const bearerValue = await svc.getIntegrationValue(slug, 'bearer_token', accountId);
        if (bearerValue?.value) {
          headers.Authorization = `Bearer ${ bearerValue.value }`;
        } else {
          // Try OAuth access token
          try {
            const oauthToken = await svc.getOAuthAccessToken(slug, accountId);
            if (oauthToken) {
              headers.Authorization = `Bearer ${ oauthToken }`;
            }
          } catch { /* no oauth configured */ }

          // Cloudflare's credentials form stores a pasted token as `api_token`
          // and the API expects it as a Bearer header, not a `key` param.
          if (!headers.Authorization && slug === 'cloudflare') {
            const apiToken = await svc.getIntegrationValue(slug, 'api_token', accountId);
            if (apiToken?.value) {
              headers.Authorization = `Bearer ${ apiToken.value }`;
            }
          }

          // Basic auth (Azure DevOps PATs, Atlassian email + API token)
          if (!headers.Authorization) {
            const [basicUser, basicPass] = await Promise.all([
              svc.getIntegrationValue(slug, 'basic_username', accountId),
              svc.getIntegrationValue(slug, 'basic_password', accountId),
            ]);
            if (basicPass?.value) {
              headers.Authorization = `Basic ${ Buffer.from(`${ basicUser?.value ?? '' }:${ basicPass.value }`).toString('base64') }`;
            }
          }

          // Try API key (stored as api_key, injected as query param "key")
          if (!headers.Authorization) {
            const apiKeyValue = await svc.getIntegrationValue(slug, 'api_key', accountId);
            if (apiKeyValue?.value) {
              url.searchParams.set('key', apiKeyValue.value);
            }
          }
        }
      }

      console.log(`[Proxy] ${ method } ${ url.origin }${ url.pathname }`);

      // Forward the request
      const fetchInit: RequestInit = {
        method: method.toUpperCase(),
        headers,
      };

      if (body && ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
        fetchInit.body = JSON.stringify(body);
      }

      const upstream = await fetch(url.toString(), fetchInit);
      const responseText = await upstream.text();

      // Parse response if JSON, otherwise return as text
      let responseData: any;
      try {
        responseData = JSON.parse(responseText);
      } catch {
        responseData = responseText;
      }

      // Return the raw upstream response — let the model see exactly what came back
      res.status(upstream.status).json({
        success:    upstream.ok,
        status:     upstream.status,
        result:     responseData,
      });
    } catch (error: any) {
      console.error(`[Proxy] ${ slug } failed:`, error);
      res.status(500).json({ success: false, error: error.message || 'Proxy call failed' });
    }
  }

  // ── MCP Config Generation handlers ─────────────────────────────

  private async handleMCPRegister(req: Request, res: Response) {
    const { account_id, server_url, auth_token, label } = req.body || {};

    if (!account_id || !server_url) {
      return res.status(400).json({ success: false, error: 'account_id and server_url are required' });
    }

    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const svc = getIntegrationService();

      const accountId = String(account_id);

      // Save credentials
      await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'server_url', value: String(server_url) });
      if (auth_token) {
        await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'auth_token', value: String(auth_token) });
      }
      if (label) {
        await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'account_label', value: String(label) });
      }

      // Mark as connected
      await svc.setConnectionStatus('mcp', true, accountId);

      res.json({ success: true, accountId, server_url, message: `MCP account "${ accountId }" registered. Call POST /v1/mcp/${ accountId }/discover to list tools, then POST /v1/mcp/${ accountId }/finalize to generate configs.` });
    } catch (error: any) {
      console.error('[ChatCompletionsAPI] MCP register failed:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  private async handleMCPDiscover(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    try {
      const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
      const bridge = MCPBridge.getInstance();
      const { tools, diff } = await bridge.discoverTools(accountId);

      res.json({
        success:   true,
        accountId,
        toolCount: tools.length,
        tools:     tools.map(t => ({
          name:        t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        diff,
      });
    } catch (error) {
      console.error(`[ChatCompletionsAPI] MCP discover failed (${ accountId }):`, error);
      const message = error instanceof Error ? error.message : String(error || 'MCP discovery failed');

      res.status(500).json({ success: false, error: message });
    }
  }

  private async handleMCPFinalize(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    try {
      const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
      const bridge = MCPBridge.getInstance();
      const result = await bridge.finalizeConfigs(accountId);

      // Reload the config loader so the new integration is immediately available
      const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
      const loader = getIntegrationConfigLoader();
      await loader.loadAll();

      res.json({
        success:       true,
        accountId,
        dirName:       result.dirName,
        endpointCount: result.endpointCount,
        toolNames:     result.toolNames,
      });
    } catch (error: any) {
      console.error(`[ChatCompletionsAPI] MCP finalize failed (${ accountId }):`, error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  private async handleMCPRefresh(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    try {
      const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
      const bridge = MCPBridge.getInstance();
      const { result, diff } = await bridge.refreshConfigs(accountId);

      // Reload the config loader
      const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
      const loader = getIntegrationConfigLoader();
      await loader.loadAll();

      res.json({
        success:       true,
        accountId,
        dirName:       result.dirName,
        endpointCount: result.endpointCount,
        toolNames:     result.toolNames,
        diff,
      });
    } catch (error: any) {
      console.error(`[ChatCompletionsAPI] MCP refresh failed (${ accountId }):`, error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  private async handleMCPDiscoverSource(req: Request, res: Response) {
    const { url, file_path, auth_token, account_id, label, server_name, auto_register } = req.body || {};

    if (!url && !file_path) {
      return res.status(400).json({ success: false, error: 'Provide either "url" or "file_path"' });
    }

    try {
      const { resolve } = await import('@pkg/agent/integrations/mcp/MCPSourceResolver');
      const result = await resolve({ url, file_path, auth_token, account_id, label, server_name, auto_register });

      // If resolution failed, return the probes + partial info
      if ('probes' in result) {
        return res.status(422).json({ success: false, ...result });
      }

      // If auto_register is requested, register + discover + finalize in one shot
      if (auto_register) {
        const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
        const svc = getIntegrationService();
        const accountId = result.suggested_id;

        // Register credentials
        await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'server_url', value: result.resolved_url });
        if (result.auth_token) {
          await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'auth_token', value: result.auth_token });
        }
        await svc.setIntegrationValue({ integration_id: 'mcp', account_id: accountId, property: 'account_label', value: result.suggested_label });
        await svc.setConnectionStatus('mcp', true, accountId);

        // Initialize, finalize, reload
        const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
        const bridge = MCPBridge.getInstance();
        await bridge.initializeAccount(accountId);
        const genResult = await bridge.finalizeConfigs(accountId);

        const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
        await getIntegrationConfigLoader().loadAll();

        return res.json({
          success:    true,
          ...result,
          registered: true,
          finalized:  true,
          dir_name:   genResult.dirName,
        });
      }

      res.json({ success: true, ...result });
    } catch (error: any) {
      console.error('[ChatCompletionsAPI] MCP discover-source failed:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  private async handleMCPRemoveConfigs(req: Request, res: Response) {
    const accountId = String(req.params.accountId);
    try {
      const { MCPBridge } = await import('@pkg/agent/integrations/mcp/MCPBridge');
      const bridge = MCPBridge.getInstance();
      const removed = await bridge.removeConfigs(accountId);

      if (removed) {
        // Reload the config loader so the integration disappears
        const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
        const loader = getIntegrationConfigLoader();
        await loader.loadAll();
      }

      res.json({ success: true, accountId, removed });
    } catch (error: any) {
      console.error(`[ChatCompletionsAPI] MCP remove configs failed (${ accountId }):`, error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  async start(requestedPort?: number): Promise<void> {
    const port = requestedPort ?? await chatCompletionsPort();
    await this.loadApiToken(port);

    // Loopback only: the guest reaches it through the runtime's forwarder,
    // which dials 127.0.0.1 on the Mac.
    return new Promise((resolve, reject) => {
      try {
        this.server = this.app.listen(port, '127.0.0.1', () => {
          console.log(`[ChatCompletionsAPI] Server listening on http://127.0.0.1:${ port }`);
          console.log(`[ChatCompletionsAPI] Health check: http://localhost:${ port }/health`);
          console.log(`[ChatCompletionsAPI] Chat completions: http://localhost:${ port }/chat/completions`);
          resolve();
        });

        this.server.on('error', (error: any) => {
          console.error('[ChatCompletionsAPI] Server error:', error);
          reject(error);
        });
      } catch (error) {
        console.error('[ChatCompletionsAPI] Failed to start server:', error);
        reject(error);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.taskerUnsubscribe) {
      this.taskerUnsubscribe();
      this.taskerUnsubscribe = null;
    }

    // Stop accepting chats first, then sweep agent containers and their secrets. This only
    // happens when Sulla stops: sweeping at startup raced chats that were already starting and
    // deleted their freshly created secret dirs. Bounded so a wedged guest can't hold up quitting.
    if (this.server) {
      console.log('[ChatCompletionsAPI] Stopping server...');
      const server = this.server;
      this.server = null;

      // close() stops accepting, but its callback waits for every active
      // request, and a streaming chat response can stay open indefinitely.
      // Give in-flight responses a short grace, then cut what is left.
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), ChatCompletionsServer.CONNECTION_DRAIN_MS);

        server.close(() => {
          clearTimeout(force);
          console.log('[ChatCompletionsAPI] Server stopped');
          resolve();
        });
      });
    }

    let reapTimer: ReturnType<typeof setTimeout> | undefined;

    await Promise.race([
      import('@pkg/agent/services/AgentContainerLauncher').then(({ reapOrphanAgentContainers }) => reapOrphanAgentContainers()),
      new Promise<void>((resolve) => {
        reapTimer = setTimeout(() => {
          console.warn(`[ChatCompletionsAPI] Agent container cleanup still running after ${ ChatCompletionsServer.REAP_BUDGET_MS }ms; continuing shutdown`);
          resolve();
        }, ChatCompletionsServer.REAP_BUDGET_MS);
        reapTimer.unref?.();
      }),
    ]).catch(error => console.warn('[ChatCompletionsAPI] Agent container cleanup on stop skipped:', error))
      .finally(() => clearTimeout(reapTimer));
  }
}

// Singleton instance
let chatCompletionsServer: ChatCompletionsServer | null = null;

export function getChatCompletionsServer(): ChatCompletionsServer {
  if (!chatCompletionsServer) {
    chatCompletionsServer = new ChatCompletionsServer();
  }
  return chatCompletionsServer;
}
