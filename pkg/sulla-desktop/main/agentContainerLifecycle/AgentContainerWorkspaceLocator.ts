// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as path from 'node:path';

import type { DependencyReclaimTarget } from './AgentDependencyReclaimTypes';

/** Runs one `docker ...` command on the Sulla VM and returns stdout. */
export interface DependencyReclaimDockerPort {
  run(args: string[]): Promise<string>;
}

/** What the reclaim lifecycle needs to know about one agent container. */
export interface AgentContainerWorkspaceInfo {
  id:              string;
  name:            string;
  running:         boolean;
  labels:          Record<string, string>;
  persistenceHash: string | null;
  workingDir:      string | null;
  /** Overlay writable layer on the VM (GraphDriver.Data.UpperDir); null for other drivers. */
  upperDir:        string | null;
}

/**
 * Agent workers run in `container-local-v1` mode: the checkout, deps and unpushed work live in the
 * container's writable layer under its workspace root, not in the VM conversations dir (that only
 * holds provider homes/sessions, which are bind-mounted elsewhere). This class finds that root and
 * turns a container into a reclaim target: `docker exec` when running, the overlay UpperDir view of
 * the same root when stopped.
 */
export class AgentContainerWorkspaceLocator {
  static readonly WORKSPACE_ROOT = '/workspace';
  static readonly HASH_LABEL = 'com.sulla.persistence-hash';
  static readonly KIND_LABEL = 'com.sulla.persistence-kind';
  static readonly JOB_LABEL = 'com.sulla.job-id';

  constructor(private readonly docker: DependencyReclaimDockerPort, private readonly conversationsRoot: string) {}

  async listAgentContainers(): Promise<AgentContainerWorkspaceInfo[]> {
    const ids = (await this.docker.run(['ps', '-a', '--filter', 'label=com.sulla.workload=agent', '--format', '{{.ID}}']))
      .split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (!ids.length) return [];
    return this.parse(await this.docker.run(['inspect', ...ids]));
  }

  async inspect(nameOrId: string): Promise<AgentContainerWorkspaceInfo | undefined> {
    const [info] = this.parse(await this.docker.run(['inspect', nameOrId]));
    return info;
  }

  /** Top-level chat containers (C8): their job id starts with `chat-`. Never removed; deps still reclaimed. */
  isTopLevelChat(info: Pick<AgentContainerWorkspaceInfo, 'labels'>): boolean {
    return (info.labels[AgentContainerWorkspaceLocator.JOB_LABEL] ?? '').startsWith('chat-');
  }

  /**
   * The workspace root inside the container: `/workspace` for a `/workspace/...` working dir, or
   * `<conversations>/<hash>/workspace` for the container-local mirror of that path. Anything else
   * (including `<hash>/home`) has no reclaimable workspace.
   */
  workspaceRoot(workingDir: string | null): string | undefined {
    if (!workingDir || !workingDir.startsWith('/')) return undefined;
    const resolved = path.posix.resolve(workingDir);
    const fixed = AgentContainerWorkspaceLocator.WORKSPACE_ROOT;
    if (resolved === fixed || resolved.startsWith(`${ fixed }/`)) return fixed;
    const root = path.posix.resolve(this.conversationsRoot);
    if (!resolved.startsWith(`${ root }/`)) return undefined;
    const [hash, workspace] = resolved.slice(root.length + 1).split('/');
    if (!/^[0-9a-f]{32}$/.test(hash ?? '') || workspace !== 'workspace') return undefined;
    return path.posix.join(root, hash, 'workspace');
  }

  /** Running: exec inside. Stopped: the same root inside the overlay writable layer on the VM. */
  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined {
    const root = this.workspaceRoot(info.workingDir);
    if (!root) return undefined;
    const label = `${ info.name }${ info.persistenceHash ? ` hash=${ info.persistenceHash }` : '' }`;
    if (info.running) return { kind: 'container', containerName: info.name, workspaceRoot: root, label };
    const upper = info.upperDir;
    if (!upper || !upper.startsWith('/') || path.posix.normalize(upper) !== upper || !upper.endsWith('/diff')) return undefined;
    return { kind: 'directory', directory: path.posix.join(upper, root), label };
  }

  private parse(output: string): AgentContainerWorkspaceInfo[] {
    let raw: unknown;
    try {
      raw = JSON.parse(output);
    } catch {
      throw new Error('Docker inspect returned invalid JSON for agent containers');
    }
    if (!Array.isArray(raw)) throw new Error('Docker inspect returned a non-list for agent containers');
    return raw.map((entry) => {
      const item = entry as Record<string, any>;
      const labels: Record<string, string> = item.Config?.Labels && typeof item.Config.Labels === 'object'
        ? Object.fromEntries(Object.entries(item.Config.Labels).filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
        : {};
      const hash = labels[AgentContainerWorkspaceLocator.HASH_LABEL];
      const driver = typeof item.GraphDriver?.Name === 'string' ? item.GraphDriver.Name : '';
      const upperDir = driver.startsWith('overlay') && typeof item.GraphDriver?.Data?.UpperDir === 'string' ? item.GraphDriver.Data.UpperDir : null;
      return {
        id:              typeof item.Id === 'string' ? item.Id : '',
        name:            typeof item.Name === 'string' ? item.Name.replace(/^\//, '') : '',
        // Missing State.Running is not evidence of a stopped container.
        running:         item.State?.Running !== false,
        labels,
        persistenceHash: hash && /^[0-9a-f]{32}$/.test(hash) ? hash : null,
        workingDir:      typeof item.Config?.WorkingDir === 'string' && item.Config.WorkingDir ? item.Config.WorkingDir : null,
        upperDir,
      };
    });
  }
}
