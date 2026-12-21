// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { nativeSlackIntegration } from '../../../integrations/native/communication';
import { nativeIntegrations } from '../../../integrations/native/index';
import {
  LocalTwilioRecordingFileWriter,
  TwilioClient,
  type TwilioCaller,
  type TwilioRecordingFileWriter,
} from '../../../integrations/twilio/TwilioClient';
import { TWILIO_DEADLINE_MS, TWILIO_EXTENDED_DEADLINE_MS, TWILIO_MAX_RECORDING_BYTES } from '../../../integrations/twilio/TwilioEndpoints';
import { TwilioError } from '../../../integrations/twilio/TwilioError';
import type { VaultAskFirstExecutionOptions, VaultAskFirstExecutor } from '../../../services/VaultAskFirstApprovalTypes';
import { twilioToolManifests } from '../../../tools/twilio/manifests';
import { TwilioWorker } from '../../../tools/twilio/TwilioWorker';
import { ToolInputValidationError } from '../../../tools/base';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { LocalVaultBrokerClient, VaultBrokerError } from '../../../../vault-broker';
import { TwilioCredentialFormat } from '../../../../../../services/sulla-vault/src/localAuthority/TwilioCredentialFormat.js';

import type {
  BrokerExecuteRequest,
  BrokerExecuteResponse,
  BrokerIntegrationMetadataResponse,
} from '../../../../../../services/sulla-vault/src/contracts';
import type { ToolExecutionContext } from '../../../tools/executionContext';

const ALPHA_SID = 'AC11111111111111111111111111111111';
const ALPHA_KEY_SID = `${ 'SK' }${ '1'.repeat(32) }`;
const ALPHA_FROM = '+15551110001';

const BETA_SID = 'AC22222222222222222222222222222222';
const BETA_FROM = '+15552220002';

const NO_FROM_SID = 'AC33333333333333333333333333333333';
const SUBACCOUNT_SID = 'AC44444444444444444444444444444444';
const PHONE_SID = 'PN55555555555555555555555555555555';
const CALL_SID = 'CA66666666666666666666666666666666';
const MSG_SID = 'SM77777777777777777777777777777777';
const APP_SID = 'AP88888888888888888888888888888888';
const MSG_SVC_SID = 'MG99999999999999999999999999999999';

const TRUSTED_CONTEXT: ToolExecutionContext = {
  sub: '01234567-89ab-4000-a000-0123456789ab',
  agent_id: 'synthetic-agent',
  pod_id: 'synthetic-pod',
  exp: Number.MAX_SAFE_INTEGER,
  thread_id: 'synthetic-thread',
  request_id: 'synthetic-request',
  jti: 'synthetic-jti',
  job_id: 'synthetic-job',
  scopes: ['twilio/*'],
  credential_scope: { integration_id: 'twilio' },
} as ToolExecutionContext;

const EXPECTED_32_TOOLS = [
  // Account Management (8)
  'twilio_get_config',
  'twilio_get_account',
  'twilio_get_balance',
  'twilio_list_subaccounts',
  'twilio_create_subaccount',
  'twilio_update_subaccount',
  'twilio_list_usage',
  'twilio_list_alerts',
  // Phone Numbers (6)
  'twilio_list_numbers',
  'twilio_get_number',
  'twilio_search_available_numbers',
  'twilio_buy_number',
  'twilio_update_number',
  'twilio_release_number',
  // Voice (10)
  'twilio_make_call',
  'twilio_start_voice_bridge',
  'twilio_stop_voice_bridge',
  'twilio_voice_bridge_status',
  'twilio_start_voice_call',
  'twilio_list_calls',
  'twilio_get_call',
  'twilio_update_call',
  'twilio_list_recordings',
  'twilio_download_recording',
  // Messaging (3)
  'twilio_send_message',
  'twilio_list_messages',
  'twilio_get_message',
  // TwiML & Messaging Services (4)
  'twilio_list_twiml_apps',
  'twilio_create_twiml_app',
  'twilio_update_twiml_app',
  'twilio_list_messaging_services',
  // Raw Escape Hatch (1)
  'twilio_raw_request',
] as const;

const EXTENDED_DEADLINE_TOOLS = new Set([
  'twilio_list_usage',
  'twilio_download_recording',
  'twilio_start_voice_bridge',
  'twilio_start_voice_call',
]);

const RECORDING_SID = 'RE11111111111111111111111111111111';

const CONFIRM_SUPPORTED_TOOLS = new Set([
  'twilio_buy_number',
  'twilio_release_number',
  'twilio_update_subaccount',
  'twilio_update_number',
  'twilio_raw_request',
]);

function defaultMetadataResponse(accountFilter?: string): BrokerIntegrationMetadataResponse {
  const allAccounts: BrokerIntegrationMetadataResponse['accounts'] = [
    {
      accountId: 'alpha',
      label: 'Alpha Workspace',
      connected: true,
      credentialRequired: true,
      active: true,
      revision: 1,
      properties: {
        account_sid: ALPHA_SID,
        api_key_sid: ALPHA_KEY_SID,
        friendly_name: 'Alpha Workspace',
        default_from_number: ALPHA_FROM,
        region: 'us1',
        has_api_key: 'true',
        has_auth_token: 'false',
        usable: 'true',
      },
    },
    {
      accountId: 'beta',
      label: 'Beta Workspace',
      connected: true,
      credentialRequired: true,
      active: false,
      revision: 1,
      properties: {
        account_sid: BETA_SID,
        friendly_name: 'Beta Workspace',
        default_from_number: BETA_FROM,
        region: 'us1',
        has_api_key: 'false',
        has_auth_token: 'true',
        usable: 'true',
      },
    },
    {
      accountId: 'nofrom',
      label: 'No Default Sender',
      connected: true,
      credentialRequired: true,
      active: false,
      revision: 1,
      properties: {
        account_sid: NO_FROM_SID,
        friendly_name: 'No Default Sender',
        region: 'us1',
        has_api_key: 'false',
        has_auth_token: 'true',
        usable: 'true',
      },
    },
  ];
  const accounts = accountFilter ? allAccounts.filter(a => a.accountId === accountFilter) : allAccounts;
  return {
    integrationId: 'twilio',
    activeAccountId: accounts.some(a => a.accountId === 'alpha') ? 'alpha' : undefined,
    accounts,
  };
}

function createClientFixture(options: {
  metadata?: (accountId?: string) => BrokerIntegrationMetadataResponse;
  execute?: (request: BrokerExecuteRequest) => BrokerExecuteResponse | Promise<BrokerExecuteResponse>;
  approvalBridge?: VaultAskFirstExecutor;
  fileWriter?: TwilioRecordingFileWriter;
} = {}) {
  const requests: BrokerExecuteRequest[] = [];
  const broker = new LocalVaultBrokerClient(
    'https://127.0.0.1',
    { serviceId: 'synthetic-desktop', serviceToken: 'synthetic-token' },
    async() => Response.json({ ok: true }),
  );

  const metadataSpy = vi.spyOn(broker, 'integrationMetadataForAgent').mockImplementation(
    async(_context, _integrationId, accountId) => (options.metadata ? options.metadata(accountId) : defaultMetadataResponse(accountId)),
  );

  const executeSpy = vi.spyOn(broker, 'execute').mockImplementation(async(request) => {
    requests.push(request);
    if (options.execute) return options.execute(request);
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true, url: request.url, method: request.method } };
  });

  const client = new TwilioClient({
    broker,
    approvalBridge: options.approvalBridge,
    fileWriter: options.fileWriter,
    context: async(caller, accountId) => ({
      ...(caller.execution ?? TRUSTED_CONTEXT),
      credential_scope: {
        integration_id: 'twilio',
        ...(accountId ? { account_id: accountId } : {}),
      },
    }),
  });

  const caller: TwilioCaller = { execution: TRUSTED_CONTEXT };
  return { client, broker, caller, requests, metadataSpy, executeSpy };
}

