// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import { clampTimeoutMs, normalizeTimeoutMs } from '../util/timeoutUnits';
import { HOST_ACCESS_DISABLED_MESSAGE, isHostAccessEnabled } from '../util/hostAccess';

/**
 * ExecHost — LAST RESORT shell on the host macOS machine (NOT the Sulla VM).
 *
 * Everyday work must stay in the VM via the regular `exec` tool. Project
 * files live in VM worktrees (/mnt/worktrees) and Sulla Files, so installs,
 * builds, tests, and sulla CLI calls do not need host execution. The host
 * home directory is not shared into the VM.
 * Use this tool only when the parent host MUST be used (host-only
 * binaries/GUI apps, host Docker Desktop, tools unavailable in the VM, or
 * an explicit user request). Prefer reaching host services from the VM at
 * gateway IP 192.168.5.2 when that is enough.
 *
 * Uses the user's login shell so PATH includes Homebrew, nvm, rbenv, etc.
 * Gated by application.hostAccess (Preferences → Application →
 * Administrative Access → "Allow access to the host machine"). Fails
 * closed if that setting is off.
 *
 * Prefer this over the AppleScript→Terminal bridge when host execution is
 * truly required — no Terminal window pops up; output returns inline.
 */
export class ExecHostWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const command = String(input.command ?? input.cmd ?? '').trim();
    if (!command) {
      return { successBoolean: false, responseString: 'Missing required field: command (or cmd).' };
    }

    if (!await isHostAccessEnabled()) {
      return { successBoolean: false, responseString: HOST_ACCESS_DISABLED_MESSAGE };
    }

    const cwd       = input.cwd ? String(input.cwd).trim() : undefined;
    // `timeoutMs` is always milliseconds; `timeout` is ms but agents often send seconds.
    const timeoutMs = input.timeoutMs != null && input.timeoutMs !== ''
      ? clampTimeoutMs(Number(input.timeoutMs) || 60_000)
      : normalizeTimeoutMs(input.timeout, 60_000);
    const stdin     = input.stdin ? String(input.stdin) : undefined;
    const foreground = input.foreground === true || input.foreground === 'true';

    // Use the user's configured login shell so PATH includes Homebrew, nvm, etc.
    // Require an absolute path — process.env.SHELL is always /bin/zsh or /bin/bash
    // on macOS. Fall back to /bin/bash if SHELL is unset or a bare name.
    const shell = (process.env.SHELL ?? '').startsWith('/') ? process.env.SHELL! : '/bin/bash';

    // Prefix with cd when a working directory is requested.
    // Launch apps in the background unless asked otherwise, so `open` never
    // pulls the user onto another Space or out of a full-screen app.
    const effective = foreground ? command : backgroundOpen(command);
    const script = cwd ? `cd ${ singleQuote(cwd) } && ${ effective }` : effective;

    try {
      // Passing the full path (e.g. /bin/zsh) bypasses CommandRunner's
      // special-case rewrite for bare "bash"/"zsh" names, so spawn receives
      // the args exactly as given: ['-lc', script].
      const res = await runCommand(shell, ['-lc', script], {
        timeoutMs,
        maxOutputChars: 160_000,
        stdin,
        // runInGuest is false by default → executes on the host process
      });

      if (res.exitCode === -1 && res.stderr.includes('[timeout]')) {
        return {
          successBoolean: false,
          responseString: `Command timed out after ${ timeoutMs } ms (killed). Pass "timeout" in milliseconds, e.g. 120000.`,
        };
      }

      if (res.exitCode !== 0) {
        return {
          successBoolean: false,
          responseString: `Command exited ${ res.exitCode }:\n${ res.stderr || res.stdout }`,
        };
      }

      return {
        successBoolean: true,
        responseString: res.stdout || res.stderr || '(no output)',
      };
    } catch (err: any) {
      return { successBoolean: false, responseString: `exechost failed: ${ err.message }` };
    }
  }
}

/**
 * Add `-g` (don't bring the app to the foreground) to every `open` command
 * that starts a statement and doesn't already pass -g. Exported for tests.
 */
export function backgroundOpen(command: string): string {
  return command.replace(
    /(^|[;&|(]\s*|\n\s*)open(?=[ \t])(?![^\n;&|]*[ \t]-[a-zA-Z]*g[a-zA-Z]*\b)/g,
    '$1open -g',
  );
}

/** Wrap a string in single quotes, escaping any embedded single quotes. */
function singleQuote(s: string): string {
  return `'${ s.replace(/'/g, `'"'"'`) }'`;
}

// Comment-only control for #3642 source-path test selection; do not merge.
