// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Integration } from '@pkg/agent/integrations/types';
import type { IntegrationAccount } from '@pkg/agent/services/IntegrationService';

const uiMocks = vi.hoisted(() => {
  const createCatalog = (): Record<string, Integration> => ({
    birch: {
      id:              'birch',
      name:            'Birch',
      description:     'Birch Paid Ads MCP integration',
      category:        'Paid Ads',
      paid:            false,
      sort:            1,
      beta:            false,
      comingSoon:      false,
      version:         '1.0.0',
      developer:       'Merchant Protocol',
      authType:        'oauth',
      oauth:           true,
      oauthProviderId: 'birch',
      oauthScopes:     ['mcp_read', 'mcp_write'],
      properties:      [],
      connected:       false,
      lastUpdated:     '2026-12-17',
    },
    google_oauth_form: {
      id:              'google_oauth_form',
      name:            'Google Workspace',
      description:     'Google OAuth integration with client credentials',
      category:        'Communication',
      paid:            false,
      sort:            2,
      beta:            false,
      comingSoon:      false,
      version:         '1.0.0',
      developer:       'Merchant Protocol',
      authType:        'oauth',
      oauth:           true,
      oauthProviderId: 'google',
      oauthScopes:     ['openid'],
      properties:      [
        {
          key:         'client_id',
          title:       'Client ID',
          hint:        'OAuth client ID',
          type:        'text',
          required:    true,
          placeholder: 'Enter Client ID',
        },
        {
          key:         'client_secret',
          title:       'Client Secret',
          hint:        'OAuth client secret',
          type:        'password',
          required:    true,
          placeholder: 'Enter Client Secret',
        },
      ],
      connected:   false,
      lastUpdated: '2026-12-17',
    },
  });

  const state = {
    catalog:         createCatalog(),
    accounts:        [] as IntegrationAccount[],
    activeAccountId: 'oauth',
    containerVault:  true,
    routeId:         'birch',
    oauthStartImpl:  async(_payload: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true }),
    oauthRevokeImpl: async(_payload: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true }),
  };

  const ipc = {
    on:             vi.fn(),
    removeListener: vi.fn(),
    invoke:         vi.fn(async(channel: string, payload?: unknown) => {
      if (channel === 'vault:status') return { unlocked: true };
      if (channel === 'integration-oauth:start') return state.oauthStartImpl((payload ?? {}) as Record<string, unknown>);
      if (channel === 'integration-oauth:revoke') return state.oauthRevokeImpl((payload ?? {}) as Record<string, unknown>);
      return undefined;
    }),
  };

  const integrationService = {
    initialize:            vi.fn(async() => undefined),
    getAccounts:           vi.fn(async(_integrationId: string, _opts?: Record<string, unknown>) => state.accounts),
    getActiveAccountId:    vi.fn(async() => state.activeAccountId),
    setActiveAccount:      vi.fn(async(_integrationId: string, accountId: string) => { state.activeAccountId = accountId; }),
    isAnyAccountConnected: vi.fn(async() => state.accounts.some(a => a.connected)),
    getFormValues:         vi.fn(async() => []),
    getAccountLabel:       vi.fn(async(_integrationId: string, accountId: string) => state.accounts.find(a => a.account_id === accountId)?.label ?? accountId),
    getSelectOptions:      vi.fn(async() => []),
    prepareOAuthAccount:   vi.fn(async() => undefined),
    revokeOAuthTokens:     vi.fn(async() => undefined),
    deleteAccount:         vi.fn(async() => undefined),
    setAccountLabel:       vi.fn(async() => undefined),
    setFormValues:         vi.fn(async() => undefined),
    setConnectionStatus:   vi.fn(async() => undefined),
  };

  const extensionService = {
    initialize:               vi.fn(async() => undefined),
    getExtensionIntegrations: vi.fn(() => [] as Integration[]),
  };

  const routerPush = vi.fn();

  return {
    createCatalog,
    state,
    ipc,
    integrationService,
    extensionService,
    routerPush,
  };
});