describe('Twilio tool manifests', () => {
  // Story: All 32 requested Twilio CLI tools (including download_recording and Epic F live voice bridge tools) are declared as desktop-local, relayable manifests with 60s extended deadlines where needed and raw 'any' confirm fields
  // Asked: 2026-12-17 & 2026-12-18 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 1, 3, 4, 9) & /mnt/sulla-files/Memory/sulla/twilio-voice-calls/BRIEF.md
  // Catches: missing/renamed Twilio tools, marking Twilio non-relayable, wrong deadlineMs on download_recording/list_usage/start_voice_bridge/start_voice_call, or declaring confirm as 'boolean'
  it('declares all 32 expected twilio_* tools with desktop-local placement, relayable: true, proper deadlines, and raw any confirm fields', () => {
    const names = twilioToolManifests.map(manifest => manifest.name);
    expect(names).toEqual([...EXPECTED_32_TOOLS]);
    expect(new Set(names).size).toBe(32);

    for (const manifest of twilioToolManifests) {
      const expectedDeadline = EXTENDED_DEADLINE_TOOLS.has(manifest.name)
        ? TWILIO_EXTENDED_DEADLINE_MS
        : TWILIO_DEADLINE_MS;
      expect(manifest.category).toBe('twilio');
      expect(manifest.executionTarget).toBe('desktop-local');
      expect(manifest.placements).toEqual(['desktop']);
      expect(manifest.relayable).toBe(true);
      expect(manifest.credential).toEqual({ integration: 'twilio' });
      expect(manifest.deadlineMs).toBe(expectedDeadline);
      expect(manifest.schemaDef.accountId).toMatchObject({ type: 'string', optional: true });

      if (CONFIRM_SUPPORTED_TOOLS.has(manifest.name)) {
        expect(manifest.schemaDef.confirm, `${ manifest.name } confirm schema`).toMatchObject({
          type: 'any',
          optional: true,
        });
      } else {
        expect(manifest.schemaDef.confirm, `${ manifest.name } should not define confirm`).toBeUndefined();
      }
    }
  });

  // Story: twilio_list_alerts manifest exposes Monitor v1 Alerts parameters while keeping its registered tool name for bundled-tools-parity
  // Asked: 2026-12-18 · Source: Epic D-Fix 3 brief (Twilio list_alerts Monitor v1 migration)
  // Catches: leaving removed v2010 Notifications parameters on the tool schema or dropping Monitor v1 logLevel/startDate/endDate/pageUrl/pageToken fields
  it('exposes Monitor v1 Alerts parameters on twilio_list_alerts manifest and omits removed v2010 fields', () => {
    const listAlertsManifest = twilioToolManifests.find(m => m.name === 'twilio_list_alerts');
    expect(listAlertsManifest).toBeDefined();
    expect(listAlertsManifest!.schemaDef).toMatchObject({
      accountId: { type: 'string', optional: true },
      logLevel:  { type: 'enum', enum: ['error', 'warning', 'notice', 'debug'], optional: true },
      startDate: { type: 'string', optional: true },
      endDate:   { type: 'string', optional: true },
      pageSize:  { type: 'number', optional: true },
      pageUrl:   { type: 'string', optional: true },
      pageToken: { type: 'string', optional: true },
    });

    for (const removedField of ['log', 'messageDate', 'messageDateAfter', 'messageDateBefore', 'pageUri', 'subaccountSid']) {
      expect(listAlertsManifest!.schemaDef[removedField], `removed field ${ removedField }`).toBeUndefined();
    }
  });
});

