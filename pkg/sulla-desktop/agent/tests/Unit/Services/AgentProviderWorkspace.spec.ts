// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../database/RedisClient', () => ({
  redisClient: { get: async() => null, set: async() => undefined, del: async() => undefined },
}));

import { ProviderSessionStore } from '../../../languagemodels/providerSessionStore';

import {
  AgentProviderWorkspaceLayoutPolicy,
  AgentProviderWorkspaceResolver,
  ContainerProviderSessionReset,
  GuestProviderWorkspaceMarkerStore,
  ProviderWorkspaceSessionDetector,
  type ProviderWorkspaceLayoutMarkerStore,
} from '../../../services/AgentProviderWorkspace';
import {
  GUEST_AGENT_WORKSPACES_ROOT,
  GUEST_CONVERSATIONS_ROOT,
} from '../../../services/GuestRuntimeTransport';

class MemoryWorkspaceLayoutMarkerStore implements ProviderWorkspaceLayoutMarkerStore {
  private readonly markers = new Map<string, string>();

  async read(metadataRoot: string, sessionKey: string): Promise<string | undefined> {
    return this.markers.get(`${ metadataRoot }\0${ sessionKey }`);
  }

  async write(metadataRoot: string, sessionKey: string, marker: string): Promise<void> {
    this.markers.set(`${ metadataRoot }\0${ sessionKey }`, marker);
  }
}

