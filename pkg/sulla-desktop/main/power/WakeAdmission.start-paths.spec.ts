// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionTimers } from './WakeAdmissionTypes';

// The runtime composition root pulls in Electron; every gate under test receives its admission explicitly.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({
  getWakeAdmission: () => { throw new Error('start-path specs must inject their own WakeAdmission') },
}));

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

type SiteKind = 'container-start' | 'model-cli-spawn' | 'container-prune';

interface StartSite {
  kind: SiteKind;
  file: string;
  line: number;
  text: string;
}

/**
 * One reviewed physical start (or prune) site. A `gate` entry must have its
 * shared-admission call within `gateWindow` lines above (or on) the site; an
 * `allowed` entry documents why the site is not an automatic agent start.
 */
interface KnownSite {
  kind: SiteKind;
  file: string;
  match: RegExp;
  boundary: string;
  gate?: RegExp;
  gateWindow?: number;
  reason?: string;
}

/** Reads production TypeScript under pkg/sulla-desktop, skipping specs and fixtures. */
class ProductionSourceTree {
  private static readonly SKIPPED_DIRECTORIES = new Set(['node_modules', 'tests', '__tests__', 'dist', 'public', 'assets']);
  private cachedFiles?: string[];

  constructor(private readonly root:string) {}

  files():string[] {
    if (!this.cachedFiles) {
      this.cachedFiles = [];
      this.walk(this.root, this.cachedFiles);
      this.cachedFiles.sort();
    }
    return this.cachedFiles;
  }

  read(relativePath:string):string {
    return fs.readFileSync(path.join(this.root, relativePath), 'utf8');
  }

  /** Body of the first function/method whose signature matches, by brace depth from the signature's opening line. */
  body(relativePath:string, signature:RegExp):string {
    const lines = this.read(relativePath).split('\n');
    const start = lines.findIndex(line => signature.test(line));
    if (start < 0) throw new Error(`${ relativePath }: no signature matching ${ signature }`);
    let opening = start;
    while (opening < lines.length && !/\{\s*$/.test(lines[opening]!)) opening++;
    let depth = 0;
    const collected:string[] = [];
    for (let index = opening; index < lines.length; index++) {
      const line = lines[index]!;
      collected.push(line);
      for (const character of line) {
        if (character === '{') depth++;
        else if (character === '}') depth--;
      }
      if (depth <= 0 && index > opening) break;
    }
    return [...lines.slice(start, opening), ...collected].join('\n');
  }

  private walk(directory:string, files:string[]):void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ProductionSourceTree.SKIPPED_DIRECTORIES.has(entry.name)) this.walk(absolute, files);
      } else if (entry.name.endsWith('.ts') && !/\.(spec|test|d)\.ts$/.test(entry.name)) {
        files.push(path.relative(this.root, absolute).split(path.sep).join('/'));
      }
    }
  }
}

/**
 * Finds every physical agent-container start, model-CLI process spawn, and
 * container-prune entry point. Compose `up` of managed infrastructure services
 * (Postgres, Files, recipes) is a separate lifecycle and deliberately out of scope.
 */