describe('TwilioClient multi-account routing, sender defaults, and confirm safety', () => {
  // Story: Multi-account Twilio calls route strictly to the requested account's AccountSid and Vault ref, and unknown accounts fail 404 without fallback
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 5, Break-it Charter)
  // Catches: sending beta calls to alpha's AccountSid, falling back silently when an unknown accountId is requested, or failing to apply subaccountSid override
  it('isolates alpha vs beta accounts, supports subaccountSid override, and fails 404 on unknown accountId without fallback', async() => {
    const f = createClientFixture();

    await f.client.named('list_numbers', {}, f.caller);
    await f.client.named('list_numbers', { accountId: 'beta' }, f.caller);
    await f.client.named('get_balance', { accountId: 'alpha', subaccountSid: SUBACCOUNT_SID }, f.caller);

    expect(f.requests).toHaveLength(3);
    expect(f.requests[0]).toMatchObject({
      operation: 'twilio.api',
      ref: { integrationId: 'twilio', accountId: 'alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers.json`,
      method: 'GET',
    });
    expect(f.requests[1]).toMatchObject({
      ref: { integrationId: 'twilio', accountId: 'beta' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ BETA_SID }/IncomingPhoneNumbers.json`,
      method: 'GET',
    });
    expect(f.requests[2]).toMatchObject({
      ref: { integrationId: 'twilio', accountId: 'alpha' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ SUBACCOUNT_SID }/Balance.json`,
      method: 'GET',
    });

    // Unknown account fails 404 without silently using alpha.
    await expect(f.client.named('list_numbers', { accountId: 'missing-account' }, f.caller))
      .rejects.toMatchObject({ status: 404 });
    expect(f.requests).toHaveLength(3);
  });

  // Story: TwilioClient.getConfig() ignores legacy Vault voice_allowed_callers metadata while preserving default_from_number and valid voice_forward_to and omitting blank or invalid voice_forward_to
  // Asked: 2026-12-19 · Source: Feature Brief: Remove Allowed-Callers Restriction from Twilio Live Two-Way Voice
  // Catches: TwilioClient.getConfig() exposing removed voice_allowed_callers or dropping default_from_number/voice_forward_to for accounts with legacy Vault properties
  it('ignores legacy Vault voice_allowed_callers in getConfig() while preserving default_from_number and valid voice_forward_to', async () => {
    const f = createClientFixture({
      metadata: (): any => ({
        integrationId: 'twilio',
        activeAccountId: 'configured',
        accounts: [
          {
            accountId: 'configured',
            label: 'Configured Voice',
            connected: true,
            credentialRequired: true,
            active: true,
            revision: 1,
            properties: {
              account_sid: ALPHA_SID,
              default_from_number: '+15550100200',
              voice_allowed_callers: ' +15550100100 , +15550100101 , +15550100100 ',
              voice_forward_to: ' +15550100100 ',
              region: 'us1',
              has_api_key: 'true',
              has_auth_token: 'false',
              usable: 'true',
            },
          },
          {
            accountId: 'invalid-and-blank',
            label: 'Invalid Voice',
            connected: true,
            credentialRequired: true,
            active: false,
            revision: 1,
            properties: {
              account_sid: BETA_SID,
              voice_allowed_callers: '+15550100100,bad-num',
              voice_forward_to: '   ',
              region: 'us1',
              has_api_key: 'false',
              has_auth_token: 'true',
              usable: 'true',
            },
          },
          {
            accountId: 'invalid-forward',
            label: 'Invalid Forward',
            connected: true,
            credentialRequired: true,
            active: false,
            revision: 1,
            properties: {
              account_sid: BETA_SID,
              default_from_number: '+15550100201',
              voice_allowed_callers: '+15550100199',
              voice_forward_to: '5550100199',
              region: 'us1',
              has_api_key: 'false',
              has_auth_token: 'true',
              usable: 'true',
            },
          },
        ],
      }),
    });

    const config = await f.client.getConfig(f.caller);
    const configured = config.accounts.find(a => a.accountId === 'configured')!;
    const invalidAndBlank = config.accounts.find(a => a.accountId === 'invalid-and-blank')!;
    const invalidForward = config.accounts.find(a => a.accountId === 'invalid-forward')!;

    expect(configured.default_from_number).toBe('+15550100200');
    expect(configured.voice_forward_to).toBe('+15550100100');
    expect(configured).not.toHaveProperty('voice_allowed_callers');
    expect(invalidAndBlank).not.toHaveProperty('voice_allowed_callers');
    expect(invalidAndBlank).not.toHaveProperty('voice_forward_to');
    expect(invalidForward.default_from_number).toBe('+15550100201');
    expect(invalidForward).not.toHaveProperty('voice_allowed_callers');
    expect(invalidForward).not.toHaveProperty('voice_forward_to');
  });

  // Story: make_call and send_message default From to the account's default_from_number when omitted, honor messagingServiceSid, and reject missing senders with 400
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 5)
  // Catches: failing outbound calls/messages when default_from_number is configured, overriding MessagingServiceSid with From, or dispatching without any sender
  it('applies default_from_number for make_call and send_message, respects messagingServiceSid, and returns 400 when sender is missing', async() => {
    const f = createClientFixture();

    // make_call defaults From from alpha's default_from_number and supports statusCallbackEvent array.
    await f.client.named('make_call', {
      to: '+15559990000',
      twiml: '<Response><Say>Hello</Say></Response>',
      statusCallbackEvent: ['initiated', 'answered', 'completed'],
    }, f.caller);
    expect(f.requests[0]).toMatchObject({
      method: 'POST',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Calls.json`,
      body: {
        To: '+15559990000',
        From: ALPHA_FROM,
        Twiml: '<Response><Say>Hello</Say></Response>',
        StatusCallbackEvent: ['initiated', 'answered', 'completed'],
      },
    });

    // send_message defaults From from beta's default_from_number when messagingServiceSid is omitted.
    await f.client.named('send_message', {
      accountId: 'beta',
      to: '+15559990000',
      body: 'Synthetic SMS',
      mediaUrl: ['https://example.invalid/a.jpg', 'https://example.invalid/b.jpg'],
    }, f.caller);
    expect(f.requests[1]).toMatchObject({
      method: 'POST',
      ref: { integrationId: 'twilio', accountId: 'beta' },
      url: `https://api.twilio.com/2010-04-01/Accounts/${ BETA_SID }/Messages.json`,
      body: {
        To: '+15559990000',
        From: BETA_FROM,
        Body: 'Synthetic SMS',
        MediaUrl: ['https://example.invalid/a.jpg', 'https://example.invalid/b.jpg'],
      },
    });

    // send_message with messagingServiceSid does NOT inject default From.
    await f.client.named('send_message', {
      accountId: 'nofrom',
      to: '+15559990000',
      messagingServiceSid: MSG_SVC_SID,
      body: 'Via messaging service',
    }, f.caller);
    expect(f.requests[2].body).toEqual({
      To: '+15559990000',
      MessagingServiceSid: MSG_SVC_SID,
      Body: 'Via messaging service',
    });

    // Both make_call and send_message reject with 400 when sender and default_from_number are absent.
    await expect(f.client.named('make_call', {
      accountId: 'nofrom',
      to: '+15559990000',
      url: 'https://example.invalid/twiml',
    }, f.caller)).rejects.toMatchObject({ status: 400 });

    await expect(f.client.named('send_message', {
      accountId: 'nofrom',
      to: '+15559990000',
      body: 'Missing sender',
    }, f.caller)).rejects.toMatchObject({ status: 400 });

    expect(f.requests).toHaveLength(3);
  });

  // Story: list_alerts routes to Monitor v1 Alerts on monitor.twilio.com/v1/Alerts with Monitor v1 filters and path-scoped pageUrl, and list_messaging_services enforces /v1/Services pageUrl
  // Asked: 2026-12-18 · Source: Epic D ACCEPTANCE.md Criterion 10 & Epic D-Fix 3 brief (live verification on d5c23e54)
  // Catches: routing list_alerts to removed v2010 Notifications.json, dropping Monitor v1 query params, or accepting cross-endpoint pageUrl paths on list_alerts or list_messaging_services
  it('routes list_alerts to monitor.twilio.com/v1/Alerts with Monitor v1 filters and enforces path-scoped pageUrl on list_alerts and list_messaging_services', async() => {
    const f = createClientFixture();

    await f.client.named('list_alerts', {
      logLevel: 'error',
      startDate: '2026-12-01T00:00:00Z',
      endDate: '2026-12-18T23:59:59Z',
      pageSize: 25,
      pageToken: 'PT_SYNTHETIC_1',
    }, f.caller);

    const alertUrl = new URL(f.requests[0].url);
    expect(alertUrl.origin).toBe('https://monitor.twilio.com');
    expect(alertUrl.pathname).toBe('/v1/Alerts');
    expect(alertUrl.pathname).not.toContain('Notifications.json');
    expect(alertUrl.searchParams.get('LogLevel')).toBe('error');
    expect(alertUrl.searchParams.get('StartDate')).toBe('2026-12-01T00:00:00Z');
    expect(alertUrl.searchParams.get('EndDate')).toBe('2026-12-18T23:59:59Z');
    expect(alertUrl.searchParams.get('PageSize')).toBe('25');
    expect(alertUrl.searchParams.get('PageToken')).toBe('PT_SYNTHETIC_1');

    // Valid Monitor v1 Alerts pageUrl passes through cleanly.
    const validAlertsPageUrl = 'https://monitor.twilio.com/v1/Alerts?PageSize=25&Page=1&PageToken=PT_NEXT_2';
    await f.client.named('list_alerts', { pageUrl: validAlertsPageUrl }, f.caller);
    expect(f.requests[1].url).toBe(validAlertsPageUrl);

    // Cross-path and wrong-host pageUrl values are rejected with 400 before calling Vault broker.
    const requestsBeforeBadAlertPageUrl = f.requests.length;
    for (const badPageUrl of [
      'https://monitor.twilio.com/v1/Events?Page=1',
      'https://monitor.twilio.com/v1/Services?Page=1',
      'https://monitor.twilio.com/v1/Alerts/NO11111111111111111111111111111111',
      'https://api.twilio.com/v1/Alerts?Page=1',
    ]) {
      await expect(
        f.client.named('list_alerts', { pageUrl: badPageUrl }, f.caller),
        `list_alerts pageUrl=${ badPageUrl }`,
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(f.requests).toHaveLength(requestsBeforeBadAlertPageUrl);

    // list_messaging_services routes to /v1/Services and scopes pageUrl strictly to /v1/Services.
    await f.client.named('list_messaging_services', { pageSize: 10 }, f.caller);
    expect(f.requests[2].url).toBe('https://messaging.twilio.com/v1/Services?PageSize=10');

    const validServicesPageUrl = 'https://messaging.twilio.com/v1/Services?PageSize=10&Page=1';
    await f.client.named('list_messaging_services', { pageUrl: validServicesPageUrl }, f.caller);
    expect(f.requests[3].url).toBe(validServicesPageUrl);

    const requestsBeforeBadServicesPageUrl = f.requests.length;
    for (const badServicesPageUrl of [
      'https://messaging.twilio.com/v1/Alerts?Page=1',
      'https://messaging.twilio.com/v1/AlphaSenders?Page=1',
      'https://monitor.twilio.com/v1/Services?Page=1',
    ]) {
      await expect(
        f.client.named('list_messaging_services', { pageUrl: badServicesPageUrl }, f.caller),
        `list_messaging_services pageUrl=${ badServicesPageUrl }`,
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(f.requests).toHaveLength(requestsBeforeBadServicesPageUrl);

    // Subaccount endpoints return the Main API Key / Auth Token hint on upstream 403.
    const subaccountDenied = createClientFixture({
      execute: () => ({ status: 403, headers: {}, body: { message: 'Forbidden' } }),
    });
    await expect(subaccountDenied.client.named('list_subaccounts', {}, subaccountDenied.caller))
      .rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('Main API key or auth token'),
      });
  });

  // Story: TwilioClient.list_alerts accepts Monitor v1 logLevel and backward-compatible legacy aliases while strictly rejecting conflicts, removed v2010 params, and blank/invalid values
  // Asked: 2026-12-18 · Source: Epic D-Fix 3 brief & Opus plan review
  // Catches: silently dropping blank filter strings, coercing invalid log inputs, allowing conflicting primary+legacy filters, or silently ignoring removed v2010 params when pageUrl is supplied
  it('validates list_alerts Monitor v1 logLevel, legacy aliases, conflict checks, and unconditional rejection of removed v2010 params', async() => {
    const validLevelCases: Array<{ input: Record<string, unknown>; expected: string }> = [
      { input: { logLevel: 'error' }, expected: 'error' },
      { input: { logLevel: 'warning' }, expected: 'warning' },
      { input: { logLevel: 'notice' }, expected: 'notice' },
      { input: { logLevel: 'debug' }, expected: 'debug' },
      { input: { logLevel: 'ERROR' }, expected: 'error' },
      { input: { logLevel: ' Warning ' }, expected: 'warning' },
      { input: { log: 0 }, expected: 'error' },
      { input: { log: 1 }, expected: 'warning' },
      { input: { log: '0' }, expected: 'error' },
      { input: { log: '1' }, expected: 'warning' },
      { input: { log: ' 1 ' }, expected: 'warning' },
    ];

    const validFixture = createClientFixture();
    for (const { input, expected } of validLevelCases) {
      await validFixture.client.named('list_alerts', input, validFixture.caller);
      const sentUrl = new URL(validFixture.requests[validFixture.requests.length - 1].url);
      expect(sentUrl.origin).toBe('https://monitor.twilio.com');
      expect(sentUrl.pathname).toBe('/v1/Alerts');
      expect(sentUrl.searchParams.get('LogLevel'), JSON.stringify(input)).toBe(expected);
    }

    // Legacy messageDateAfter / messageDateBefore map to Monitor v1 StartDate / EndDate.
    await validFixture.client.named('list_alerts', {
      messageDateAfter: '2026-12-01',
      messageDateBefore: '2026-12-18',
    }, validFixture.caller);
    const legacyDateUrl = new URL(validFixture.requests[validFixture.requests.length - 1].url);
    expect(legacyDateUrl.searchParams.get('StartDate')).toBe('2026-12-01');
    expect(legacyDateUrl.searchParams.get('EndDate')).toBe('2026-12-18');
    expect(legacyDateUrl.searchParams.get('MessageDate>')).toBeNull();
    expect(legacyDateUrl.searchParams.get('MessageDate<')).toBeNull();

    const invalidFixture = createClientFixture();
    const validPageUrl = 'https://monitor.twilio.com/v1/Alerts?Page=1';
    const invalidInputs: Array<{ label: string; input: Record<string, unknown> }> = [
      // Conflicting primary + legacy parameters
      { label: 'logLevel + log', input: { logLevel: 'error', log: 0 } },
      { label: 'startDate + messageDateAfter', input: { startDate: '2026-12-01', messageDateAfter: '2026-12-01' } },
      { label: 'endDate + messageDateBefore', input: { endDate: '2026-12-18', messageDateBefore: '2026-12-18' } },
      // Removed v2010 parameters (standalone and even when pageUrl is passed)
      { label: 'pageUri alone', input: { pageUri: `/2010-04-01/Accounts/${ ALPHA_SID }/Notifications.json?Page=1` } },
      { label: 'pageUri with pageUrl', input: { pageUrl: validPageUrl, pageUri: `/2010-04-01/Accounts/${ ALPHA_SID }/Notifications.json?Page=1` } },
      { label: 'subaccountSid alone', input: { subaccountSid: SUBACCOUNT_SID } },
      { label: 'subaccountSid with pageUrl', input: { pageUrl: validPageUrl, subaccountSid: SUBACCOUNT_SID } },
      { label: 'messageDate alone', input: { messageDate: '2026-12-18' } },
      { label: 'messageDate with pageUrl', input: { pageUrl: validPageUrl, messageDate: '2026-12-18' } },
      // Blank and invalid logLevel values
      { label: 'logLevel blank', input: { logLevel: '' } },
      { label: 'logLevel whitespace', input: { logLevel: '   ' } },
      { label: 'logLevel unknown', input: { logLevel: 'critical' } },
      { label: 'logLevel number', input: { logLevel: 0 } },
      { label: 'logLevel null', input: { logLevel: null } },
      // Blank and invalid legacy log values
      ...(['', ' ', 'abc', 2, -1, 1.5, true, false, null, Number.NaN] as unknown[]).map(badLog => ({
        label: `log=${ String(badLog) }`,
        input: { log: badLog },
      })),
      // Blank and non-string date bounds (no silent empty-string dropping)
      { label: 'startDate blank', input: { startDate: '' } },
      { label: 'startDate whitespace', input: { startDate: '   ' } },
      { label: 'endDate blank', input: { endDate: '' } },
      { label: 'endDate whitespace', input: { endDate: '   ' } },
      { label: 'messageDateAfter blank', input: { messageDateAfter: '' } },
      { label: 'messageDateBefore whitespace', input: { messageDateBefore: '   ' } },
    ];
    for (const { label, input } of invalidInputs) {
      let caught: unknown;
      try {
        await invalidFixture.client.named('list_alerts', input, invalidFixture.caller);
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(TwilioError);
      expect(caught, label).toMatchObject({ status: 400 });
    }
    expect(invalidFixture.requests).toHaveLength(0);
  });

  // Story: get_config returns only non-secret Twilio account metadata and strips any secret-like properties
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 2)
  // Catches: exposing api_key_secret or auth_token through get_config output
  it('returns only non-secret fields from get_config', async() => {
    const f = createClientFixture({
      metadata: () => ({
        integrationId: 'twilio',
        activeAccountId: 'alpha',
        accounts: [{
          accountId: 'alpha',
          label: 'Alpha Workspace',
          connected: true,
          credentialRequired: true,
          active: true,
          revision: 2,
          properties: {
            account_sid: ALPHA_SID,
            api_key_sid: ALPHA_KEY_SID,
            api_key_secret: 'SHOULD_NEVER_BE_MAPPED',
            auth_token: 'SHOULD_NEVER_BE_MAPPED_TOKEN',
            friendly_name: 'Alpha Workspace',
            default_from_number: ALPHA_FROM,
            region: 'us1',
            has_api_key: 'true',
            has_auth_token: 'false',
            usable: 'true',
          },
        }],
      }),
    });

    const config = await f.client.named('get_config', {}, f.caller);
    expect(config).toEqual({
      activeAccountId: 'alpha',
      accounts: [{
        accountId: 'alpha',
        active: true,
        connected: true,
        usable: true,
        account_sid: ALPHA_SID,
        api_key_sid: ALPHA_KEY_SID,
        friendly_name: 'Alpha Workspace',
        default_from_number: ALPHA_FROM,
        region: 'us1',
        auth_mode: 'api_key',
        has_api_key: true,
        has_auth_token: false,
      }],
    });
    expect(JSON.stringify(config)).not.toContain('SHOULD_NEVER_BE_MAPPED');
  });

  // Story: TwilioClient rejects destructive operations unless raw JSON boolean confirm: true is provided
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 4, Break-it Charter)
  // Catches: sending buy_number, release_number, subaccount close, number transfer, or DELETE raw_request without raw boolean confirm: true
  it('enforces strict raw-boolean confirm: true in TwilioClient before calling Vault broker', async() => {
    const f = createClientFixture();

    const cases: Array<{ tool: string; input: Record<string, unknown> }> = [
      { tool: 'buy_number', input: { phoneNumber: '+15550009999' } },
      { tool: 'release_number', input: { phoneNumberSid: PHONE_SID } },
      { tool: 'update_subaccount', input: { subaccountSid: SUBACCOUNT_SID, status: 'closed' } },
      { tool: 'update_number', input: { phoneNumberSid: PHONE_SID, newAccountSid: SUBACCOUNT_SID } },
      { tool: 'raw_request', input: { method: 'DELETE', path: `/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json` } },
    ];

    for (const c of cases) {
      for (const badConfirm of [undefined, false, 'true', 1, {}]) {
        const input = badConfirm === undefined ? c.input : { ...c.input, confirm: badConfirm };
        await expect(f.client.named(c.tool, input, f.caller), `${ c.tool } confirm=${ JSON.stringify(badConfirm) }`)
          .rejects.toMatchObject({ status: 400 });
      }
    }
    expect(f.requests).toHaveLength(0);

    // Raw boolean confirm: true succeeds and forwards confirm: true in request.twilio.
    for (const c of cases) {
      await f.client.named(c.tool, { ...c.input, confirm: true }, f.caller);
    }
    expect(f.requests).toHaveLength(cases.length);
    for (const req of f.requests) {
      expect(req.twilio?.confirm).toBe(true);
    }
  });

  // Story: TwilioClient routes regional accounts (ie1, au1) to regional *.<region>.twilio.com hosts while defaulting us1 to bare *.twilio.com and rejecting invalid regions
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3)
  // Catches: hardcoding api.twilio.com for ie1/au1 accounts or silently accepting malformed region codes
  it('routes non-us1 regional accounts to regional *.<region>.twilio.com hosts and rejects invalid regions with 400', async() => {
    const regionalMeta = (region: string): BrokerIntegrationMetadataResponse => ({
      integrationId: 'twilio',
      activeAccountId: 'eu',
      accounts: [{
        accountId: 'eu',
        label: 'EU Account',
        connected: true,
        credentialRequired: true,
        active: true,
        revision: 1,
        properties: {
          account_sid: ALPHA_SID,
          has_api_key: 'true',
          has_auth_token: 'false',
          region,
          usable: 'true',
        },
      }],
    });

    const ieFixture = createClientFixture({ metadata: () => regionalMeta('ie1') });
    await ieFixture.client.named('list_numbers', { accountId: 'eu' }, ieFixture.caller);
    await ieFixture.client.named('list_messaging_services', { accountId: 'eu' }, ieFixture.caller);
    await ieFixture.client.named('list_alerts', { accountId: 'eu', logLevel: 'warning' }, ieFixture.caller);
    await ieFixture.client.named('list_alerts', {
      accountId: 'eu',
      pageUrl: 'https://monitor.ie1.twilio.com/v1/Alerts?PageSize=20&Page=1&PageToken=PT_EU_1',
    }, ieFixture.caller);
    expect(ieFixture.requests[0].url).toBe(`https://api.ie1.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/IncomingPhoneNumbers.json`);
    expect(ieFixture.requests[1].url).toBe('https://messaging.ie1.twilio.com/v1/Services');
    expect(ieFixture.requests[2].url).toBe('https://monitor.ie1.twilio.com/v1/Alerts?LogLevel=warning');
    expect(ieFixture.requests[3].url).toBe('https://monitor.ie1.twilio.com/v1/Alerts?PageSize=20&Page=1&PageToken=PT_EU_1');

    // Regional account rejects non-regional monitor.twilio.com pageUrl.
    await expect(ieFixture.client.named('list_alerts', {
      accountId: 'eu',
      pageUrl: 'https://monitor.twilio.com/v1/Alerts?Page=1',
    }, ieFixture.caller)).rejects.toMatchObject({ status: 400 });
    expect(ieFixture.requests).toHaveLength(4);

    const badRegionFixture = createClientFixture({ metadata: () => regionalMeta('eu-west-1') });
    await expect(badRegionFixture.client.named('list_numbers', { accountId: 'eu' }, badRegionFixture.caller))
      .rejects.toMatchObject({ status: 400 });
    expect(badRegionFixture.requests).toHaveLength(0);
  });

  // Story: download_recording fetches binary mp3/wav audio through Vault with a 60s deadline, writes to a validated safe path, returns verified sha256/byteLength, and rejects >25 MiB or unsafe paths
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 1, 2, 3)
  // Catches: corrupting recording audio bytes, writing outside safe directories (path traversal / ~/.ssh / /etc), exceeding the 25 MiB cap, or leaking inline base64 when outputPath is given
  it('downloads mp3/wav recordings with verified sha256, safe outputPath enforcement, inline base64 rules, and 25 MiB cap', async() => {
    const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x11, 0x22, 0x33]);
    const mp3Base64 = mp3Bytes.toString('base64');
    const mp3Sha256 = createHash('sha256').update(mp3Bytes).digest('hex');
    const written: Array<{ filePath: string; data: Buffer }> = [];
    const fileWriter: TwilioRecordingFileWriter = {
      writeFile: async(filePath, data) => { written.push({ filePath, data }) },
    };

    const f = createClientFixture({
      fileWriter,
      execute: () => ({
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
        body: mp3Base64,
      }),
    });

    // 1. Default format (mp3), omitted outputPath -> writes unique filename inside os.tmpdir()/sulla-twilio-recordings, includes inline base64 (<= 5 MiB), uses 60s deadline (TWILIO-R2-MF-1).
    const managedRoot = resolve(join(os.tmpdir(), 'sulla-twilio-recordings'));
    const defaultDownload = await f.client.named('download_recording', { recordingSid: RECORDING_SID }, f.caller) as Record<string, unknown>;
    const secondDefaultDownload = await f.client.named('download_recording', { recordingSid: RECORDING_SID }, f.caller) as Record<string, unknown>;
    expect(f.requests[0]).toMatchObject({
      method: 'GET',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.mp3`,
      responseType: 'base64',
      twilio: expect.objectContaining({ action: 'download_recording' }),
    });
    expect(defaultDownload).toMatchObject({
      recordingSid: RECORDING_SID,
      accountId: 'alpha',
      accountSid: ALPHA_SID,
      format: 'mp3',
      contentType: 'audio/mpeg',
      byteLength: mp3Bytes.byteLength,
      sha256: mp3Sha256,
      base64: mp3Base64,
    });
    expect(String(defaultDownload.savedPath)).toMatch(
      new RegExp(`^${ managedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }[\\\\/]${ RECORDING_SID }-\\d+-[0-9a-f]{8}\\.mp3$`),
    );
    expect(secondDefaultDownload.savedPath).not.toBe(defaultDownload.savedPath);
    expect(written).toHaveLength(2);
    expect(written[0].data.equals(mp3Bytes)).toBe(true);

    // 2. Explicit safe outputPath inside managed recordings dir (.wav) -> omits inline base64 by default; includeBase64: true forces inclusion.
    const wavPath = join(managedRoot, 'sulla-test-recording.wav');
    const wavDownload = await f.client.named('download_recording', {
      recordingSid: RECORDING_SID,
      format: 'WAV',
      outputPath: wavPath,
    }, f.caller) as Record<string, unknown>;
    expect(f.requests[2].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Recordings/${ RECORDING_SID }.wav`);
    expect(wavDownload.savedPath).toBe(wavPath);
    expect(wavDownload.format).toBe('wav');
    expect(wavDownload.base64).toBeUndefined();

    const wavWithBase64 = await f.client.named('download_recording', {
      recordingSid: RECORDING_SID,
      format: 'wav',
      outputPath: join(managedRoot, 'nested', 'call.wav'),
      includeBase64: true,
    }, f.caller) as Record<string, unknown>;
    expect(wavWithBase64.base64).toBe(mp3Base64);

    // 3. Rejects unsafe outputPath values (including /tmp root, ~/, cwd, /workspace) and remote server explicit outputPath BEFORE calling Vault broker (TWILIO-R2-MF-1).
    const requestsBeforeBadPaths = f.requests.length;
    const unsafePaths = [
      '../escape.mp3',
      '/tmp/../etc/passwd',
      '/tmp/root-outside-managed.mp3',
      join(os.tmpdir(), 'outside-managed.mp3'),
      '~/recording.mp3',
      join(process.cwd(), 'recording.mp3'),
      '/workspace/recording.mp3',
      'relative/file.mp3',
      '/etc/passwd',
      '~/.ssh/authorized_keys',
      join(managedRoot, 'trailing-dir') + '/',
      join(managedRoot, 'bad\nname.mp3'),
    ];
    for (const badPath of unsafePaths) {
      await expect(
        f.client.named('download_recording', { recordingSid: RECORDING_SID, outputPath: badPath }, f.caller),
        `outputPath=${ badPath }`,
      ).rejects.toMatchObject({ status: 400 });
    }
    const remoteCaller: TwilioCaller = {
      ...f.caller,
      execution: { ...TRUSTED_CONTEXT, on_server: true },
    };
    await expect(
      f.client.named('download_recording', { recordingSid: RECORDING_SID, outputPath: wavPath }, remoteCaller),
    ).rejects.toMatchObject({ status: 400 });
    expect(f.requests).toHaveLength(requestsBeforeBadPaths);

    // Remote server agent with omitted outputPath succeeds into the managed directory.
    const remoteDefault = await f.client.named('download_recording', { recordingSid: RECORDING_SID }, remoteCaller) as Record<string, unknown>;
    expect(String(remoteDefault.savedPath).startsWith(managedRoot)).toBe(true);

    // 4. Rejects >25 MiB recording payload (413), unexpected 2xx Content-Type (502), and malformed base64 (502) without writing.
    const writesBeforeErrors = written.length;
    const oversizedFixture = createClientFixture({
      fileWriter,
      execute: () => ({
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
        body: 'A'.repeat(Math.ceil((TWILIO_MAX_RECORDING_BYTES + 3) / 3) * 4),
      }),
    });
    await expect(oversizedFixture.client.named('download_recording', { recordingSid: RECORDING_SID }, oversizedFixture.caller))
      .rejects.toMatchObject({ status: 413 });

    for (const badHeaders of [
      { 'content-type': 'text/html' },
      { 'content-type': 'application/json' },
      {},
    ] as Array<Record<string, string>>) {
      const badTypeFixture = createClientFixture({
        fileWriter,
        execute: () => ({
          status: 200,
          headers: badHeaders,
          body: mp3Base64,
        }),
      });
      await expect(badTypeFixture.client.named('download_recording', { recordingSid: RECORDING_SID }, badTypeFixture.caller))
        .rejects.toMatchObject({ status: 502 });
    }

    const malformedFixture = createClientFixture({
      fileWriter,
      execute: () => ({
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
        body: '!!!not-valid-base64!!!',
      }),
    });
    await expect(malformedFixture.client.named('download_recording', { recordingSid: RECORDING_SID }, malformedFixture.caller))
      .rejects.toMatchObject({ status: 502 });
    expect(written).toHaveLength(writesBeforeErrors);
  });

  // Story: LocalTwilioRecordingFileWriter writes atomically inside the managed recordings root with 0600 mode and refuses overwrites, target symlinks, and escaping ancestor symlinks
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3, TWILIO-R2-MF-1)
  // Catches: overwriting existing files, following symlinks at target or ancestor directories, or creating world-readable audio files
  it('enforces atomic non-overwrite (409) and symlink rejection (400) in LocalTwilioRecordingFileWriter (TWILIO-R2-MF-1)', async() => {
    const writer = new LocalTwilioRecordingFileWriter();
    const managedRoot = resolve(join(os.tmpdir(), 'sulla-twilio-recordings'));
    const scratchDir = join(managedRoot, `spec-${ Date.now() }-${ randomBytes(4).toString('hex') }`);
    const payload = Buffer.from('synthetic-audio-bytes');
    await mkdir(scratchDir, { recursive: true });
    try {
      // 1. Fresh write succeeds with 0600 permissions and exact bytes.
      const freshFile = join(scratchDir, 'fresh.mp3');
      await writer.writeFile(freshFile, payload);
      expect(readFileSync(freshFile).equals(payload)).toBe(true);
      const fileStat = await stat(freshFile);
      expect(fileStat.mode & 0o777).toBe(0o600);

      // 2. Existing file is refused atomically with 409 (never overwritten).
      await expect(writer.writeFile(freshFile, Buffer.from('overwrite-attempt')))
        .rejects.toMatchObject({ status: 409 });
      expect(readFileSync(freshFile).equals(payload)).toBe(true);

      // 3. Direct symlink target is refused with 400.
      const outsideTarget = join(os.tmpdir(), `twilio-symlink-target-${ randomBytes(4).toString('hex') }.txt`);
      await writeFile(outsideTarget, 'untouched');
      const symlinkTarget = join(scratchDir, 'link.mp3');
      await symlink(outsideTarget, symlinkTarget);
      try {
        await expect(writer.writeFile(symlinkTarget, payload)).rejects.toMatchObject({ status: 400 });
        expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched');
      } finally {
        await rm(outsideTarget, { force: true });
      }

      // 4. Ancestor directory symlink escaping the managed root is refused with 400.
      const escapeLinkDir = join(scratchDir, 'escape-dir');
      await symlink(os.tmpdir(), escapeLinkDir);
      await expect(writer.writeFile(join(escapeLinkDir, 'escaped.mp3'), payload))
        .rejects.toMatchObject({ status: 400 });
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  // Story: TwilioClient routes execution through VaultAskFirstApprovalBridge and mints a fresh upstream deadline on approved retry after >30s human wait
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, Break-it Charter)
  // Catches: failing with 504 after a human takes >30s to approve a Decide card because the retry inherited the pre-approval deadline
  it('computes a fresh upstream deadline on askFirst approved retry even when the initial caller deadline expired', async() => {
    const observedOptions: VaultAskFirstExecutionOptions[] = [];
    const bridge: VaultAskFirstExecutor = {
      executeWithApproval: async(options) => {
        observedOptions.push(options);
        // Simulate human waiting >30s: initial attempt happens, then we invoke the approved retry with approvalId.
        return options.execute('minted-approval-id-1');
      },
    };
    const f = createClientFixture({ approvalBridge: bridge });
    const now = Date.now();
    const expiredInitialDeadline = now - 5_000;

    await f.client.named('send_message', { to: '+15559990000', body: 'Approved SMS' }, {
      execution: TRUSTED_CONTEXT,
      deadlineAt: expiredInitialDeadline,
      channel: 'mobile-relay',
      toolName: 'twilio_send_message',
    });

    expect(observedOptions).toHaveLength(1);
    expect(observedOptions[0]).toMatchObject({
      conversationId: TRUSTED_CONTEXT.thread_id,
      channel: 'mobile-relay',
      toolName: 'twilio_send_message',
      integrationLabel: 'Twilio',
    });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].approvalId).toBe('minted-approval-id-1');
    // Retry deadline is freshly minted (~30s from now), never the expired pre-approval deadline.
    expect(f.requests[0].twilio?.deadlineAt).toBeGreaterThan(now + 20_000);
  });
});

