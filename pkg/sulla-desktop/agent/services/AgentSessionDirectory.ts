// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The one definition of where an agent's session secrets (lease files) are
 * mounted inside its container, and when `SULLA_AGENT_SESSION_DIR` names it.
 *
 * - A container that runs one agent uses `DEFAULT`. The variable stays unset.
 * - A shared workspace container names each session's own directory, directly
 *   under `SHARED_ROOT`.
 *
 * `resources/darwin/bin/sulla` is a shell script and cannot import this file,
 * so it repeats the two paths. `SessionDirCli.spec.ts` runs the environments
 * built here through the real script, so changing one side alone fails.
 */
export class AgentSessionDirectory {
  static readonly ENV = 'SULLA_AGENT_SESSION_DIR';
  static readonly DEFAULT = '/run/secrets/sulla-agent';
  static readonly SHARED_ROOT = '/run/secrets/sulla-ws';

  /** Command prefix that starts a process, and so all its children, without the variable. */
  static readonly DROP_ENV: readonly string[] = ['env', '-u', AgentSessionDirectory.ENV];

  /** The env that selects `directory`: nothing for the default, the variable for a shared session. */
  static environment(directory: string): Record<string, string> {
    return directory === AgentSessionDirectory.DEFAULT ? {} : { [AgentSessionDirectory.ENV]: directory };
  }

  /**
   * True when a container's saved env names the default. Launchers before this
   * class did that, and the CLI in those containers refuses the value. Docker
   * cannot change a container's env, so each command in one starts with DROP_ENV.
   */
  static namesDefault(containerEnv: unknown): boolean {
    return Array.isArray(containerEnv) && containerEnv.includes(`${ AgentSessionDirectory.ENV }=${ AgentSessionDirectory.DEFAULT }`);
  }
}
