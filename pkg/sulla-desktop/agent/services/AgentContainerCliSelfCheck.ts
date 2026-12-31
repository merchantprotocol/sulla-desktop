// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StartCancellationPolicy } from './AgentContainerStartupRetry';

/** The in-container `sulla` CLI failed before the agent's first turn, so the agent was not started. */
export class AgentCliSelfCheckError extends Error {
  constructor(readonly cliError: string) {
    super(`The sulla CLI does not work in this agent's container, so the agent was not started: ${ cliError }`);
    this.name = 'AgentCliSelfCheckError';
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
 * Runs one harmless `sulla` call in the agent's container, exactly as the
 * agent's own commands run, before its first turn. Without it a container
 * whose CLI cannot load its lease starts an agent whose every tool call fails.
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
    private readonly wait: (delayMs: number) => Promise<void> = delayMs => new Promise(resolve => setTimeout(resolve, delayMs)),
    private readonly cancellation = new StartCancellationPolicy(),
  ) {}

  /** `dockerExecArgs` is what follows `docker exec` for this agent (AgentContainerExecArgs). `secrets` never reach the error text. */
  async run(dockerExecArgs: readonly string[], secrets: readonly string[] = [], signal?: AbortSignal): Promise<void> {
    let failure = '';
    for (const delayMs of AgentContainerCliSelfCheck.RETRY_DELAYS_MS) {
      if (delayMs) await this.wait(delayMs);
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
    return AgentContainerCliSelfCheck.SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), known);
  }
}
