// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn, type ChildProcess } from 'node:child_process';

import { ensureCloudflared } from '../../../cloudflaredBinary';

const TUNNEL_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const MAX_OUTPUT_BUFFER_CHARS = 20_000;

export interface TwilioTunnelLogger {
  info?:  (...args: unknown[]) => void;
  warn?:  (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface TwilioTunnelUnexpectedExitInfo {
  code:   number | null;
  signal: NodeJS.Signals | null;
  reason: string;
}

export interface TwilioTunnelStartOptions {
  onUnexpectedExit?: (info: TwilioTunnelUnexpectedExitInfo) => void;
  signal?:           AbortSignal;
}

export interface TwilioTunnelStartResult {
  publicOrigin: string;
  pid:          number | undefined;
}

export type TwilioTunnelSpawnFn = typeof spawn;

export interface TwilioTunnelSupervisorOptions {
  ensureBinary?:     () => Promise<string>;
  spawnProcess?:     TwilioTunnelSpawnFn;
  startupTimeoutMs?: number;
  killGraceMs?:      number;
  logger?:           TwilioTunnelLogger;
}

interface TwilioTunnelStartupAttempt {
  readonly epoch: number;
  cancelled:      boolean;
}

/**
 * Supervises a dedicated Cloudflare Quick Tunnel (`cloudflared`) process for
 * Twilio live voice webhooks without cookie auth or idle-sweeping.
 */
export class TwilioTunnelSupervisor {
  private readonly ensureBinary: () => Promise<string>;
  private readonly spawnProcess: TwilioTunnelSpawnFn;
  private readonly startupTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly logger: TwilioTunnelLogger;

  private child: ChildProcess | null = null;
  private publicOrigin: string | null = null;
  private starting = false;
  private stopping = false;
  private startEpoch = 0;
  private activeStartAttempt: TwilioTunnelStartupAttempt | null = null;
  private stopPromise: Promise<void> | null = null;
  private detachRuntimeListeners: (() => void) | null = null;
  private cancelStartup: ((reason: string) => void) | null = null;

  constructor(options: TwilioTunnelSupervisorOptions = {}) {
    this.ensureBinary = options.ensureBinary ?? (() => ensureCloudflared());
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.startupTimeoutMs = TwilioTunnelSupervisor.normalizePositiveMs(
      options.startupTimeoutMs,
      DEFAULT_STARTUP_TIMEOUT_MS,
      'startupTimeoutMs',
    );
    this.killGraceMs = TwilioTunnelSupervisor.normalizePositiveMs(
      options.killGraceMs,
      DEFAULT_KILL_GRACE_MS,
      'killGraceMs',
    );
    this.logger = options.logger ?? {};
  }

  /**
   * Starts a dedicated `cloudflared` tunnel targeting `http://127.0.0.1:<localPort>`.
   * Rejects if already starting or running, and guarantees child termination on
   * startup failure, timeout, or AbortSignal cancellation.
   */
  async start(localPort: number, options: TwilioTunnelStartOptions = {}): Promise<TwilioTunnelStartResult> {
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65_535) {
      throw new RangeError(`localPort must be an integer between 1 and 65535 (got ${ localPort }).`);
    }
    if (this.starting || this.child !== null) {
      throw new Error('TwilioTunnelSupervisor is already starting or running.');
    }
    if (this.stopping) {
      throw new Error('TwilioTunnelSupervisor is currently stopping.');
    }
    if (options.signal?.aborted) {
      throw new Error('Twilio tunnel startup was aborted before starting.');
    }

    const epoch = ++this.startEpoch;
    const attempt: TwilioTunnelStartupAttempt = { epoch, cancelled: false };
    this.activeStartAttempt = attempt;
    this.starting = true;
    this.stopping = false;
    let spawnedChild: ChildProcess | null = null;
    let exitedDuringStartup = false;
    let erroredDuringStartup = false;

    try {
      if (!this.isStartupAttemptActive(attempt)) {
        throw new Error('Twilio tunnel startup was cancelled by stop().');
      }

      const binaryPath = await this.ensureBinary();
      if (!this.isStartupAttemptActive(attempt) || this.stopping) {
        throw new Error('Twilio tunnel startup was cancelled by stop().');
      }
      if (options.signal?.aborted) {
        throw new Error('Twilio tunnel startup was aborted while resolving cloudflared.');
      }

      const targetUrl = `http://127.0.0.1:${ localPort }`;
      const args = ['tunnel', '--url', targetUrl, '--no-autoupdate'];
      spawnedChild = this.spawnProcess(binaryPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = spawnedChild;

      const publicOrigin = await this.waitForTunnelOrigin(
        spawnedChild,
        binaryPath,
        options.signal,
        () => { exitedDuringStartup = true },
        () => { erroredDuringStartup = true },
      );

      if (!this.isStartupAttemptActive(attempt) || this.stopping || options.signal?.aborted) {
        throw new Error('Twilio tunnel startup was cancelled before completion.');
      }

      this.publicOrigin = publicOrigin;
      this.starting = false;
      this.activeStartAttempt = null;

      // Drain pipes continuously so full buffers cannot stall cloudflared.
      spawnedChild.stdout?.resume?.();
      spawnedChild.stderr?.resume?.();

      this.attachRuntimeListeners(spawnedChild, options.onUnexpectedExit);
      this.logger.info?.('[TwilioTunnelSupervisor] Tunnel started', {
        publicOrigin,
        pid: spawnedChild.pid,
      });

      return {
        publicOrigin,
        pid: spawnedChild.pid,
      };
    } catch (error) {
      const isCurrentAttempt = this.activeStartAttempt === attempt && this.startEpoch === attempt.epoch;
      if (isCurrentAttempt) {
        this.activeStartAttempt = null;
        this.starting = false;
        this.publicOrigin = null;
        this.detachRuntimeListeners?.();
        this.detachRuntimeListeners = null;
      }

      if (spawnedChild) {
        try {
          if (this.stopPromise && this.child === spawnedChild) {
            await this.stopPromise;
          } else if (!exitedDuringStartup) {
            await this.terminateChild(spawnedChild, erroredDuringStartup);
          }
        } finally {
          if (this.child === spawnedChild) {
            this.child = null;
          }
        }
      }
      throw error;
    }
  }

  /**
   * Stops the supervised `cloudflared` process idempotently (SIGTERM, then SIGKILL
   * after `killGraceMs`). Safe to call repeatedly or when never started.
   */
  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const activeChild = this.child;
    const activeAttempt = this.activeStartAttempt;
    if (!activeChild && !this.starting && !activeAttempt) {
      this.publicOrigin = null;
      this.stopping = false;
      return;
    }

    this.stopping = true;
    if (activeAttempt) {
      activeAttempt.cancelled = true;
      this.activeStartAttempt = null;
    }
    this.detachRuntimeListeners?.();
    this.detachRuntimeListeners = null;

    if (this.cancelStartup) {
      this.cancelStartup('Twilio tunnel startup was cancelled by stop().');
    }

    const run = (async() => {
      try {
        if (activeChild) {
          await this.terminateChild(activeChild, false);
        }
      } finally {
        if (this.child === activeChild) {
          this.child = null;
        }
        this.publicOrigin = null;
        this.activeStartAttempt = null;
        this.starting = false;
        this.stopping = false;
        this.stopPromise = null;
      }
    })();

    this.stopPromise = run;
    return run;
  }

  private isStartupAttemptActive(attempt: TwilioTunnelStartupAttempt): boolean {
    return !attempt.cancelled &&
      this.activeStartAttempt === attempt &&
      this.startEpoch === attempt.epoch;
  }

  isRunning(): boolean {
    if (this.child === null || this.publicOrigin === null || this.stopping) {
      return false;
    }
    return !TwilioTunnelSupervisor.hasExited(this.child);
  }

  getPublicOrigin(): string | null {
    return this.publicOrigin;
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  private waitForTunnelOrigin(
    child: ChildProcess,
    binaryPath: string,
    signal: AbortSignal | undefined,
    markExited: () => void,
    markErrored: () => void,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let output = '';

      const cancelFn = (reason: string) => {
        finishReject(new Error(reason));
      };

      const cleanup = () => {
        clearTimeout(timer);
        if (this.cancelStartup === cancelFn) {
          this.cancelStartup = null;
        }
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onData);
        child.off('error', onError);
        child.off('exit', onExit);
        signal?.removeEventListener('abort', onAbort);
      };

      const finishResolve = (origin: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(origin);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onData = (chunk: Buffer | string) => {
        output = (output + chunk.toString()).slice(-MAX_OUTPUT_BUFFER_CHARS);
        const match = TUNNEL_URL_PATTERN.exec(output);
        if (!match) return;
        try {
          const origin = new URL(match[0]).origin;
          finishResolve(origin);
        } catch (parseErr) {
          finishReject(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
        }
      };

      const onError = (err: NodeJS.ErrnoException) => {
        markErrored();
        if (err.code === 'ENOENT') {
          finishReject(new Error(`cloudflared binary was not found at ${ binaryPath }.`));
          return;
        }
        finishReject(err instanceof Error ? err : new Error(String(err)));
      };

      const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
        markExited();
        const detail = exitSignal ? `signal ${ exitSignal }` : `code ${ code }`;
        const tail = output.trim().slice(-300);
        finishReject(
          new Error(
            tail
              ? `cloudflared exited (${ detail }) before publishing a tunnel URL: ${ tail }`
              : `cloudflared exited (${ detail }) before publishing a tunnel URL.`,
          ),
        );
      };

      const onAbort = () => {
        finishReject(new Error('Twilio tunnel startup was aborted.'));
      };

      const timer = setTimeout(() => {
        finishReject(new Error(`Timed out after ${ this.startupTimeoutMs }ms waiting for cloudflared tunnel URL.`));
      }, this.startupTimeoutMs);

      this.cancelStartup = cancelFn;

      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });

      if (signal?.aborted) {
        onAbort();
      }
    });
  }

  private attachRuntimeListeners(
    child: ChildProcess,
    onUnexpectedExit?: (info: TwilioTunnelUnexpectedExitInfo) => void,
  ): void {
    let notified = false;

    const detach = () => {
      child.off('exit', handleExit);
      child.off('error', handleError);
    };

    const handleUnexpected = (info: TwilioTunnelUnexpectedExitInfo) => {
      if (notified || this.stopping) return;
      notified = true;
      detach();
      if (this.detachRuntimeListeners === detach) {
        this.detachRuntimeListeners = null;
      }
      if (this.child === child) {
        this.child = null;
        this.publicOrigin = null;
      }
      this.logger.warn?.('[TwilioTunnelSupervisor] Tunnel exited unexpectedly', info);
      if (onUnexpectedExit) {
        try {
          onUnexpectedExit(info);
        } catch (callbackErr) {
          this.logger.error?.('[TwilioTunnelSupervisor] onUnexpectedExit handler threw', {
            error: callbackErr instanceof Error ? callbackErr.message : String(callbackErr),
          });
        }
      }
    };

    const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const reason = signal
        ? `cloudflared terminated by signal ${ signal }`
        : `cloudflared exited with code ${ code ?? 'unknown' }`;
      handleUnexpected({ code, signal, reason });
    };

    const handleError = (err: Error) => {
      handleUnexpected({
        code:   null,
        signal: null,
        reason: err.message || 'cloudflared process emitted an error',
      });
    };

    this.detachRuntimeListeners = detach;
    child.on('exit', handleExit);
    child.on('error', handleError);
  }

  private async terminateChild(child: ChildProcess, skipGraceWait: boolean): Promise<void> {
    if (TwilioTunnelSupervisor.hasExited(child)) {
      return;
    }

    if (skipGraceWait) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already gone or never spawned.
      }
      return;
    }

    await new Promise<void>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const done = () => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        child.off('exit', onExit);
        resolve();
      };

      const onExit = () => {
        done();
      };

      child.once('exit', onExit);

      try {
        child.kill('SIGTERM');
      } catch {
        done();
        return;
      }

      if (finished || TwilioTunnelSupervisor.hasExited(child)) {
        done();
        return;
      }

      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process exited between timer fire and SIGKILL.
        }
        done();
      }, this.killGraceMs);
    });
  }

  private static hasExited(child: ChildProcess): boolean {
    return (child.exitCode !== null && child.exitCode !== undefined) ||
      (child.signalCode !== null && child.signalCode !== undefined);
  }

  private static normalizePositiveMs(value: number | undefined, fallback: number, name: string): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${ name } must be a positive finite number.`);
    }
    return value;
  }
}
