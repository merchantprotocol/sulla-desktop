// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import * as path from 'node:path';

import { CodexModelResolver } from '../languagemodels/CodexModelResolver';

import {
  GUEST_AGENT_WORKSPACES_ROOT,
  GUEST_CONVERSATIONS_ROOT,
  runGuest,
} from './GuestRuntimeTransport';

export interface ResolvedAgentProviderWorkspace {
  /** Conversation/job-private guest storage; cleanup and resume always use this path. */
  storageWorkspacePath: string;
  /** Stable, provider-visible cwd derived only from the graph agent identity. */
  providerWorkspacePath: string;
  /** One private source per session mounted at the stable destination in its container. */
  bindMount: string;
}

export interface AgentWorkspaceContainerMount {
  Type?:        string;
  Source?:      string;
  Destination?: string;
  RW?:          boolean;
}

export interface ProviderWorkspaceLayoutMarkerStore {
  read(metadataRoot: string, sessionKey: string): Promise<string | undefined>;
  write(metadataRoot: string, sessionKey: string, marker: string): Promise<void>;
}

export interface ProviderWorkspaceSelectionInput {
  agentId: string;
  /** Historical agent identities (e.g. channel id before per-agent chat routing) whose marker still identifies this session. */
  legacyAgentIds?: readonly string[];
  storageWorkspacePath: string;
  /** Not mounted into the container; holds resume-compatibility markers. */
  metadataRoot?: string;
  /** Mirrors the provider session key: Claude conversation, Codex conversation + model. */
  sessionKey: string;
  hasExistingSession: boolean;
}

export type ProviderWorkspaceSelection = ResolvedAgentProviderWorkspace & {
  layout: 'agent-alias-v1' | 'legacy-session';
};

export interface ProviderSessionIdReader {
  get(key: string): Promise<string | undefined>;
}

export interface ProviderSessionIdEraser {
  delete(key: string): Promise<void>;
  deleteByPrefix(prefix: string): Promise<string[]>;
}

type ProviderWorkspaceMarkerAtomicWriter = (
  target: string,
  data: string | Buffer,
  mode: number,
  expectedParent: string,
) => Promise<void>;

/** Atomically writes only private provider-layout markers under conversation storage. */
class ProviderWorkspaceMarkerFileWriter {
  constructor(private readonly runGuestCommand: typeof runGuest) {}

  async write(target: string, data: string | Buffer, mode: number, expectedParent: string): Promise<void> {
    const boundedTarget = this.assertGuestPath(target);
    const boundedExpectedParent = this.assertGuestPath(expectedParent);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('Invalid provider workspace marker mode');
    if (path.posix.dirname(boundedTarget) !== boundedExpectedParent) {
      throw new Error('Provider workspace marker parent does not match expected parent');
    }

    await this.runGuestCommand([
      'sh', '-c',
      [
        'set -eu',
        'umask 077',
        'parent=$(realpath "$(dirname "$1")")',
        'case "$parent" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ "$parent" = "$4" ]',
        'cd "$parent"',
        'current=$(pwd -P)',
        'case "$current" in "$3"|"$3"/*) ;; *) exit 73;; esac',
        '[ "$current" = "$4" ]',
        'name=$(basename "$1")',
        '[ ! -L "$name" ] && [ ! -d "$name" ]',
        'next=$(mktemp ./.sulla-write.XXXXXXXX)',
        'cleanup() { rm -f -- "$next"; }',
        'trap cleanup EXIT',
        'cat > "$next"',
        'chmod "$2" "$next"',
        'mv -f -- "$next" "$name"',
        'trap - EXIT',
      ].join('; '),
      'sulla-provider-workspace-marker-write',
      boundedTarget,
      mode.toString(8),
      GUEST_CONVERSATIONS_ROOT,
      boundedExpectedParent,
    ], data);
  }

  private assertGuestPath(candidate: string): string {
    if (typeof candidate !== 'string' || !path.posix.isAbsolute(candidate) || /[:\0]/.test(candidate)) {
      throw new Error('Provider workspace marker path must be an absolute guest path');
    }
    const resolved = path.posix.resolve(candidate);
    if (!resolved.startsWith(`${ path.posix.resolve(GUEST_CONVERSATIONS_ROOT) }/`)) {
      throw new Error('Provider workspace marker path escaped private conversation storage');
    }
    return resolved;
  }
}

