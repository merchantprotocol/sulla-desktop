// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  TWILIO_ALERT_LOG_LEVELS,
  TWILIO_CALL_UPDATE_STATUSES,
  TWILIO_CALLBACK_METHODS,
  TWILIO_DEADLINE_MS,
  TWILIO_EXTENDED_DEADLINE_MS,
  TWILIO_HTTP_METHODS,
  TWILIO_NUMBER_TYPES,
  TWILIO_RECORDING_FORMATS,
  TWILIO_SUBACCOUNT_STATUSES,
  TWILIO_USAGE_SUBRESOURCES,
  TwilioEndpoints,
} from '../../integrations/twilio/TwilioEndpoints';

import type { FieldSchema, InputSchemaDef, ToolOperation } from '../base';
import type { ToolManifest } from '../registry';
import type { ToolSideEffect } from '../toolPlacement';

const ACCOUNT_ID_FIELD: FieldSchema = Object.freeze({
  type:        'string',
  optional:    true,
  description: 'Twilio account slug in Vault (e.g. "production" or "main"). Defaults to the active account.',
});

const SUBACCOUNT_SID_FIELD: FieldSchema = Object.freeze({
  type:        'string',
  optional:    true,
  description: 'Optional Twilio subaccount SID (AC...) to target instead of the account\'s default Account SID.',
});

const PAGE_SIZE_FIELD: FieldSchema = Object.freeze({
  type:        'number',
  optional:    true,
  description: 'Maximum records per page (1–1000).',
});

const PAGE_URI_FIELD: FieldSchema = Object.freeze({
  type:        'string',
  optional:    true,
  description: 'Canonical relative Twilio v2010 next_page_uri path returned by a previous list response (never an absolute URL).',
});

// BaseTool's boolean parser coerces strings such as "true" and numbers such as 1.
// Keep confirm as raw input ('any') so only a true JSON boolean passes client and Vault checks.
const CONFIRM_FIELD: FieldSchema = Object.freeze({
  type:        'any',
  optional:    true,
  description: 'Must be raw JSON boolean true to authorize this destructive/chargeable action.',
});

