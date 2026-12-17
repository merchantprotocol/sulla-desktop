// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { sessionAllowsTool } from './toolSessionPolicy';

import { TwilioError, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import { TWILIO_ACCOUNT_ID_PATTERN, TWILIO_DEADLINE_MS } from '@pkg/agent/integrations/twilio/TwilioEndpoints';
import type { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import { agentContainerRuntimeRegistry, type AgentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { scopeAllows } from '@pkg/runtime/capabilityToken';

import type { ToolSession } from './mcpToolSessions';

export const TWILIO_CONTAINER_DENIAL = 'twilio_container_isolation_unavailable';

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

interface ForwardedSessionBinding {
  session:     ToolSession;
  runtime:     AgentContainerRuntimeBinding;
  subject:     string;
  orgId?:      string;
  taskIndex:   number;
  generation?: string;
  accountId?:  string;
  expiresAt:   number;
}

/** Resolves Twilio callers only from the authenticated, live tool-session bearer. */
export class TwilioToolSessionResolver {
  constructor(
    private readonly sessions: ToolSessionLookup,
    private readonly localContexts: LocalContextIssuer,
    private readonly installationToken: () => string | null,
    private readonly awarenessPolicy: AgentAwarenessPolicy,
    private readonly now: () => number = Date.now,
    private readonly runtimeRegistry: Pick<AgentContainerRuntimeRegistry, 'require' | 'watchInvalidation'> = agentContainerRuntimeRegistry,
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

  /** Bind a forwarded Twilio call to its live Desktop-owned container/session lease. */
  async bindForwarded(
    worker: TwilioWorker,
    name: string,
    sessionId: unknown,
    forwarded: ToolExecutionContext | undefined,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<ToolSession['state']> {
    const validatedAccountId = this.validateOptionalAccountId(accountId);
    const startedAt = this.now();
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TWILIO_DEADLINE_MS)]);
    const resolve = () => this.resolveForwardedSession(sessionId, name, forwarded, validatedAccountId);
    const resolved = resolve();
    const lifetime = this.watchLifecycle(resolved.session, requestSignal, resolved.runtime);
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
    const deadlineAt = Math.min(startedAt + TWILIO_DEADLINE_MS, resolved.expiresAt, forwarded!.exp * 1_000,
      resolved.session.executionContext!.exp * 1_000);
    if (lifetime.signal.aborted || deadlineAt <= this.now()) {
      lifetime.dispose();
      throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: forwarded Twilio authorization expired.`);
    }
    const boundedSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.max(1, deadlineAt - this.now()))]);
    boundedSignal.addEventListener('abort', lifetime.dispose, { once: true });
    worker.bindTwilioCaller({
      execution,
      deadlineAt,
      signal:     boundedSignal,
      revalidate: async() => {
        if (boundedSignal.aborted || this.now() >= deadlineAt) {
          throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: forwarded Twilio authorization expired.`);
        }
        const current = resolve();
        return this.issueForwardedBrokerContext(current, boundedSignal);
      },
    });
    return resolved.session.state;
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
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TWILIO_DEADLINE_MS)]);
    let callerSignal = requestSignal;

    const resolveSession = async(pinnedState = expectedState, pinnedGeneration?: string) => {
      const session = this.sessions.getToolSession(bearer);
      if (!session || (pinnedState && session.state !== pinnedState)) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      if (!session.clerkGeneration || (pinnedGeneration && session.clerkGeneration !== pinnedGeneration)) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      const expiresAt = session.expiresAt;
      if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
        throw new TwilioError(403, 'The Twilio tool session is invalid or expired.');
      }
      let runtime: AgentContainerRuntimeBinding | undefined;
      if (session.executionContext) {
        try { runtime = this.runtimeRegistry.require(session.executionContext); } catch {
          throw new TwilioError(403, `${ TWILIO_CONTAINER_DENIAL }: the Twilio session is not bound to a live container.`);
        }
      }
      const metadata = (session.state?.metadata ?? {}) as Record<string, unknown>;
      const allowed = metadata?.allowedToolNames;
      if (!Array.isArray(allowed) || allowed.length === 0 || !sessionAllowsTool(allowed, name, metadata, this.awarenessPolicy)) {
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
    const lifetime = this.watchLifecycle(resolved.session, requestSignal, resolved.runtime);
    callerSignal = lifetime.signal;
    const deadlineAt = Math.min(startedAt + TWILIO_DEADLINE_MS, resolved.execution.exp * 1_000, resolved.expiresAt);
    if (lifetime.signal.aborted || deadlineAt <= this.now()) {
      lifetime.dispose();
      throw new TwilioError(403, 'The Twilio session authorization expired.');
    }
    const boundedSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.max(1, deadlineAt - this.now()))]);
    boundedSignal.addEventListener('abort', lifetime.dispose, { once: true });
    return {
      execution:  resolved.execution,
      deadlineAt,
      signal:     boundedSignal,
      revalidate: async() => {
        if (boundedSignal.aborted || this.now() >= deadlineAt) {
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
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.trim() !== sessionId ||
        (installationToken && sessionId === installationToken) ||
        forwarded.v !== 1 || forwarded.iss !== 'sulla-desktop' || forwarded.aud !== 'sulla-tools' ||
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
        !Number.isFinite(session.expiresAt) || session.expiresAt <= now ||
        !Number.isFinite(sessionContext.exp) || sessionContext.exp * 1_000 <= now ||
        (forwarded.tool_session_generation !== undefined && sessionContext.jti !== forwarded.tool_session_generation) ||
        sessionContext.sub !== forwarded.sub || sessionContext.org_id !== forwarded.org_id ||
        sessionContext.agent_id !== forwarded.agent_id || sessionContext.pod_id !== forwarded.pod_id ||
        sessionContext.job_id !== forwarded.job_id || sessionContext.thread_id !== forwarded.thread_id ||
        sessionContext.task_index !== forwarded.task_index || sessionContext.device_id !== forwarded.device_id ||
        runtime.taskIndex !== forwarded.task_index) {
      this.denyForwarded();
    }

    const metadata = (session.state?.metadata ?? {}) as Record<string, unknown>;
    const allowed = metadata?.allowedToolNames;
    if (!Array.isArray(allowed) || allowed.length === 0 || !sessionAllowsTool(allowed, name, metadata, this.awarenessPolicy)) {
      this.denyForwarded();
    }
    const agentId = String(metadata?.agentId ?? '').trim();
    const threadId = String(metadata?.threadId ?? '').trim();
    if (!agentId || !threadId || agentId !== forwarded.agent_id || threadId !== forwarded.thread_id ||
        !forwarded.pod_id || !forwarded.job_id) {
      this.denyForwarded();
    }
    return {
      session,
      runtime,
      subject:    forwarded.sub,
      orgId:      forwarded.org_id,
      taskIndex:  forwarded.task_index,
      generation: forwarded.tool_session_generation,
      accountId,
      expiresAt:  session.expiresAt,
    };
  }

  private async issueForwardedBrokerContext(binding: ForwardedSessionBinding, signal: AbortSignal): Promise<ToolExecutionContext> {
    const execution = await this.localContexts.issueLocalBrokerContext({
      agentId:         binding.runtime.agentId!,
      podId:           binding.runtime.podId,
      jobId:           binding.runtime.jobId,
      orgId:           binding.orgId,
      credentialScope: { integration_id: 'twilio', ...(binding.accountId ? { account_id: binding.accountId } : {}) },
      threadId:        binding.runtime.threadId!,
      signal,
    });
    if (execution.sub !== binding.subject || execution.org_id !== binding.orgId) {
      return this.denyForwarded('issued Twilio broker subject or organization does not match the verified forwarded session.');
    }
    if (signal.aborted) return this.denyForwarded('forwarded Twilio authorization was invalidated before broker admission.');
    return {
      ...execution,
      task_index: binding.taskIndex,
      ...(binding.generation ? { tool_session_generation: binding.generation } : {}),
    };
  }

  private validateOptionalAccountId(accountId: string | undefined): string | undefined {
    if (accountId === undefined) return undefined;
    if (typeof accountId !== 'string' || !TWILIO_ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
    }
    return accountId;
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