/** Reads only whether the provider has a resumable session for this thread/model. */
export class ProviderWorkspaceSessionDetector {
  constructor(private readonly sessionStore: ProviderSessionIdReader) {}

  async hasExistingSession(provider: string, conversationId: string, model?: string): Promise<boolean> {
    if (provider === 'antigravity') {
      try {
        const { antigravityConversationKey } = await import('../languagemodels/antigravityProfile');
        const baseKey = await antigravityConversationKey(conversationId);
        return Boolean(await this.sessionStore.get(`antigravity_session:container:${ baseKey }`));
      } catch {
        return false;
      }
    }
    const key = provider === 'claude-code'
      ? `claude_code_session:${ conversationId }`
      : provider === 'codex'
        ? `codex_session:${ conversationId }@${ new CodexModelResolver().resolve(model) }`
        : undefined;
    if (!key) return false;
    try {
      return Boolean(await this.sessionStore.get(key));
    } catch {
      // ProviderSessionStore also treats an unavailable durable store as a fresh CLI session.
      return false;
    }
  }
}

/**
 * Forgets provider CLI session ids whose rollout files lived in a container-local home.
 *
 * Codex (~/.codex) and Antigravity (~/.gemini) keep their resumable state in tmpfs
 * homes that start empty in every new or restarted container, while the session id
 * survives in the durable provider session store. Resuming that id against an empty
 * home can fail with wording the CLI recovery heuristics do not recognise, so the
 * launcher drops these ids and the next turn reseeds from curated history instead.
 */
export class ContainerProviderSessionReset {
  constructor(
    private readonly sessionStore: ProviderSessionIdEraser,
    private readonly antigravityKey: (conversationId: string) => Promise<string> = async conversationId => {
      const { antigravityConversationKey } = await import('../languagemodels/antigravityProfile');
      return antigravityConversationKey(conversationId);
    },
  ) {}

  /** Returns the store keys that were cleared. */
  async reset(conversationId: string, model?: string): Promise<string[]> {
    if (!conversationId) return [];
    const removed = new Set<string>();
    // Codex keys are per conversation and model (`codex_session:<id>@<model>`); fallback
    // routing can leave several, so drop every model's id for this conversation. The
    // current model's key is also deleted exactly in case it only remains in the cache.
    for (const key of await this.sessionStore.deleteByPrefix(`codex_session:${ conversationId }@`)) removed.add(key);
    const codexKey = `codex_session:${ conversationId }@${ new CodexModelResolver().resolve(model) }`;
    await this.sessionStore.delete(codexKey);
    removed.add(codexKey);
    let antigravityKey: string | undefined;
    try {
      antigravityKey = `antigravity_session:container:${ await this.antigravityKey(conversationId) }`;
    } catch {
      antigravityKey = undefined;
    }
    if (antigravityKey) {
      await this.sessionStore.delete(antigravityKey);
      removed.add(antigravityKey);
    }
    return [...removed];
  }
}

/** Persists only a layout version in conversation-private guest metadata. */
export class GuestProviderWorkspaceMarkerStore implements ProviderWorkspaceLayoutMarkerStore {
  private readonly writeFileAtomic: ProviderWorkspaceMarkerAtomicWriter;

  constructor(
    private readonly runGuestCommand: typeof runGuest = runGuest,
    writeFileAtomic?: ProviderWorkspaceMarkerAtomicWriter,
  ) {
    const markerWriter = new ProviderWorkspaceMarkerFileWriter(this.runGuestCommand);
    this.writeFileAtomic = writeFileAtomic ?? markerWriter.write.bind(markerWriter);
  }

