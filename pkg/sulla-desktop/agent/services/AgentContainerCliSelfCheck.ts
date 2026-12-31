// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StartCancellationPolicy } from './AgentContainerStartupRetry';

/** A failed CLI self-check; the workspace may still run, but its tools are unavailable. */
export class AgentCliSelfCheckError extends Error {
  readonly cliError: string;

  constructor(cliError: string) {
    const cappedCliError = AgentCliSelfCheckError.capText(cliError);
    super(AgentCliSelfCheckError.capText(`The sulla CLI does not work in this agent's container: ${ cappedCliError }`));
    this.cliError = cappedCliError;
    this.name = 'AgentCliSelfCheckError';
  }

  static capText(text: string): string {
    return text.length > 500 ? `${ text.slice(0, 497) }...` : text;
  }

  /** The self-check failure in `error`, also when a failed cleanup wrapped it in an AggregateError. */
  static find(error: unknown): AgentCliSelfCheckError | undefined {
    if (error instanceof AgentCliSelfCheckError) return error;
    if (error instanceof AggregateError) return error.errors.find((inner): inner is AgentCliSelfCheckError => inner instanceof AgentCliSelfCheckError);
    return undefined;
  }
}

export type AgentContainerExec = (args: string[], input?: string, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;

/**
 * Runs one harmless `sulla` call in the agent's container. This validates the same
 * CLI/session/lease path the agent uses; it does not gate launch or the first turn.
 *
 * The call is a read-only catalog tool: it takes the whole path (session
 * directory, lease, sulla-tools authentication) without reaching Desktop or
 * adding a tool card. Only that path is judged. An answer that comes after
 * authentication, such as an agent whose tool list leaves this tool out, passes.
 */
export class AgentContainerCliSelfCheck {
  static readonly COMMAND: readonly string[] = ['timeout', '20', 'sulla', 'files/collections', '{}'];
  static readonly RETRY_DELAYS_MS: readonly number[] = [0, 1_000, 3_000];
  /** The CLI's own refusal (bad session directory, no lease). Repeating the call cannot change it. */
  private static readonly REFUSED_EXIT_CODE = 77;
  private static readonly AUTHENTICATED_ERRORS: ReadonlySet<string> = new Set(['scope', 'credential_scope', 'tool_execution_failed', 'deadline_exceeded']);
  private static readonly SECRETS: readonly [RegExp, string][] = [
    [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@'],
    [/\bBearer\s+\S+/gi, 'Bearer [redacted]'],
    [/((?:authorization|token|password|secret|session|api[_-]?key)["']?\s*[=:]\s*["']?)(?!Bearer \[redacted\])[^\s"',}]+/gi, '$1[redacted]'],
    // Signed tokens (two or more long dot-separated parts), but not file paths.
    [/(?<![\w/.-])[\w-]{16,}(?:\.[\w-]{16,})+/g, '[redacted]'],
    [/\b(?:sk-|github_pat_|gh[pousr]_|xox[abprse]-)[\w-]{8,}/g, '[redacted]'],
  ];

  constructor(
    private readonly exec: AgentContainerExec,
    wait?: (delayMs: number) => Promise<void>,
    private readonly cancellation = new StartCancellationPolicy(),
  ) {
    this.wait = wait ?? ((delayMs, signal) => this.waitWithSignal(delayMs, signal));
  }

  private readonly wait: (delayMs: number, signal?: AbortSignal) => Promise<void>;

  private waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(this.cancellation.cancellationError(signal.reason));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(this.cancellation.cancellationError(signal?.reason));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  /** `dockerExecArgs` is what follows `docker exec` for this agent (AgentContainerExecArgs). `secrets` never reach the error text. */
  async run(dockerExecArgs: readonly string[], secrets: readonly string[] = [], signal?: AbortSignal): Promise<void> {
    let failure = '';
    for (const delayMs of AgentContainerCliSelfCheck.RETRY_DELAYS_MS) {
      if (delayMs) await this.wait(delayMs, signal);
      if (signal?.aborted) throw this.cancellation.cancellationError(signal.reason);
      try {
        const { stdout } = await this.exec(['docker', 'exec', ...dockerExecArgs, ...AgentContainerCliSelfCheck.COMMAND], undefined, signal);
        const refused = this.refusal(stdout);
        if (!refused) return;
        failure = refused;
      } catch (error) {
        if (this.cancellation.isCancellation(error, signal)) throw this.cancellation.cancellationError(error);
        const { exitCode, stderr, message } = error as { exitCode?: unknown; stderr?: string; message?: string };
        failure = exitCode === 124 ? 'the call timed out' : stderr?.trim() || message || String(error);
        if (exitCode === AgentContainerCliSelfCheck.REFUSED_EXIT_CODE) break;
      }
    }
    throw new AgentCliSelfCheckError(this.redact(failure, secrets));
  }

  /**
   * The CLI exits 0 on an HTTP error, so the reply itself says whether the call was authenticated.
   * Fails closed: only `success: true` or an allowlisted post-authentication error passes; an
   * empty, malformed or unknown-shape reply (e.g. an empty 204/5xx body) is a refusal.
   */
  private refusal(stdout: string): string | undefined {
    const text = stdout.trim();
    if (!text) return 'empty reply from the sulla tool service';
    let reply: { success?: unknown; error?: { code?: unknown; message?: unknown } } | null;
    try { reply = JSON.parse(text) } catch { return `unexpected reply: ${ text.slice(0, 200) }` }
    if (!reply || typeof reply !== 'object') return `unexpected reply: ${ text.slice(0, 200) }`;
    if (reply.success === true) return undefined;
    if (reply.success !== false) return `unexpected reply: ${ text.slice(0, 200) }`;
    const code = String(reply.error?.code ?? 'unknown');
    if (AgentContainerCliSelfCheck.AUTHENTICATED_ERRORS.has(code)) return undefined;
    return `${ code }: ${ String(reply.error?.message ?? 'no message') }`;
  }

  private redact(text: string, secrets: readonly string[]): string {
    const known = secrets.filter(Boolean).reduce((out, secret) => out.replaceAll(secret, '[redacted]'), text);
    return AgentCliSelfCheckError.capText(
      AgentContainerCliSelfCheck.SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), known),
    );
  }
}

