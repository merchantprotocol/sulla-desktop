// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { AgentWorkspaceSaveGitScript } from './AgentWorkspaceSaveGitScript';
import {
  AGENT_WORKSPACE_BUNDLE_MAX_BYTES,
  type AgentWorkspaceBundleArchivePort,
  type AgentWorkspaceSaveOptions,
  type AgentWorkspaceSaveOutcome,
  type AgentWorkspaceSaveRepoState,
  type AgentWorkspaceSaverPort,
  type AgentWorkspaceSaveTarget,
  type AgentWorkspaceStagedBundle,
  type SavedWorkspaceBundle,
  type SavedWorkspaceRepo,
} from './AgentWorkspaceSaveTypes';

export const AGENT_WORKSPACE_WIP_COMMIT_MESSAGE = 'WIP: auto-save before Sulla removed this idle container';

/** VM directory (on the data disk, outside the conversations tree) where the script stages bundles. */
export const AGENT_WORKSPACE_BUNDLE_STAGING_ROOT = '/mnt/data/sulla/runtime/agent-workspace-save-bundles';

/** Where bundles are staged in the VM and archived on the Mac; absent = never bundle. */
export interface AgentWorkspaceSaveBundling {
  stagingRoot: string;
  archive: AgentWorkspaceBundleArchivePort;
  maxBytes?: number;
}

/** Runs a VM shell program (argv) with stdin and a deadline; resolves stdout, rejects on a non-zero exit. */
export interface AgentWorkspaceSaveShellPort {
  run(args: string[], stdin: string, timeoutMs: number): Promise<string>;
}

/** Where a STOPPED container's writable layer and working directory live in the VM. */
export interface AgentWorkspaceSaveLayer {
  upperDir: string;
  workingDir: string;
}

export interface AgentWorkspaceSaveLayerLocatorPort {
  /** Rejects when the container is running, gone, or not on an overlay driver. */
  locate(containerId: string): Promise<AgentWorkspaceSaveLayer>;
}

/** The GitHub token the platform already uses for agent pushes; undefined when none is connected. */
export interface AgentWorkspaceSaveCredentialPort {
  githubToken(): Promise<string | undefined>;
}

/** Script output: the outcome without bundles, plus each bundle still staged in the VM. */
interface AgentWorkspaceSaveParse {
  outcome: AgentWorkspaceSaveOutcome;
  staged: Array<{ staged: AgentWorkspaceStagedBundle; bundle: SavedWorkspaceBundle }>;
}

/** Reads the overlay UpperDir + WorkingDir of a stopped container with one docker inspect. */
export class DockerAgentWorkspaceSaveLayerLocator implements AgentWorkspaceSaveLayerLocatorPort {
  private static readonly SAFE_PATH = /^\/[A-Za-z0-9._/@+-]*$/;

  constructor(private readonly docker: { run(args: string[]): Promise<string> }) {}

  async locate(containerId: string): Promise<AgentWorkspaceSaveLayer> {
    const output = await this.docker.run(['inspect', '--format', '{{json .State.Running}}\t{{json .GraphDriver}}\t{{json .Config.WorkingDir}}', containerId]);
    const [runningText, driverText, workingDirText] = output.trim().split('\t');
    if (runningText !== 'false') throw new Error('container is running or its state is unknown');
    const driver = JSON.parse(driverText ?? 'null') as { Name?: string; Data?: Record<string, string> } | null;
    const upperDir = driver?.Data?.UpperDir;
    const workingDir = JSON.parse(workingDirText ?? '""') as string || '/';
    if (driver?.Name !== 'overlay2' || typeof upperDir !== 'string' || !DockerAgentWorkspaceSaveLayerLocator.SAFE_PATH.test(upperDir) || upperDir.includes('..')) {
      throw new Error(`container writable layer is not a readable overlay2 UpperDir (driver ${ driver?.Name ?? 'unknown' })`);
    }
    if (!DockerAgentWorkspaceSaveLayerLocator.SAFE_PATH.test(workingDir) || workingDir.includes('..')) {
      throw new Error('container working directory is not a safe absolute path');
    }

    return { upperDir: upperDir.replace(/\/+$/, ''), workingDir: workingDir === '/' ? '' : workingDir.replace(/\/+$/, '') };
  }
}