  async read(metadataRoot: string, sessionKey: string): Promise<string | undefined> {
    const markerName = this.markerName(sessionKey);
    const root = this.metadataRoot(metadataRoot);
    const output = await this.runGuestCommand([
      'sh', '-c', [
        'set -eu',
        'resolved=$(realpath "$1")',
        '[ "$resolved" = "$1" ]',
        'case "$resolved" in "$2"/*) ;; *) exit 73;; esac',
        'file="$resolved/$3"',
        '[ -e "$file" ] || { printf __SULLA_PROVIDER_LAYOUT_MISSING__; exit 0; }',
        '[ -f "$file" ] && [ ! -L "$file" ]',
        '[ "$(wc -c < "$file")" -le 128 ]',
        'cat -- "$file"',
      ].join('; '),
      'sulla-provider-workspace-marker', root, GUEST_CONVERSATIONS_ROOT, markerName,
    ]);
    return output === '__SULLA_PROVIDER_LAYOUT_MISSING__' ? undefined : output;
  }

  async write(metadataRoot: string, sessionKey: string, marker: string): Promise<void> {
    if (!/^agent-alias-v1:[a-f0-9]{24}$/.test(marker)) throw new Error('Invalid provider workspace layout marker');
    const root = this.metadataRoot(metadataRoot);
    await this.writeFileAtomic(path.posix.join(root, this.markerName(sessionKey)), marker, 0o600, root);
  }

  private metadataRoot(candidate: string): string {
    if (typeof candidate !== 'string' || !path.posix.isAbsolute(candidate) || /[:\0]/.test(candidate)) {
      throw new Error('Provider workspace layout metadata path must be an absolute guest path');
    }
    const root = path.posix.resolve(candidate);
    if (!root.startsWith(`${ path.posix.resolve(GUEST_CONVERSATIONS_ROOT) }/`)) {
      throw new Error('Provider workspace layout metadata must remain in private conversation storage');
    }
    return root;
  }

  private markerName(sessionKey: string): string {
    return `.provider-workspace-layout-${ crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0, 32) }.marker`;
  }
}

/** Separates durable private bytes from the stable path exposed to provider CLIs. */
export class AgentProviderWorkspaceResolver {
  private static readonly ALIAS_ROOT = '/workspace/sulla-agents';

  constructor(
    private readonly hashAgentIdentity: (agentId: string) => string = AgentProviderWorkspaceResolver.sha256,
    private readonly privateGuestWorkspaceRoots: readonly string[] = [GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT],
  ) {}

  resolve(agentId: string, storageWorkspacePath: string): ResolvedAgentProviderWorkspace {
    this.assertAgentId(agentId);
    const storagePath = this.privateStoragePath(storageWorkspacePath);
    const providerWorkspacePath = this.providerPathFor(agentId);

    return {
      storageWorkspacePath: storagePath,
      providerWorkspacePath,
      bindMount: `${ storagePath }:${ providerWorkspacePath }:rw`,
    };
  }

  /** Recover backing storage from Docker inventory without trusting WorkingDir as the source. */
  storagePathFromInventory(agentId: string | undefined, workingDir: string, mounts: AgentWorkspaceContainerMount[]): string {
    this.assertRawAbsolutePath(workingDir, 'Agent provider workspace inventory working directory');
    const expectedAlias = agentId ? this.providerPathFor(agentId) : undefined;
    const isAlias = Boolean(expectedAlias && workingDir === expectedAlias);
    const destination = isAlias ? expectedAlias! : path.posix.resolve(workingDir);
    if (!isAlias && !this.isPrivateGuestWorkspace(destination)) {
      throw new Error('Agent provider workspace inventory has an unexpected working directory');
    }

    const matching = mounts.filter(mount => mount.Destination === destination);
    if (matching.length !== 1 || matching[0].Type !== 'bind' || matching[0].RW !== true || !matching[0].Source) {
      throw new Error('Agent provider workspace inventory has no unique writable backing mount');
    }

    const storagePath = this.privateStoragePath(matching[0].Source);
    // Before aliases were introduced, the private backing path was also the
    // configured working directory. Accept only that exact legacy mount shape.
    if (!isAlias && storagePath !== destination) throw new Error('Legacy provider workspace inventory mount source does not match its working directory');
    return storagePath;
  }

