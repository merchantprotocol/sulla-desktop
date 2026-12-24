// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { SharedWorkspaceSessionRoots } from './SharedWorkspaceSession';

/** cgroup limits for one workspace container; every agent in it shares them. */
export interface SharedWorkspaceLimits {
  memory:      string;
  /** `null`: no `--cpus` (the container may use every VM CPU). */
  cpus:        string | null;
  pidsLimit:   number;
  oomScoreAdj: number;
}

/**
 * Workspace container limits, overridable per machine with
 * `SULLA_WORKSPACE_MEMORY`, `SULLA_WORKSPACE_CPUS` and `SULLA_WORKSPACE_PIDS`.
 *
 * The defaults are an UNVERIFIED PROPOSAL (S2 plan §2.16, open choice for
 * Jonathon): 12g memory, no CPU cap (all VM CPUs), 8192 pids, oom-score-adj
 * 500 (same as per-agent containers, so the VM kills an agent workload
 * before Sulla's own services). A per-agent sandbox today is 4g / 2 CPUs
 * with no pids limit. An invalid override falls back to the default.
 */
export class SharedWorkspaceResourceLimits {
  static readonly DEFAULT_MEMORY = '12g';
  static readonly DEFAULT_CPUS: string | null = null;
  static readonly DEFAULT_PIDS = 8192;
  static readonly OOM_SCORE_ADJ = 500;

  constructor(private readonly env: Readonly<Record<string, string | undefined>> = process.env) {}

  resolve(): SharedWorkspaceLimits {
    return {
      memory:      this.memory(this.env.SULLA_WORKSPACE_MEMORY),
      cpus:        this.cpus(this.env.SULLA_WORKSPACE_CPUS),
      pidsLimit:   this.pids(this.env.SULLA_WORKSPACE_PIDS),
      oomScoreAdj: SharedWorkspaceResourceLimits.OOM_SCORE_ADJ,
    };
  }

  private memory(value: string | undefined): string {
    const trimmed = value?.trim().toLowerCase();
    return trimmed && /^[1-9]\d{0,5}(\.\d{1,3})?[kmg]$/.test(trimmed) ? trimmed : SharedWorkspaceResourceLimits.DEFAULT_MEMORY;
  }

  private cpus(value: string | undefined): string | null {
    const trimmed = value?.trim();
    if (!trimmed || !/^\d{1,3}(\.\d{1,2})?$/.test(trimmed) || Number(trimmed) <= 0) return SharedWorkspaceResourceLimits.DEFAULT_CPUS;
    return trimmed;
  }

  private pids(value: string | undefined): number {
    const parsed = Number(value?.trim());
    return Number.isSafeInteger(parsed) && parsed >= 256 && parsed <= 1_000_000 ? parsed : SharedWorkspaceResourceLimits.DEFAULT_PIDS;
  }
}

/** What the launcher wiring (S2-c) supplies per workspace container. */
export interface SharedWorkspaceContainerSpecInput {
  /** `agentEgressLabels(egress)`. */
  egressLabels?: Record<string, string>;
  /** `egress.env`; also merged into each session's exec env. */
  egressEnv?:    Record<string, string>;
  /** Launcher-built binds: memory seed (ro), Files anchor, pinned provider CLIs. `src:dst[:opts]`, absolute paths. */
  binds?:        readonly string[];
}

export interface SharedWorkspaceContainerSpecOptions {
  limits?:      SharedWorkspaceResourceLimits;
  /** `host.sulla.internal` inside agent containers (the launcher's SULLA_RUNTIME_HOST_GATEWAY). */
  hostGateway?: string;
}

/**
 * Builds the extra `docker create` args a workspace container needs beyond
 * what SharedWorkspaceRegistry sets (S2 plan §2.4b, §2.6, §2.6b, §2.16):
 * egress labels and env, `--add-host host.sulla.internal`, resource
 * limits, the read-only secret and provider-files parent binds that later
 * sessions add child dirs to, and the launcher's other binds.
 *
 * Refuses a label that would change the workspace's identity labels (the
 * per-agent pruners must keep ignoring it) and any arg that could break the
 * `docker create` command line.
 */
export class SharedWorkspaceContainerSpec {
  private readonly limits: SharedWorkspaceResourceLimits;
  private readonly hostGateway: string;

  constructor(options: SharedWorkspaceContainerSpecOptions = {}) {
    this.limits = options.limits ?? new SharedWorkspaceResourceLimits();
    this.hostGateway = options.hostGateway ?? '192.168.5.2';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(this.hostGateway)) throw new Error(`Invalid host gateway ${ this.hostGateway }`);
  }

  args(layout: SharedWorkspaceLayout, input: SharedWorkspaceContainerSpecInput = {}): string[] {
    const identity = layout.labels();
    const labels = Object.entries(input.egressLabels ?? {}).flatMap(([key, value]) => {
      if (key in identity) throw new Error(`Egress label ${ key } would overwrite a workspace identity label`);
      this.assertPair('label', key, value);
      return ['--label', `${ key }=${ value }`];
    });
    const env = Object.entries(input.egressEnv ?? {}).flatMap(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid workspace env name ${ key }`);
      this.assertPair('env', key, value);
      return ['--env', `${ key }=${ value }`];
    });
    const binds = (input.binds ?? []).flatMap(bind => ['--volume', this.assertBind(bind)]);
    const limits = this.limits.resolve();
    return [
      ...labels,
      ...env,
      '--add-host', `host.sulla.internal:${ this.hostGateway }`,
      '--memory', limits.memory,
      ...(limits.cpus ? ['--cpus', limits.cpus] : []),
      '--pids-limit', String(limits.pidsLimit),
      '--oom-score-adj', String(limits.oomScoreAdj),
      ...SharedWorkspaceSessionRoots.forLayout(layout).bindArgs(),
      ...binds,
    ];
  }

  private assertPair(kind: string, key: string, value: string): void {
    if (!key || /[\0\r\n=]/.test(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) {
      throw new Error(`Invalid workspace ${ kind } ${ key }`);
    }
  }

  private assertBind(bind: string): string {
    const parts = typeof bind === 'string' ? bind.split(':') : [];
    const [source, target, options] = parts;
    if (parts.length < 2 || parts.length > 3 || !source?.startsWith('/') || !target?.startsWith('/') || /[\0\r\n]/.test(bind) ||
      source.split('/').includes('..') || target.split('/').includes('..') || (options !== undefined && !/^[a-z,]+$/.test(options))) {
      throw new Error(`Invalid workspace bind ${ bind }`);
    }
    return bind;
  }
}