/**
 * Saves a stopped agent container's checkout from the VM by running git against
 * its overlay writable layer: WIP-commits uncommitted changes on the agent's own
 * branch (never the default branch), pushes without force, falls back to a
 * `sulla/wip/...` branch on a push conflict, and verifies the remote ref with
 * ls-remote. When the caller allows it (stopped/failed work) and a push is
 * impossible, the repo is kept as a verified git bundle archived on the Mac
 * instead. Any repo that cannot be pushed or bundled makes the whole save
 * fail, so the caller removes nothing. Ownership of everything git wrote is
 * handed back to the checkout's owner by the script (see AgentWorkspaceSaveGitScript).
 */
export class AgentWorkspaceSaver implements AgentWorkspaceSaverPort {
  static readonly DEFAULT_TIMEOUT_MS = 3 * 60_000;

  constructor(
    private readonly layers: AgentWorkspaceSaveLayerLocatorPort,
    private readonly shell: AgentWorkspaceSaveShellPort,
    private readonly credentials: AgentWorkspaceSaveCredentialPort,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = AgentWorkspaceSaver.DEFAULT_TIMEOUT_MS,
    private readonly bundling?: AgentWorkspaceSaveBundling,
  ) {}

  async save(target: AgentWorkspaceSaveTarget, options: AgentWorkspaceSaveOptions = {}): Promise<AgentWorkspaceSaveOutcome> {
    let layer: AgentWorkspaceSaveLayer;
    try {
      layer = await this.layers.locate(target.containerId);
    } catch (error) {
      return { ok: false, reason: `could not locate the checkout: ${ this.message(error) }`, states: [] };
    }
    let token: string | undefined;
    try {
      token = (await this.credentials.githubToken())?.trim() || undefined;
    } catch {
      token = undefined;
    }
    const stagingDir = this.stagingDirectory(target.persistenceHash, options);
    const maxBytes = this.bundling?.maxBytes ?? AGENT_WORKSPACE_BUNDLE_MAX_BYTES;
    let stdout: string;
    try {
      stdout = await this.shell.run(
        ['sh', '-c', AgentWorkspaceSaveGitScript.SOURCE, 'sulla-workspace-save', layer.upperDir, layer.workingDir,
          target.persistenceHash.slice(0, 8), this.shortTimestamp(), AGENT_WORKSPACE_WIP_COMMIT_MESSAGE, stagingDir ?? '', String(maxBytes)],
        `${ token ?? '' }\n`,
        this.timeoutMs,
      );
    } catch (error) {
      await this.discardStaging(stagingDir);
      return { ok: false, reason: this.redact(`save script failed: ${ this.message(error) }`, token), states: [] };
    }

    const parsed = this.parse(this.redact(stdout, token), layer.workingDir, token);
    try {
      if (!parsed.outcome.ok || parsed.staged.length === 0 || !this.bundling) return parsed.outcome;
      return await this.archiveBundles(this.bundling.archive, target.persistenceHash, parsed.outcome, parsed.staged);
    } finally {
      await this.discardStaging(stagingDir);
    }
  }

  /** Copies every staged bundle next to the record; one failed copy fails the whole save. */
  private async archiveBundles(
    archive: AgentWorkspaceBundleArchivePort,
    persistenceHash: string,
    outcome: Extract<AgentWorkspaceSaveOutcome, { ok: true }>,
    staged: AgentWorkspaceSaveParse['staged'],
  ): Promise<AgentWorkspaceSaveOutcome> {
    const { states, repos } = outcome;
    const bundles: SavedWorkspaceBundle[] = [];
    for (const { staged: file, bundle } of staged) {
      try {
        const archived = await archive.archive(persistenceHash, file);
        bundles.push({ ...bundle, path: archived });
      } catch (error) {
        return { ok: false, reason: `${ bundle.relativePath }: ${ bundle.pushFailure }; bundle could not be archived: ${ this.message(error) }`, states };
      }
    }

    return { ok: true, repos, states, bundles };
  }

