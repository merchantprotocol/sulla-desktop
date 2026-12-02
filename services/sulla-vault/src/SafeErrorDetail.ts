// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Machine-readable cause fields that never carry message text. */
export interface SafeErrorCode {
  code?: string;
  errno?: number;
  syscall?: string;
}

/** Sanitized runtime crash diagnostics: the error's type and stack frames, never its message. */
export interface SafeRuntimeError {
  errorName: string;
  stack: string[];
}

/**
 * Extracts the parts of an error that are safe to print to Docker logs.
 *
 * Error messages can embed connection strings, request bodies or tokens, so only
 * authored config messages are kept (after redaction); everything else is reduced to
 * the error's code/errno/syscall, or its name and stack frames.
 */
export class SafeErrorDetail {
  private static readonly maxMessageLength = 500;
  private static readonly maxStackFrames = 30;
  private static readonly urlCredentials = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
  // A 24+ character run of base64/base64url/hex characters that contains a digit looks like a token.
  private static readonly tokenLike = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
  private static readonly safeCode = /^[A-Za-z0-9_]{1,40}$/;
  private static readonly safeSyscall = /^[a-z_]{1,40}$/;
  private static readonly safeName = /^[A-Za-z0-9_$.]{1,64}$/;

  /** Redacts URL credentials and token-like runs from an authored message. */
  redact(text: string): string {
    return text
      .slice(0, SafeErrorDetail.maxMessageLength)
      .replace(SafeErrorDetail.urlCredentials, '$1[REDACTED]@')
      .replace(SafeErrorDetail.tokenLike, run => (/\d/.test(run) ? '[REDACTED]' : run));
  }

  /** The redacted message of an Error, or undefined when there is none. */
  redactedMessage(error: unknown): string | undefined {
    const message = this.read(error, 'message');
    return typeof message === 'string' ? this.redact(message) : undefined;
  }

  /** The error's code/errno/syscall, each only when it has a safe, expected shape. */
  code(error: unknown): SafeErrorCode {
    const detail: SafeErrorCode = {};
    const code = this.read(error, 'code');
    const errno = this.read(error, 'errno');
    const syscall = this.read(error, 'syscall');
    if (typeof code === 'string' && SafeErrorDetail.safeCode.test(code)) detail.code = code;
    if (typeof errno === 'number' && Number.isInteger(errno)) detail.errno = errno;
    if (typeof syscall === 'string' && SafeErrorDetail.safeSyscall.test(syscall)) detail.syscall = syscall;
    return detail;
  }

  /** The error's type name and `at ...` stack frames; the message line(s) are dropped. */
  runtime(error: unknown): SafeRuntimeError {
    const name = this.read(error, 'name');
    const message = this.read(error, 'message');
    const rawStack = this.read(error, 'stack');
    // A multi-line message could contain a line that looks like a frame; drop it from the stack first.
    const stack = typeof rawStack === 'string' && typeof message === 'string' && message.length > 0
      ? rawStack.replace(message, '')
      : rawStack;
    const errorName = typeof name === 'string' && SafeErrorDetail.safeName.test(name)
      ? name
      : (error === null ? 'null' : typeof error);
    const frames = typeof stack === 'string'
      ? stack.split('\n').map(line => line.trim()).filter(line => line.startsWith('at ')).slice(0, SafeErrorDetail.maxStackFrames)
      : [];
    return { errorName, stack: frames };
  }

  /** Reads a property without letting a hostile getter throw out of a fatal handler. */
  private read(error: unknown, key: string): unknown {
    if (typeof error !== 'object' || error === null) return undefined;
    try {
      return (error as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  }
}