describe('TwilioWorker dispatch and TwilioError redaction', () => {
  // Story: TwilioWorker executes all wired Twilio actions through BaseTool validation without coercing string "true" into boolean confirm
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 1, 2, 4)
  // Catches: BaseTool coercing confirm: "true" into true, dropping caller context/deadline, or returning raw unmapped VaultBrokerError text
  it('dispatches through BaseTool, preserves raw confirm values against coercion, and maps VaultBrokerError failures', async() => {
    const f = createClientFixture();

    const makeWorker = (toolName: string) => {
      const manifest = twilioToolManifests.find(m => m.name === toolName)!;
      const worker = new TwilioWorker(() => f.client);
      worker.name = manifest.name;
      worker.description = manifest.description;
      worker.schemaDef = manifest.schemaDef;
      worker.bindTwilioCaller(f.caller);
      return worker;
    };

    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });
    try {
      // 1. Successful named tool dispatches across representative categories.
      const callsResult = await makeWorker('twilio_get_call').call({ callSid: CALL_SID });
      expect(callsResult.success).toBe(true);
      expect(f.requests[0].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Calls/${ CALL_SID }.json`);

      const msgResult = await makeWorker('twilio_get_message').call({ messageSid: MSG_SID });
      expect(msgResult.success).toBe(true);
      expect(f.requests[1].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Messages/${ MSG_SID }.json`);

      const appResult = await makeWorker('twilio_update_twiml_app').call({ applicationSid: APP_SID, friendlyName: 'Updated App' });
      expect(appResult.success).toBe(true);
      expect(f.requests[2].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ ALPHA_SID }/Applications/${ APP_SID }.json`);

      // 2. String "true" for confirm MUST NOT be coerced by BaseTool into boolean true!
      const buyCoerced = await makeWorker('twilio_buy_number').call({
        phoneNumber: '+15550009999',
        confirm: 'true',
      });
      expect(buyCoerced.success).toBe(false);
      expect(buyCoerced.result).toContain('confirm: true');
      expect(f.requests).toHaveLength(3);

      // 3. VaultBrokerError 429 and 502 twilio_write_outcome_unknown map cleanly through TwilioWorker.
      const rateLimited = createClientFixture({
        execute: () => {
          throw new VaultBrokerError('rate_limited', 'Rate limit hit', 429, '15');
        },
      });
      const rlWorker = new TwilioWorker(() => rateLimited.client);
      const rlManifest = twilioToolManifests.find(m => m.name === 'twilio_list_calls')!;
      rlWorker.name = rlManifest.name;
      rlWorker.description = rlManifest.description;
      rlWorker.schemaDef = rlManifest.schemaDef;
      rlWorker.bindTwilioCaller(rateLimited.caller);

      const rlResponse = await rlWorker.call({});
      expect(rlResponse.success).toBe(false);
      expect(rlResponse.result).toContain('rate limiting');

      // 4. TwilioWorker preserves bound twilioCaller.signal alongside approvalSignal and metadata.options.abort.signal (TWILIO-R2-MF-3).
      const callerAbort = new AbortController();
      const approvalAbort = new AbortController();
      const metadataAbort = new AbortController();
      const capturedSignals: Array<AbortSignal | undefined> = [];
      const signalClient = {
        named: vi.fn(async(_action: string, _input: Record<string, unknown>, caller: TwilioCaller) => {
          capturedSignals.push(caller.signal);
          return { ok: true };
        }),
      } as unknown as TwilioClient;
      const sigWorker = new TwilioWorker(() => signalClient);
      const sigManifest = twilioToolManifests.find(m => m.name === 'twilio_list_calls')!;
      sigWorker.name = sigManifest.name;
      sigWorker.description = sigManifest.description;
      sigWorker.schemaDef = sigManifest.schemaDef;
      sigWorker.bindTwilioCaller({ ...f.caller, signal: callerAbort.signal });
      sigWorker.approvalSignal = approvalAbort.signal;
      sigWorker.setState({ metadata: { options: { abort: { signal: metadataAbort.signal } } } } as any);

      await sigWorker.call({});
      expect(capturedSignals[0]).toBeDefined();
      expect(capturedSignals[0]!.aborted).toBe(false);
      callerAbort.abort();
      expect(capturedSignals[0]!.aborted).toBe(true);
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });

  // Story: Calling twilio_list_alerts through real TwilioWorker.call normalizes mixed-case/whitespace logLevel, preserves legacy aliases and wrapper shapes, and strictly rejects conflicts, removed params, and blank/invalid filters
  // Asked: 2026-12-18 · Source: Epic D-Fix 3 brief & Opus plan review
  // Catches: BaseTool rejecting mixed-case/padded logLevel, silently stripping legacy keys (log/messageDateAfter/messageDateBefore/pageUri/subaccountSid/messageDate), or failing on JSON string / { input } wrapper payloads
  it('handles twilio_list_alerts normalization, legacy compatibility, wrapper shapes, and strict rejections through real TwilioWorker.call', async() => {
    const f = createClientFixture();

    const makeAlertsWorker = () => {
      const manifest = twilioToolManifests.find(m => m.name === 'twilio_list_alerts')!;
      const worker = new TwilioWorker(() => f.client);
      worker.name = manifest.name;
      worker.description = manifest.description;
      worker.schemaDef = manifest.schemaDef;
      worker.bindTwilioCaller(f.caller);
      return worker;
    };

    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });
    try {
      // 1. Mixed-case and padded logLevel values normalize before BaseTool enum validation.
      const upperErr = await makeAlertsWorker().call({ logLevel: 'ERROR', pageSize: 10 });
      expect(upperErr.success).toBe(true);
      expect(f.requests[0].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=error&PageSize=10');

      const paddedWarn = await makeAlertsWorker().call({ logLevel: ' Warning ' });
      expect(paddedWarn.success).toBe(true);
      expect(f.requests[1].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=warning');

      // 2. Legacy aliases (log 0/1/'0'/'1', messageDateAfter, messageDateBefore) pass through TwilioWorker.parseInput.
      const legacyNum = await makeAlertsWorker().call({
        log: 0,
        messageDateAfter: '2026-12-01',
        messageDateBefore: '2026-12-18',
      });
      expect(legacyNum.success).toBe(true);
      expect(f.requests[2].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=error&StartDate=2026-12-01&EndDate=2026-12-18');

      const legacyStr = await makeAlertsWorker().call({ log: '1' });
      expect(legacyStr.success).toBe(true);
      expect(f.requests[3].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=warning');

      // 3. JSON string and nested { input: ... } wrapper shapes normalize and forward legacy keys cleanly.
      const jsonStringRes = await makeAlertsWorker().call(JSON.stringify({
        logLevel: ' Notice ',
        messageDateAfter: '2026-12-05',
      }));
      expect(jsonStringRes.success).toBe(true);
      expect(f.requests[4].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=notice&StartDate=2026-12-05');

      const nestedRes = await makeAlertsWorker().call({
        input: { logLevel: 'DEBUG', messageDateBefore: '2026-12-18' },
      });
      expect(nestedRes.success).toBe(true);
      expect(f.requests[5].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=debug&EndDate=2026-12-18');

      const nestedLegacyOnly = await makeAlertsWorker().call({ input: { log: '0' } });
      expect(nestedLegacyOnly.success).toBe(true);
      expect(f.requests[6].url).toBe('https://monitor.twilio.com/v1/Alerts?LogLevel=error');

      const requestCountBeforeRejects = f.requests.length;

      // 4. Conflicting primary+legacy pairs, removed v2010 params (even with pageUrl or wrapped), and blank/invalid values fail with 400.
      const validPageUrl = 'https://monitor.twilio.com/v1/Alerts?Page=1';
      const rejectedInputs: Array<{ label: string; raw: unknown }> = [
        { label: 'conflict logLevel+log', raw: { logLevel: 'error', log: 0 } },
        { label: 'conflict startDate+messageDateAfter', raw: { startDate: '2026-12-01', messageDateAfter: '2026-12-01' } },
        { label: 'conflict endDate+messageDateBefore', raw: { endDate: '2026-12-18', messageDateBefore: '2026-12-18' } },
        { label: 'removed pageUri', raw: { pageUri: `/2010-04-01/Accounts/${ ALPHA_SID }/Notifications.json?Page=1` } },
        { label: 'removed pageUri with pageUrl', raw: { pageUrl: validPageUrl, pageUri: `/2010-04-01/Accounts/${ ALPHA_SID }/Notifications.json?Page=1` } },
        { label: 'removed subaccountSid with pageUrl', raw: { pageUrl: validPageUrl, subaccountSid: SUBACCOUNT_SID } },
        { label: 'removed messageDate with pageUrl', raw: { pageUrl: validPageUrl, messageDate: '2026-12-18' } },
        { label: 'removed pageUri in JSON nested wrapper', raw: JSON.stringify({ input: { pageUri: `/2010-04-01/Accounts/${ ALPHA_SID }/Notifications.json` } }) },
        { label: 'blank startDate', raw: { startDate: '' } },
        { label: 'whitespace endDate', raw: { endDate: '   ' } },
        { label: 'invalid legacy log', raw: { log: 2 } },
        { label: 'blank legacy log', raw: { log: '' } },
        { label: 'null legacy log', raw: { log: null } },
      ];
      for (const { label, raw } of rejectedInputs) {
        const res = await makeAlertsWorker().call(raw) as { success: boolean; status?: number; result?: unknown };
        expect(res.success, label).toBe(false);
        expect(res.status, label).toBe(400);
      }

      // 5. Blank or invalid logLevel rejects at TwilioWorker.call input validation before execution.
      for (const badLogLevel of ['', '   ', 'critical']) {
        await expect(
          makeAlertsWorker().call({ logLevel: badLogLevel }),
          `logLevel=${ JSON.stringify(badLogLevel) }`,
        ).rejects.toBeInstanceOf(ToolInputValidationError);
      }

      expect(f.requests).toHaveLength(requestCountBeforeRejects);
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });

  // Story: TwilioError redacts SK-prefixed key SIDs, strips control characters, bounds length, and sanitizes Retry-After
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 2, 6)
  // Catches: leaking SK key SIDs or control chars into agent-visible error messages or accepting invalid Retry-After values
  it('redacts SK SIDs and control characters in TwilioError and maps VaultBrokerError statuses safely', () => {
    const fakeKeySid = `${ 'SK' }${ 'ab'.repeat(16) }`;
    const sanitized = TwilioError.sanitizeMessage(`Failed using ${ fakeKeySid }\r\nline2 ${ 'z'.repeat(350) }`);
    expect(sanitized).toContain('[REDACTED]');
    expect(sanitized).not.toContain(fakeKeySid);
    expect(sanitized).not.toMatch(/[\r\n]/);
    expect(sanitized.length).toBeLessThanOrEqual(301);

    expect(TwilioError.safeRetryAfter('12')).toBe('12');
    expect(TwilioError.safeRetryAfter('0')).toBeUndefined();
    expect(TwilioError.safeRetryAfter('-5')).toBeUndefined();
    expect(TwilioError.safeRetryAfter('12\r\nEvil: 1')).toBeUndefined();

    expect(TwilioError.fromFailure(new VaultBrokerError('vault_locked', 'locked', 423))).toMatchObject({ status: 423 });
    expect(TwilioError.fromFailure(new VaultBrokerError('credential_field_missing', 'missing', 404))).toMatchObject({ status: 404 });
    expect(TwilioError.fromFailure(new VaultBrokerError('policy_denied', 'denied', 403))).toMatchObject({ status: 403 });
    expect(TwilioError.fromFailure(new VaultBrokerError('invalid_operation', 'changed', 409))).toMatchObject({ status: 409 });
    expect(TwilioError.fromFailure(new VaultBrokerError('twilio_write_outcome_unknown', 'write unknown', 502))).toMatchObject({ status: 502 });
    expect(TwilioError.fromFailure(new VaultBrokerError('invalid_operation', `bad ${ fakeKeySid }`, 400)).message).not.toContain(fakeKeySid);
  });

  // Story: Vault policy_denied 403 guidance is surfaced to callers (with clean fallback when blank) while TwilioError.sanitizeMessage redacts credential pairs, auth headers, SK SIDs, and 32-hex tokens without mangling normal prose or non-secret SIDs
  // Asked: 2026-12-18 · Source: Epic D-Fix 3 brief & ACCEPTANCE.md Criteria 2 & 7
  // Catches: swallowing actionable Vault policy_denied guidance behind a generic error, leaking auth tokens or Basic/Bearer headers, or corrupting English prose ("Basic authentication failed") and AC/NO/SM/RE SIDs
  it('surfaces sanitized Vault policy_denied 403 guidance with fallback and hardens secret redaction without mangling prose or non-secret SIDs', async() => {
    const fakeKeySid = `${ 'SK' }${ 'ab'.repeat(16) }`;
    const fakeHexToken = '0123456789abcdef0123456789abcdef';
    const fakeAlertSid = 'NO1234567890abcdef1234567890abcd';
    const fakeBasicToken = 'QUMxMTExMTExMTExMTExMTExMTExMTExMTExMTExMTE6c2VjcmV0';
    const fakeBearerJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const fakeBearerMixed = 'syntheticTokenValueAbc';

    // 1. Vault policy_denied surfaces sanitized Vault guidance (and falls back cleanly when blank/whitespace).
    const vaultGuidance = 'Twilio credential policy denied this agent. Enable agent access in Vault settings.';
    const surfaced = TwilioError.fromFailure(new VaultBrokerError('policy_denied', vaultGuidance, 403));
    expect(surfaced).toBeInstanceOf(TwilioError);
    expect(surfaced.status).toBe(403);
    expect(surfaced.message).toBe(vaultGuidance);

    const secretPolicyDenied = TwilioError.fromFailure(
      new VaultBrokerError('policy_denied', `Denied for ${ ALPHA_SID }:${ fakeHexToken } using Basic ${ fakeBasicToken }`, 403),
    );
    expect(secretPolicyDenied.status).toBe(403);
    expect(secretPolicyDenied.message).toContain('[REDACTED]');
    expect(secretPolicyDenied.message).toContain('Basic [REDACTED]');
    expect(secretPolicyDenied.message).not.toContain(fakeHexToken);
    expect(secretPolicyDenied.message).not.toContain(fakeBasicToken);

    for (const blankMsg of ['', '   \r\n\t  ']) {
      const fallback = TwilioError.fromFailure(new VaultBrokerError('policy_denied', blankMsg, 403));
      expect(fallback.status).toBe(403);
      expect(fallback.message).toBe('Twilio authorization was denied, expired, or the connection changed. Nothing further was sent.');
    }

    // End-to-end through TwilioWorker.call: policy_denied surfaces the Vault message on 403.
    const deniedFixture = createClientFixture({
      execute: () => {
        throw new VaultBrokerError('policy_denied', vaultGuidance, 403);
      },
    });
    const manifest = twilioToolManifests.find(m => m.name === 'twilio_list_alerts')!;
    const worker = new TwilioWorker(() => deniedFixture.client);
    worker.name = manifest.name;
    worker.description = manifest.description;
    worker.schemaDef = manifest.schemaDef;
    worker.bindTwilioCaller(deniedFixture.caller);
    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });
    try {
      const workerRes = await worker.call({}) as { success: boolean; status?: number; result?: unknown };
      expect(workerRes.success).toBe(false);
      expect(workerRes.status).toBe(403);
      expect(workerRes.result).toBe(vaultGuidance);
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }

    // 2. Hardened sanitizeMessage redacts sid:secret pairs, token-shaped Basic/Bearer, SK SIDs, and standalone 32-hex tokens.
    const redacted = TwilioError.sanitizeMessage(
      `Pair1 ${ ALPHA_SID }:superSecret1 Pair2 ${ fakeKeySid }:superSecret2 Basic ${ fakeBasicToken } Bearer ${ fakeBearerJwt } Bearer ${ fakeBearerMixed } key ${ fakeKeySid } tok ${ fakeHexToken }`,
    );
    expect(redacted).not.toContain('superSecret1');
    expect(redacted).not.toContain('superSecret2');
    expect(redacted).not.toContain(fakeBasicToken);
    expect(redacted).not.toContain(fakeBearerJwt);
    expect(redacted).not.toContain(fakeBearerMixed);
    expect(redacted).not.toContain(fakeKeySid);
    expect(redacted).not.toContain(fakeHexToken);
    expect(redacted).toContain('Basic [REDACTED]');
    expect(redacted).toContain('Bearer [REDACTED]');

    // 3. Normal English prose and non-secret AC/NO/SM/RE SIDs remain intact.
    const prose = `Basic authentication failed and Bearer authorization failed for ${ ALPHA_SID } ${ fakeAlertSid } ${ MSG_SID } ${ RECORDING_SID }`;
    expect(TwilioError.sanitizeMessage(prose)).toBe(prose);
  });

  // Story: TwilioError preserves distinct HTTP statuses for Vault authorization denials (403) and upstream timeouts (504) vs unavailability (502) while sanitizing messages
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Epic D, Criteria 2, 6, Opus cleanup)
  // Catches: collapsing invalid_caller_identity/destination_denied into 503 or collapsing upstream_timeout into 502, or leaking SK key SIDs in mapped 403 messages
  it('maps invalid_caller_identity and destination_denied to sanitized 403 and upstream_timeout to 504 distinct from 502 upstream_unavailable', () => {
    const fakeKeySid = `${ 'SK' }${ 'cd'.repeat(16) }`;

    const callerDenied = TwilioError.fromFailure(
      new VaultBrokerError('invalid_caller_identity', `Denied caller ${ fakeKeySid }\r\nscope mismatch`, 403),
    );
    expect(callerDenied).toBeInstanceOf(TwilioError);
    expect(callerDenied.status).toBe(403);
    expect(callerDenied.message).toContain('[REDACTED]');
    expect(callerDenied.message).not.toContain(fakeKeySid);
    expect(callerDenied.message).not.toMatch(/[\r\n]/);

    const callerDeniedBlank = TwilioError.fromFailure(new VaultBrokerError('invalid_caller_identity', '   ', 403));
    expect(callerDeniedBlank.status).toBe(403);
    expect(callerDeniedBlank.message.length).toBeGreaterThan(0);

    const destDenied = TwilioError.fromFailure(
      new VaultBrokerError('destination_denied', `Blocked host with ${ fakeKeySid }\nretry`, 403),
    );
    expect(destDenied).toBeInstanceOf(TwilioError);
    expect(destDenied.status).toBe(403);
    expect(destDenied.message).toContain('[REDACTED]');
    expect(destDenied.message).not.toContain(fakeKeySid);
    expect(destDenied.message).not.toMatch(/[\r\n]/);

    const destDeniedBlank = TwilioError.fromFailure(new VaultBrokerError('destination_denied', '', 403));
    expect(destDeniedBlank.status).toBe(403);
    expect(destDeniedBlank.message.length).toBeGreaterThan(0);

    const timeoutErr = TwilioError.fromFailure(new VaultBrokerError('upstream_timeout', 'Deadline expired', 504));
    const unavailableErr = TwilioError.fromFailure(new VaultBrokerError('upstream_unavailable', 'No response', 502));
    expect(timeoutErr).toBeInstanceOf(TwilioError);
    expect(timeoutErr.status).toBe(504);
    expect(unavailableErr).toBeInstanceOf(TwilioError);
    expect(unavailableErr.status).toBe(502);
    expect(timeoutErr.status).not.toBe(unavailableErr.status);

    // Wave 4 askFirst approval and 413 payload-size mappings.
    expect(TwilioError.fromFailure(new VaultBrokerError('approval_denied', 'denied', 403))).toMatchObject({
      status: 403,
      message: expect.stringContaining('denied'),
    });
    expect(TwilioError.fromFailure(new VaultBrokerError('approval_rejected', 'rejected', 403))).toMatchObject({
      status: 403,
      message: expect.stringContaining('denied'),
    });
    expect(TwilioError.fromFailure(new VaultBrokerError('approval_expired', 'expired', 403))).toMatchObject({
      status: 403,
      message: expect.stringContaining('expired'),
    });
    expect(TwilioError.fromFailure(new VaultBrokerError('approval_not_pending', 'already expired', 409))).toMatchObject({
      status: 403,
      message: expect.stringContaining('expired'),
    });
    expect(TwilioError.fromFailure(new VaultBrokerError('approval_unavailable', 'unavailable', 403))).toMatchObject({
      status: 403,
      message: expect.stringContaining('unavailable'),
    });
    const invalidUpstream = TwilioError.fromFailure(
      new VaultBrokerError('invalid_upstream_response', `Unexpected Content-Type ${ fakeKeySid }`, 502),
    );
    expect(invalidUpstream.status).toBe(502);
    expect(invalidUpstream.message).not.toContain(fakeKeySid);
    const tooLarge = TwilioError.fromFailure(new VaultBrokerError('response_too_large', `Too big ${ fakeKeySid }`, 413));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.message).not.toContain(fakeKeySid);
  });
});

describe('Twilio Integrations Settings catalog and integration.yaml manifest', () => {
  // Story: Sulla Desktop Integrations Settings exposes Twilio with masked secret fields, text region input, and AC/SK/E.164 validation patterns
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 7)
  // Catches: rendering api_key_secret or auth_token as unmasked text fields, missing twilio.svg icon, or broken Account/API Key/E.164 validation regexes
  it('registers Twilio in nativeIntegrations with credentials authType, masked password secrets, text region, and valid AC/SK/E.164 patterns', () => {
    const twilio = nativeSlackIntegration.twilio;
    expect(twilio).toBeDefined();
    expect(nativeIntegrations.twilio).toBe(twilio);
    expect(twilio.id).toBe('twilio');
    expect(twilio.authType).toBe('credentials');
    expect(twilio.icon).toBe('twilio.svg');
    expect(twilio.category).toBe('Communication');

    const prop = (key: string) => twilio.properties?.find(field => field.key === key);

    expect(prop('api_key_secret')).toMatchObject({ type: 'password', required: false });
    expect(prop('auth_token')).toMatchObject({ type: 'password', required: false });
    expect(prop('region')).toMatchObject({ type: 'text', required: false });
    expect(prop('friendly_name')).toMatchObject({ type: 'text', required: false });

    const accountSidPattern = new RegExp(prop('account_sid')!.validation!.pattern!);
    expect(prop('account_sid')).toMatchObject({ type: 'text', required: true });
    expect(accountSidPattern.test(ALPHA_SID)).toBe(true);
    expect(accountSidPattern.test('ACshort')).toBe(false);
    expect(accountSidPattern.test(ALPHA_KEY_SID)).toBe(false);

    const apiKeySidPattern = new RegExp(prop('api_key_sid')!.validation!.pattern!);
    expect(prop('api_key_sid')).toMatchObject({ type: 'text', required: false });
    expect(apiKeySidPattern.test(ALPHA_KEY_SID)).toBe(true);
    expect(apiKeySidPattern.test('SKshort')).toBe(false);
    expect(apiKeySidPattern.test(ALPHA_SID)).toBe(false);

    const e164Pattern = new RegExp(prop('default_from_number')!.validation!.pattern!);
    expect(prop('default_from_number')).toMatchObject({ type: 'text', required: false });
    expect(e164Pattern.test('+15551234567')).toBe(true);
    expect(e164Pattern.test('15551234567')).toBe(false);
    expect(e164Pattern.test('+05551234567')).toBe(false);
  });

  // Story: Integrations Settings default_from_number E.164 validation matches Vault's 7-15 digit E.164 rule so saved values never fail Vault import
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Epic D, Criterion 7, Opus cleanup)
  // Catches: settings form accepting short <7-digit numbers like +123456 that Vault's TwilioCredentialFormat rejects on import
  it('keeps catalog default_from_number E.164 pattern in parity with Vault TwilioCredentialFormat 7-15 digit rule', () => {
    const twilio = nativeSlackIntegration.twilio;
    const rawPattern = twilio.properties?.find(field => field.key === 'default_from_number')?.validation?.pattern;
    expect(rawPattern).toBe('^\\+[1-9][0-9]{6,14}$');

    const catalogRegex = new RegExp(rawPattern!);
    const vaultFormat = new TwilioCredentialFormat();

    const validNumbers = [
      '+1234567',          // 7 digits (min E.164 boundary)
      '+15551110001',      // 11 digits (synthetic US number)
      '+155512345678901',  // 15 digits (max E.164 boundary)
    ];
    for (const num of validNumbers) {
      expect(catalogRegex.test(num), `catalog accepts ${ num }`).toBe(true);
      expect(vaultFormat.isPhoneNumber(num), `vault accepts ${ num }`).toBe(true);
    }

    const invalidNumbers = [
      '+123456',            // 6 digits (too short)
      '+12',                // 2 digits (too short)
      '+1555123456789012',  // 16 digits (too long)
      '15551110001',        // missing +
      '+05551110001',       // leading zero
      '+1555abc0001',       // non-digit characters
    ];
    for (const num of invalidNumbers) {
      expect(catalogRegex.test(num), `catalog rejects ${ num }`).toBe(false);
      expect(vaultFormat.isPhoneNumber(num), `vault rejects ${ num }`).toBe(false);
    }
  });

  // Story: resources/integrations/twilio/integration.yaml and twilio.svg provide a valid bundled integration manifest matching the settings catalog
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 7)
  // Catches: invalid YAML syntax, missing twilio.svg asset, or unmasked secret field types in the bundled integration manifest
  it('ships a valid resources/integrations/twilio/integration.yaml with masked secrets and twilio.svg asset', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../../../..');
    const yamlPath = resolve(repoRoot, 'resources/integrations/twilio/integration.yaml');
    const svgPath = resolve(repoRoot, 'resources/integrations/twilio/twilio.svg');

    expect(existsSync(yamlPath)).toBe(true);
    expect(existsSync(svgPath)).toBe(true);

    const parsed = yaml.parse(readFileSync(yamlPath, 'utf8')) as {
      apiVersion: string;
      kind: string;
      id: string;
      authType: string;
      icon: string;
      properties: Array<{ key: string; type: string; required: boolean; hint?: string; validation?: { pattern?: string } }>;
    };

    expect(parsed.apiVersion).toBe('sulla/v1');
    expect(parsed.kind).toBe('Integration');
    expect(parsed.id).toBe('twilio');
    expect(parsed.authType).toBe('credentials');
    expect(parsed.icon).toBe('twilio.svg');

    const byKey = new Map(parsed.properties.map(p => [p.key, p]));
    expect(byKey.get('account_sid')).toMatchObject({ type: 'text', required: true });
    expect(new RegExp(byKey.get('account_sid')!.validation!.pattern!).test(ALPHA_SID)).toBe(true);
    expect(byKey.get('api_key_sid')).toMatchObject({ type: 'text', required: false });
    expect(new RegExp(byKey.get('api_key_sid')!.validation!.pattern!).test(ALPHA_KEY_SID)).toBe(true);
    expect(byKey.get('api_key_secret')).toMatchObject({ type: 'password', required: false });
    expect(byKey.get('auth_token')).toMatchObject({ type: 'password', required: false });
    expect(byKey.get('region')).toMatchObject({ type: 'text', required: false });
    expect(byKey.get('default_from_number')).toMatchObject({ type: 'text', required: false });

    // Story (2026-12-19 · Remove Allowed-Callers Restriction): both integration.yaml and communication.ts omit voice_allowed_callers and keep voice_forward_to beside default_from_number with matching validation and fallback/restore hint.
    const yamlKeys = parsed.properties.map(p => p.key);
    const catalogKeys = (nativeSlackIntegration.twilio.properties ?? []).map(p => p.key);
    expect(yamlKeys).not.toContain('voice_allowed_callers');
    expect(catalogKeys).not.toContain('voice_allowed_callers');
    expect(yamlKeys.indexOf('voice_forward_to')).toBe(yamlKeys.indexOf('default_from_number') + 1);
    expect(catalogKeys.indexOf('voice_forward_to')).toBe(catalogKeys.indexOf('default_from_number') + 1);

    const catalogProp = (key: string) => nativeSlackIntegration.twilio.properties?.find(f => f.key === key);
    expect(byKey.get('voice_forward_to')).toMatchObject({ type: 'text', required: false });
    expect(catalogProp('voice_forward_to')).toMatchObject({ type: 'text', required: false });
    expect(byKey.get('voice_forward_to')!.validation?.pattern).toBe(catalogProp('voice_forward_to')!.validation?.pattern);
    expect(byKey.get('voice_forward_to')!.hint).toBe(catalogProp('voice_forward_to')!.hint);

    const forwardToRe = new RegExp(byKey.get('voice_forward_to')!.validation!.pattern!);
    const catalogForwardToRe = new RegExp(catalogProp('voice_forward_to')!.validation!.pattern!);
    for (const re of [forwardToRe, catalogForwardToRe]) {
      expect(re.test('+15550100100')).toBe(true);
      expect(re.test(' +15550100100 ')).toBe(true);
      expect(re.test('\t+15550100100\n')).toBe(true);
      expect(re.test('5550100100')).toBe(false);
      expect(re.test(' 5550100100 ')).toBe(false);
      expect(re.test('+15550100100,+15550100101')).toBe(false);
    }
  });
});
