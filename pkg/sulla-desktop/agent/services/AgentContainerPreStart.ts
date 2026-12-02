// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { connectServiceNetworkCommand } from '@pkg/backend/threatProxyEgress';

const DEFAULT_PRESTART_TIMEOUT_MS = 20_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

export interface GuestCommandOptions { timeoutMs?: number; signal?: AbortSignal }
export type GuestCommandRunner = (
  args: string[], input?: string, options?: GuestCommandOptions,
) => Promise<{ stdout: string; stderr: string }>;

export class AgentContainerPreparationTimeout extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Agent container pre-start preparation timed out after ${ timeoutMs }ms`);
    this.name = 'AgentContainerPreparationTimeout';
  }
}

class AgentContainerPreparationBudget {
  readonly controller = new AbortController();
  readonly deadlineAt: number;
  readonly signal = this.controller.signal;
  private failure?: Error;
  private timer: ReturnType<typeof setTimeout>;
  private readonly failurePromise: Promise<never>;
  private rejectFailure!: (error: Error) => void;
  private readonly abortHandler: () => void;

  constructor(private readonly timeoutMs: number, private readonly callerSignal?: AbortSignal) {
    this.deadlineAt = Date.now() + timeoutMs;
    this.failurePromise = new Promise<never>((_resolve, reject) => { this.rejectFailure = reject });
    void this.failurePromise.catch(() => {});
    this.abortHandler = () => this.fail(this.createAbortError());
    callerSignal?.addEventListener('abort', this.abortHandler, { once: true });
    this.timer = setTimeout(() => this.fail(new AgentContainerPreparationTimeout(timeoutMs)), timeoutMs);
    if (typeof this.timer === 'object' && this.timer !== null && 'unref' in this.timer) {
      (this.timer as { unref?: () => void }).unref?.();
    }
    if (callerSignal?.aborted) this.abortHandler();
  }

  async run<T>(operation: (options: GuestCommandOptions) => Promise<T>): Promise<T> {
    this.throwIfFailed();
    const remainingMs = Math.max(1, this.deadlineAt - Date.now());
    const result = await Promise.race([
      Promise.resolve().then(() => {
        this.throwIfFailed();
        return operation({ timeoutMs: remainingMs, signal: this.signal });
      }),
      this.failurePromise,
    ]);
    this.throwIfFailed();

    return result as T;
  }

  async sleep(delayMs: number): Promise<void> {
    this.throwIfFailed();
    const remainingMs = this.deadlineAt - Date.now();
    if (remainingMs <= 0) throw new AgentContainerPreparationTimeout(this.timeoutMs);
    await Promise.race([
      new Promise<void>(resolve => setTimeout(resolve, Math.min(delayMs, remainingMs))),
      this.failurePromise,
    ]);
    this.throwIfFailed();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.callerSignal?.removeEventListener('abort', this.abortHandler);
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.controller.abort(error);
    this.rejectFailure(error);
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
    if (this.callerSignal?.aborted) throw this.createAbortError();
  }

  private createAbortError(): Error {
    const reason = this.callerSignal?.reason;
    if (reason instanceof Error && reason.name === 'AbortError') return reason;
    const error = new Error('Agent container pre-start preparation was aborted', { cause: reason });
    error.name = 'AbortError';
    return error;
  }
}

/** Performs serialized, bounded preparation against one immutable Docker ID. */
export class AgentContainerPreStart {
  constructor(
    private readonly runGuestExec: GuestCommandRunner,
    private readonly timeoutMs = DEFAULT_PRESTART_TIMEOUT_MS,
    private readonly cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
  ) {}

  async prepare(
    containerId: string,
    agentId: string | undefined,
    jobId: string,
    attemptId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const budget = new AgentContainerPreparationBudget(this.timeoutMs, signal);
    try {
      await this.registerFilesActor(containerId, agentId, jobId, attemptId, budget);
      await this.connectServiceNetwork(containerId, budget);
    } catch (error) {
      try {
        await this.fenceFilesActor(containerId, attemptId);
      } catch (cleanupError) {
        if (error instanceof Error) Object.assign(error, { cleanupError });
      }
      throw error;
    } finally {
      budget.dispose();
    }
  }

  async fenceFilesActor(containerId: string, attemptId: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(containerId) || !/^[A-Za-z0-9-]{1,80}$/.test(attemptId)) return;
    const budget = new AgentContainerPreparationBudget(this.cleanupTimeoutMs);
    try {
      await budget.run(options => this.runGuestExec([
        'sh', '-c', [
          'set -eu',
          'root=/var/lib/sulla/files-fuse/actors',
          'sudo install -d -m 0700 "$root"',
          "sudo flock \"$root/.lock-$1\" sh -c 'root=$1; id=$2; attempt=$3; : > \"$root/.revoked-$id-$attempt\"; rm -f \"$root/$id\"' sh \"$root\" \"$1\" \"$2\"",
        ].join('; '), 'sulla-files-actor-fence', containerId, attemptId,
      ], undefined, options));
    } finally {
      budget.dispose();
    }
  }

  private async registerFilesActor(
    containerId: string,
    agentId: string | undefined,
    jobId: string,
    attemptId: string,
    budget: AgentContainerPreparationBudget,
  ): Promise<void> {
    if (!agentId || /[\r\n:]/.test(agentId) || /[\r\n:]/.test(jobId) ||
        !/^[a-f0-9]{64}$/.test(containerId) || !/^[A-Za-z0-9-]{1,80}$/.test(attemptId)) return;
    const payload = Buffer.from(`${ agentId }:${ jobId }`).toString('base64');
    await budget.run(options => this.runGuestExec([
      'sh', '-c', [
        'set -eu',
        'root=/var/lib/sulla/files-fuse/actors',
        'sudo install -d -m 0700 "$root"',
        // The lock serializes a late publisher with fencing. The persistent
        // per-ID attempt marker also rejects registration that starts later.
        "sudo flock \"$root/.lock-$1\" sh -c 'root=$1; id=$2; attempt=$3; payload=$4; marker=\"$root/.revoked-$id-$attempt\"; [ ! -e \"$marker\" ] || exit 0; tmp=\"$root/.actor-$id-$attempt-$$\"; printf %s \"$payload\" | base64 -d > \"$tmp\"; chmod 0400 \"$tmp\"; if [ -e \"$marker\" ]; then rm -f \"$tmp\"; exit 0; fi; mv -f \"$tmp\" \"$root/$id\"' sh \"$root\" \"$1\" \"$2\" \"$3\"",
      ].join('; '), 'sulla-files-actor-register', containerId, attemptId, payload,
    ], undefined, options));
  }

  private async connectServiceNetwork(containerId: string, budget: AgentContainerPreparationBudget): Promise<void> {
    const connected = async() => (await budget.run(options => this.runGuestExec([
      'docker', 'inspect', '--format', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}', containerId,
    ], undefined, options))).stdout.split(/\s+/).includes('sulla_default');

    for (let attempt = 1; ; attempt++) {
      try {
        await budget.run(options => this.runGuestExec(
          connectServiceNetworkCommand('sulla_default', containerId), undefined, options,
        ));
        return;
      } catch (error) {
        if (budget.signal.aborted || error instanceof AgentContainerPreparationTimeout ||
            (error instanceof Error && error.name === 'AbortError')) throw error;
        let isConnected = false;
        try {
          isConnected = await connected();
        } catch (inspectError) {
          if (this.isTerminalPreparationFailure(inspectError, budget)) throw inspectError;
        }
        if (isConnected) return;
        if (attempt >= 3) throw error;
        await budget.sleep(1_000 * attempt);
      }
    }
  }

  private isTerminalPreparationFailure(error: unknown, budget: AgentContainerPreparationBudget): boolean {
    return budget.signal.aborted || error instanceof AgentContainerPreparationTimeout ||
      (error instanceof Error && (error.name === 'AbortError' || /timed out/i.test(error.message)));
  }
}