class StartSiteScanner {
  private static readonly CONTAINER_START = [
    /\[\s*'docker'\s*,\s*'(?:start|run|restart)'/,
    /\(\s*'docker'\s*,\s*'(?:start|run|restart)'/,
    /\bdocker\.run\(\s*\[\s*'(?:start|run|restart)'/,
    /\b(?:runtime|workspaceRecovery)\.start\(/,
    /[`'"]docker (?:run|start|restart)\b/,
    /\[\s*'run'\s*,\s*'--rm'/,
  ];
  private static readonly PROCESS_SPAWN = /\b(?:spawn|execFile|fork)\(/;
  private static readonly SPAWN_DECLARATION = /^\s*(?:(?:private|public|protected|static|async)\s+)*spawn\(\w+\s*:|function\s+(?:spawn|execFile)\b|^\s*import\b/;
  private static readonly PROVIDER_CLI = /\b(?:codex|claude|gemini|opencode|cursor-agent|antigravity)\b/i;
  private static readonly PRUNE_ENTRY = /\.(?:runScheduledPass|runManualPass)\(/;
  private static readonly PRUNE_DECLARATION = /^\s*(?:async\s+)?(?:runScheduledPass|runManualPass)\(/;

  constructor(private readonly tree:ProductionSourceTree) {}

  scan():StartSite[] {
    const sites:StartSite[] = [];
    for (const file of this.tree.files()) {
      const source = this.tree.read(file);
      const modelCliScope = file.startsWith('agent/languagemodels/') || StartSiteScanner.PROVIDER_CLI.test(source);
      source.split('\n').forEach((text, index) => {
        if (/^\s*(?:\/\/|\*|\/\*)/.test(text)) return;
        const site = (kind:SiteKind) => sites.push({ kind, file, line: index + 1, text: text.trim() });
        if (StartSiteScanner.CONTAINER_START.some(pattern => pattern.test(text))) site('container-start');
        if (/\btransport\.spawn\(/.test(text)
          || modelCliScope && StartSiteScanner.PROCESS_SPAWN.test(text) && !StartSiteScanner.SPAWN_DECLARATION.test(text)) site('model-cli-spawn');
        if (StartSiteScanner.PRUNE_ENTRY.test(text) && !StartSiteScanner.PRUNE_DECLARATION.test(text)) site('container-prune');
      });
    }
    return sites;
  }
}

const CONTAINER_GATE = /\bstartAdmission\.admit\(/;
const MODEL_CLI_GATE = /\bspawnAdmission\.start\(/;
const LAUNCHER = 'agent/services/AgentContainerLauncher.ts';

const KNOWN_SITES:KnownSite[] = [
  // Gated agent-container start (createAgentContainerLifecycle is the only launcher since the epic retired runAgentContainer; retained workspaces restart by id here too).
  { kind: 'container-start', file: LAUNCHER, match: /startSignal => runtime\.start\(/, boundary: 'AgentContainerStartAdmission.admit', gate: CONTAINER_GATE, gateWindow: 0 },
  // Implementations reached only through the gated calls above.
  { kind: 'container-start', file: LAUNCHER, match: /async start\(id: string[^)]*\).*\['docker', 'start', id\]/, boundary: 'implementation of runtime.start', reason: 'Guest container runtime driver; callers are the gated runtime.start sites.' },
  { kind: 'container-start', file: 'agent/services/AgentContainerWorkspaceRecovery.ts', match: /this\.runtime\.start\(container\.id\)/, boundary: 'implementation of workspaceRecovery.start', reason: 'Recovery restart helper; the launcher now restarts retained containers through the gated runtime.start site.' },
  // Reviewed non-agent or human-initiated starts.
  { kind: 'container-start', file: LAUNCHER, match: /'docker', '(?:start|run)'.*HOST_RELAY_NAME|'docker', 'run', '--detach'.*HOST_RELAY_NAME/, boundary: 'allowlisted', reason: 'One shared host-relay infrastructure container per VM, not an agent container.' },
  { kind: 'container-start', file: 'agent/services/SullaLogger.ts', match: /^runtime\.start\(\);$/, boundary: 'allowlisted', reason: 'AgentTranscriptRuntime.start(): transcript writer, legacy-import cutover and DB-availability listener; starts no container, process or model CLI.' },
  { kind: 'container-start', file: 'agent/app/Services/AgentJobService.ts', match: /this\.runtime\.start\(\)/, boundary: 'allowlisted', reason: 'Job-registry runtime start; starts no container or process.' },
  { kind: 'container-start', file: 'backend/GuestServiceSecretInstallState.ts', match: /docker\.run\(\['start', postgres\.container\]\)|"docker start \$\{ postgres\.container \}"/, boundary: 'allowlisted', reason: 'Postgres infrastructure service during secret install (and its error text).' },
  { kind: 'container-start', file: 'backend/PostgresAuthConsumers.ts', match: /docker\.run\(\['restart', accounts\.container\]\)/, boundary: 'allowlisted', reason: 'Infrastructure accounts-service restart after credential rotation.' },
  { kind: 'container-start', file: 'backend/onDemandServices.ts', match: /\['docker', 'start', container\]/, boundary: 'allowlisted', reason: 'On-demand managed infrastructure service, not an agent container.' },
  { kind: 'container-start', file: 'backend/providerCliUpdates.ts', match: /\['run', '--rm'|`docker run --rm/, boundary: 'allowlisted', reason: 'Short-lived worker-image CLI --version/install smoke checks; human-confirmed install or per-process cached probe.' },
  { kind: 'container-start', file: 'backend/sullaRuntimeBackend.ts', match: /await runtime\.start\(\{/, boundary: 'allowlisted', reason: 'Sulla VM boot, not an agent container.' },
  { kind: 'container-start', file: 'main/supportRemote.ts', match: /this\.runtime\.start\(getSettings\(\)\)|this\.vm\('docker', ?'restart'/, boundary: 'allowlisted', reason: 'Human-authorized remote-support VM/container restart.' },
  { kind: 'container-start', file: 'main/macLink/pairing/LanBonjourAdvertiser.ts', match: /this\.runtime\.start\(\[/, boundary: 'allowlisted', reason: 'Host /usr/bin/dns-sd LAN advertisement for Mac Link; starts no container or model CLI.' },
  { kind: 'container-start', file: 'main/macLink/pairing/LanBonjourPeerProvider.ts', match: /this\.runtime\.start\(\[/, boundary: 'allowlisted', reason: 'Host /usr/bin/dns-sd LAN browse, resolve and address lookup for Mac Link; starts no container or model CLI.' },
  // Gated model-CLI spawns.
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/CodexService.ts', match: /transport\.spawn\(/, boundary: 'ModelCliStartAdmission.start', gate: MODEL_CLI_GATE, gateWindow: 4 },
  { kind: 'model-cli-spawn', file: 'agent/app/Services/ProviderUsage/CodexRateLimitProbe.ts', match: /transport\.spawn\(/, boundary: 'ModelCliStartAdmission.start', gate: /admission\.start\(/, gateWindow: 0 },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/ClaudeCodeService.ts', match: /transport\.spawn\(/, boundary: 'ModelCliStartAdmission.start', gate: MODEL_CLI_GATE, gateWindow: 0 },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/CliAgentService.ts', match: /transport\.spawn\(|childProcess\.spawn\(paths\.sullaRuntime, \['exec', '--', 'sh', '-c', innerCommand\]/, boundary: 'ModelCliStartAdmission.start', gate: MODEL_CLI_GATE, gateWindow: 0 },
  // Implementations reached only through gated transport.spawn / spawnAdmission.start.
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/ModelCliStartAdmission.ts', match: /process = spawn\(\)/, boundary: 'the admission wrapper itself', reason: 'Invokes the caller factory inside admitStart.' },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/ProviderExecutionTransport.ts', match: /childProcess\.spawn\(command\.executable|childProcess\.spawn\(paths\.sullaRuntime, \['exec', '--', 'sh', '-c', remoteCommand\]/, boundary: 'implementation of transport.spawn', reason: 'Local/VM provider transport; callers are the gated transport.spawn sites.' },
  { kind: 'model-cli-spawn', file: LAUNCHER, match: /childProcess\.spawn\(paths\.sullaRuntime, args, \{/, boundary: 'implementation of transport.spawn / attach', reason: 'Container provider transport spawn (behind gated transport.spawn) and docker attach to a container already started under admission.' },
  { kind: 'model-cli-spawn', file: LAUNCHER, match: /childProcess\.spawn\(paths\.sullaRuntime, \['exec', '--', \.\.\.args\]/, boundary: 'guest docker helper', reason: 'guestExec helper; the container starts it performs are enumerated as container-start sites.' },
  // Reviewed spawns that never start a model turn, or are human-initiated.
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/CliAgentService.ts', match: /const killer = childProcess\.spawn/, boundary: 'allowlisted', reason: 'Signals an already-admitted CLI; starts no model.' },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/CodexService.ts', match: /const janitor = childProcess\.spawn/, boundary: 'allowlisted', reason: 'Stale provider-process cleanup; starts no model.' },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/AntigravityDirectAuthService.ts', match: /childProcess\.spawn\(paths\.sullaRuntime, \['exec', '--', 'sh', '-c', script, 'sulla-antigravity-auth', \.\.\.args\]/, boundary: 'allowlisted', reason: 'Guest OAuth token sync/purge; starts no model.' },
  { kind: 'model-cli-spawn', file: 'agent/languagemodels/claudeCliModelDiscovery.ts', match: /spawn\('claude'/, boundary: 'allowlisted', reason: 'Model-list discovery, human/settings-triggered (likely dead code).' },
  { kind: 'model-cli-spawn', file: 'agent/util/codexAuthFile.ts', match: /execFile\(paths\.sullaRuntime/, boundary: 'allowlisted', reason: 'Codex auth-file staging in the guest; starts no model.' },
  { kind: 'model-cli-spawn', file: 'backend/guestClis.ts', match: /this\.dependencies\.spawn\(/, boundary: 'ModelCliStartAdmission.start', gate: /this\.dependencies\.spawnAdmission\.start\(/, gateWindow: 4 },
  { kind: 'model-cli-spawn', file: 'main/claudeCodeTest.ts', match: /childProcess\.spawn\(runtimePath, args/, boundary: 'allowlisted', reason: 'Human-pressed Claude connection test.' },
  { kind: 'model-cli-spawn', file: 'main/integrationOAuth.ts', match: /spawn\(paths\.sullaRuntime, \['exec', '--', 'sh', '-c', antigravityGuestCommand\('acp', '--login'\)/, boundary: 'allowlisted', reason: 'Human Antigravity sign-in terminal.' },
  { kind: 'model-cli-spawn', file: 'main/oauth/claude/ClaudeSetupTokenAdapter.ts', match: /pty\.spawn\(paths\.sullaRuntime|^const GUEST_PTY_RELAY = |childProcess\.spawn\(paths\.sullaRuntime, \['exec', '--', \.\.\.guestArgs\]/, boundary: 'allowlisted', reason: 'Human Claude setup-token sign-in (and its embedded Python pty relay text).' },
  { kind: 'model-cli-spawn', file: 'main/supportRemote.ts', match: /executor\.spawn\(/, boundary: 'allowlisted', reason: 'Human-authorized remote-support shell.' },
  { kind: 'model-cli-spawn', file: 'agent/services/AgentContainerClaudeCliShim.ts', match: /^(?:if \(inheritedCredential\) )?return this\.spawn\(executable, (?:this\.environment|childEnvironment)\);$|^spawn\(executable, environment\) \{$|^const child = childProcess\.spawn\(executable, this\.args, /, boundary: 'allowlisted', reason: 'Embedded Node source of the in-container claude bridge shim: it runs only inside an agent container already started under AgentContainerStartAdmission; the host spawns nothing here.' },
  // Prune entry points.
  { kind: 'container-prune', file: 'main/agentContainerPrune/AgentContainerPruneScheduler.ts', match: /this\.pruner\.runScheduledPass\(\)/, boundary: 'WakeAdmission.maintenanceDeferral', gate: /this\.deferForMaintenanceIfNeeded\(\)/, gateWindow: 3 },
  { kind: 'container-prune', file: 'agent/tools/ui/agent_container_prune.ts', match: /this\.pruner\.runManualPass\(/, boundary: 'WakeAdmission.maintenanceDeferral (non-dry-run)', gate: /this\.readMaintenanceDeferral\(\)/, gateWindow: 20 },
  { kind: 'container-prune', file: 'main/agentContainerPrune/SettingsDrivenAgentContainerPruner.ts', match: /pruner\.run(?:Scheduled|Manual)Pass\(/, boundary: 'implementation of runScheduledPass', reason: 'Only reached from the gated AgentContainerPruneScheduler.' },
];

/** Classifies scanned sites against the reviewed table and reports every violation with file:line. */
class StartPathAudit {
  constructor(private readonly tree:ProductionSourceTree, private readonly known:readonly KnownSite[]) {}

  run(sites:readonly StartSite[]) {
    const unknown:string[] = [];
    const ungated:string[] = [];
    const matched = new Map<KnownSite, StartSite[]>();
    for (const site of sites) {
      const entry = this.known.find(candidate => candidate.kind === site.kind && candidate.file === site.file && candidate.match.test(site.text));
      if (!entry) {
        unknown.push(`${ site.kind } ${ site.file }:${ site.line } ${ site.text.slice(0, 200) }`);
        continue;
      }
      matched.set(entry, [...matched.get(entry) ?? [], site]);
      if (entry.gate && !this.gated(site, entry)) ungated.push(`${ site.file }:${ site.line } bypasses ${ entry.boundary }: ${ site.text.slice(0, 200) }`);
    }
    const stale = this.known.filter(entry => !matched.has(entry)).map(entry => `${ entry.kind } ${ entry.file } ${ entry.match }`);
    return { unknown, ungated, stale, matched };
  }

  private gated(site:StartSite, entry:KnownSite):boolean {
    const lines = this.tree.read(site.file).split('\n');
    const window = entry.gateWindow ?? 3;
    return lines.slice(Math.max(0, site.line - 1 - window), site.line).some(line => entry.gate!.test(line));
  }
}

interface ProducerHop {
  file: string;
  within?: RegExp;
  reaches: RegExp;
  note: string;
}

interface WakeProducer {
  producer: string;
  boundary: string;
  hops: ProducerHop[];
}

const BGWS = 'agent/services/BackendGraphWebSocketService.ts';
const SHARED_TURN_PATH:ProducerHop[] = [
  { file: BGWS, within: /^\s*dispatchToAgent\(/, reaches: /this\.dispatchToAgentInScope\(/, note: 'dispatchToAgent -> dispatchToAgentInScope' },
  { file: BGWS, within: /^\s*private dispatchToAgentInScope\(/, reaches: /this\.executeReadyTurn\(/, note: 'dispatchToAgentInScope -> executeReadyTurn' },
  { file: BGWS, within: /^\s*private async executeReadyTurn\(/, reaches: /this\.runInConversationContainer\(/, note: 'container turns -> runInConversationContainer' },
  { file: BGWS, within: /^\s*private async executeReadyTurn\(/, reaches: /graph\.execute\(state, startNode\)/, note: 'vm turns -> in-process graph (model CLI via gated spawnAdmission)' },
  { file: BGWS, within: /^\s*private async runInConversationContainer</, reaches: /this\.conversationContainer\(/, note: 'runInConversationContainer -> conversationContainer' },
  { file: BGWS, within: /^\s*private async createOrReuseConversationContainer\(/, reaches: /createAgentContainerLifecycle\(/, note: 'conversation container -> createAgentContainerLifecycle' },
  { file: LAUNCHER, within: /^export async function createAgentContainerLifecycle\(/, reaches: /new AgentContainerStartAdmission\(getWakeAdmission\(\), new MemoryAdmissionNoticePublisher\(\)\)/, note: 'lifecycle binds the shared singleton' },
  { file: LAUNCHER, within: /^export async function createAgentContainerLifecycle\(/, reaches: /startAdmission\.admit\(/, note: 'physical start inside AgentContainerStartAdmission.admit' },
];

const WAKE_PRODUCERS:WakeProducer[] = [
  {
    producer: 'agents/wait timer wake',
    boundary: 'AgentContainerStartAdmission (container) + ModelCliStartAdmission (CLI)',
    hops: [
      { file: 'agent/services/AgentWaitServices.ts', reaches: /new AgentWakeScheduler\(/, note: 'durable wait timer' },
      { file: 'agent/services/AgentWaitServices.ts', reaches: /source: 'agent_wait_timer'/, note: 'timer wake tagged agent_wait_timer' },
      { file: 'agent/services/AgentWaitServices.ts', reaches: /getBackendGraphWebSocketService\(\)\.wakeParkedAgent\(/, note: 'timer -> wakeParkedAgent' },
      { file: BGWS, within: /^\s*async wakeParkedAgent\(/, reaches: /this\.dispatchToAgent\(/, note: 'wakeParkedAgent -> dispatchToAgent' },
      ...SHARED_TURN_PATH,
    ],
  },
  {
    producer: 'chat heartbeat wake',
    boundary: 'AgentContainerStartAdmission (container) + ModelCliStartAdmission (CLI)',
    hops: [
      { file: 'agent/app/Providers/ChatHeartbeatServiceProvider.ts', reaches: /getBackendGraphWebSocketService\(\)\.wakeChatHeartbeat\(/, note: 'heartbeat -> wakeChatHeartbeat' },
      { file: 'agent/app/Providers/ChatHeartbeatServiceProvider.ts', reaches: /getBackendGraphWebSocketService\(\)\.wakeParkedAgent\(/, note: 'parked heartbeat -> wakeParkedAgent' },
      { file: BGWS, within: /^\s*async wakeChatHeartbeat\(/, reaches: /this\.dispatchToAgent\(/, note: 'wakeChatHeartbeat -> dispatchToAgent' },
      { file: BGWS, within: /^\s*async wakeChatHeartbeat\(/, reaches: /this\.wakeParkedAgent\(/, note: 'parked target -> wakeParkedAgent' },
      ...SHARED_TURN_PATH,
    ],
  },
  {
    producer: 'delegated spawn_agent task start',
    boundary: 'AgentContainerStartAdmission (container) + ModelCliStartAdmission (CLI)',
    hops: [
      { file: 'agent/tools/agents/spawn_agent.ts', reaches: /createAgentContainerLifecycle\(/, note: 'delegated worker -> createAgentContainerLifecycle' },
      ...SHARED_TURN_PATH.slice(-2),
    ],
  },
  {
    producer: 'subconscious / domain memory writer background graphs',
    boundary: 'AgentContainerStartAdmission (shared writer container) + ModelCliStartAdmission (CLI)',
    hops: [
      { file: 'agent/memory/writers/DomainWriterRuntimeAdapters.ts', reaches: /GraphRegistry\.createDomainMemoryWriter\(/, note: 'memory agents build graphs' },
      { file: 'agent/services/GraphRegistry.ts', reaches: /createDomainMemoryWriter: async function\(/, note: 'graph factory' },
      { file: 'agent/memory/writers/SharedDomainWriterContainerManager.ts', reaches: /createAgentContainerLifecycle\(run\)/, note: 'shared domain writer container -> createAgentContainerLifecycle' },
      ...SHARED_TURN_PATH.slice(-2),
    ],
  },
  {
    producer: 'container prune (timer and manual tool)',
    boundary: 'WakeAdmission.maintenanceDeferral',
    hops: [
      { file: 'main/agentContainerPrune/AgentContainerPruneRuntimeFactory.ts', reaches: /getWakeAdmission\(\)\.maintenanceDeferral\(\)/, note: 'scheduler wired to the shared singleton' },
      { file: 'agent/tools/ui/agent_container_prune.ts', reaches: /getWakeAdmission\(\)\.maintenanceDeferral\(\)/, note: 'manual tool wired to the shared singleton' },
    ],
  },
];

const tree = new ProductionSourceTree(PACKAGE_ROOT);

class ManualTime {
  now = 0;
  private sequence = 0;
  private readonly pending = new Map<number, { at:number; callback:() => void }>();

  readonly timers:WakeAdmissionTimers = {
    setTimeout: (callback, milliseconds) => {
      const id = ++this.sequence;
      this.pending.set(id, { at: this.now + milliseconds, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: timer => { this.pending.delete(timer as unknown as number) },
  };

  async advance(milliseconds:number):Promise<void> {
    const target = this.now + milliseconds;
    while (true) {
      const next = [...this.pending.entries()].sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next || next[1].at > target) break;
      this.now = next[1].at;
      this.pending.delete(next[0]);
      next[1].callback();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

async function settle():Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

function admission() {
  const time = new ManualTime();
  const gate = new WakeAdmission({
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers);
  return { gate, time };
}

class FakeChildProcess extends EventEmitter {
  kill = vi.fn();
}

describe('W3 wake-admission start-path tripwire', () => {
  // Story: Jonathon's agents cannot start a container, model CLI, or prune pass by any path that skips the one wake admission
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: a new or edited docker start / CLI spawn / prune call that bypasses getWakeAdmission(); reports it by file:line
  it('classifies every physical start, model-CLI spawn, and prune entry, and each gated site sits inside its admission call', () => {
    const sites = new StartSiteScanner(tree).scan();
    const result = new StartPathAudit(tree, KNOWN_SITES).run(sites);

    expect(result.unknown, 'unreviewed start sites: gate them through getWakeAdmission() or add a reviewed allowlist entry').toEqual([]);
    expect(result.ungated, 'gated start sites lost their admission wrap').toEqual([]);
    expect(result.stale, 'reviewed entries no longer match source: update the start-path table').toEqual([]);

    const gatedSites = [...result.matched.entries()].filter(([entry]) => entry.gate).flatMap(([, matched]) => matched);
    expect(gatedSites.filter(site => site.kind === 'container-start')).toHaveLength(1);
    expect(gatedSites.filter(site => site.kind === 'model-cli-spawn').length).toBeGreaterThanOrEqual(4);
    expect(gatedSites.filter(site => site.kind === 'container-prune')).toHaveLength(2);
  });

  // Story: Jonathon's wake gate is one shared policy, not one per caller
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: a second WakeAdmission instance, or a gate constructed with a private admission instead of the shared singleton
  it('binds every gate to the single shared getWakeAdmission() instance', () => {
    const constructions = tree.files().filter(file => /new WakeAdmission\(/.test(tree.read(file)));
    expect(constructions).toEqual(['main/power/WakeAdmissionRuntime.ts']);

    expect(tree.read('agent/languagemodels/ModelCliStartAdmission.ts')).toMatch(/getAdmission: typeof getWakeAdmission = getWakeAdmission/);
    for (const service of ['CodexService', 'ClaudeCodeService', 'CliAgentService']) {
      expect(tree.read(`agent/languagemodels/${ service }.ts`), service).toMatch(/this\.spawnAdmission = startDependencies\.spawnAdmission \?\? new ModelCliStartAdmission\(\)/);
    }
    expect(tree.read('backend/guestClis.ts')).toMatch(/spawnAdmission: new ModelCliStartAdmission\(\)/);
    expect(tree.read(LAUNCHER).match(/new AgentContainerStartAdmission\(getWakeAdmission\(\), new MemoryAdmissionNoticePublisher\(\)\)/g)).toHaveLength(1);
  });

  // Story: Jonathon can see that every wake producer reaches a start only through the shared admission
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: a wake producer rerouted so it no longer reaches the gated launcher or gated CLI spawn
  it.each(WAKE_PRODUCERS)('traces the $producer producer to $boundary', ({ hops }) => {
    const broken = hops.filter(hop => !hop.reaches.test(hop.within ? tree.body(hop.file, hop.within) : tree.read(hop.file)))
      .map(hop => `${ hop.file }: ${ hop.note } (${ hop.reaches })`);
    expect(broken).toEqual([]);
  });

  // Story: Jonathon's subconscious memory work cannot start containers or processes on its own
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: memory/middleware/node code that spawns a process or launches a container outside the gated services
  it('keeps subconscious memory, middleware, and graph nodes free of direct process or container starts', () => {
    const vettedCall = {
      file: 'agent/memory/writers/SharedDomainWriterContainerManager.ts',
      line: /^return createAgentContainerLifecycle\(run\);$/,
    };
    const offenders = tree.files()
      .filter(file => /^agent\/(?:memory|middleware|nodes)\//.test(file))
      .flatMap(file => tree.read(file).split('\n').map((text, index) => ({ file, line: index + 1, text })))
      .filter(({ file, text }) => {
        if (/^\s*(?:\/\/|\*)/.test(text)) return false;
        if (!/\b(?:spawn|execFile|fork)\(|createAgentContainerLifecycle\(|runAgentContainer\(/.test(text)) return false;
        return !(file === vettedCall.file && vettedCall.line.test(text.trim()));
      })
      .map(({ file, line, text }) => `${ file }:${ line } ${ text.trim() }`);
    expect(offenders).toEqual([]);
  });

});

describe('W3 gates enforce the shared admission at runtime', () => {
  // Story: Jonathon's waiting agents never spawn a model CLI while the Mac sleeps
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W2/W3
  // Catches: ModelCliStartAdmission invoking the spawn factory before WakeAdmission admits it
  it('ModelCliStartAdmission does not call the spawn factory until the shared admission admits it', async() => {
    const { ModelCliStartAdmission } = await import('@pkg/agent/languagemodels/ModelCliStartAdmission');
    const { gate } = admission();
    gate.onSuspend();
    const child = new FakeChildProcess();
    const spawn = vi.fn(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child as never;
    });

    const started = new ModelCliStartAdmission(() => gate).start(undefined, 'automatic', spawn);
    await settle();
    expect(spawn).not.toHaveBeenCalled();
    expect(gate.status()).toMatchObject({ waitingFor: 'suspended', queuedLaunches: 1 });

    gate.onResume();
    await expect(started).resolves.toBe(child);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // Story: Jonathon's wake backlog of automatic agent containers is spread at 2 per 10 seconds
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W1/W3
  // Catches: AgentContainerStartAdmission submitting as a non-container kind or human priority, escaping the wake-rate budget
  it('AgentContainerStartAdmission submits delegated starts as automatic containers under the wake-rate budget', async() => {
    const { AgentContainerStartAdmission } = await import('@pkg/agent/services/AgentContainerStartAdmission');
    const { gate, time } = admission();
    gate.onResume();
    const containerGate = new AgentContainerStartAdmission(gate);
    const state = { metadata: {}, messages: [] } as never;
    const startedAt:number[] = [];
    const starts = Array.from({ length: 3 }, () => containerGate.admit('delegated', state, undefined, async() => { startedAt.push(time.now) }));
    await settle();
    expect(startedAt).toEqual([0, 0]);
    expect(gate.status()).toMatchObject({ waitingFor: 'wake-rate', automaticStartsInWindow: 2 });
    await time.advance(10_000);
    await Promise.all(starts);
    expect(startedAt).toEqual([0, 0, 10_000]);
  });

  // Story: Jonathon's Mac does not run container prune while it is recovering from wake
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W3
  // Catches: the prune scheduler removing containers during wake protection instead of deferring to the next tick
  it('AgentContainerPruneScheduler defers prune during wake protection and runs once it clears', async() => {
    const { AgentContainerPruneScheduler } = await import('@pkg/main/agentContainerPrune/AgentContainerPruneScheduler');
    const { gate, time } = admission();
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger as never, 60_000, 1_000, undefined, () => gate.maintenanceDeferral());

    gate.onResume();
    await scheduler.runNow();
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();

    await time.advance(60_000);
    await scheduler.runNow();
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
  });

  // Story: Jonathon's deferred prune during wake protection consumes no launch slot, leaving the full start budget for agents
  // Asked: 2026-12-22 · Source: Memory/sulla/wake-safeguards/ACCEPTANCE.md W6
  // Catches: prune deferral entering admission as a launch and reducing or delaying the agent starts Jonathon requested
  it('deferring prune leaves wake-admission launch counters and queue unchanged', async() => {
    const { AgentContainerPruneScheduler } = await import('@pkg/main/agentContainerPrune/AgentContainerPruneScheduler');
    const { gate } = admission();
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger as never, 60_000, 1_000, undefined, () => gate.maintenanceDeferral());

    gate.onResume();
    const before = gate.status();
    await scheduler.runNow();
    const after = gate.status();

    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
    expect(after).toMatchObject({
      activeLaunches: before.activeLaunches,
      queuedLaunches: before.queuedLaunches,
      automaticStartsInWindow: before.automaticStartsInWindow,
    });
  });
});
