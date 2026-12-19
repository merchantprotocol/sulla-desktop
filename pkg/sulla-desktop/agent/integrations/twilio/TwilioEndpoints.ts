// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const TWILIO_OPERATION = 'twilio.api';
export const TWILIO_DEADLINE_MS = 30_000;
export const TWILIO_EXTENDED_DEADLINE_MS = 60_000;
export const TWILIO_MAX_BODY_BYTES = 256 * 1024;
export const TWILIO_MAX_RECORDING_BYTES = 25 * 1024 * 1024;
export const TWILIO_INLINE_BASE64_MAX_BYTES = 5 * 1024 * 1024;
export const TWILIO_DEFAULT_HOST = 'api.twilio.com';
export const TWILIO_ALLOWED_HOSTS = Object.freeze([
  'api.twilio.com',
  'messaging.twilio.com',
  'monitor.twilio.com',
  'voice.twilio.com',
  'trusthub.twilio.com',
  'lookups.twilio.com',
] as const);
export type TwilioAllowedHost = `${ string }.twilio.com`;

export const TWILIO_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2}\d)?\.twilio\.com$/;
export const TWILIO_SERVICE_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const TWILIO_REGION_PATTERN = /^[a-z]{2}\d$/;

export const TWILIO_HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const);
export type TwilioHttpMethod = typeof TWILIO_HTTP_METHODS[number];

export const TWILIO_RECORDING_FORMATS = Object.freeze(['mp3', 'wav'] as const);
export type TwilioRecordingFormat = typeof TWILIO_RECORDING_FORMATS[number];

export const TWILIO_EXTENDED_DEADLINE_ACTIONS = Object.freeze([
  'list_usage',
  'download_recording',
  'start_voice_bridge',
  'start_voice_call',
] as const);

export const TWILIO_NUMBER_TYPES = Object.freeze(['Local', 'TollFree', 'Mobile'] as const);
export type TwilioNumberType = typeof TWILIO_NUMBER_TYPES[number];

export const TWILIO_USAGE_SUBRESOURCES = Object.freeze([
  'Daily',
  'Monthly',
  'Yearly',
  'AllTime',
  'Today',
  'Yesterday',
  'ThisMonth',
  'LastMonth',
] as const);
export type TwilioUsageSubresource = typeof TWILIO_USAGE_SUBRESOURCES[number];

export const TWILIO_SUBACCOUNT_STATUSES = Object.freeze(['active', 'suspended', 'closed'] as const);
export const TWILIO_CALL_UPDATE_STATUSES = Object.freeze(['canceled', 'completed'] as const);
export const TWILIO_CALLBACK_METHODS = Object.freeze(['GET', 'POST'] as const);
export const TWILIO_ALERT_LOG_LEVELS = Object.freeze(['error', 'warning', 'notice', 'debug'] as const);
export type TwilioAlertLogLevel = typeof TWILIO_ALERT_LOG_LEVELS[number];

export const TWILIO_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const TWILIO_ACTION_PATTERN = /^[a-z_]{1,64}$/;
export const TWILIO_ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;
export const TWILIO_API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/;
export const TWILIO_PHONE_NUMBER_SID_PATTERN = /^PN[0-9a-fA-F]{32}$/;
export const TWILIO_CALL_SID_PATTERN = /^CA[0-9a-fA-F]{32}$/;
export const TWILIO_MESSAGE_SID_PATTERN = /^(?:SM|MM)[0-9a-fA-F]{32}$/;
export const TWILIO_APPLICATION_SID_PATTERN = /^AP[0-9a-fA-F]{32}$/;
export const TWILIO_MESSAGING_SERVICE_SID_PATTERN = /^MG[0-9a-fA-F]{32}$/;
export const TWILIO_RECORDING_SID_PATTERN = /^RE[0-9a-fA-F]{32}$/;
export const TWILIO_ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/;

export interface TwilioEndpointDefinition {
  readonly action:              string;
  readonly description:         string;
  readonly method:              TwilioHttpMethod;
  readonly host:                TwilioAllowedHost;
  readonly scope:               'account' | 'root' | 'v1';
  readonly subaccountManaged?:  boolean;
  readonly requiresConfirm?:    boolean;
  readonly conditionalConfirm?: boolean;
  readonly deadlineMs?:         number;
}