  /** New worker containers own their workspace layer; no bind source exists to infer. */
  containerLocalPathFromInventory(workingDir: string): string {
    this.assertRawAbsolutePath(workingDir, 'Agent provider workspace inventory working directory');
    const resolved = path.posix.resolve(workingDir);
    if (resolved !== '/workspace' && !resolved.startsWith('/workspace/') &&
      !resolved.startsWith(`${ path.posix.resolve(GUEST_CONVERSATIONS_ROOT) }/`)) {
      throw new Error('Agent provider workspace inventory has an unexpected container-local working directory');
    }
    return resolved;
  }

  private providerPathFor(agentId: string): string {
    this.assertAgentId(agentId);
    const aliasRoot = AgentProviderWorkspaceResolver.ALIAS_ROOT;
    if (!path.posix.isAbsolute(aliasRoot) || /[:\0]/.test(aliasRoot) || path.posix.normalize(aliasRoot) !== aliasRoot) {
      throw new Error('Agent provider workspace alias root is unsafe');
    }
    const digest = this.hashAgentIdentity(agentId);
    if (!/^[a-f0-9]{24}$/.test(digest)) throw new Error('Agent provider workspace identity hash is invalid');
    const providerPath = path.posix.join(aliasRoot, digest);
    if (!providerPath.startsWith(`${ aliasRoot }/`)) throw new Error('Agent provider workspace alias escaped its root');
    return providerPath;
  }

  private privateStoragePath(candidate: string | undefined): string {
    this.assertRawAbsolutePath(candidate, 'Agent provider workspace storage path');
    const resolved = path.posix.resolve(candidate);
    if (!this.isPrivateGuestWorkspace(resolved)) {
      throw new Error('Agent provider workspace storage must be under a private guest workspace root');
    }
    return resolved;
  }

  private assertRawAbsolutePath(candidate: string | undefined, label: string): asserts candidate is string {
    if (typeof candidate !== 'string' || !path.posix.isAbsolute(candidate) || /[:\0]/.test(candidate)) {
      throw new Error(`${ label } must be absolute and contain no bind separators or NUL`);
    }
  }

  private assertAgentId(agentId: string): void {
    if (typeof agentId !== 'string' || !agentId.trim() || agentId.includes('\0')) {
      throw new Error('Agent provider workspace requires a valid graph identity');
    }
  }

  private isPrivateGuestWorkspace(candidate: string): boolean {
    return this.privateGuestWorkspaceRoots.some(root => candidate.startsWith(`${ path.posix.resolve(root) }/`));
  }

  private static sha256(agentId: string): string {
    return crypto.createHash('sha256').update(agentId).digest('hex').slice(0, 24);
  }
}

/** Selects a stable alias for new provider sessions and preserves legacy resume cwd otherwise. */
export class AgentProviderWorkspaceLayoutPolicy {
  private readonly selections = new Map<string, Promise<ProviderWorkspaceSelection>>();

  constructor(
    private readonly workspaceResolver: AgentProviderWorkspaceResolver,
    private readonly markerStore: ProviderWorkspaceLayoutMarkerStore,
    private readonly onMarkerFailure: (error: unknown) => void = () => {},
  ) {}

  static sessionKey(provider: string, model?: string): string {
    if (provider === 'codex') return `codex:${ new CodexModelResolver().resolve(model) }`;
    if (provider === 'claude-code') return 'claude-code';
    if (provider === 'antigravity') return 'antigravity';
    return `provider:${ provider }`;
  }

  /** Pre-migration keys whose persisted marker still identifies an existing session's workspace alias. */
  private static legacySessionKeys(sessionKey: string): readonly string[] {
    if (sessionKey === 'antigravity') return ['provider:antigravity'];
    return [];
  }

  resolve(input: ProviderWorkspaceSelectionInput): Promise<ProviderWorkspaceSelection> {
    const candidate = this.workspaceResolver.resolve(input.agentId, input.storageWorkspacePath);
    const legacyIdsKey = input.legacyAgentIds?.join(',') ?? '';
    const cacheKey = `${ input.metadataRoot ?? ''}\0${ input.sessionKey }\0${ candidate.storageWorkspacePath }\0${ candidate.providerWorkspacePath }\0${ legacyIdsKey }\0${ Number(input.hasExistingSession) }`;
    const existing = this.selections.get(cacheKey);
    if (existing) return existing;

    const pending = this.resolveOnce(input, candidate);
    this.selections.set(cacheKey, pending);
    pending.catch(() => {
      if (this.selections.get(cacheKey) === pending) this.selections.delete(cacheKey);
    });
    return pending;
  }

