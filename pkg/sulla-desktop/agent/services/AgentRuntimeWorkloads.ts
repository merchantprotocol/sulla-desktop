// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The `com.sulla.workload` label values whose containers run agent work.
 *
 * A sandboxed agent owns a `workload=agent` container; agents that share a
 * repo run inside one `workload=shared-workspace` container. Consumers that
 * watch or count agent containers (liveness, egress demand) must see both,
 * so they read the set from here instead of repeating label strings.
 *
 * Docker ANDs repeated `label=` filters, so a watcher that needs both values
 * filters on the key alone and keeps matching rows client-side, or lists
 * once per value.
 */
export class AgentRuntimeWorkloads {
  static readonly LABEL_KEY = 'com.sulla.workload';
  static readonly AGENT = 'agent';
  static readonly SHARED_WORKSPACE = 'shared-workspace';

  /** Sandboxed agents and shared workspaces: every container an agent runs in. */
  static readonly ALL = new AgentRuntimeWorkloads([AgentRuntimeWorkloads.AGENT, AgentRuntimeWorkloads.SHARED_WORKSPACE]);

  readonly values: readonly string[];

  constructor(values: readonly string[]) {
    if (values.length === 0) throw new Error('AgentRuntimeWorkloads needs at least one workload value');
    for (const value of values) {
      // Values end up in docker filters and a shell regex; keep them to plain label characters.
      if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new Error(`Invalid workload label value: ${ value }`);
    }
    this.values = Object.freeze([...values]);
  }

  /** Key-only docker filter (`label=<key>`) matching every workload. */
  get keyFilter(): string { return `label=${ AgentRuntimeWorkloads.LABEL_KEY }` }

  /** One `key=value` label selector per workload, for runtimes that list by exact label. */
  get labelSelectors(): readonly string[] {
    return this.values.map(value => `${ AgentRuntimeWorkloads.LABEL_KEY }=${ value }`);
  }

  /** Extended-regex alternation of the values (`agent|shared-workspace`) for guest shell scripts. */
  get shellAlternation(): string { return this.values.join('|') }

  includes(value: unknown): boolean {
    return typeof value === 'string' && this.values.includes(value);
  }

  /** True when a label map (container labels or docker event attributes) carries a watched workload. */
  matchesLabels(labels: Readonly<Record<string, unknown>> | undefined | null): boolean {
    return this.includes(labels?.[AgentRuntimeWorkloads.LABEL_KEY]);
  }
}