const ENDPOINT_ENTRIES: Readonly<Record<string, TwilioEndpointDefinition>> = Object.freeze({
  get_account: Object.freeze({
    action:      'get_account',
    description: 'Fetch Twilio account details (status, friendly name, type) for the active or target account.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  get_balance: Object.freeze({
    action:      'get_balance',
    description: 'Read the current balance and currency for a Twilio account or subaccount.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_subaccounts: Object.freeze({
    action:            'list_subaccounts',
    description:       'List Twilio accounts and subaccounts visible to the saved credential.',
    method:            'GET',
    host:              'api.twilio.com',
    scope:             'root',
    subaccountManaged: true,
  }),
  create_subaccount: Object.freeze({
    action:            'create_subaccount',
    description:       'Create a new Twilio subaccount under the main account.',
    method:            'POST',
    host:              'api.twilio.com',
    scope:             'root',
    subaccountManaged: true,
  }),
  update_subaccount: Object.freeze({
    action:             'update_subaccount',
    description:        'Update a Twilio subaccount friendly name or status (active, suspended, or closed). Closing requires raw boolean confirm: true.',
    method:             'POST',
    host:               'api.twilio.com',
    scope:              'root',
    subaccountManaged:  true,
    conditionalConfirm: true,
  }),
  list_usage: Object.freeze({
    action:      'list_usage',
    description: 'List Twilio usage records across all time or a specific aggregation subresource (Daily, Monthly, Today, etc.).',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
    deadlineMs:  TWILIO_EXTENDED_DEADLINE_MS,
  }),
  list_alerts: Object.freeze({
    action:      'list_alerts',
    description: 'List Twilio Monitor v1 Alerts on monitor.twilio.com/v1/Alerts with optional log level, date range, and pagination filters.',
    method:      'GET',
    host:        'monitor.twilio.com',
    scope:       'v1',
  }),
  list_numbers: Object.freeze({
    action:      'list_numbers',
    description: 'List incoming phone numbers owned by a Twilio account.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  get_number: Object.freeze({
    action:      'get_number',
    description: 'Fetch configuration details for a single Twilio incoming phone number (PN...).',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  search_available_numbers: Object.freeze({
    action:      'search_available_numbers',
    description: 'Search available Local, TollFree, or Mobile phone numbers for purchase by country and filters.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  buy_number: Object.freeze({
    action:          'buy_number',
    description:     'Purchase and provision a Twilio phone number (chargeable). Requires raw boolean confirm: true.',
    method:          'POST',
    host:            'api.twilio.com',
    scope:           'account',
    requiresConfirm: true,
  }),
  update_number: Object.freeze({
    action:             'update_number',
    description:        'Update webhook URLs, TwiML apps, friendly name, or transfer a phone number to newAccountSid (transfer requires raw boolean confirm: true).',
    method:             'POST',
    host:               'api.twilio.com',
    scope:              'account',
    conditionalConfirm: true,
  }),
  release_number: Object.freeze({
    action:          'release_number',
    description:     'Permanently release (delete) a Twilio phone number. Requires raw boolean confirm: true.',
    method:          'DELETE',
    host:            'api.twilio.com',
    scope:           'account',
    requiresConfirm: true,
  }),
  make_call: Object.freeze({
    action:      'make_call',
    description: 'Initiate an outbound voice call using a TwiML URL, inline TwiML, or TwiML Application SID.',
    method:      'POST',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_calls: Object.freeze({
    action:      'list_calls',
    description: 'List voice calls for a Twilio account with optional status, participant, and time filters.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  get_call: Object.freeze({
    action:      'get_call',
    description: 'Fetch details for a single Twilio voice call (CA...).',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  update_call: Object.freeze({
    action:      'update_call',
    description: 'Cancel, complete, or redirect an in-progress Twilio voice call.',
    method:      'POST',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_recordings: Object.freeze({
    action:      'list_recordings',
    description: 'List voice recordings for a Twilio account, optionally filtered by callSid or creation date.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  download_recording: Object.freeze({
    action:      'download_recording',
    description: 'Download a Twilio voice recording (RE...) in mp3 or wav format via Vault, saving the audio locally and returning verified file metadata.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
    deadlineMs:  TWILIO_EXTENDED_DEADLINE_MS,
  }),
  send_message: Object.freeze({
    action:      'send_message',
    description: 'Send an SMS or MMS message via Twilio. Defaults From to the account default_from_number when messagingServiceSid is omitted.',
    method:      'POST',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_messages: Object.freeze({
    action:      'list_messages',
    description: 'List SMS/MMS messages for a Twilio account with optional recipient, sender, and date filters.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  get_message: Object.freeze({
    action:      'get_message',
    description: 'Fetch details for a single Twilio message (SM... or MM...).',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_twiml_apps: Object.freeze({
    action:      'list_twiml_apps',
    description: 'List TwiML Applications configured on a Twilio account.',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  create_twiml_app: Object.freeze({
    action:      'create_twiml_app',
    description: 'Create a TwiML Application on a Twilio account.',
    method:      'POST',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  update_twiml_app: Object.freeze({
    action:      'update_twiml_app',
    description: 'Update an existing TwiML Application (AP...) on a Twilio account.',
    method:      'POST',
    host:        'api.twilio.com',
    scope:       'account',
  }),
  list_messaging_services: Object.freeze({
    action:      'list_messaging_services',
    description: 'List Twilio Messaging Services on messaging.twilio.com (v1 Services).',
    method:      'GET',
    host:        'messaging.twilio.com',
    scope:       'v1',
  }),
});

export const twilioEndpoints: Readonly<Record<string, TwilioEndpointDefinition>> = ENDPOINT_ENTRIES;

/** Read-only catalog of Twilio endpoints, hosts, and canonical identifier rules. */
export class TwilioEndpoints {
  static readonly OPERATION = TWILIO_OPERATION;
  static readonly DEADLINE_MS = TWILIO_DEADLINE_MS;
  static readonly EXTENDED_DEADLINE_MS = TWILIO_EXTENDED_DEADLINE_MS;
  static readonly DEFAULT_HOST: TwilioAllowedHost = TWILIO_DEFAULT_HOST;
  static readonly ALLOWED_HOSTS = TWILIO_ALLOWED_HOSTS;
  static readonly ALERT_LOG_LEVELS = TWILIO_ALERT_LOG_LEVELS;
  static readonly HOST_PATTERN = TWILIO_HOST_PATTERN;
  static readonly REGION_PATTERN = TWILIO_REGION_PATTERN;
  static readonly RECORDING_SID_PATTERN = TWILIO_RECORDING_SID_PATTERN;
  static readonly ENDPOINTS = ENDPOINT_ENTRIES;

  static isAllowedHost(host: string): host is TwilioAllowedHost {
    return typeof host === 'string' && host.length <= 253 && TWILIO_HOST_PATTERN.test(host);
  }

  static regionalHost(service: string, region?: string): TwilioAllowedHost {
    const normalizedService = typeof service === 'string' ? service.trim().toLowerCase() : '';
    if (!TWILIO_SERVICE_LABEL_PATTERN.test(normalizedService)) {
      throw new RangeError('Invalid Twilio API service hostname label.');
    }
    const normalizedRegion = typeof region === 'string' ? region.trim().toLowerCase() : '';
    if (!normalizedRegion || normalizedRegion === 'us1') {
      return `${ normalizedService }.twilio.com` as TwilioAllowedHost;
    }
    if (!TWILIO_REGION_PATTERN.test(normalizedRegion)) {
      throw new RangeError('Invalid Twilio region code (expected two lowercase letters followed by one digit, e.g. us1, ie1, au1).');
    }
    return `${ normalizedService }.${ normalizedRegion }.twilio.com` as TwilioAllowedHost;
  }

  static deadlineMsFor(action: string): number {
    const normalized = typeof action === 'string' ? action.replace(/^twilio_/, '') : '';
    if ((TWILIO_EXTENDED_DEADLINE_ACTIONS as readonly string[]).includes(normalized)) {
      return TWILIO_EXTENDED_DEADLINE_MS;
    }
    const entry = Object.hasOwn(TwilioEndpoints.ENDPOINTS, normalized) ? TwilioEndpoints.ENDPOINTS[normalized] : undefined;
    return entry?.deadlineMs ?? TWILIO_DEADLINE_MS;
  }

  get(name: string): TwilioEndpointDefinition | undefined {
    return Object.hasOwn(TwilioEndpoints.ENDPOINTS, name) ? TwilioEndpoints.ENDPOINTS[name] : undefined;
  }

  isAllowedHost(host: string): host is TwilioAllowedHost {
    return TwilioEndpoints.isAllowedHost(host);
  }

  regionalHost(service: string, region?: string): TwilioAllowedHost {
    return TwilioEndpoints.regionalHost(service, region);
  }

  deadlineMsFor(action: string): number {
    return TwilioEndpoints.deadlineMsFor(action);
  }

  accountBasePath(accountSid: string): string {
    return `/2010-04-01/Accounts/${ accountSid }`;
  }

  all(): Readonly<Record<string, TwilioEndpointDefinition>> {
    return TwilioEndpoints.ENDPOINTS;
  }
}

export const regionalHost = (service: string, region?: string): TwilioAllowedHost =>
  TwilioEndpoints.regionalHost(service, region);