  private stagingDirectory(persistenceHash: string, options: AgentWorkspaceSaveOptions): string | undefined {
    if (!options.bundleOnPushFailure || !this.bundling || !/^[A-Za-z0-9_-]{1,128}$/.test(persistenceHash)) return undefined;
    return `${ this.bundling.stagingRoot.replace(/\/+$/, '') }/${ persistenceHash }`;
  }

  private async discardStaging(stagingDir: string | undefined): Promise<void> {
    if (!stagingDir) return;
    await this.shell.run(
      ['sh', '-c', 'case "$1" in /*/agent-workspace-save-bundles/?*) rm -rf -- "$1" ;; esac', 'sulla-workspace-bundle-cleanup', stagingDir],
      '',
      30_000,
    ).catch(() => undefined);
  }

  private parse(stdout: string, workingDir: string, token?: string): AgentWorkspaceSaveParse {
    const states: AgentWorkspaceSaveRepoState[] = [];
    const repos: SavedWorkspaceRepo[] = [];
    const staged: AgentWorkspaceSaveParse['staged'] = [];
    const failures: string[] = [];
    for (const line of stdout.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] === 'N' && fields.length === 6) {
        states.push({
          relativePath: this.relative(workingDir, fields[1]),
          branch: fields[2] || null,
          head: fields[3] || null,
          dirtyFiles: this.count(fields[4]),
          unpushedCommits: this.count(fields[5]),
        });
      } else if (fields[0] === 'S' && fields.length === 7) {
        const [, repoPath, remoteUrl, branch, head, wipCommit, originalBranch] = fields;
        repos.push({
          relativePath: this.relative(workingDir, repoPath),
          remoteUrl: this.stripCredentials(remoteUrl),
          branch,
          head,
          ...(wipCommit ? { wipCommit } : {}),
          ...(originalBranch ? { originalBranch } : {}),
        });
      } else if (fields[0] === 'B' && fields.length === 11) {
        const [, repoPath, remoteUrl, branch, head, wipCommit, originalBranch, guestPath, bytesText, sha256, pushFailure] = fields;
        const bytes = this.count(bytesText);
        if (!this.bundling || bytes <= 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
          failures.push(`${ this.relative(workingDir, repoPath) }: ${ pushFailure }; bundle report was invalid`);
          continue;
        }
        staged.push({
          staged: { guestPath, bytes, sha256 },
          bundle: {
            relativePath: this.relative(workingDir, repoPath),
            ...(remoteUrl ? { remoteUrl: this.stripCredentials(remoteUrl) } : {}),
            branch,
            head,
            ...(wipCommit ? { wipCommit } : {}),
            ...(originalBranch ? { originalBranch } : {}),
            path: '',
            bytes,
            sha256,
            pushFailure,
          },
        });
      } else if (fields[0] === 'F' && fields.length >= 3) {
        failures.push(`${ this.relative(workingDir, fields[1]) }: ${ fields.slice(2).join(' ') }`);
      }
    }
    if (failures.length) return { staged, outcome: { ok: false, reason: this.redact(failures.join('; '), token), states } };

    return { staged, outcome: { ok: true, repos, states } };
  }

  private relative(workingDir: string, containerPath: string): string {
    return path.posix.relative(workingDir || '/', containerPath) || '.';
  }

  private stripCredentials(remoteUrl: string): string {
    try {
      const url = new URL(remoteUrl);
      if (url.username || url.password) {
        url.username = '';
        url.password = '';
      }
      return url.toString();
    } catch {
      return remoteUrl;
    }
  }

  private count(value: string): number {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) ? parsed : -1;
  }

  private shortTimestamp(): string {
    return new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  }

  private redact(text: string, token?: string): string {
    return token ? text.split(token).join('***') : text;
  }

  private message(error: unknown): string {
    return ((error as Error)?.message ?? String(error)).slice(0, 500);
  }
}
