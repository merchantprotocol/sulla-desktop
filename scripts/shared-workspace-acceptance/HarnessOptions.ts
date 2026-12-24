// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RunMode } from './AgentLoadDriver';
import type { ReferenceKind } from './ReferenceChatProbe';

export type ScenarioName = 'w1' | 'w2' | 'w3' | 'w7' | 'w8';

export interface HarnessOptions {
  scenarios:       ScenarioName[];
  repo:            string;
  mode:            RunMode;
  levels:          number[];
  w7Agents:        number;
  samples:         number;
  joins:           number;
  extraAgents:     number;
  w8Sandboxed:     number;
  loadAgent:       string;
  referenceAgent:  string;
  reference:       ReferenceKind;
  rampTimeoutMs:   number;
  taskExtra:       Record<string, unknown>;
  sparse:          string[];
  warm:            boolean;
  keepWarmed:      boolean;
  image:           string | null;
  uid:             number | null;
  gid:             number | null;
  perfLog:         string | null;
  jsonOut:         string | null;
  minFreeBytes:    number;
  dryRun:          boolean;
  help:            boolean;
}

export const USAGE = `Shared-workspace acceptance harness (W1-W3, W7, W8). Run inside the Sulla VM as root.

  node --experimental-transform-types --no-warnings --import ./scripts/shared-workspace-acceptance/register.mjs \\
    ./scripts/shared-workspace-acceptance/run.ts [options]

  --scenarios <list>       w1,w2,w3,w7,w8 (default w2,w3)
  --repo <owner/name>      repo whose shared workspace is measured (default merchantprotocol/sulla-desktop)
  --mode shared|sandboxed  run mode for W1 load agents and W3 (default shared)
  --levels <n,n,...>       W1 agent counts; the first is the baseline (default 10,150)
  --w7-agents <n>          W7 level and W3 agent count (default 500)
  --samples <n>            reference first-token samples per W1 level (default 5)
  --joins <n>              W2 joins (default 5)
  --extra-agents <n>       W3 extra agents (default 10)
  --w8-sandboxed <n>       sandboxed agents running during W8 (default 10)
  --load-agent <slug>      agent for load jobs (default haiku-worker)
  --reference-agent <slug> agent for the reference turn (default haiku-worker)
  --reference delegated|chat  delegated = unattended hidden job; chat = you send "ping" in a chat per sample
  --ramp-timeout <s>       max wait for a level's agents to all be running (default 1800)
  --task-extra <json>      extra spawn_agent task fields for load/reference jobs (e.g. the repo S2 needs)
  --sparse <p1,p2>         cone sparse paths for harness worktrees (as S2 would pass)
  --warm                   create the shared workspace first if it is not warm (removed afterwards unless --keep-warmed)
  --image <ref>            agent image for --warm (default: the existing workspace's or newest local sulla-agent)
  --uid <n> --gid <n>      workspace identity for --warm (default: owner of /mnt/data/sulla/runtime/conversations)
  --perf-log <path>        perf.log (default: the one /Users/*/Library/Logs/sulla-desktop/perf.log)
  --json-out <path>        also write the JSON report here
  --min-free-gb <n>        refuse to run below this much free disk (default 5, never lower)
  --dry-run                check disk, workspace and perf.log, print the plan, start nothing

Exit: 0 all selected checks pass, 1 a check failed, 2 refused or invalid options.`;

/** Parses argv into validated options; throws with a usage hint on anything invalid. */
export class HarnessOptionsParser {
  parse(argv: string[]): HarnessOptions {
    const options: HarnessOptions = {
      scenarios: ['w2', 'w3'], repo: 'merchantprotocol/sulla-desktop', mode: 'shared', levels: [10, 150], w7Agents: 500,
      samples: 5, joins: 5, extraAgents: 10, w8Sandboxed: 10, loadAgent: 'haiku-worker', referenceAgent: 'haiku-worker',
      reference: 'delegated', rampTimeoutMs: 1800_000, taskExtra: {}, sparse: [], warm: false, keepWarmed: false, image: null,
      uid: null, gid: null, perfLog: null, jsonOut: null, minFreeBytes: 5e9, dryRun: false, help: false,
    };
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      const value = (): string => {
        const next = argv[++index];
        if (next === undefined || next.startsWith('--')) throw new Error(`${ flag } needs a value`);
        return next;
      };
      switch (flag) {
      case '--scenarios': options.scenarios = this.scenarios(value()); break;
      case '--repo': options.repo = value(); break;
      case '--mode': options.mode = this.oneOf(flag, value(), ['shared', 'sandboxed'] as const); break;
      case '--levels': options.levels = value().split(',').map(part => this.positive('--levels', part)); break;
      case '--w7-agents': options.w7Agents = this.positive(flag, value()); break;
      case '--samples': options.samples = this.positive(flag, value()); break;
      case '--joins': options.joins = this.positive(flag, value()); break;
      case '--extra-agents': options.extraAgents = this.positive(flag, value()); break;
      case '--w8-sandboxed': options.w8Sandboxed = this.positive(flag, value()); break;
      case '--load-agent': options.loadAgent = value(); break;
      case '--reference-agent': options.referenceAgent = value(); break;
      case '--reference': options.reference = this.oneOf(flag, value(), ['delegated', 'chat'] as const); break;
      case '--ramp-timeout': options.rampTimeoutMs = this.positive(flag, value()) * 1000; break;
      case '--task-extra': options.taskExtra = this.object(value()); break;
      case '--sparse': options.sparse = value().split(',').map(part => part.trim()).filter(Boolean); break;
      case '--warm': options.warm = true; break;
      case '--keep-warmed': options.keepWarmed = true; break;
      case '--image': options.image = value(); break;
      case '--uid': options.uid = this.nonNegative(flag, value()); break;
      case '--gid': options.gid = this.nonNegative(flag, value()); break;
      case '--perf-log': options.perfLog = value(); break;
      case '--json-out': options.jsonOut = value(); break;
      case '--min-free-gb': options.minFreeBytes = Math.max(5, Number(value())) * 1e9; break;
      case '--dry-run': options.dryRun = true; break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`Unknown option ${ flag }`);
      }
    }
    if (!Number.isFinite(options.minFreeBytes)) throw new Error('--min-free-gb must be a number');
    if ((options.uid === null) !== (options.gid === null)) throw new Error('--uid and --gid go together');
    if (options.levels.length < 2 && options.scenarios.includes('w1')) throw new Error('--levels needs a baseline and at least one more level');
    for (const key of ['agentId', 'prompt', 'contract', 'visibility']) {
      if (key in options.taskExtra) throw new Error(`--task-extra may not set ${ key }`);
    }
    return options;
  }

  private scenarios(raw: string): ScenarioName[] {
    const names = raw.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
    const all: ScenarioName[] = ['w1', 'w2', 'w3', 'w7', 'w8'];
    if (names.includes('all')) return all;
    for (const name of names) if (!all.includes(name as ScenarioName)) throw new Error(`Unknown scenario ${ name }`);
    return [...new Set(names)] as ScenarioName[];
  }

  private oneOf<T extends string>(flag: string, raw: string, allowed: readonly T[]): T {
    if (!allowed.includes(raw as T)) throw new Error(`${ flag } must be one of ${ allowed.join(', ') }`);
    return raw as T;
  }

  private positive(flag: string, raw: string): number {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${ flag } must be a positive integer`);
    return value;
  }

  private nonNegative(flag: string, raw: string): number {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${ flag } must be a non-negative integer`);
    return value;
  }

  private object(raw: string): Record<string, unknown> {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--task-extra must be a JSON object');
    return parsed;
  }
}