export interface BackgroundAgentContainerCliSelfCheckInput {
  dockerExecArgs: readonly string[] | (() => readonly string[]);
  secrets?: readonly string[];
  signal?: AbortSignal;
  threadId?: string;
  containerName: string;
  jobId: string;
  taskIndex: number;
}

export interface AgentContainerCliSelfCheckReporter {
  raise(threadId: string, summary: string, blocker: string): Promise<unknown>;
}

/**
 * Starts the CLI check on a later event-loop turn and reports failures best-effort.
 * It intentionally exposes the check, reporter, logger, and scheduler as constructor
 * dependencies so callers can prove the launcher never waits for the CLI or reporter.
 */
export class BackgroundAgentContainerCliSelfCheck {
  private readonly cancellation: StartCancellationPolicy;

  constructor(
    private readonly selfCheck: Pick<AgentContainerCliSelfCheck, 'run'>,
    private readonly reporter: AgentContainerCliSelfCheckReporter,
    private readonly warn: (message: string) => void,
    private readonly schedule: (callback: () => void) => void = callback => { setImmediate(callback) },
    cancellation = new StartCancellationPolicy(),
  ) {
    this.cancellation = cancellation;
  }

  /** Fire-and-forget: no promise from the CLI or blocker reporter is returned to the launch path. */
  start(input: BackgroundAgentContainerCliSelfCheckInput): void {
    if (input.signal?.aborted) return;
    try {
      this.schedule(() => {
        if (input.signal?.aborted) return;
        void this.runAndReport(input).catch(() => this.warnSafely(
          `[AgentContainer] ${ input.containerName } job ${ input.jobId } task ${ input.taskIndex }: background CLI self-check runner failed`,
        ));
      });
    } catch {
      this.warnSafely(`[AgentContainer] ${ input.containerName } job ${ input.jobId } task ${ input.taskIndex }: could not schedule background CLI self-check`);
    }
  }

  private async runAndReport(input: BackgroundAgentContainerCliSelfCheckInput): Promise<void> {
    try {
      const dockerExecArgs = typeof input.dockerExecArgs === 'function'
        ? input.dockerExecArgs()
        : input.dockerExecArgs;
      await this.selfCheck.run(dockerExecArgs, input.secrets ?? [], input.signal);
    } catch (error) {
      if (this.cancellation.isCancellation(error, input.signal)) return;
      const cliError = error instanceof AgentCliSelfCheckError
        ? error.cliError
        : 'self-check failed unexpectedly; details redacted';
      this.warnSafely(`[AgentContainer] ${ input.containerName } job ${ input.jobId } task ${ input.taskIndex }: ${ cliError }`);
      const threadId = input.threadId;
      if (!threadId || input.signal?.aborted) return;
      await Promise.resolve()
        .then(() => input.signal?.aborted ? undefined : this.reporter.raise(
          threadId,
          'Workspace tools are broken: container CLI self-check failed',
          cliError,
        ))
        .catch(() => this.warnSafely(
          `[AgentContainer] ${ input.containerName } job ${ input.jobId } task ${ input.taskIndex }: could not report CLI self-check failure`,
        ));
    }
  }

  private warnSafely(message: string): void {
    try { this.warn(message) } catch { /* diagnostics must never affect agent startup */ }
  }
}
