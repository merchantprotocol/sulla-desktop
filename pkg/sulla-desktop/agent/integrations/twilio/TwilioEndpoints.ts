// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const TWILIO_OPERATION = 'twilio.api';
export const TWILIO_DEADLINE_MS = 15_000;
export const TWILIO_DEFAULT_HOST = 'api.twilio.com';
export const TWILIO_ALLOWED_HOSTS = Object.freeze([
  'api.twilio.com',
  'messaging.twilio.com',
  'voice.twilio.com',
  'trusthub.twilio.com',
  'lookups.twilio.com',
] as const);
export type TwilioAllowedHost = typeof TWILIO_ALLOWED_HOSTS[number];

export const TWILIO_HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'DELETE'] as const);
export type TwilioHttpMethod = typeof TWILIO_HTTP_METHODS[number];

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

export const TWILIO_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const TWILIO_ACTION_PATTERN = /^[a-z_]{1,64}$/;
export const TWILIO_ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;
export const TWILIO_API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/;
export const TWILIO_PHONE_NUMBER_SID_PATTERN = /^PN[0-9a-fA-F]{32}$/;
export const TWILIO_CALL_SID_PATTERN = /^CA[0-9a-fA-F]{32}$/;
export const TWILIO_MESSAGE_SID_PATTERN = /^(?:SM|MM)[0-9a-fA-F]{32}$/;
export const TWILIO_APPLICATION_SID_PATTERN = /^AP[0-9a-fA-F]{32}$/;
export const TWILIO_MESSAGING_SERVICE_SID_PATTERN = /^MG[0-9a-fA-F]{32}$/;
export const TWILIO_ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/;

export interface TwilioEndpointDefinition {
  readonly action:             string;
  readonly description:        string;
  readonly method:             TwilioHttpMethod;
  readonly host:               TwilioAllowedHost;
  readonly scope:              'account' | 'root' | 'v1';
  readonly subaccountManaged?: boolean;
  readonly requiresConfirm?:   boolean;
  readonly conditionalConfirm?: boolean;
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
  }),
  list_alerts: Object.freeze({
    action:      'list_alerts',
    description: 'List Twilio error and warning notifications on api.twilio.com (v2010 Notifications).',
    method:      'GET',
    host:        'api.twilio.com',
    scope:       'account',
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
  static readonly DEFAULT_HOST: TwilioAllowedHost = TWILIO_DEFAULT_HOST;
  static readonly ALLOWED_HOSTS = TWILIO_ALLOWED_HOSTS;
  static readonly ENDPOINTS = ENDPOINT_ENTRIES;

  get(name: string): TwilioEndpointDefinition | undefined {
    return Object.hasOwn(TwilioEndpoints.ENDPOINTS, name) ? TwilioEndpoints.ENDPOINTS[name] : undefined;
  }

  isAllowedHost(host: string): host is TwilioAllowedHost {
    return (TwilioEndpoints.ALLOWED_HOSTS as readonly string[]).includes(host);
  }

  accountBasePath(accountSid: string): string {
    return `/2010-04-01/Accounts/${ accountSid }`;
  }

  all(): Readonly<Record<string, TwilioEndpointDefinition>> {
    return TwilioEndpoints.ENDPOINTS;
  }
}