  private async resolveOnce(
    input: ProviderWorkspaceSelectionInput,
    candidate: ResolvedAgentProviderWorkspace,
  ): Promise<ProviderWorkspaceSelection> {
    const marker = `agent-alias-v1:${ path.posix.basename(candidate.providerWorkspacePath) }`;
    if (!input.metadataRoot) {
      return input.hasExistingSession ? this.legacy(candidate) : { ...candidate, layout: 'agent-alias-v1' };
    }

    if (!path.posix.isAbsolute(input.metadataRoot) || /[:\0]/.test(input.metadataRoot)) {
      throw new Error('Provider workspace layout metadata path must be an absolute guest path');
    }
    const metadataRoot = path.posix.resolve(input.metadataRoot);
    if (!metadataRoot.startsWith(`${ path.posix.resolve(GUEST_CONVERSATIONS_ROOT) }/`)) {
      throw new Error('Provider workspace layout metadata must remain in private conversation storage');
    }

    let existingMarker: string | undefined;
    let matchedLegacyKey = false;
    try {
      existingMarker = await this.markerStore.read(metadataRoot, input.sessionKey);
      if (existingMarker === undefined) {
        for (const legacyKey of AgentProviderWorkspaceLayoutPolicy.legacySessionKeys(input.sessionKey)) {
          const legacyMarker = await this.markerStore.read(metadataRoot, legacyKey);
          if (legacyMarker !== undefined) {
            existingMarker = legacyMarker;
            matchedLegacyKey = true;
            break;
          }
        }
      }
    } catch (error) {
      if (input.hasExistingSession) throw error;
      this.onMarkerFailure(error);
      return this.legacy(candidate);
    }
    const matchedCandidate = this.matchPersistedMarker(existingMarker, candidate, input);
    if (matchedCandidate) {
      if (matchedLegacyKey && existingMarker) {
        try {
          await this.markerStore.write(metadataRoot, input.sessionKey, existingMarker);
        } catch (error) {
          this.onMarkerFailure(error);
        }
      }
      return { ...matchedCandidate, layout: 'agent-alias-v1' };
    }
    if (input.hasExistingSession) {
      if (existingMarker !== undefined) throw new Error('Provider workspace layout marker does not match the persisted session');
      return this.legacy(candidate);
    }

    try {
      await this.markerStore.write(metadataRoot, input.sessionKey, marker);
    } catch (error) {
      this.onMarkerFailure(error);
      return this.legacy(candidate);
    }
    return { ...candidate, layout: 'agent-alias-v1' };
  }

  private matchPersistedMarker(
    existingMarker: string | undefined,
    primary: ResolvedAgentProviderWorkspace,
    input: ProviderWorkspaceSelectionInput,
  ): ResolvedAgentProviderWorkspace | undefined {
    if (!existingMarker) return undefined;
    if (existingMarker === `agent-alias-v1:${ path.posix.basename(primary.providerWorkspacePath) }`) return primary;
    for (const legacyAgentId of input.legacyAgentIds ?? []) {
      if (!legacyAgentId || legacyAgentId === input.agentId) continue;
      const legacyCandidate = this.workspaceResolver.resolve(legacyAgentId, input.storageWorkspacePath);
      if (existingMarker === `agent-alias-v1:${ path.posix.basename(legacyCandidate.providerWorkspacePath) }`) {
        return legacyCandidate;
      }
    }
    return undefined;
  }

  private legacy(candidate: ResolvedAgentProviderWorkspace): ProviderWorkspaceSelection {
    return {
      ...candidate,
      providerWorkspacePath: candidate.storageWorkspacePath,
      bindMount: `${ candidate.storageWorkspacePath }:${ candidate.storageWorkspacePath }:rw`,
      layout: 'legacy-session',
    };
  }
}