describe('stable agent provider workspace aliases', () => {
  const resolver = new AgentProviderWorkspaceResolver();

  it('keeps concurrent same-agent sessions at one cwd while writes remain in separate private backing directories', () => {
    // risk: data isolation — same-relative-name writes in concurrent sessions must not overwrite each other.
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-provider-workspace-'));
    const conversations = path.join(privateRoot, 'conversations');
    const firstBacking = path.join(conversations, 'conversation-a', 'workspace');
    const secondBacking = path.join(conversations, 'conversation-b', 'workspace');
    fs.mkdirSync(firstBacking, { recursive: true });
    fs.mkdirSync(secondBacking, { recursive: true });

    try {
      const testResolver = new AgentProviderWorkspaceResolver(undefined, [conversations]);
      const first = testResolver.resolve('billing-helper', firstBacking);
      const second = testResolver.resolve('billing-helper', secondBacking);

      expect(first.providerWorkspacePath).toBe(second.providerWorkspacePath);
      expect(first.storageWorkspacePath).not.toBe(second.storageWorkspacePath);
      expect(first.bindMount).toBe(`${ first.storageWorkspacePath }:${ first.providerWorkspacePath }:rw`);
      expect(second.bindMount).toBe(`${ second.storageWorkspacePath }:${ second.providerWorkspacePath }:rw`);
      fs.writeFileSync(path.join(first.storageWorkspacePath, 'shared-name.txt'), 'session A');
      fs.writeFileSync(path.join(second.storageWorkspacePath, 'shared-name.txt'), 'session B');
      expect(fs.readFileSync(path.join(first.storageWorkspacePath, 'shared-name.txt'), 'utf8')).toBe('session A');
      expect(fs.readFileSync(path.join(second.storageWorkspacePath, 'shared-name.txt'), 'utf8')).toBe('session B');
    } finally {
      fs.rmSync(privateRoot, { recursive: true, force: true });
    }
  });

  it('uses a provider-neutral alias and isolates each agent identity', () => {
    // risk: cache reuse — provider and conversation identity must not perturb an agent's cwd.
    const claude = resolver.resolve('billing-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/claude-run`);
    const codex = resolver.resolve('billing-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/codex-run`);
    const other = resolver.resolve('calendar-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/other-run`);

    expect(claude.providerWorkspacePath).toBe(codex.providerWorkspacePath);
    expect(other.providerWorkspacePath).not.toBe(claude.providerWorkspacePath);
  });

  it('supports the default Sulla identity without sharing a custom agent workspace', () => {
    // risk: default-agent isolation — built-in Sulla receives a stable, distinct identity.
    const builtIn = resolver.resolve('sulla-desktop', `${ GUEST_CONVERSATIONS_ROOT }/default-thread/workspace`);
    const custom = resolver.resolve('sulla', `${ GUEST_CONVERSATIONS_ROOT }/custom-thread/workspace`);

    expect(builtIn.providerWorkspacePath).toMatch(/^\/workspace\/sulla-agents\/[a-f0-9]{24}$/);
    expect(resolver.resolve('sulla-desktop', `${ GUEST_CONVERSATIONS_ROOT }/another-thread/workspace`).providerWorkspacePath)
      .toBe(builtIn.providerWorkspacePath);
    expect(custom.providerWorkspacePath).not.toBe(builtIn.providerWorkspacePath);
  });

  it('keeps old provider sessions on their recorded cwd and persists alias layout for new sessions', async() => {
    // risk: resume safety — a pre-feature CLI session must never be relaunched at a different cwd.
    const store = new MemoryWorkspaceLayoutMarkerStore();
    const policy = new AgentProviderWorkspaceLayoutPolicy(resolver, store);
    const input = {
      agentId: 'billing-helper',
      storageWorkspacePath: `${ GUEST_CONVERSATIONS_ROOT }/thread-1/workspace`,
      metadataRoot: `${ GUEST_CONVERSATIONS_ROOT }/thread-1`,
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code'),
      hasExistingSession: false,
    };

    const created = await policy.resolve(input);
    expect(created.layout).toBe('agent-alias-v1');
    const resumed = await new AgentProviderWorkspaceLayoutPolicy(resolver, store).resolve({ ...input, hasExistingSession: true });
    expect(resumed.layout).toBe('agent-alias-v1');
    expect(resumed.providerWorkspacePath).toBe(created.providerWorkspacePath);

    const oldSession = await new AgentProviderWorkspaceLayoutPolicy(resolver, new MemoryWorkspaceLayoutMarkerStore()).resolve({
      ...input,
      metadataRoot: `${ GUEST_CONVERSATIONS_ROOT }/old-thread`,
      storageWorkspacePath: `${ GUEST_CONVERSATIONS_ROOT }/old-thread/workspace`,
      hasExistingSession: true,
    });
    expect(oldSession.layout).toBe('legacy-session');
    expect(oldSession.providerWorkspacePath).toBe(oldSession.storageWorkspacePath);
    expect(AgentProviderWorkspaceLayoutPolicy.sessionKey('codex', 'model-a'))
      .not.toBe(AgentProviderWorkspaceLayoutPolicy.sessionKey('codex', 'model-b'));
    expect(AgentProviderWorkspaceLayoutPolicy.sessionKey('codex', 'codex'))
      .toBe(AgentProviderWorkspaceLayoutPolicy.sessionKey('codex', 'gpt-5.6-luna'));
    expect(AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code', 'model-a'))
      .toBe(AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code', 'model-b'));

    const mismatched = new MemoryWorkspaceLayoutMarkerStore();
    await mismatched.write(input.metadataRoot, input.sessionKey, `agent-alias-v1:${ 'f'.repeat(24) }`);
    await expect(new AgentProviderWorkspaceLayoutPolicy(resolver, mismatched).resolve({ ...input, hasExistingSession: true }))
      .rejects.toThrow('does not match the persisted session');
    const resetSession = await new AgentProviderWorkspaceLayoutPolicy(resolver, mismatched).resolve(input);
    expect(resetSession.layout).toBe('agent-alias-v1');
  });

  it('fails closed when existing-session metadata is invalid or corrupt', async() => {
    // risk: resume safety — corrupt or cross-conversation metadata must not silently move a resumable session to a new cwd.
    const read = vi.fn(async() => 'corrupt-marker');
    const write = vi.fn(async() => {});
    const onFailure = vi.fn();
    const store: ProviderWorkspaceLayoutMarkerStore = { read, write };
    const input = {
      agentId: 'billing-helper',
      storageWorkspacePath: path.posix.join(GUEST_CONVERSATIONS_ROOT, 'thread-corrupt', 'workspace'),
      metadataRoot: path.posix.join(GUEST_CONVERSATIONS_ROOT, 'thread-corrupt'),
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code'),
      hasExistingSession: true,
    };
    const policy = new AgentProviderWorkspaceLayoutPolicy(resolver, store, onFailure);

    await expect(policy.resolve(input)).rejects.toThrow('does not match the persisted session');
    expect(write).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();

    await expect(policy.resolve({
      ...input,
      metadataRoot: GUEST_CONVERSATIONS_ROOT + '-escape/thread-corrupt',
    })).rejects.toThrow('private conversation storage');
    expect(read).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it('detects a persisted provider session after store recreation even when its workspace still exists', async() => {
    // risk: resume safety — a crash/recreate must retain the provider session signal instead of inferring freshness from workspace existence.
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-session-recreate-'));
    const workspace = path.join(privateRoot, 'thread', 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const filePath = path.join(privateRoot, 'provider-sessions.json');
    const cache = {
      get: async() => null,
      set: async() => undefined,
      del: async() => undefined,
    };
    const conversationId = 'thread-crash-recreate';
    const persistedKey = 'claude_code_session:' + conversationId;

    try {
      await new ProviderSessionStore({ filePath, cache }).set(persistedKey, 'persisted-provider-session');
      const recreatedStore = new ProviderSessionStore({ filePath, cache });
      const detector = new ProviderWorkspaceSessionDetector(recreatedStore);
      const hasPersistedSession = await detector.hasExistingSession('claude-code', conversationId);
      expect(fs.existsSync(workspace)).toBe(true);
      expect(hasPersistedSession).toBe(true);

      const policy = new AgentProviderWorkspaceLayoutPolicy(
        new AgentProviderWorkspaceResolver(undefined, [privateRoot]),
        new MemoryWorkspaceLayoutMarkerStore(),
      );
      const resumed = await policy.resolve({
        agentId: 'billing-helper',
        storageWorkspacePath: workspace,
        metadataRoot: path.posix.join(GUEST_CONVERSATIONS_ROOT, conversationId),
        sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code'),
        hasExistingSession: hasPersistedSession,
      });
      expect(resumed.layout).toBe('legacy-session');
      expect(resumed.providerWorkspacePath).toBe(workspace);

      const freshConversationId = 'thread-with-workspace-but-no-session';
      const hasFreshSession = await detector.hasExistingSession('claude-code', freshConversationId);
      expect(hasFreshSession).toBe(false);
      const fresh = await policy.resolve({
        agentId: 'billing-helper',
        storageWorkspacePath: workspace,
        metadataRoot: path.posix.join(GUEST_CONVERSATIONS_ROOT, freshConversationId),
        sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code'),
        hasExistingSession: hasFreshSession,
      });
      expect(fresh.layout).toBe('agent-alias-v1');
    } finally {
      fs.rmSync(privateRoot, { recursive: true, force: true });
    }
  });

  it('detects resumable provider sessions by conversation and concrete Codex model', async() => {
    // risk: resume safety — only the matching provider's stored session determines legacy cwd compatibility.
    const lookups: string[] = [];
    const detector = new ProviderWorkspaceSessionDetector({
      get: async(key: string) => {
        lookups.push(key);
        return key === 'claude_code_session:thread-3' || key === 'codex_session:thread-3@gpt-5.6-luna' ? 'opaque-session-id' : undefined;
      },
    });

    await expect(detector.hasExistingSession('claude-code', 'thread-3')).resolves.toBe(true);
    await expect(detector.hasExistingSession('codex', 'thread-3', 'codex')).resolves.toBe(true);
    await expect(detector.hasExistingSession('codex', 'thread-3', 'gpt-6.2-sol')).resolves.toBe(false);
    await expect(detector.hasExistingSession('other', 'thread-3')).resolves.toBe(false);
    expect(lookups).toEqual([
      'claude_code_session:thread-3',
      'codex_session:thread-3@gpt-5.6-luna',
      'codex_session:thread-3@gpt-6.2-sol',
    ]);

    await expect(new ProviderWorkspaceSessionDetector({ get: async() => { throw new Error('store unavailable') } })
      .hasExistingSession('claude-code', 'thread-3')).resolves.toBe(false);
  });

  it('stores only a hashed layout marker under private conversation metadata', async() => {
    // risk: privacy and isolation — layout metadata must not expose session ids or enter provider-visible workspace bytes.
    const guestCommands: string[][] = [];
    const writes: Array<{ path: string; contents: string; expectedParent?: string }> = [];
    const markerStore = new GuestProviderWorkspaceMarkerStore(
      async(args) => { guestCommands.push(args); return '__SULLA_PROVIDER_LAYOUT_MISSING__' },
      async(target, data, _mode, expectedParent) => { writes.push({ path: target, contents: String(data), expectedParent }) },
    );
    const metadataRoot = `${ GUEST_CONVERSATIONS_ROOT }/thread-4`;
    const sessionKey = 'codex:thread-4@gpt-5.6-luna';
    const marker = `agent-alias-v1:${ 'a'.repeat(24) }`;

    await expect(markerStore.read(metadataRoot, sessionKey)).resolves.toBeUndefined();
    await markerStore.write(metadataRoot, sessionKey, marker);
    expect(writes).toHaveLength(1);
    expect(path.dirname(writes[0].path)).toBe(metadataRoot);
    expect(path.basename(writes[0].path)).toMatch(/^\.provider-workspace-layout-[a-f0-9]{32}\.marker$/);
    expect(writes[0].contents).toBe(marker);
    expect(writes[0].expectedParent).toBe(metadataRoot);
    expect(guestCommands[0].slice(-1)[0]).toBe(path.basename(writes[0].path));
    expect(guestCommands[0].join(' ')).not.toContain(sessionKey);
    await expect(markerStore.write('/mnt/data/sulla/runtime/agents/workspace', sessionKey, marker))
      .rejects.toThrow('private conversation storage');
    await expect(markerStore.write(`${ metadataRoot }:ro`, sessionKey, marker)).rejects.toThrow('absolute guest path');
    await expect(markerStore.write(metadataRoot, sessionKey, 'unsafe')).rejects.toThrow('Invalid provider workspace layout marker');
  });

  it('rejects an aliased parent when writing under a trusted metadata root', async() => {
    // risk: data isolation — a parent symlink cannot redirect one conversation marker into another private storage directory.
    const localConversationsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-provider-marker-'));
    const firstConversation = `${ GUEST_CONVERSATIONS_ROOT }/thread-a`;
    const secondConversation = `${ GUEST_CONVERSATIONS_ROOT }/thread-b`;
    const aliasParent = `${ GUEST_CONVERSATIONS_ROOT }/thread-a-alias`;
    const firstLocalConversation = path.join(localConversationsRoot, 'thread-a');
    const secondLocalConversation = path.join(localConversationsRoot, 'thread-b');
    const localAliasParent = path.join(localConversationsRoot, 'thread-a-alias');
    try {
      fs.mkdirSync(firstLocalConversation, { recursive: true });
      fs.mkdirSync(secondLocalConversation, { recursive: true });
      fs.symlinkSync(secondLocalConversation, localAliasParent);
      const runLocal = async(args: string[], input?: string | Buffer): Promise<string> => {
        const translated = args.map(arg => arg.replace(GUEST_CONVERSATIONS_ROOT, localConversationsRoot));
        const command = translated[0];
        if (!command) throw new Error('Missing guest command executable');
        return childProcess.execFileSync(command, translated.slice(1), { input, encoding: 'utf8', timeout: 5_000 });
      };
      const markerStore = new GuestProviderWorkspaceMarkerStore(runLocal);
      const sessionKey = 'marker-symlink-regression';
      const marker = `agent-alias-v1:${ 'a'.repeat(24) }`;
      await markerStore.write(firstConversation, sessionKey, marker);
      await expect(markerStore.read(firstConversation, sessionKey)).resolves.toBe(marker);
      const markerFiles = fs.readdirSync(firstLocalConversation);
      expect(markerFiles).toHaveLength(1);
      expect(fs.statSync(path.join(firstLocalConversation, markerFiles[0])).mode & 0o777).toBe(0o600);

      await expect(markerStore.write(aliasParent, sessionKey, `agent-alias-v1:${ 'b'.repeat(24) }`)).rejects.toThrow();
      expect(fs.readdirSync(secondLocalConversation)).toEqual([]);
      expect(fs.readdirSync(firstLocalConversation).filter(name => name.startsWith('.sulla-write.'))).toEqual([]);
    } finally {
      fs.rmSync(localConversationsRoot, { recursive: true, force: true });
    }
  });

  it('fails closed for an unreadable existing-session marker and falls back safely for a new session', async() => {
    // risk: resume safety — transient metadata I/O must not change a persisted provider session's cwd.
    const markerFailure = new Error('marker store unavailable');
    const store: ProviderWorkspaceLayoutMarkerStore = {
      read: async() => { throw markerFailure },
      write: async() => {},
    };
    const onFailure = vi.fn();
    const input = {
      agentId: 'billing-helper',
      storageWorkspacePath: `${ GUEST_CONVERSATIONS_ROOT }/thread-2/workspace`,
      metadataRoot: `${ GUEST_CONVERSATIONS_ROOT }/thread-2`,
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('claude-code'),
      hasExistingSession: false,
    };
    const policy = new AgentProviderWorkspaceLayoutPolicy(resolver, store, onFailure);
    const newSession = await policy.resolve(input);
    expect(newSession.layout).toBe('legacy-session');
    expect(onFailure).toHaveBeenCalledOnce();
    await expect(new AgentProviderWorkspaceLayoutPolicy(resolver, store).resolve({ ...input, hasExistingSession: true }))
      .rejects.toBe(markerFailure);

    const writeFailureStore: ProviderWorkspaceLayoutMarkerStore = {
      read: async() => undefined,
      write: async() => { throw markerFailure },
    };
    const writeFallback = await new AgentProviderWorkspaceLayoutPolicy(resolver, writeFailureStore).resolve(input);
    expect(writeFallback.layout).toBe('legacy-session');
  });

  it('recovers a stable alias from a unique writable Docker bind source and accepts legacy inventory', () => {
    // risk: cleanup and workspace custody — only Docker's mount inventory proves the private backing source.
    const backing = `${ GUEST_CONVERSATIONS_ROOT }/thread-1/workspace`;
    const alias = resolver.resolve('billing-helper', backing).providerWorkspacePath;

    expect(resolver.storagePathFromInventory('billing-helper', alias, [
      { Type: 'bind', Source: backing, Destination: alias, RW: true },
    ])).toBe(backing);
    expect(resolver.storagePathFromInventory('billing-helper', backing, [
      { Type: 'bind', Source: backing, Destination: backing, RW: true },
    ])).toBe(backing);
    expect(() => resolver.storagePathFromInventory('billing-helper', alias, [
      { Type: 'bind', Source: '/workspace/shared', Destination: alias, RW: true },
    ])).toThrow('private guest workspace root');
    expect(() => resolver.storagePathFromInventory('billing-helper', alias, [
      { Type: 'bind', Source: backing, Destination: alias, RW: false },
      { Type: 'bind', Source: backing, Destination: alias, RW: true },
    ])).toThrow('unique writable backing mount');
    expect(() => resolver.storagePathFromInventory('billing-helper', '/workspace/shared', [])).toThrow('unexpected working directory');
  });

  it('hashes hostile identities and rejects non-absolute or Docker-volume-ambiguous paths', () => {
    // risk: path traversal — untrusted ids and bind-string separators cannot escape the private source or alias root.
    const hostile = resolver.resolve('../../outside:rw', `${ GUEST_AGENT_WORKSPACES_ROOT }/job-1`);
    expect(hostile.providerWorkspacePath).toMatch(/^\/workspace\/sulla-agents\/[a-f0-9]{24}$/);
    expect(hostile.providerWorkspacePath).not.toContain('outside');
    expect(() => resolver.resolve('agent', 'relative/path')).toThrow('absolute');
    expect(() => resolver.resolve('agent', `${ GUEST_AGENT_WORKSPACES_ROOT }/workspace:ro`)).toThrow('bind separators');
    expect(() => resolver.resolve('agent', `${ GUEST_AGENT_WORKSPACES_ROOT }/workspace\0bad`)).toThrow('bind separators');
    expect(() => new AgentProviderWorkspaceResolver(() => `../${ 'a'.repeat(24) }`).resolve('agent', `${ GUEST_AGENT_WORKSPACES_ROOT }/job-1`))
      .toThrow('identity hash is invalid');
    expect(() => resolver.resolve('agent', '/mnt/worktrees')).toThrow('private guest workspace root');
    expect(() => resolver.resolve('agent', `${ GUEST_CONVERSATIONS_ROOT }/../shared`)).toThrow('private guest workspace root');
  });

  it('recovers pre-#3627 Antigravity sessions whose layout marker was written under provider:antigravity', async() => {
    const metadataRoot = `${ GUEST_CONVERSATIONS_ROOT }/thread-pre-3627`;
    const storageWorkspacePath = `${ metadataRoot }/workspace`;
    const expected = resolver.resolve('account-manager', storageWorkspacePath);
    const marker = `agent-alias-v1:${ expected.providerWorkspacePath.split('/').pop() }`;
    const markers = new Map<string, string>([
      [`${ metadataRoot }\0provider:antigravity`, marker],
    ]);
    const writes: Array<[string, string, string]> = [];
    const store: ProviderWorkspaceLayoutMarkerStore = {
      read:  async(root, key) => markers.get(`${ root }\0${ key }`),
      write: async(root, key, value) => {
        writes.push([root, key, value]);
        markers.set(`${ root }\0${ key }`, value);
      },
    };
    const policy = new AgentProviderWorkspaceLayoutPolicy(resolver, store);
    const resolved = await policy.resolve({
      agentId: 'account-manager',
      storageWorkspacePath,
      metadataRoot,
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('antigravity'),
      hasExistingSession: true,
    });

    expect(resolved.layout).toBe('agent-alias-v1');
    expect(resolved.providerWorkspacePath).toBe(expected.providerWorkspacePath);
    expect(writes).toEqual([[metadataRoot, 'antigravity', marker]]);
  });

  it('preserves a persisted channel-scoped workspace alias when a chat later resumes under a named agent', async() => {
    const metadataRoot = `${ GUEST_CONVERSATIONS_ROOT }/thread-channel-to-agent`;
    const storageWorkspacePath = `${ metadataRoot }/workspace`;
    const channelWorkspace = resolver.resolve('sulla-desktop', storageWorkspacePath);
    const channelMarker = `agent-alias-v1:${ channelWorkspace.providerWorkspacePath.split('/').pop() }`;
    const markers = new Map<string, string>([
      [`${ metadataRoot }\0provider:antigravity`, channelMarker],
    ]);
    const writes: Array<[string, string, string]> = [];
    const store: ProviderWorkspaceLayoutMarkerStore = {
      read:  async(root, key) => markers.get(`${ root }\0${ key }`),
      write: async(root, key, value) => {
        writes.push([root, key, value]);
        markers.set(`${ root }\0${ key }`, value);
      },
    };
    const policy = new AgentProviderWorkspaceLayoutPolicy(resolver, store);

    const resolved = await policy.resolve({
      agentId: 'account-manager',
      legacyAgentIds: ['sulla-desktop'],
      storageWorkspacePath,
      metadataRoot,
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('antigravity'),
      hasExistingSession: true,
    });

    expect(resolved.layout).toBe('agent-alias-v1');
    expect(resolved.providerWorkspacePath).toBe(channelWorkspace.providerWorkspacePath);
    expect(writes).toEqual([[metadataRoot, 'antigravity', channelMarker]]);

    // Unrelated markers must still fail closed even when legacyAgentIds are supplied.
    markers.set(`${ metadataRoot }\0antigravity`, `agent-alias-v1:${ 'f'.repeat(24) }`);
    await expect(new AgentProviderWorkspaceLayoutPolicy(resolver, store).resolve({
      agentId: 'account-manager',
      legacyAgentIds: ['sulla-desktop'],
      storageWorkspacePath,
      metadataRoot,
      sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey('antigravity'),
      hasExistingSession: true,
    })).rejects.toThrow('does not match the persisted session');
  });
});

describe('container-local provider session reset', () => {
  it('drops every Codex model id and the container Antigravity id for the thread, keeping other threads and Claude', async() => {
    // risk: availability — a fresh container's empty ~/.codex makes `exec resume <id>` fail in a way recovery may not catch
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-session-reset-'));
    const deleted: string[] = [];
    const cache = { get: async() => null, set: async() => undefined, del: async(key: string) => { deleted.push(key) } };
    const store = new ProviderSessionStore({ filePath: path.join(privateRoot, 'provider-sessions.json'), cache });
    try {
      await store.set('codex_session:thread-9@gpt-5.6-luna', 'luna-rollout');
      await store.set('codex_session:thread-9@gpt-6.2-sol', 'sol-rollout');
      await store.set('codex_session:thread-90@gpt-5.6-luna', 'other-thread');
      await store.set('antigravity_session:container:hashed-thread-9', 'agy-conversation');
      await store.set('claude_code_session:thread-9', 'claude-session');

      const reset = new ContainerProviderSessionReset(store, async id => `hashed-${ id }`);
      const removed = await reset.reset('thread-9', 'codex');

      expect(await store.get('codex_session:thread-9@gpt-5.6-luna')).toBeUndefined();
      expect(await store.get('codex_session:thread-9@gpt-6.2-sol')).toBeUndefined();
      expect(await store.get('antigravity_session:container:hashed-thread-9')).toBeUndefined();
      expect(await store.get('codex_session:thread-90@gpt-5.6-luna')).toBe('other-thread');
      expect(await store.get('claude_code_session:thread-9')).toBe('claude-session');
      expect(removed).toEqual(expect.arrayContaining([
        'codex_session:thread-9@gpt-5.6-luna', 'codex_session:thread-9@gpt-6.2-sol', 'antigravity_session:container:hashed-thread-9',
      ]));
      // Cached copies go too, so a Redis hit cannot resurrect the dropped ids.
      expect(deleted).toEqual(expect.arrayContaining(['codex_session:thread-9@gpt-6.2-sol', 'antigravity_session:container:hashed-thread-9']));
    } finally {
      fs.rmSync(privateRoot, { recursive: true, force: true });
    }
  });

  it('still drops Codex ids when the Antigravity key cannot be derived, and ignores an empty thread id', async() => {
    // risk: availability — one provider's profile failure must not leave another provider's stale id in place
    const store = { delete: vi.fn(async(_key: string) => {}), deleteByPrefix: vi.fn(async(_prefix: string) => ['codex_session:thread-1@gpt-5.6-luna']) };
    const reset = new ContainerProviderSessionReset(store, async() => { throw new Error('profile unavailable') });

    await expect(reset.reset('thread-1')).resolves.toContain('codex_session:thread-1@gpt-5.6-luna');
    expect(store.deleteByPrefix).toHaveBeenCalledExactlyOnceWith('codex_session:thread-1@');
    expect(store.delete.mock.calls.map(call => call[0]).some(key => key.startsWith('antigravity_session:'))).toBe(false);

    store.deleteByPrefix.mockClear();
    await expect(reset.reset('')).resolves.toEqual([]);
    expect(store.deleteByPrefix).not.toHaveBeenCalled();
  });
});