const NUMBER_WEBHOOK_FIELDS: Readonly<InputSchemaDef> = Object.freeze({
  friendlyName:        { type: 'string', optional: true, description: 'Human-readable label for the phone number.' },
  voiceUrl:            { type: 'string', optional: true, description: 'Webhook URL Twilio requests for incoming voice calls.' },
  voiceMethod:         { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for voiceUrl (GET or POST).' },
  voiceFallbackUrl:    { type: 'string', optional: true, description: 'Fallback webhook URL Twilio requests if voiceUrl fails or times out.' },
  voiceFallbackMethod: { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for voiceFallbackUrl (GET or POST).' },
  smsUrl:              { type: 'string', optional: true, description: 'Webhook URL Twilio requests for incoming SMS/MMS.' },
  smsMethod:           { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for smsUrl (GET or POST).' },
  statusCallback:      { type: 'string', optional: true, description: 'Webhook URL for status callback events.' },
  voiceApplicationSid: { type: 'string', optional: true, description: 'TwiML Application SID (AP...) for incoming voice calls.' },
  smsApplicationSid:   { type: 'string', optional: true, description: 'TwiML Application SID (AP...) for incoming SMS/MMS.' },
});

const TWIML_APP_FIELDS: Readonly<InputSchemaDef> = Object.freeze({
  friendlyName:   { type: 'string', optional: true, description: 'Friendly name of the TwiML Application.' },
  voiceUrl:       { type: 'string', optional: true, description: 'Webhook URL for incoming voice calls.' },
  voiceMethod:    { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for voiceUrl (GET or POST).' },
  smsUrl:         { type: 'string', optional: true, description: 'Webhook URL for incoming SMS/MMS.' },
  smsMethod:      { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for smsUrl (GET or POST).' },
  statusCallback: { type: 'string', optional: true, description: 'Webhook URL for call status callbacks.' },
});

const loader = () => import('./TwilioWorker');

/** Builds the 32 Twilio tool manifests using template-literal names for bundled-tools parity compliance. */
export class TwilioToolManifestFactory {
  private readonly endpoints = new TwilioEndpoints();

  build(): ToolManifest[] {
    return [
      // Account Management (8)
      this.create(
        'get_config',
        'Read non-secret Twilio Vault account metadata (account SIDs, auth modes, default From numbers, and active account). Never returns secrets.',
        {},
        'read',
        'read',
      ),
      this.create(
        'get_account',
        this.describe('get_account'),
        { subaccountSid: SUBACCOUNT_SID_FIELD },
        'read',
        'read',
      ),
      this.create(
        'get_balance',
        this.describe('get_balance'),
        { subaccountSid: SUBACCOUNT_SID_FIELD },
        'read',
        'read',
      ),
      this.create(
        'list_subaccounts',
        this.describe('list_subaccounts'),
        {
          friendlyName: { type: 'string', optional: true, description: 'Filter subaccounts by exact FriendlyName.' },
          status:       { type: 'enum', enum: [...TWILIO_SUBACCOUNT_STATUSES], optional: true, description: 'Filter subaccounts by status.' },
          pageSize:     PAGE_SIZE_FIELD,
          pageUri:      PAGE_URI_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'create_subaccount',
        this.describe('create_subaccount'),
        {
          friendlyName: { type: 'string', optional: true, description: 'Friendly name for the new Twilio subaccount.' },
        },
        'create',
        'write',
      ),
      this.create(
        'update_subaccount',
        this.describe('update_subaccount'),
        {
          subaccountSid: { type: 'string', description: 'Twilio subaccount SID (AC...) to update.' },
          friendlyName:  { type: 'string', optional: true, description: 'Updated friendly name for the subaccount.' },
          status:        { type: 'enum', enum: [...TWILIO_SUBACCOUNT_STATUSES], optional: true, description: 'Target subaccount status. Setting status to closed is permanent and requires confirm: true.' },
        },
        'update',
        'irreversible',
        true,
      ),
      this.create(
        'list_usage',
        this.describe('list_usage'),
        {
          subresource:   { type: 'enum', enum: [...TWILIO_USAGE_SUBRESOURCES], optional: true, description: 'Optional Twilio usage aggregation subresource.' },
          category:      { type: 'string', optional: true, description: 'Optional Twilio usage category filter (e.g. sms-outbound, calls).' },
          startDate:     { type: 'string', optional: true, description: 'Start date filter in YYYY-MM-DD format.' },
          endDate:       { type: 'string', optional: true, description: 'End date filter in YYYY-MM-DD format.' },
          pageSize:      PAGE_SIZE_FIELD,
          pageUri:       PAGE_URI_FIELD,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
        false,
        TWILIO_EXTENDED_DEADLINE_MS,
      ),
      this.create(
        'list_alerts',
        this.describe('list_alerts'),
        {
          logLevel:  { type: 'enum', enum: [...TWILIO_ALERT_LOG_LEVELS], optional: true, description: 'Filter alerts by Monitor v1 log level: error, warning, notice, or debug.' },
          startDate: { type: 'string', optional: true, description: 'Filter alerts on or after this ISO-8601 date or UTC datetime (e.g. 2026-01-01 or 2026-01-01T00:00:00Z).' },
          endDate:   { type: 'string', optional: true, description: 'Filter alerts on or before this ISO-8601 date or UTC datetime (e.g. 2026-01-31 or 2026-01-31T23:59:59Z).' },
          pageSize:  PAGE_SIZE_FIELD,
          pageUrl:   { type: 'string', optional: true, description: 'Monitor v1 Alerts next_page_url or previous_page_url on the account\'s official monitor*.twilio.com/v1/Alerts host.' },
          pageToken: { type: 'string', optional: true, description: 'Opaque PageToken for Monitor v1 Alerts pagination.' },
        },
        'read',
        'read',
      ),

      // Phone Numbers (6)
      this.create(
        'list_numbers',
        this.describe('list_numbers'),
        {
          phoneNumber:   { type: 'string', optional: true, description: 'Filter by E.164 phone number or pattern.' },
          friendlyName:  { type: 'string', optional: true, description: 'Filter by friendly name.' },
          pageSize:      PAGE_SIZE_FIELD,
          pageUri:       PAGE_URI_FIELD,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'get_number',
        this.describe('get_number'),
        {
          phoneNumberSid: { type: 'string', description: 'Twilio IncomingPhoneNumber SID (PN...).' },
          subaccountSid:  SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'search_available_numbers',
        this.describe('search_available_numbers'),
        {
          isoCountry:    { type: 'string', optional: true, default: 'US', description: '2-letter uppercase ISO country code (default US).' },
          type:          { type: 'enum', enum: [...TWILIO_NUMBER_TYPES], optional: true, default: 'Local', description: 'Number type: Local, TollFree, or Mobile.' },
          areaCode:      { type: 'string', optional: true, description: 'Filter by area code.' },
          contains:      { type: 'string', optional: true, description: 'Digits or letters pattern (* wildcard supported).' },
          smsEnabled:    { type: 'boolean', optional: true, description: 'Require SMS capability.' },
          voiceEnabled:  { type: 'boolean', optional: true, description: 'Require Voice capability.' },
          mmsEnabled:    { type: 'boolean', optional: true, description: 'Require MMS capability.' },
          inRegion:      { type: 'string', optional: true, description: 'Filter by state/province code (e.g. CA).' },
          inLocality:    { type: 'string', optional: true, description: 'Filter by city/locality name.' },
          pageSize:      PAGE_SIZE_FIELD,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'buy_number',
        this.describe('buy_number'),
        {
          phoneNumber:   { type: 'string', optional: true, description: 'Specific E.164 phone number to purchase (supply phoneNumber or areaCode).' },
          areaCode:      { type: 'string', optional: true, description: 'Area code to purchase any available number in (supply phoneNumber or areaCode).' },
          ...NUMBER_WEBHOOK_FIELDS,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'create',
        'irreversible',
        true,
      ),
      this.create(
        'update_number',
        this.describe('update_number'),
        {
          phoneNumberSid: { type: 'string', description: 'Twilio IncomingPhoneNumber SID (PN...) to update.' },
          ...NUMBER_WEBHOOK_FIELDS,
          newAccountSid:  { type: 'string', optional: true, description: 'Target Account SID (AC...) to transfer this number to. Requires raw boolean confirm: true.' },
          subaccountSid:  SUBACCOUNT_SID_FIELD,
        },
        'update',
        'irreversible',
        true,
      ),
      this.create(
        'release_number',
        this.describe('release_number'),
        {
          phoneNumberSid: { type: 'string', description: 'Twilio IncomingPhoneNumber SID (PN...) to permanently release.' },
          subaccountSid:  SUBACCOUNT_SID_FIELD,
        },
        'delete',
        'irreversible',
        true,
      ),

      // Voice (10)
      this.create(
        'make_call',
        this.describe('make_call'),
        {
          to:                  { type: 'string', description: 'Destination E.164 phone number or SIP/Client URI.' },
          from:                { type: 'string', optional: true, description: 'Caller ID E.164 number. Defaults to the account\'s default_from_number.' },
          url:                 { type: 'string', optional: true, description: 'Webhook URL returning TwiML instructions (provide url, twiml, or applicationSid).' },
          twiml:               { type: 'string', optional: true, description: 'Inline TwiML XML instructions (provide url, twiml, or applicationSid).' },
          applicationSid:      { type: 'string', optional: true, description: 'TwiML Application SID (AP...) (provide url, twiml, or applicationSid).' },
          method:              { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for fetching url (GET or POST).' },
          statusCallback:      { type: 'string', optional: true, description: 'Webhook URL for call progress events.' },
          statusCallbackEvent: { type: 'any', optional: true, description: 'Status callback event name or array of event names (initiated, ringing, answered, completed).' },
          record:              { type: 'boolean', optional: true, description: 'Whether to record the call.' },
          machineDetection:    { type: 'string', optional: true, description: 'Answering machine detection mode (Enable or DetectMessageEnd).' },
          timeout:             { type: 'number', optional: true, description: 'Ring timeout in seconds (1–600).' },
          mode:                { type: 'enum', enum: ['one_way', 'interactive'], optional: true, description: "Call mode: 'one_way' (default standard Twilio url/twiml/applicationSid call) or 'interactive' (live two-way voice bridge call)." },
          threadId:            { type: 'string', optional: true, description: 'Chat thread ID to bind when mode is interactive (defaults to current thread).' },
          agentId:             { type: 'string', optional: true, description: 'Agent ID to use for new threads when mode is interactive.' },
          subaccountSid:       SUBACCOUNT_SID_FIELD,
        },
        'execute',
        'irreversible',
      ),
      this.create(
        'start_voice_bridge',
        'Start Sulla Desktop\'s live two-way Twilio phone call voice bridge (dedicated local tunnel, webhook fallback handling, and inbound caller routing). Authorized callers (voice_allowed_callers) and optional fallback forwarding (voice_forward_to) are read owner-only from Integrations -> Twilio and cannot be overridden via tool arguments. Outputs are strictly non-secret and never expose raw webhook/stream tokens or voiceUrl.',
        {
          accountSid:      { type: 'string', optional: true, description: 'Optional Twilio Account SID (AC...) to target.' },
          phoneNumberE164: { type: 'string', optional: true, description: 'Optional Twilio E.164 phone number to bind for live voice calls (defaults to the account\'s default_from_number in Integrations -> Twilio).' },
          threadId:        { type: 'string', optional: true, description: 'Optional Sulla chat thread ID to bind to voice calls (defaults to current thread).' },
          agentId:         { type: 'string', optional: true, description: 'Optional agent ID to use for new threads created by voice calls.' },
          voiceId:         { type: 'string', optional: true, description: 'Optional Kokoro TTS voice ID for spoken replies.' },
        },
        'execute',
        'write',
        false,
        TWILIO_EXTENDED_DEADLINE_MS,
      ),
      this.create(
        'stop_voice_bridge',
        'Stop the live Twilio voice bridge, terminate cloudflared, close active calls, and restore the number\'s pre-existing non-tunnel voiceUrl (or configured voice_forward_to Twimlet fallback).',
        {
          reason: { type: 'string', optional: true, description: 'Optional reason for stopping the live Twilio voice bridge.' },
        },
        'execute',
        'write',
      ),
      this.create(
        'voice_bridge_status',
        'Return the current non-secret status of the live Twilio voice bridge (running/state, active call, public host, verified fallback, and model readiness). Never exposes raw webhook/stream tokens or voiceUrl.',
        {},
        'read',
        'read',
      ),
      this.create(
        'start_voice_call',
        'Ensure the live Twilio voice bridge is running and place an outbound two-way voice call to an authorized caller in the Twilio account\'s voice_allowed_callers configured in Integrations -> Twilio (auto-selected when exactly one caller is configured; required when multiple callers are configured), connected to the bound Sulla chat thread. Never exposes raw webhook/stream tokens or voiceUrl.',
        {
          to:             { type: 'string', optional: true, description: 'Destination E.164 phone number; must be in the Twilio account\'s voice_allowed_callers in Integrations -> Twilio (auto-selected when exactly one caller is configured; required when multiple are configured).' },
          from:           { type: 'string', optional: true, description: 'Caller ID E.164 phone number (defaults to the bridge or account default_from_number).' },
          threadId:       { type: 'string', optional: true, description: 'Chat thread ID to bind to the live voice call (defaults to current thread).' },
          agentId:        { type: 'string', optional: true, description: 'Agent ID to use for new threads if needed.' },
          timeoutSeconds: { type: 'number', optional: true, description: 'Ring timeout in seconds (1–600).' },
          statusCallback: { type: 'string', optional: true, description: 'Optional webhook URL for Twilio call progress events.' },
        },
        'execute',
        'irreversible',
        false,
        TWILIO_EXTENDED_DEADLINE_MS,
      ),
      this.create(
        'list_calls',
        this.describe('list_calls'),
        {
          to:              { type: 'string', optional: true, description: 'Filter calls by destination number.' },
          from:            { type: 'string', optional: true, description: 'Filter calls by caller number.' },
          status:          { type: 'string', optional: true, description: 'Filter calls by status (queued, ringing, in-progress, completed, failed, busy, no-answer, canceled).' },
          startTimeAfter:  { type: 'string', optional: true, description: 'Filter calls started after YYYY-MM-DD or ISO timestamp (StartTime>).' },
          startTimeBefore: { type: 'string', optional: true, description: 'Filter calls started before YYYY-MM-DD or ISO timestamp (StartTime<).' },
          pageSize:        PAGE_SIZE_FIELD,
          pageUri:         PAGE_URI_FIELD,
          subaccountSid:   SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'get_call',
        this.describe('get_call'),
        {
          callSid:       { type: 'string', description: 'Twilio Call SID (CA...).' },
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'update_call',
        this.describe('update_call'),
        {
          callSid:       { type: 'string', description: 'Twilio Call SID (CA...) to update.' },
          status:        { type: 'enum', enum: [...TWILIO_CALL_UPDATE_STATUSES], optional: true, description: 'Set to canceled (queued/ringing) or completed (in-progress).' },
          url:           { type: 'string', optional: true, description: 'Redirect call to a TwiML webhook URL.' },
          twiml:         { type: 'string', optional: true, description: 'Redirect call using inline TwiML.' },
          method:        { type: 'enum', enum: [...TWILIO_CALLBACK_METHODS], optional: true, description: 'HTTP method for fetching url (GET or POST).' },
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'update',
        'write',
      ),
      this.create(
        'list_recordings',
        this.describe('list_recordings'),
        {
          callSid:           { type: 'string', optional: true, description: 'Filter recordings by Call SID (CA...).' },
          dateCreatedAfter:  { type: 'string', optional: true, description: 'Filter recordings created after YYYY-MM-DD (DateCreated>).' },
          dateCreatedBefore: { type: 'string', optional: true, description: 'Filter recordings created before YYYY-MM-DD (DateCreated<).' },
          pageSize:          PAGE_SIZE_FIELD,
          pageUri:           PAGE_URI_FIELD,
          subaccountSid:     SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'download_recording',
        this.describe('download_recording'),
        {
          recordingSid:  { type: 'string', description: 'Twilio Recording SID (RE...) to download.' },
          format:        { type: 'enum', enum: [...TWILIO_RECORDING_FORMATS], optional: true, default: 'mp3', description: 'Audio format to download: mp3 or wav (default mp3).' },
          outputPath:    { type: 'string', optional: true, description: 'Optional safe local file path to save the recording audio (tmp, /mnt/sulla-files, workspace, or non-hidden user home directory).' },
          includeBase64: { type: 'boolean', optional: true, description: 'Include base64 audio in the response (auto-included when outputPath is omitted and file is <= 5 MiB).' },
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
        false,
        TWILIO_EXTENDED_DEADLINE_MS,
      ),

      // Messaging (3)
      this.create(
        'send_message',
        this.describe('send_message'),
        {
          to:                  { type: 'string', description: 'Destination E.164 phone number (or whatsapp:+... address).' },
          from:                { type: 'string', optional: true, description: 'Sender E.164 phone number. Defaults to default_from_number when messagingServiceSid is omitted.' },
          messagingServiceSid: { type: 'string', optional: true, description: 'Twilio Messaging Service SID (MG...) to send from.' },
          body:                { type: 'string', optional: true, description: 'Text body of the SMS/MMS message.' },
          mediaUrl:            { type: 'any', optional: true, description: 'Single media URL string or array of up to 10 media URL strings for MMS.' },
          statusCallback:      { type: 'string', optional: true, description: 'Webhook URL for message delivery status updates.' },
          subaccountSid:       SUBACCOUNT_SID_FIELD,
        },
        'execute',
        'irreversible',
      ),
      this.create(
        'list_messages',
        this.describe('list_messages'),
        {
          to:             { type: 'string', optional: true, description: 'Filter messages by recipient number.' },
          from:           { type: 'string', optional: true, description: 'Filter messages by sender number.' },
          dateSentAfter:  { type: 'string', optional: true, description: 'Filter messages sent after YYYY-MM-DD or ISO timestamp (DateSent>).' },
          dateSentBefore: { type: 'string', optional: true, description: 'Filter messages sent before YYYY-MM-DD or ISO timestamp (DateSent<).' },
          pageSize:       PAGE_SIZE_FIELD,
          pageUri:        PAGE_URI_FIELD,
          subaccountSid:  SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'get_message',
        this.describe('get_message'),
        {
          messageSid:    { type: 'string', description: 'Twilio Message SID (SM... or MM...).' },
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),

      // TwiML & Messaging Services (4)
      this.create(
        'list_twiml_apps',
        this.describe('list_twiml_apps'),
        {
          friendlyName:  { type: 'string', optional: true, description: 'Filter TwiML Applications by friendly name.' },
          pageSize:      PAGE_SIZE_FIELD,
          pageUri:       PAGE_URI_FIELD,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'read',
        'read',
      ),
      this.create(
        'create_twiml_app',
        this.describe('create_twiml_app'),
        {
          ...TWIML_APP_FIELDS,
          subaccountSid: SUBACCOUNT_SID_FIELD,
        },
        'create',
        'write',
      ),
      this.create(
        'update_twiml_app',
        this.describe('update_twiml_app'),
        {
          applicationSid: { type: 'string', description: 'Twilio TwiML Application SID (AP...) to update.' },
          ...TWIML_APP_FIELDS,
          subaccountSid:  SUBACCOUNT_SID_FIELD,
        },
        'update',
        'write',
      ),
      this.create(
        'list_messaging_services',
        this.describe('list_messaging_services'),
        {
          pageSize:  PAGE_SIZE_FIELD,
          pageUrl:   { type: 'string', optional: true, description: 'Next page URL on the account\'s official messaging*.twilio.com/v1/Services host returned in meta.next_page_url.' },
          pageToken: { type: 'string', optional: true, description: 'Opaque PageToken for messaging.twilio.com pagination.' },
        },
        'read',
        'read',
      ),

      // Raw Escape Hatch (1)
      this.create(
        'raw_request',
        'Send a validated request to any official *.twilio.com API host using a canonical relative path. Supports GET/POST/PUT/PATCH/DELETE, form or JSON bodies (max 256 KiB), and safe custom headers. Destructive/chargeable actions require raw boolean confirm: true.',
        {
          path:         { type: 'string', description: 'Canonical relative Twilio API path starting with / (no hostname, no query string, no traversal).' },
          method:       { type: 'enum', enum: [...TWILIO_HTTP_METHODS], default: 'GET', optional: true, description: 'HTTP method (GET, POST, PUT, PATCH, DELETE). Defaults to GET.' },
          host:         { type: 'string', default: 'api.twilio.com', optional: true, description: 'Official *.twilio.com API hostname (including regional hosts such as api.ie1.twilio.com or messaging.au1.twilio.com). Defaults to api.twilio.com.' },
          query:        { type: 'object', optional: true, description: 'Flat URL query parameters (scalars or scalar arrays for repeated keys).' },
          body:         { type: 'object', optional: true, description: 'Request body for POST/PUT/PATCH requests (flat form parameters when bodyEncoding is "form", or JSON object when bodyEncoding is "json"; max 256 KiB).' },
          bodyEncoding: { type: 'enum', enum: ['form', 'json'], default: 'form', optional: true, description: 'Body encoding for POST/PUT/PATCH: "form" (application/x-www-form-urlencoded, default) or "json" (application/json).' },
          headers:      { type: 'object', optional: true, description: 'Optional safe non-security custom HTTP headers (e.g. Idempotency-Key, X-Twilio-Webhook-Enabled, Accept). Authorization, Cookie, Host, Content-Type, hop-by-hop, Proxy-*, and X-Forwarded-* headers are blocked.' },
        },
        'execute',
        'irreversible',
        true,
      ),
    ];
  }

  private describe(action: string): string {
    return this.endpoints.get(action)?.description ?? `Execute Twilio ${ action }.`;
  }

  private create(
    shortName: string,
    description: string,
    schemaDef: InputSchemaDef,
    operation: ToolOperation,
    sideEffect: ToolSideEffect,
    supportsConfirm = false,
    deadlineMs = TWILIO_DEADLINE_MS,
  ): ToolManifest {
    return {
      name:            `twilio_${ shortName }`,
      category:        'twilio',
      description,
      schemaDef:       {
        ...schemaDef,
        ...(supportsConfirm ? { confirm: CONFIRM_FIELD } : {}),
        accountId: ACCOUNT_ID_FIELD,
      },
      operationTypes:  [operation],
      executionTarget: 'desktop-local',
      placements:      ['desktop'],
      relayable:       true,
      credential:      { integration: 'twilio' },
      sideEffect,
      deadlineMs,
      loader,
    };
  }
}

export const twilioToolManifests: ToolManifest[] = new TwilioToolManifestFactory().build();