vi.mock('vue-router', () => ({
  useRoute:  () => ({ params: { id: uiMocks.state.routeId } }),
  useRouter: () => ({ push: uiMocks.routerPush }),
}));
vi.mock('@pkg/composables/useTheme', () => ({
  useTheme: () => ({
    isDark:          ref(false),
    toggleTheme:     vi.fn(),
    currentTheme:    ref('light'),
    setTheme:        vi.fn(),
    availableThemes: ref([]),
    themeGroups:     ref([]),
  }),
}));
vi.mock('@pkg/agent/integrations/catalog', () => ({
  get integrations() { return uiMocks.state.catalog; },
}));
vi.mock('@pkg/agent/services/ExtensionService', () => ({
  getExtensionService: () => uiMocks.extensionService,
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({
  getIntegrationService: () => uiMocks.integrationService,
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: uiMocks.ipc,
}));
vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority: () => uiMocks.state.containerVault,
}));
vi.mock('./agent/AgentHeader.vue', () => ({ default: { template: '<div />' } }));
vi.mock('./integrations/ClerkIntegrationSettings.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/settings/ConfigurationLoadState.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@pkg/components/YouTubePlayer.vue', () => ({ default: { template: '<div />' } }));

import AccountEditor from './AccountEditor.vue';
import AgentIntegrationDetail from './AgentIntegrationDetail.vue';

function makeAccount(
  accountId: string,
  options: { integrationId?: string; label?: string; connected?: boolean; active?: boolean } = {},
): IntegrationAccount {
  return {
    integration_id: options.integrationId ?? 'birch',
    account_id:     accountId,
    label:          options.label ?? accountId,
    connected:      options.connected ?? true,
    active:         options.active ?? false,
  };
}

function resetUiMocks() {
  uiMocks.state.catalog = uiMocks.createCatalog();
  uiMocks.state.accounts = [];
  uiMocks.state.activeAccountId = 'oauth';
  uiMocks.state.containerVault = true;
  uiMocks.state.routeId = 'birch';
  uiMocks.state.oauthStartImpl = async() => ({ success: true });
  uiMocks.state.oauthRevokeImpl = async() => ({ success: true });

  uiMocks.ipc.on.mockClear();
  uiMocks.ipc.removeListener.mockClear();
  uiMocks.ipc.invoke.mockClear();
  uiMocks.routerPush.mockClear();

  uiMocks.integrationService.initialize.mockClear();
  uiMocks.integrationService.getAccounts.mockReset().mockImplementation(async() => uiMocks.state.accounts);
  uiMocks.integrationService.getActiveAccountId.mockReset().mockImplementation(async() => uiMocks.state.activeAccountId);
  uiMocks.integrationService.setActiveAccount.mockReset().mockImplementation(async(_id, accountId) => { uiMocks.state.activeAccountId = accountId; });
  uiMocks.integrationService.isAnyAccountConnected.mockReset().mockImplementation(async() => uiMocks.state.accounts.some(a => a.connected));
  uiMocks.integrationService.getFormValues.mockReset().mockImplementation(async() => []);
  uiMocks.integrationService.getAccountLabel.mockReset().mockImplementation(async(_id, accountId) => uiMocks.state.accounts.find(a => a.account_id === accountId)?.label ?? accountId);
  uiMocks.integrationService.getSelectOptions.mockReset().mockImplementation(async() => []);
  uiMocks.integrationService.prepareOAuthAccount.mockClear();
  uiMocks.integrationService.revokeOAuthTokens.mockClear();
  uiMocks.integrationService.deleteAccount.mockClear();
}

function oauthStartPayloads(): Array<Record<string, unknown>> {
  return uiMocks.ipc.invoke.mock.calls
    .filter(([channel]) => channel === 'integration-oauth:start')
    .map(([, payload]) => payload as Record<string, unknown>);
}

