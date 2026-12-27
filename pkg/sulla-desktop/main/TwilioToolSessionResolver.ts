// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { sessionAllowsTool } from './toolSessionPolicy';

import { TwilioError, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import { TWILIO_ACCOUNT_ID_PATTERN, TwilioEndpoints } from '@pkg/agent/integrations/twilio/TwilioEndpoints';
import type { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import { AgentDefinitionToolPolicy } from '@pkg/agent/services/AgentDefinitionToolPolicy';
import { agentContainerRuntimeRegistry, type AgentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { scopeAllows } from '@pkg/runtime/capabilityToken';

import type { ToolSession } from './mcpToolSessions';

export const TWILIO_CONTAINER_DENIAL = 'twilio_container_isolation_unavailable';

const MAX_ABORT_TIMEOUT_MS = 2_147_483_647;
const TRUSTED_REMOTE_ISSUERS: readonly string[] = Object.freeze(['sulla-server', 'sulla-cloud']);

interface ToolSessionLookup {
  getToolSession(token: string): ToolSession | null;
  watchToolSessionInvalidation?(id: string, generation: string, listener: () => void): () => void;
}

interface LocalContextIssuer {
  issueLocalBrokerContext(input: {
    agentId:         string;
    podId:           string;
    jobId?:          string;
    orgId?:          string;
    credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
    threadId:        string;
    signal:          AbortSignal;
  }): Promise<ToolExecutionContext>;
}

interface ForwardedLocalSessionBinding {
  kind:        'local';
  session:     ToolSession;
  runtime:     AgentContainerRuntimeBinding;
  agentId:     string;
  podId:       string;
  jobId?:      string;
  threadId:    string;
  subject:     string;
  orgId?:      string;
  taskIndex:   number;
  generation?: string;
  accountId?:  string;
  expiresAt:   number;
  onServer:    boolean;
}

interface ForwardedRemoteBinding {
  kind:        'remote';
  agentId:     string;
  podId:       string;
  jobId?:      string;
  threadId:    string;
  subject:     string;
  orgId?:      string;
  taskIndex?:  number;
  generation?: string;
  accountId?:  string;
  expiresAt:   number;
  onServer:    true;
}

type ForwardedSessionBinding = ForwardedLocalSessionBinding | ForwardedRemoteBinding;

/** Resolves Twilio callers only from the authenticated, live tool-session bearer or verified forwarded/relayed execution context. */
export class TwilioToolSessionResolver {
  private readonly endpoints = new TwilioEndpoints();
  constructor(
    private readonly sessions: ToolSessionLookup,
    private readonly localContexts: LocalContextIssuer,
    private readonly installationToken: () => string | null,
    private readonly awarenessPolicy: AgentAwarenessPolicy,
    private readonly now: () => number = Date.now,
    private readonly runtimeRegistry: Pick<AgentContainerRuntimeRegistry, 'require' | 'watchInvalidation'> = agentContainerRuntimeRegistry,
    private readonly definitionToolPolicy: Pick<AgentDefinitionToolPolicy, 'allows'> = new AgentDefinitionToolPolicy(),
  ) {}

  async resolve(
    request: { headers: Record<string, string | string[] | undefined> },
    name: string,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<TwilioCaller> {
    const match = /^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization ?? '').trim());
    const bearer = match?.[1];
    if (!bearer) throw new TwilioError(401, 'A verified Twilio tool bearer is required.');
    const suppliedSession = request.headers['x-sulla-tool-session'];
    if (suppliedSession !== undefined &&
        (typeof suppliedSession !== 'string' || !suppliedSession.trim() || suppliedSession.trim() !== bearer)) {
      throw new TwilioError(403, 'The Twilio tool-session header must match the authenticated bearer.');
    }
    const installationToken = this.installationToken();
    if (installationToken && bearer === installationToken) {
      throw new TwilioError(403, 'Twilio requires a verified agent tool session.');
    }
    return this.resolveSession(bearer, name, signal, undefined, accountId);
  }

  /** Bind a forwarded Twilio call to its live Desktop-owned container/session lease or verified remote relayed context. */
  async bindForwarded(
    worker: TwilioWorker,
    name: string,
    sessionId: unknown,
    forwarded: ToolExecutionContext | undefined,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<ToolSession['state'] | undefined> {
    const validatedAccountId = this.validateOptionalAccountId(accountId);
    const startedAt = this.now();
    const budgetMs = this.endpoints.deadlineMsFor(name);
    const resolve = () => this.resolveForwardedSession(sessionId, name, forwarded, validatedAccountId);
    const resolved = resolve();
    const lifetime = resolved.kind === 'local'
      ? this.watchLifecycle(resolved.session, signal, resolved.runtime)
      : { signal, dispose: () => {} };
    let execution: ToolExecutionContext;
    try {
      execution = await this.issueForwardedBrokerContext(resolved, lifetime.signal);
    } catch (error) {
      lifetime.dispose();
      throw error;
    }
    if (lifetime.signal.aborted) {
      lifetime.dispose();
      return this.denyForwarded('forwarded Twilio authorization was invalidated before broker admission.');
    }
    const sessionExpiresAt = resolved.kind === 'local'
      ? Math.min(resolved.expiresAt, forwarded!.exp * 1_000, resolved.session.executionContext!.exp * 1_000)
      : Math.min(resolved.expiresAt, forwarded!.exp * 1_000);
    const deadlineAt = Math.min(startedAt + budgetMs, sessionExpiresAt);
    if (lifetime.signal.aborted || sessionExpiresAt <= this.now() || deadlineAt <= this.now()) {
      lifetime.dispose();
      throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: forwarded Twilio authorization expired.`);
    }
    const boundedSignal = this.boundSignalToExpiry(lifetime.signal, sessionExpiresAt, lifetime.dispose);
    const sessionMetadata = resolved.kind === 'local'
      ? (resolved.session.state?.metadata as Record<string, unknown> | undefined)
      : undefined;
    const channel = typeof sessionMetadata?.wsChannel === 'string' && sessionMetadata.wsChannel.trim()
      ? sessionMetadata.wsChannel.trim()
      : undefined;
    worker.bindTwilioCaller({
      execution,
      deadlineAt,
      signal:     boundedSignal,
      ...(channel ? { channel } : {}),
      toolName:   name,
      revalidate: async() => {
        if (boundedSignal.aborted || this.now() >= sessionExpiresAt) {
          throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: forwarded Twilio authorization expired.`);
        }
        const current = resolve();
        return this.issueForwardedBrokerContext(current, boundedSignal);
      },
    });
    return resolved.kind === 'local' ? resolved.session.state : undefined;
  }

  /** Resolve the already-authenticated MCP session captured by its handler. */
  resolveSession(
    sessionId: string,
    name: string,
    signal: AbortSignal,
    expectedState?: ToolSession['state'],
    accountId?: string,
  ): Promise<TwilioCaller> {
    const installationToken = this.installationToken();
    if (!sessionId || (installationToken && sessionId === installationToken)) {
      throw new TwilioError(403, 'Twilio requires a verified agent tool session.');
    }
    const validatedAccountId = this.validateOptionalAccountId(accountId);
    return this.resolveBearer(sessionId, name, signal, expectedState, validatedAccountId);
  }

  private async resolveBearer(
    bearer: string,
    name: string,
    signal: AbortSignal,
    expectedState?: ToolSession['state'],
    accountId?: string,
  ): Promise<TwilioCaller> {
    const startedAt = this.now();
    const budgetMs = this.endpoints.deadlineMsFor(name);
    let callerSignal = signal;

    const resolveSession = async(pinnedState = expectedState, pinnedGeneration?: string) => {
      const session = this.sessions.getToolSession(bearer);
      if (!session || (pinnedState && session.state !== pinnedState)) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      if (!session.clerkGeneration || (pinnedGeneration && session.clerkGeneration !== pinnedGeneration)) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      const expiresAt = session.expiresAt;
      if (!(session.lifecycleBound || Number.isFinite(expiresAt)) || expiresAt <= this.now()) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      let runtime: AgentContainerRuntimeBinding | undefined;
      if (session.executionContext) {
        try { runtime = this.runtimeRegistry.require(session.executionContext); } catch {
          throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: the Twilio session is not bound to a live container.`);
        }
      }
      const metadata = (session.state?.metadata ?? {}) as Record<string, unknown>;
      if (!this.isSessionToolAuthorized(metadata, name)) {
        throw new TwilioError(403, 'This tool session is not authorized for Twilio.');
      }
      const agentId = String(metadata?.agentId ?? '').trim();
      const threadId = String(metadata?.threadId ?? '').trim();
      if (!agentId || !threadId) throw new TwilioError(403, 'The Twilio tool session is missing trusted agent context.');
      if (runtime && (agentId !== runtime.agentId || threadId !== runtime.threadId ||
          session.executionContext!.task_index !== runtime.taskIndex || !scopeAllows(session.executionContext!.scopes, 'twilio', name))) {
        throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: the Twilio session does not match its live container lease.`);
      }
      const jobId = runtime?.jobId ?? this.hostLocalJobId(metadata);
      const orgId = runtime?.orgId ?? (typeof metadata.orgId === 'string' && metadata.orgId.trim() ? metadata.orgId.trim() : undefined);
      const taskIndex = runtime?.taskIndex ?? this.hostLocalTaskIndex(metadata);
      const execution = await this.localContexts.issueLocalBrokerContext({
        agentId,
        podId:           runtime?.podId ?? 'desktop-main',
        jobId,
        orgId,
        credentialScope: { integration_id: 'twilio', ...(accountId ? { account_id: accountId } : {}) },
        threadId,
        signal:          callerSignal,
      });
      const callerExecution = runtime && session.executionContext
        ? { ...execution, task_index: taskIndex, tool_session_generation: session.executionContext.jti }
        : execution;
      return {
        execution:       callerExecution,
        state:           session.state,
        session,
        runtime,
        expiresAt,
        clerkGeneration: session.clerkGeneration,
        taskIndex,
      };
    };

    const resolved = await resolveSession();
    const lifetime = this.watchLifecycle(resolved.session, signal, resolved.runtime);
    callerSignal = lifetime.signal;
    const sessionExpiresAt = resolved.expiresAt;
    const deadlineAt = Math.min(startedAt + budgetMs, sessionExpiresAt);
    if (lifetime.signal.aborted || sessionExpiresAt <= this.now() || deadlineAt <= this.now()) {
      lifetime.dispose();
      throw new TwilioError(403, 'The Twilio session authorization expired.');
    }
    const boundedSignal = this.boundSignalToExpiry(lifetime.signal, sessionExpiresAt, lifetime.dispose);
    const sessionMetadata = resolved.state?.metadata as Record<string, unknown> | undefined;
    const channel = typeof sessionMetadata?.wsChannel === 'string' && sessionMetadata.wsChannel.trim()
      ? sessionMetadata.wsChannel.trim()
      : undefined;
    return {
      execution:  resolved.execution,
      deadlineAt,
      signal:     boundedSignal,
      ...(channel ? { channel } : {}),
      toolName:   name,
      revalidate: async() => {
        if (boundedSignal.aborted || this.now() >= sessionExpiresAt) {
          throw new TwilioError(403, 'The Twilio session authorization expired.');
        }
        const current = await resolveSession(resolved.state, resolved.clerkGeneration);
        return current.execution;
      },
    };
  }

  private resolveForwardedSession(
    sessionId: unknown,
    name: string,
    forwarded: ToolExecutionContext | undefined,
    accountId?: string,
  ): ForwardedSessionBinding {
    const now = this.now();
    const installationToken = this.installationToken();
    if (!forwarded) this.denyForwarded();
    if (installationToken && sessionId === installationToken) {
      this.denyForwarded();
    }

    const isTrustedRemoteIssuer = typeof forwarded.iss === 'string' && TRUSTED_REMOTE_ISSUERS.includes(forwarded.iss);
    const isMarkedOnServer = forwarded.on_server === true &&
      typeof forwarded.iss === 'string' &&
      forwarded.iss.trim().length > 0 &&
      forwarded.iss !== 'sulla-desktop';
    const onServer = forwarded.on_server === true || forwarded.iss !== 'sulla-desktop';

    if (sessionId === undefined && (isTrustedRemoteIssuer || isMarkedOnServer)) {
      return this.resolveRemoteForwardedContext(name, forwarded, now, accountId);
    }

    const issuerAllowed = forwarded.iss === 'sulla-desktop' || isTrustedRemoteIssuer || isMarkedOnServer;
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.trim() !== sessionId ||
        forwarded.v !== 1 || !issuerAllowed || forwarded.aud !== 'sulla-tools' ||
        !Number.isFinite(forwarded.exp) || forwarded.exp * 1_000 <= now ||
        typeof forwarded.task_index !== 'number' || !Number.isSafeInteger(forwarded.task_index) || forwarded.task_index < 0 ||
        !Array.isArray(forwarded.scopes) || !scopeAllows(forwarded.scopes, 'twilio', name)) {
      this.denyForwarded();
    }
    if (forwarded.tool_session_generation !== undefined &&
        (typeof forwarded.tool_session_generation !== 'string' || !forwarded.tool_session_generation.trim())) {
      this.denyForwarded();
    }

    let runtime: AgentContainerRuntimeBinding;
    try {
      runtime = this.runtimeRegistry.require(forwarded);
    } catch {
      return this.denyForwarded();
    }
    // require() is shared with forwarded agent-local tools. Twilio must also reject
    // rehydrated inventory: only register() creates a Desktop-owned live binding.
    if (runtime.origin !== 'desktop') this.denyForwarded();

    const session = this.sessions.getToolSession(sessionId);
    if (session?.id !== sessionId) this.denyForwarded();
    const sessionContext = session.executionContext;
    if (session.clerk !== 'ordinary' || !sessionContext ||
        !(session.lifecycleBound || Number.isFinite(session.expiresAt)) || session.expiresAt <= now ||
        !Number.isFinite(sessionContext.exp) || sessionContext.exp * 1_000 <= now ||
        (forwarded.tool_session_generation !== undefined && sessionContext.jti !== forwarded.tool_session_generation) ||
        sessionContext.sub !== forwarded.sub || sessionContext.org_id !== forwarded.org_id ||
        sessionContext.agent_id !== forwarded.agent_id || sessionContext.pod_id !== forwarded.pod_id ||
        sessionContext.job_id !== forwarded.job_id || sessionContext.thread_id !== forwarded.thread_id ||
        sessionContext.task_index !== forwarded.task_index || sessionContext.device_id !== forwarded.device_id ||
        runtime.taskIndex !== forwarded.task_index ||
        !Array.isArray(sessionContext.scopes) || !scopeAllows(sessionContext.scopes, 'twilio', name)) {
      this.denyForwarded();
    }

    const metadata = (session.state?.metadata ?? {}) as Record<string, unknown>;
    if (!this.isSessionToolAuthorized(metadata, name)) {
      this.denyForwarded();
    }
    const agentId = String(metadata?.agentId ?? '').trim();
    const threadId = String(metadata?.threadId ?? '').trim();
    if (!agentId || !threadId || agentId !== forwarded.agent_id || threadId !== forwarded.thread_id ||
        !forwarded.pod_id || !forwarded.job_id) {
      this.denyForwarded();
    }
    return {
      kind:       'local',
      session,
      runtime,
      agentId:    runtime.agentId!,
      podId:      runtime.podId,
      jobId:      runtime.jobId,
      threadId:   runtime.threadId!,
      subject:    forwarded.sub,
      orgId:      forwarded.org_id,
      taskIndex:  forwarded.task_index,
      generation: forwarded.tool_session_generation,
      accountId,
      expiresAt:  session.expiresAt,
      onServer,
    };
  }

  private resolveRemoteForwardedContext(
    name: string,
    forwarded: ToolExecutionContext,
    now: number,
    accountId?: string,
  ): ForwardedRemoteBinding {
    const sub = typeof forwarded.sub === 'string' ? forwarded.sub.trim() : '';
    const agentId = typeof forwarded.agent_id === 'string' ? forwarded.agent_id.trim() : '';
    const podId = typeof forwarded.pod_id === 'string' ? forwarded.pod_id.trim() : '';
    const threadId = typeof forwarded.thread_id === 'string' && forwarded.thread_id.trim()
      ? forwarded.thread_id.trim()
      : (typeof forwarded.request_id === 'string' ? forwarded.request_id.trim() : '');
    if (forwarded.v !== 1 || forwarded.aud !== 'sulla-tools' ||
        !Number.isFinite(forwarded.exp) || forwarded.exp * 1_000 <= now ||
        !sub || !agentId || !podId || !threadId ||
        !Array.isArray(forwarded.scopes) || !scopeAllows(forwarded.scopes, 'twilio', name)) {
      this.denyForwarded('remote relayed Twilio context failed claim or scope verification.');
    }
    if (forwarded.task_index !== undefined &&
        (typeof forwarded.task_index !== 'number' || !Number.isSafeInteger(forwarded.task_index) || forwarded.task_index < 0)) {
      this.denyForwarded('remote relayed Twilio context has an invalid task_index.');
    }
    if (forwarded.tool_session_generation !== undefined &&
        (typeof forwarded.tool_session_generation !== 'string' || !forwarded.tool_session_generation.trim())) {
      this.denyForwarded('remote relayed Twilio context has an invalid tool_session_generation.');
    }
    return {
      kind:       'remote',
      agentId,
      podId,
      jobId:      typeof forwarded.job_id === 'string' && forwarded.job_id.trim() ? forwarded.job_id.trim() : undefined,
      threadId,
      subject:    sub,
      orgId:      typeof forwarded.org_id === 'string' && forwarded.org_id.trim() ? forwarded.org_id.trim() : undefined,
      taskIndex:  forwarded.task_index,
      generation: forwarded.tool_session_generation,
      accountId,
      expiresAt:  forwarded.exp * 1_000,
      onServer:   true,
    };
  }

  private async issueForwardedBrokerContext(binding: ForwardedSessionBinding, signal: AbortSignal): Promise<ToolExecutionContext> {
    const execution = await this.localContexts.issueLocalBrokerContext({
      agentId:         binding.agentId,
      podId:           binding.podId,
      jobId:           binding.jobId,
      orgId:           binding.orgId,
      credentialScope: { integration_id: 'twilio', ...(binding.accountId ? { account_id: binding.accountId } : {}) },
      threadId:        binding.threadId,
      signal,
    });
    if (execution.sub !== binding.subject || execution.org_id !== binding.orgId) {
      return this.denyForwarded('issued Twilio broker subject or organization does not match the verified forwarded session.');
    }
    if (signal.aborted) return this.denyForwarded('forwarded Twilio authorization was invalidated before broker admission.');
    return {
      ...execution,
      ...(binding.onServer ? { on_server: true } : {}),
      ...(binding.taskIndex !== undefined ? { task_index: binding.taskIndex } : {}),
      ...(binding.generation ? { tool_session_generation: binding.generation } : {}),
    };
  }

  private boundSignalToExpiry(parentSignal: AbortSignal, expiresAt: number, onAbort: () => void): AbortSignal {
    const remainingMs = Math.min(Math.max(1, expiresAt - this.now()), MAX_ABORT_TIMEOUT_MS);
    const bounded = AbortSignal.any([parentSignal, AbortSignal.timeout(remainingMs)]);
    bounded.addEventListener('abort', onAbort, { once: true });
    if (bounded.aborted) onAbort();
    return bounded;
  }

  private validateOptionalAccountId(accountId: string | undefined): string | undefined {
    if (accountId === undefined) return undefined;
    if (typeof accountId !== 'string' || !TWILIO_ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
    }
    return accountId;
  }

  private isSessionToolAuthorized(metadata: Record<string, unknown>, toolName: string): boolean {
    if (!this.awarenessPolicy.allowsTool(metadata, toolName)) {
      return false;
    }
    const allowed = metadata.allowedToolNames;
    if (allowed !== undefined) {
      return Array.isArray(allowed)
        && allowed.length > 0
        && sessionAllowsTool(allowed, toolName, metadata, this.awarenessPolicy);
    }
    const agent = metadata.agent;
    if (agent && typeof agent === 'object' && 'tools' in agent) {
      const configuredTools = (agent as { tools?: unknown }).tools;
      if (configuredTools !== undefined) {
        if (!Array.isArray(configuredTools)) {
          return false;
        }
        if (
          configuredTools.length > 0
          && !configuredTools.some(item => typeof item === 'string' && item.trim().length > 0)
        ) {
          return false;
        }
      }
    }
    return this.definitionToolPolicy.allows(metadata, toolName);
  }

  private denyForwarded(reason = 'forwarded Twilio context must match a live Desktop-owned container session.'): never {
    throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: ${ reason }`);
  }

  private hostLocalJobId(metadata: Record<string, unknown>): string | undefined {
    const delegatedJob = typeof metadata.delegatedJobId === 'string' ? metadata.delegatedJobId.trim() : '';
    const workerTask = metadata.workerModelTask && typeof metadata.workerModelTask === 'object'
      ? metadata.workerModelTask as Record<string, unknown>
      : undefined;
    const workerJob = typeof workerTask?.jobId === 'string' ? workerTask.jobId.trim() : '';
    const job = typeof metadata.jobId === 'string' ? metadata.jobId.trim() : '';
    return delegatedJob || workerJob || job || undefined;
  }

  private hostLocalTaskIndex(metadata: Record<string, unknown>): number {
    const workerTask = metadata.workerModelTask && typeof metadata.workerModelTask === 'object'
      ? metadata.workerModelTask as Record<string, unknown>
      : undefined;
    const candidates = [metadata.delegatedTaskIndex, workerTask?.taskIndex, metadata.taskIndex];
    return candidates.find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ?? 0;
  }

  private watchLifecycle(session: ToolSession, parentSignal: AbortSignal, runtime?: AgentContainerRuntimeBinding): {
    signal:  AbortSignal;
    dispose: () => void;
  } {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const unwatchSession = this.sessions.watchToolSessionInvalidation?.(session.id, session.clerkGeneration, abort) ?? (() => {});
    const unwatchRuntime = runtime ? (this.runtimeRegistry.watchInvalidation?.(runtime, abort) ?? (() => {})) : () => {};
    const signal = AbortSignal.any([parentSignal, controller.signal]);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      unwatchSession();
      unwatchRuntime();
    };
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) dispose();
    return { signal, dispose };
  }
}
