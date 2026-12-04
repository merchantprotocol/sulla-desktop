/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginMarketplaceInstallFlow, type PluginMarketplaceInstallIpc } from '@pkg/components/plugins/install/PluginMarketplaceInstallFlow';
import type { PluginInstallPreview, PluginInstallResult } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

class InstallIpcProbe implements PluginMarketplaceInstallIpc {
  readonly calls: { channel: string; input: unknown }[] = [];
  readonly previews: PluginInstallPreview[] = [];
  readonly installErrors: Error[] = [];

  async invoke(channel: 'plugins:install-preview', input: { templateId: string }): Promise<PluginInstallPreview>;
  async invoke(channel: 'plugins:install', input: { ticketId: string }): Promise<PluginInstallResult>;
  async invoke(channel: 'plugins:install-preview' | 'plugins:install', input: { templateId?: string; ticketId?: string }): Promise<PluginInstallPreview | PluginInstallResult> {
    this.calls.push({ channel, input });
    if (channel === 'plugins:install-preview') {
      const preview = this.previews.shift();
      if (!preview) throw new Error('No preview fixture remains.');
      return preview;
    }
    const error = this.installErrors.shift();
    if (error) throw error;
    return { id: 'com.example.plugin', version: '1.0.0', alreadyInstalled: false, previousVersion: null };
  }
}

const online = { isOnline: () => true };

function preview(permHash: string, permissions: PluginPermission[] = ['chat.agents.read']): PluginInstallPreview {
  return {
    ticketId: `ticket:${ permHash }`,
    manifest: {
      apiVersion: 'sulla-plugin/v1', id: 'com.example.plugin', name: 'Example plugin', version: '1.0.0',
      author: { name: 'Example publisher' }, sullaApi: '^1.0.0', permissions,
      network: { origins: [] }, contributions: { sidebar_entry: { title: 'Example', entry: 'index.html' } },
    },
    permissions,
    permHash,
    signedBy: 'publisher-key',
    version: '1.0.0',
  };
}

describe('PluginMarketplaceInstallFlow', () => {
  // risk: permissions/consent — dismissing the verified consent dialog must install nothing.
  it('does not invoke any grant or install channel when the user denies consent', async() => {
    const ipc = new InstallIpcProbe();
    ipc.previews.push(preview('sha256:consented'));
    const flow = new PluginMarketplaceInstallFlow(ipc, online);

    await flow.open('template-1');
    flow.dismiss();

    expect(ipc.calls).toEqual([{ channel: 'plugins:install-preview', input: { templateId: 'template-1' } }]);
    expect(flow.phase.value).toBe('idle');
  });

  // risk: permissions/consent — only the one-use ticket bound to the verified review can install.
  it('installs only with the ticket from the main-process preview', async() => {
    const ipc = new InstallIpcProbe();
    ipc.previews.push(preview('sha256:verified'));
    const flow = new PluginMarketplaceInstallFlow(ipc, online);

    await flow.open('template-1');
    await flow.approve('template-1');

    expect(ipc.calls).toEqual([
      { channel: 'plugins:install-preview', input: { templateId: 'template-1' } },
      { channel: 'plugins:install', input: { ticketId: 'ticket:sha256:verified' } },
    ]);
    expect(ipc.calls.some(call => call.channel.includes('grant'))).toBe(false);
  });

  // risk: permissions/consent — a changed permission set cannot use a stale approval.
  it('requires a second review when the verified permission hash changes during install', async() => {
    const ipc = new InstallIpcProbe();
    ipc.previews.push(preview('sha256:old'), preview('sha256:new', ['chat.agents.read', 'chat.results.read']));
    const mismatch = new Error('Plugin install refused: the permissions consented to do not match this version.') as Error & { code: string };
    mismatch.code = 'consent_mismatch';
    ipc.installErrors.push(mismatch);
    const flow = new PluginMarketplaceInstallFlow(ipc, online);

    await flow.open('template-1');
    await flow.approve('template-1');

    expect(flow.phase.value).toBe('consent');
    expect(flow.preview.value?.permHash).toBe('sha256:new');
    expect(flow.preview.value?.permissions).toEqual(['chat.agents.read', 'chat.results.read']);
    expect(flow.error.value).toMatch(/permissions changed/i);
    expect(ipc.calls.filter(call => call.channel === 'plugins:install')).toHaveLength(1);
    expect(ipc.calls.filter(call => call.channel === 'plugins:install-preview')).toHaveLength(2);
  });

  // risk: permissions/consent — offline installs must fail clearly without writing anything.
  it('shows an offline error and makes no IPC calls when verification cannot reach the marketplace', async() => {
    const ipc = new InstallIpcProbe();
    const flow = new PluginMarketplaceInstallFlow(ipc, { isOnline: () => false });

    await flow.open('template-1');

    expect(flow.phase.value).toBe('error');
    expect(flow.error.value).toMatch(/offline/i);
    expect(ipc.calls).toEqual([]);
  });
});
