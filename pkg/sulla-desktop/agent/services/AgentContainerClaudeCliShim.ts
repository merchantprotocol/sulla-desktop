// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentSessionDirectory } from './AgentSessionDirectory';
import type { GuestRuntimeIdentity } from './GuestRuntimeTransport';
import { CLAUDE_CODE_VAULT_NOT_CONNECTED_MESSAGE } from './ProviderBridgeLeasePool';

export type GuestClaudeShimCommand = (args: string[], input?: string) => Promise<unknown>;

/** Installs a lifecycle-scoped `claude` launcher in the already-mounted secret directory. */
export class AgentContainerClaudeCliShim {
  static readonly SESSION_MOUNT_PATH = AgentSessionDirectory.DEFAULT;
  static readonly BRIDGE_URL_ENV = 'SULLA_CLAUDE_BRIDGE_URL';
  static readonly SESSION_DIR_ENV = AgentSessionDirectory.ENV;
  private static readonly DEFAULT_IMAGE_PATH = '/mnt/data/npm-global/bin:/opt/sulla-media/bin:/opt/sulla-media/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

  constructor(private readonly guestCommand: GuestClaudeShimCommand) {}

  async install(secretDir: string, identity: GuestRuntimeIdentity): Promise<void> {
    if (!AgentContainerClaudeCliShim.validSecretDirectory(secretDir)) throw new Error('Invalid Claude shim secret directory');
    const source = this.source();
    const encoded = Buffer.from(source).toString('base64');
    await this.guestCommand([
      'sh', '-c', [
        'set -eu',
        // Shared lease dirs are owner-only for the session uid, not the
        // Desktop guest uid that installs this launcher.
        'sudo test -d "$1"',
        'target="$1/claude"',
        'umask 077',
        'base64 -d | sudo tee "$target" >/dev/null',
        'sudo chown "$2:$3" "$target"',
        'sudo chmod 0500 "$target"',
      ].join('; '),
      'sulla-claude-shim', secretDir, String(identity.uid), String(identity.gid),
    ], encoded);
  }

  containerEnvironment(
    cliEnvironment: Readonly<Record<string, string>>,
    secretMountPath: string,
    bridgeEndpoint: string,
  ): Record<string, string> {
    return {
      ...cliEnvironment,
      [AgentContainerClaudeCliShim.BRIDGE_URL_ENV]: bridgeEndpoint,
      ...AgentSessionDirectory.environment(secretMountPath),
    };
  }

