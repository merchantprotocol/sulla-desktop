// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { runCommand } from '@pkg/agent/tools/util/CommandRunner';

export interface FunctionInstallDiagnosticsInput {
  guestInvocationDirectory: string | null;
  runtime: string;
  installPath?: string;
}

/** Best-effort guest-side probes for failed function dependency installation. */
export class FunctionInstallDiagnostics {
  constructor(private readonly commandRunner: typeof runCommand) {}

  async collect(input: FunctionInstallDiagnosticsInput): Promise<string> {
    try {
      const details = [`path sent to /install: ${ input.installPath === undefined ? '(not included)' : JSON.stringify(input.installPath) }`];
      const isNodeRuntime = input.runtime === 'node';
      const notApplicable = `not applicable (runtime is ${ input.runtime || 'unknown' })`;
      const [invocationDirectory, packageJson, nodeRuntime] = await Promise.all([
        this.pathStatus(input.guestInvocationDirectory, '-d'),
        isNodeRuntime
          ? this.pathStatus(input.guestInvocationDirectory ? path.posix.join(input.guestInvocationDirectory, 'package.json') : null, '-f')
          : Promise.resolve(notApplicable),
        isNodeRuntime ? this.inspectNodeRuntime() : Promise.resolve(notApplicable),
      ]);

      details.push(`guest invocation directory: ${ invocationDirectory }`);
      details.push(`guest package.json: ${ packageJson }`);
      details.push(`node runtime container: ${ nodeRuntime }`);

      return details.join('\n');
    } catch {
      return 'unavailable (diagnostics collection failed)';
    }
  }

  private async pathStatus(targetPath: string | null, testFlag: '-d' | '-f'): Promise<string> {
    if (!targetPath) return 'unavailable (no staged guest path)';

    try {
      const result = await this.commandRunner('test', [testFlag, targetPath], {
        runInGuest: true,
        timeoutMs: 3_000,
        maxOutputChars: 256,
      });

      if (result.exitCode === 0) return 'exists';
      if (result.exitCode === 1) return 'missing';

      return `probe failed (exit ${ result.exitCode })`;
    } catch {
      return 'probe failed';
    }
  }

  private async inspectNodeRuntime(): Promise<string> {
    const format = '{{.State.Status}}|{{range .Mounts}}{{if eq .Destination "/var/db-functions"}}{{.Source}}|{{.RW}}{{end}}{{end}}';

    try {
      const result = await this.commandRunner('docker', ['inspect', 'sulla_node_runtime', '--format', format], {
        runInGuest: true,
        timeoutMs: 3_000,
        maxOutputChars: 1_024,
      });

      if (result.exitCode !== 0) return `unavailable (inspect exit ${ result.exitCode })`;

      const [state = '', source = '', readWrite = ''] = result.stdout.trim().split('|');

      if (!state) return 'unknown (empty inspect result)';
      if (!source) return `state=${ state }, /var/db-functions mount=missing`;

      return `state=${ state }, /var/db-functions source=${ source }, rw=${ readWrite || 'unknown' }`;
    } catch {
      // On Linux, the isolated runtime container does not own the host Docker
      // socket; an unavailable inspect must not hide the original install error.
      return 'unavailable (inspect probe failed)';
    }
  }
}
