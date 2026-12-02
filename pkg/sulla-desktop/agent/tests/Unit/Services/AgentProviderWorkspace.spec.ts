// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  AgentProviderWorkspaceLayoutPolicy,
  AgentProviderWorkspaceResolver,
  GuestProviderWorkspaceMarkerStore,
  ProviderWorkspaceSessionDetector,
  type ProviderWorkspaceLayoutMarkerStore,
} from '../../../services/AgentProviderWorkspace';
import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT } from '../../../services/GuestRuntimeTransport';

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
    const writes: Array<{ path: string; contents: string }> = [];
    const markerStore = new GuestProviderWorkspaceMarkerStore(
      async(args) => { guestCommands.push(args); return '__SULLA_PROVIDER_LAYOUT_MISSING__' },
      async(target, data) => { writes.push({ path: target, contents: String(data) }) },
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
    expect(guestCommands[0].slice(-1)[0]).toBe(path.basename(writes[0].path));
    expect(guestCommands[0].join(' ')).not.toContain(sessionKey);
    await expect(markerStore.write('/mnt/data/sulla/runtime/agents/workspace', sessionKey, marker))
      .rejects.toThrow('private conversation storage');
    await expect(markerStore.write(`${ metadataRoot }:ro`, sessionKey, marker)).rejects.toThrow('absolute guest path');
    await expect(markerStore.write(metadataRoot, sessionKey, 'unsafe')).rejects.toThrow('Invalid provider workspace layout marker');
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
});
