// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { SlackWorkspaceSigningSecretVaultRule } from '../src/localAuthority/SlackWorkspaceSigningSecretVaultRule.js';

describe('SlackWorkspaceSigningSecretVaultRule', () => {
  const origin = 'https://cloud.sulladesktop.com';

  it('injects the Vault-held value only on POST /slack/workspaces', async() => {
    // risk: secret egress — signing secret may reach only the single HTTPS Cloud registration endpoint
    const source = { read: vi.fn(async() => 'synthetic-secret') };
    const rule = new SlackWorkspaceSigningSecretVaultRule(source, origin);
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-sulla-slack-signing-secret': 'caller-spoof' };
    await expect(rule.inject({ method: 'POST', url: `${origin}/slack/workspaces?deviceId=device-1`, accountId: 'slack-account' }, headers)).resolves.toBe(true);
    expect(headers['X-Sulla-Slack-Signing-Secret']).toBe('synthetic-secret');
    expect(Object.keys(headers).filter(name => name.toLowerCase() === 'x-sulla-slack-signing-secret')).toEqual(['X-Sulla-Slack-Signing-Secret']);
    expect(source.read).toHaveBeenCalledWith('slack-account');
  });

  it.each([
    ['GET', `${origin}/slack/workspaces`],
    ['POST', `http://cloud.sulladesktop.com/slack/workspaces`],
    ['POST', `${origin}/slack/inbound`],
    ['POST', 'https://example.invalid/slack/workspaces'],
  ])('refuses secret injection for %s %s', async(method, url) => {
    // risk: secret egress — wrong method, path, or host cannot reuse the registration rule
    const source = { read: vi.fn(async() => 'synthetic-secret') };
    const rule = new SlackWorkspaceSigningSecretVaultRule(source, origin);
    const headers: Record<string, string> = {};
    await expect(rule.inject({ method, url, accountId: 'slack-account' }, headers)).rejects.toThrow();
    expect(source.read).not.toHaveBeenCalled();
    expect(headers).not.toHaveProperty('X-Sulla-Slack-Signing-Secret');
  });

  it('rejects HTTP even when the configured origin matches the HTTP target', async() => {
    // risk: secret egress — signing secrets must never be sent over plaintext transport
    const source = { read: vi.fn(async() => 'synthetic-secret') };
    const origin = 'http://cloud.sulladesktop.com';
    const rule = new SlackWorkspaceSigningSecretVaultRule(source, origin);
    const headers: Record<string, string> = {};
    await expect(rule.inject({ method: 'POST', url: `${origin}/slack/workspaces`, accountId: 'slack-account' }, headers)).rejects.toThrow();
    expect(source.read).not.toHaveBeenCalled();
    expect(headers).not.toHaveProperty('X-Sulla-Slack-Signing-Secret');
  });

  it('omits the header when the account has no signing secret and strips caller-supplied values', async() => {
    // risk: credential integrity — a caller cannot spoof the Vault-owned header
    const source = { read: vi.fn(async() => undefined) };
    const rule = new SlackWorkspaceSigningSecretVaultRule(source, origin);
    const headers: Record<string, string> = { 'X-Sulla-Slack-Signing-Secret': 'spoofed' };
    await expect(rule.inject({ method: 'POST', url: `${origin}/slack/workspaces`, accountId: 'slack-account' }, headers)).resolves.toBe(false);
    expect(headers).not.toHaveProperty('X-Sulla-Slack-Signing-Secret');
  });
});