describe('AccountEditor OAuth multi-account target safety and dynamic status (BIRCH-1, BIRCH-3)', () => {
  beforeEach(() => {
    resetUiMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Story: Jonathon can add another Birch organization from AccountEditor without overwriting an existing connected oauth slot or creating pre-OAuth accounts
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: AccountEditor hardcoding accountId 'oauth', calling prepareOAuthAccount before browser consent, or omitting accountLabel
  it('resolves collision-safe targetAccountId and accountLabel in AccountEditor without pre-OAuth prepareOAuthAccount', async() => {
    uiMocks.state.accounts = [
      makeAccount('oauth', { label: 'Birch OAuth', connected: true, active: true }),
    ];

    const wrapper = mount(AccountEditor, { props: { integrationId: 'birch' } });
    await flushPromises();

    // 1. Non-empty label derives slugified accountId and passes accountLabel.
    await wrapper.get('.editor-input').setValue('Acme Ads');
    await wrapper.get('.editor-oauth-btn').trigger('click');
    await flushPromises();

    expect(uiMocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
    expect(oauthStartPayloads()[0]).toMatchObject({
      integrationId: 'birch',
      providerId:    'birch',
      accountId:     'acme-ads',
      accountLabel:  'Acme Ads',
    });
    expect(wrapper.emitted('saved')?.[0]).toEqual(['acme-ads']);

    // 2. Blank label with connected oauth allocates birch-2 rather than clobbering oauth.
    await wrapper.get('.editor-input').setValue('');
    await wrapper.get('.editor-oauth-btn').trigger('click');
    await flushPromises();

    expect(uiMocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
    expect(oauthStartPayloads()[1]).toMatchObject({
      integrationId: 'birch',
      providerId:    'birch',
      accountId:     'birch-2',
      accountLabel:  'Birch 2',
    });
    wrapper.unmount();
  });

  // Story: Reconnecting an existing Vault OAuth account from AccountEditor does not require re-entering client_id and client_secret stored in Vault
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: AccountEditor blocking reconnect of an existing Vault OAuth account with a missing client_id/client_secret form error
  it('bypasses client_id/client_secret form checks for existing Vault accounts while still requiring them for new accounts', async() => {
    uiMocks.state.accounts = [
      makeAccount('oauth', { integrationId: 'google_oauth_form', label: 'Work Google', connected: false }),
    ];

    // Existing Vault account reconnect succeeds without filling client_id/client_secret.
    const editWrapper = mount(AccountEditor, {
      props: { integrationId: 'google_oauth_form', accountId: 'oauth' },
    });
    await flushPromises();
    await editWrapper.get('.editor-oauth-btn').trigger('click');
    await flushPromises();

    expect(oauthStartPayloads()).toHaveLength(1);
    expect(oauthStartPayloads()[0]).toMatchObject({
      integrationId: 'google_oauth_form',
      accountId:     'oauth',
      accountLabel:  'Work Google',
    });
    editWrapper.unmount();

    // New account with no client_id/client_secret is still blocked before launching OAuth.
    uiMocks.ipc.invoke.mockClear();
    const createWrapper = mount(AccountEditor, {
      props: { integrationId: 'google_oauth_form' },
    });
    await flushPromises();
    await createWrapper.get('.editor-input').setValue('Brand New Google');
    await createWrapper.get('.editor-oauth-btn').trigger('click');
    await flushPromises();

    expect(oauthStartPayloads()).toHaveLength(0);
    expect(createWrapper.text()).toContain('Client ID and Client Secret are required.');
    createWrapper.unmount();
  });

  // Story: AccountEditor reflects live Connected/Disconnected status, shows context-appropriate OAuth action copy, and clears stale error/status state when switching accounts
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-3)
  // Catches: hardcoded "Connected" badge on disconnected accounts, wrong Connect/Reconnect button state, or stale oauthError leaking across account switches
  it('renders dynamic Connected/Disconnected badge and OAuth button copy and resets state when props change', async() => {
    uiMocks.state.accounts = [
      makeAccount('org-disconn', { label: 'Disconnected Org', connected: false }),
      makeAccount('org-conn', { label: 'Connected Org', connected: true, active: true }),
    ];

    // 1. Create mode: no status badge, "Sign in with Birch" button.
    const wrapper = mount(AccountEditor, { props: { integrationId: 'birch' } });
    await flushPromises();
    expect(wrapper.find('.editor-hero-badges').exists()).toBe(false);
    expect(wrapper.get('.editor-oauth-btn').text()).toContain('Sign in with Birch');

    // 2. Switch to disconnected account: badge says Disconnected, button says Connect Birch.
    await wrapper.setProps({ accountId: 'org-disconn' });
    await flushPromises();
    expect(wrapper.get('.editor-hero-badges .editor-badge').text()).toBe('Disconnected');
    expect(wrapper.get('.editor-oauth-btn').text()).toContain('Connect Birch');

    // Trigger an OAuth failure so oauthError is rendered.
    uiMocks.state.oauthStartImpl = async() => ({ success: false, error: 'Authorization rejected' });
    await wrapper.get('.editor-oauth-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.editor-error-text').exists()).toBe(true);
    expect(wrapper.get('.editor-error-text').text()).toContain('Authorization rejected');

    // 3. Switch to connected account: watcher clears stale oauthError, badge says Connected, button says Reconnect Birch.
    await wrapper.setProps({ accountId: 'org-conn' });
    await flushPromises();
    expect(wrapper.find('.editor-error-text').exists()).toBe(false);
    expect(wrapper.get('.editor-hero-badges .editor-badge').text()).toBe('Connected');
    expect(wrapper.get('.editor-oauth-btn').text()).toContain('Reconnect Birch');
    wrapper.unmount();
  });
});

describe('AgentIntegrationDetail OAuth multi-account flows, Reconnect, Make active guard, and mutual disabling (BIRCH-1, BIRCH-3)', () => {
  beforeEach(() => {
    resetUiMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Story: Jonathon can add a labeled Birch account from AgentIntegrationDetail without pre-OAuth Vault writes and with label reset after completion
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: AgentIntegrationDetail calling prepareOAuthAccount pre-OAuth, dropping accountLabel, or failing to clear the top label input after success
  it('resolves targetAccountId/accountLabel via top OAuth button without prepareOAuthAccount and clears oauthAccountLabel on success', async() => {
    uiMocks.state.accounts = [
      makeAccount('oauth', { label: 'Birch OAuth', connected: true, active: true }),
    ];
    uiMocks.state.activeAccountId = 'oauth';

    const wrapper = mount(AgentIntegrationDetail, {
      props: { integrationId: 'birch', embedded: true },
    });
    await flushPromises();

    const labelInput = wrapper.get('#__oauth_account_label');
    await labelInput.setValue('Agency West');
    const signInButton = wrapper.findAll('button').find(btn => btn.text().includes('Sign in with Birch'))!;
    await signInButton.trigger('click');
    await flushPromises();

    expect(uiMocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
    expect(oauthStartPayloads()[0]).toMatchObject({
      integrationId: 'birch',
      providerId:    'birch',
      accountId:     'agency-west',
      accountLabel:  'Agency West',
    });
    expect(uiMocks.integrationService.setActiveAccount).toHaveBeenCalledWith('birch', 'agency-west');
    expect((labelInput.element as HTMLInputElement).value).toBe('');
    wrapper.unmount();
  });

  // Story: Jonathon can directly reconnect a disconnected OAuth row in place without losing a draft label or re-entering Vault client credentials
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-3)
  // Catches: missing row Reconnect button on disconnected rows, Reconnect clearing oauthAccountLabel, or Vault client_id/client_secret check blocking row reconnect
  it('renders row Reconnect on disconnected OAuth rows, preserves oauthAccountLabel, and bypasses client_id/secret for existing Vault accounts', async() => {
    uiMocks.state.accounts = [
      makeAccount('org-conn', { label: 'Alpha Agency', connected: true, active: true }),
      makeAccount('org-disconn', { label: 'Beta Agency', connected: false, active: false }),
    ];
    uiMocks.state.activeAccountId = 'org-conn';

    const wrapper = mount(AgentIntegrationDetail, {
      props: { integrationId: 'birch', embedded: true },
    });
    await flushPromises();

    const rows = wrapper.findAll('ul li');
    expect(rows).toHaveLength(2);
    const connectedRow = rows[0];
    const disconnectedRow = rows[1];

    expect(connectedRow.findAll('button').some(btn => btn.text().trim() === 'Reconnect')).toBe(false);
    const reconnectBtn = disconnectedRow.findAll('button').find(btn => btn.text().trim() === 'Reconnect');
    expect(reconnectBtn).toBeDefined();

    // Draft text in the top "Organization / Account Label" input must survive row reconnect.
    const labelInput = wrapper.get('#__oauth_account_label');
    await labelInput.setValue('Draft New Org');
    await reconnectBtn!.trigger('click');
    await flushPromises();

    expect(uiMocks.integrationService.prepareOAuthAccount).not.toHaveBeenCalled();
    expect(oauthStartPayloads()[0]).toMatchObject({
      integrationId: 'birch',
      providerId:    'birch',
      accountId:     'org-disconn',
      accountLabel:  'Beta Agency',
    });
    expect((labelInput.element as HTMLInputElement).value).toBe('Draft New Org');
    wrapper.unmount();

    // Existing Vault account on an OAuth integration with client_id/client_secret properties bypasses form check on row Reconnect.
    resetUiMocks();
    uiMocks.state.accounts = [
      makeAccount('oauth', { integrationId: 'google_oauth_form', label: 'Work Google', connected: false, active: false }),
    ];
    uiMocks.state.activeAccountId = '';

    const googleWrapper = mount(AgentIntegrationDetail, {
      props: { integrationId: 'google_oauth_form', embedded: true },
    });
    await flushPromises();

    const googleReconnect = googleWrapper.findAll('ul li button').find(btn => btn.text().trim() === 'Reconnect');
    expect(googleReconnect).toBeDefined();
    await googleReconnect!.trigger('click');
    await flushPromises();

    expect(oauthStartPayloads()).toHaveLength(1);
    expect(oauthStartPayloads()[0]).toMatchObject({
      integrationId: 'google_oauth_form',
      accountId:     'oauth',
      accountLabel:  'Work Google',
    });
    googleWrapper.unmount();
  });

  // Story: Disconnected OAuth rows cannot be made active via the UI button or via a stale click race in setAccountActive
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-3)
  // Catches: Make active showing on disconnected OAuth rows or setAccountActive switching active pointer to a disconnected OAuth account
  it('hides Make active on disconnected OAuth rows and guards setAccountActive if the target row disconnects before click handling', async() => {
    const betaAccount = makeAccount('org-beta', { label: 'Beta Connected', connected: true, active: false });
    uiMocks.state.accounts = [
      makeAccount('org-alpha', { label: 'Alpha Active', connected: true, active: true }),
      makeAccount('org-disconn', { label: 'Gamma Disconnected', connected: false, active: false }),
      betaAccount,
    ];
    uiMocks.state.activeAccountId = 'org-alpha';

    const wrapper = mount(AgentIntegrationDetail, {
      props: { integrationId: 'birch', embedded: true },
    });
    await flushPromises();

    const rows = wrapper.findAll('ul li');
    const disconnRow = rows[1];
    const betaRow = rows[2];

    // Disconnected OAuth row must NOT offer Make active; connected non-active row DOES.
    expect(disconnRow.findAll('button').some(btn => btn.text().trim() === 'Make active')).toBe(false);
    const betaMakeActive = betaRow.findAll('button').find(btn => btn.text().trim() === 'Make active');
    expect(betaMakeActive).toBeDefined();

    // Simulate race where org-beta flips disconnected right as Make active is clicked before DOM updates.
    betaAccount.connected = false;
    await betaMakeActive!.trigger('click');
    await flushPromises();

    expect(uiMocks.integrationService.setActiveAccount).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toBe('Reconnect this account before making it active.');
    wrapper.unmount();
  });

  // Story: Concurrent OAuth sign-in and account row actions mutually disable each other so Jonathon cannot trigger conflicting Vault mutations
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-3)
  // Catches: row buttons staying enabled while OAuth is in flight (isLoading) or top OAuth button staying enabled during Disconnect/Make active (accountBusy)
  it('mutually disables top OAuth button and row action buttons during isLoading and accountBusy', async() => {
    uiMocks.state.accounts = [
      makeAccount('org-alpha', { label: 'Alpha Active', connected: true, active: true }),
      makeAccount('org-beta', { label: 'Beta Connected', connected: true, active: false }),
      makeAccount('org-gamma', { label: 'Gamma Disconnected', connected: false, active: false }),
    ];
    uiMocks.state.activeAccountId = 'org-alpha';

    let resolveOAuth!: (val: Record<string, unknown>) => void;
    uiMocks.state.oauthStartImpl = () => new Promise((resolve) => { resolveOAuth = resolve; });

    const wrapper = mount(AgentIntegrationDetail, {
      props: { integrationId: 'birch', embedded: true },
    });
    await flushPromises();

    const topOAuthBtn = () => wrapper.findAll('button').find(btn => btn.text().includes('Sign in with Birch') || btn.text().includes('Authorizing'))!;
    const rowButtons = () => wrapper.findAll('ul li button');

    // 1. Start OAuth (isLoading = true) -> top OAuth button AND every row button must be disabled.
    const startClick = topOAuthBtn().trigger('click');
    await Promise.resolve();
    await flushPromises();

    expect(topOAuthBtn().attributes('disabled')).toBeDefined();
    expect(rowButtons().length).toBeGreaterThan(0);
    for (const btn of rowButtons()) {
      expect(btn.attributes('disabled'), `row button "${ btn.text().trim() }" should be disabled during OAuth`).toBeDefined();
    }

    resolveOAuth({ success: true });
    await startClick;
    await flushPromises();
    expect(topOAuthBtn().attributes('disabled')).toBeUndefined();

    // 2. Start row action Make active (accountBusy = true) -> top OAuth button AND every row button must be disabled.
    let resolveSetActive!: () => void;
    uiMocks.integrationService.setActiveAccount.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveSetActive = resolve; }),
    );
    const makeActiveBtn = wrapper.findAll('ul li button').find(btn => btn.text().trim() === 'Make active')!;
    const activeClick = makeActiveBtn.trigger('click');
    await Promise.resolve();
    await flushPromises();

    expect(topOAuthBtn().attributes('disabled')).toBeDefined();
    for (const btn of rowButtons()) {
      expect(btn.attributes('disabled'), `row button "${ btn.text().trim() }" should be disabled during accountBusy`).toBeDefined();
    }

    resolveSetActive();
    await activeClick;
    await flushPromises();
    expect(topOAuthBtn().attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});