  /** Adds the session shim to login shells while preserving any existing profile. */
  async installLoginProfile(
    containerName: string,
    homeDirectory: string,
    secretMountPath: string,
    owner: GuestRuntimeIdentity,
    sessionUser?: GuestRuntimeIdentity,
  ): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(containerName) || !homeDirectory.startsWith('/') || /[\0\r\n]/.test(homeDirectory) ||
        !/^\/run\/secrets\/[A-Za-z0-9_.\/-]+$/.test(secretMountPath)) {
      throw new Error('Invalid Claude login profile target');
    }
    const script = [
      'set -eu',
      'home="$1"; fallback="$2"; uid="$3"; gid="$4"',
      '[ -d "$home" ] && [ ! -L "$home" ]',
      'profile="$home/.bash_profile"',
      'block=$(printf "%s\\n" "# Sulla Claude Code bridge shim" "_sulla_session_dir=\\${SULLA_AGENT_SESSION_DIR:-$fallback}" \'case ":${PATH:-}:" in *":${_sulla_session_dir}:"*) ;; *) PATH="${_sulla_session_dir}${PATH:+:${PATH}}";; esac\' "export PATH" "unset _sulla_session_dir")',
      'if [ -e "$profile" ] || [ -L "$profile" ]; then',
      '  [ -f "$profile" ] && [ ! -L "$profile" ] || exit 73',
      '  if ! grep -Fq "# Sulla Claude Code bridge shim" "$profile"; then printf "\\n%s\\n" "$block" >> "$profile"; fi',
      'else',
      '  { printf "%s\\n" "$block"; printf "%s\\n" \'if [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"; elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi\'; printf "%s\\n" "$block"; } > "$profile"',
      'fi',
      ...(sessionUser ? [] : [ 'chown "$uid:$gid" "$profile"' ]),
      'chmod 0600 "$profile"',
    ].join('\n');
    await this.guestCommand([
      'docker', 'exec', '--user', sessionUser ? `${ sessionUser.uid }:${ sessionUser.gid }` : '0:0', '--env', `HOME=${ homeDirectory }`, containerName,
      'sh', '-c', script, 'sulla-claude-login-profile', homeDirectory, secretMountPath,
      String(owner.uid), String(owner.gid),
    ]);
  }

  static pathWithShim(secretMountPath: string, existingPath?: string): string {
    const entries = (existingPath || AgentContainerClaudeCliShim.DEFAULT_IMAGE_PATH)
      .split(':')
      .filter(entry => entry && entry !== secretMountPath);
    return [secretMountPath, ...entries].join(':');
  }

  private source(): string {
    return `#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
'use strict';
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const NOT_CONNECTED = ${ JSON.stringify(CLAUDE_CODE_VAULT_NOT_CONNECTED_MESSAGE) };

class ClaudeCodeChildLauncher {
  constructor(environment, args) {
    this.environment = environment;
    this.args = args;
  }

  async launch() {
    const executable = this.findExecutable();
    if (!executable) throw new Error('Claude Code CLI is unavailable');
    const inheritedCredential = this.environment.CLAUDE_CODE_OAUTH_TOKEN || this.environment.ANTHROPIC_API_KEY;
    if (inheritedCredential) return this.spawn(executable, this.environment);
    const bridge = await this.requestBridge();
    const childEnvironment = {
      ...this.environment,
      [bridge.environmentVariable]: bridge.capability,
      ANTHROPIC_BASE_URL: bridge.baseUrl,
    };
    return this.spawn(executable, childEnvironment);
  }

  async requestBridge() {
    const endpoint = this.environment.${ AgentContainerClaudeCliShim.BRIDGE_URL_ENV };
    const session = this.environment.SULLA_TOOL_SESSION || this.readSessionFromSecretMount();
    if (!endpoint || !session) throw new Error('Sulla agent session is unavailable');
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + session, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new Error('Claude Code vault bridge is unavailable');
    }
    let body;
    try { body = await response.json(); } catch { throw new Error('Claude Code vault bridge is unavailable'); }
    if (!response.ok) {
      if (body && body.error === NOT_CONNECTED) throw new Error(NOT_CONNECTED);
      if (body && body.error === 'invalid_or_expired_session') throw new Error('Sulla agent session is unavailable');
      throw new Error('Claude Code vault bridge is unavailable');
    }
    const expectedVariable = body && body.authMode === 'oauth'
      ? 'CLAUDE_CODE_OAUTH_TOKEN'
      : body && body.authMode === 'api-key' ? 'ANTHROPIC_API_KEY' : '';
    if (!expectedVariable || body.environmentVariable !== expectedVariable ||
        typeof body.capability !== 'string' || !body.capability || typeof body.baseUrl !== 'string' ||
        !(body.baseUrl.startsWith('http://') || body.baseUrl.startsWith('https://'))) {
      throw new Error('Claude Code vault bridge is unavailable');
    }
    return body;
  }

  readSessionFromSecretMount() {
    const candidates = [
      path.dirname(path.resolve(process.argv[1] || 'claude')),
      this.environment.${ AgentContainerClaudeCliShim.SESSION_DIR_ENV },
      ${ JSON.stringify(AgentSessionDirectory.DEFAULT) },
    ];
    for (const mountPath of candidates) {
      if (!mountPath || !mountPath.startsWith('/run/secrets/')) continue;
      try {
        const session = fs.readFileSync(path.join(mountPath, 'SULLA_TOOL_SESSION'), 'utf8').trim();
        if (session) return session;
      } catch { /* Continue to the next trusted per-session secret directory. */ }
    }
    return '';
  }

  findExecutable() {
    const ownDirectory = path.dirname(path.resolve(process.argv[1] || 'claude'));
    for (const entry of (this.environment.PATH || '').split(path.delimiter)) {
      if (!entry) continue;
      const candidate = path.resolve(entry, 'claude');
      if (path.dirname(candidate) === ownDirectory) continue;
      try {
        if (fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch { /* Try the next PATH entry. */ }
    }
    return undefined;
  }

  spawn(executable, environment) {
    return new Promise((resolve, reject) => {
      const child = childProcess.spawn(executable, this.args, { env: environment, stdio: 'inherit', shell: false });
      child.once('error', () => reject(new Error('Claude Code CLI is unavailable')));
      child.once('close', (code, signal) => {
        const signalCode = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1;
        resolve(code === null ? signalCode : code);
      });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
    });
  }
}

new ClaudeCodeChildLauncher(process.env, process.argv.slice(2)).launch().then(
  exitCode => { process.exitCode = exitCode; },
  error => {
    const message = error instanceof Error && error.message === NOT_CONNECTED
      ? NOT_CONNECTED
      : error instanceof Error && error.message === 'Sulla agent session is unavailable'
        ? error.message
        : 'Claude Code vault bridge is unavailable';
    process.stderr.write(message + '\\n');
    process.exitCode = 1;
  },
);
`;
  }

  private static validSecretDirectory(directory: string): boolean {
    const match = /^\/dev\/shm\/sulla-agent-secrets\/(?:ws-[A-Za-z0-9_.-]+\/)?([A-Za-z0-9_.-]+)$/.exec(directory);
    return Boolean(match && match[1] !== '.' && match[1] !== '..');
  }
}
