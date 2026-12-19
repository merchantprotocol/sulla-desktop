// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Integration } from '../types';

export const nativeSlackIntegration: Record<string, Integration> = {
  slack: {
    id:                'slack',
    sort:              1,
    paid:              false,
    beta:              false,
    comingSoon:        false,
    name:              'Slack',
    description:       'Team collaboration platform that brings all your communication together. Enable SULLA to send notifications, share updates, and interact with team members through channels and direct messages.',
    category:          'Communication',
    icon:              'slack.svg',
    connected:         false,
    version:           '1.0.0',
    lastUpdated:       '2026-02-06 21:00:00',
    developer:         'Jonathon Byrdziak & Alan Carvalho',
    formGuide:         'Follow the installation guide below to create and configure your Slack app.',
    installationGuide: {
      title:       'Slack Bot Setup Guide',
      description: 'Create a custom Slack app for your personal workspace (5-7 minutes)',
      steps:       [
        {
          title:   'Create Slack App',
          content: `1. Go to https://api.slack.com/apps
2. Click "Create New App" → "From scratch"
3. Name your app and select your workspace
4. Click "Create App"`,
        },
        {
          title:   'Configure Bot Permissions',
          content: `1. In the left menu, go to "OAuth & Permissions"
2. Scroll to "Bot Token Scopes"
3. Click "Add an OAuth Scope" and add:
   • chat:write
   • files:write
   • channels:read
   • channels:history
   • groups:read
   • groups:history
   • im:read
   • im:history
   • mpim:read
   • mpim:history
   • reactions:write
   • users:read
   • users:read.email
4. Click "Save Changes"`,
        },
        {
          title:   'Install App to Workspace',
          content: `1. Scroll to top of "OAuth & Permissions" page
2. Click "Install to Workspace" (or "Reinstall" if updating)
3. Review permissions and click "Allow"
4. Copy the "Bot User OAuth Token" (starts with xoxb-)
5. Save this token as your "Bot Token" in Sulla`,
        },
        {
          title:   'Invite Bot to Channel',
          content: `1. Go to any Slack channel where you want the bot to work
2. Type: /invite @YourBotName
3. Or click the channel name → "Integrations" → "Add apps"
4. Find and add your bot to the channel`,
        },
      ],
      importantNotes: [
        'Keep the bot token secure - it provides access to your workspace',
        'The bot can only see messages in channels where it\'s been invited',
        'You must be a workspace admin to create custom apps',
      ],
    },
    guideLinks: [
      {
        title:       'Slack App Dashboard',
        description: 'Manage your Slack apps and configurations',
        url:         'https://api.slack.com/apps',
      },
      {
        title:       'Bot Token Documentation',
        description: 'Learn about Slack bot tokens and permissions',
        url:         'https://api.slack.com/authentication/basics',
      },
    ],
    media: [
      {
        type:    'youtube',
        url:     'EDATYbzYGiE',
        alt:     'Slack Platform Overview',
        caption: 'Watch how Slack transforms team communication and collaboration',
      },
      {
        type:    'image',
        url:     'slack-media-1.jpeg',
        alt:     'Slack Desktop Client',
        caption: 'Native Slack desktop application',
      },
      {
        type:    'image',
        url:     'slack-media-2.png',
        alt:     'Slack Integrations',
        caption: 'Slack integrations marketplace',
      },
    ],
    features: [
      {
        title:       'Channel Organization',
        description: 'Organize conversations by topic, project, or team with unlimited channels',
      },
      {
        title:       'Direct Messaging',
        description: 'One-on-one and group conversations with team members',
      },
      {
        title:       'File Sharing',
        description: 'Share documents, images, and integrate with cloud storage services',
      },
      {
        title:       'App Integrations',
        description: 'Connect thousands of apps for automated workflows and notifications',
      },
    ],
    properties: [
      {
        key:         'bot_token',
        title:       'Bot User OAuth Token',
        hint:        '',
        type:        'password',
        required:    true,
        placeholder: '',
      },
    ],
  },
  smtp: {
    id:                'smtp',
    sort:              19,
    paid:              false,
    beta:              false,
    comingSoon:        false,
    connected:         false,
    name:              'SMTP Email',
    description:       'Generic SMTP server for transactional + notification email.',
    category:          'Communication',
    icon:              'smtp.svg',
    version:           '1.0.0',
    lastUpdated:       '2026-04-21 00:00:00',
    developer:         'Sulla',
    authType:          'credentials',
    properties:        [
      {
        key:         'host',
        title:       'SMTP Host',
        hint:        '',
        type:        'text',
        required:    true,
        placeholder: 'smtp.postmarkapp.com',
      },
      {
        key:         'port',
        title:       'SMTP Port',
        hint:        '',
        type:        'text',
        required:    true,
        placeholder: '587',
      },
      {
        key:         'user',
        title:       'Username',
        hint:        '',
        type:        'text',
        required:    true,
        placeholder: '',
      },
      {
        key:         'password',
        title:       'Password',
        hint:        '',
        type:        'password',
        required:    true,
        placeholder: '',
      },
    ],
    installationGuide: {
      title:       'Configure SMTP',
      description: 'Point Sulla at any SMTP server to send email.',
      steps:       [
        {
          title:   'Host + Port',
          content: 'Get the SMTP endpoint from your provider (e.g. smtp.postmarkapp.com:587).',
        },
        {
          title:   'Credentials',
          content: 'Username and password for that endpoint. For API-based providers like Postmark, the username and password are both the server token.',
        },
      ],
    },
  },
  gmail: {
    id:              'gmail',
    sort:            2,
    paid:            false,
    beta:            false,
    comingSoon:      false,
    connected:       false,
    name:            'Gmail',
    description:     'Send, receive, and manage emails. Automate email workflows, parse incoming messages, and create drafts.',
    category:        'Communication',
    icon:            'gmail.svg',
    version:         '1.0.0',
    lastUpdated:     '2026-02-28',
    developer:       'Google',
    authType:        'oauth',
    oauthProviderId: 'google',
    formGuide:       'Create OAuth credentials in Google Cloud Console, then click "Connect with Google" below.',
    properties:      [
      {
        key:         'client_id',
        title:       'OAuth Client ID',
        hint:        'From Google Cloud Console → Credentials',
        type:        'text',
        required:    true,
        placeholder: 'xxxx.apps.googleusercontent.com',
      },
      {
        key:         'client_secret',
        title:       'OAuth Client Secret',
        hint:        'From Google Cloud Console → Credentials',
        type:        'password',
        required:    true,
        placeholder: '',
      },
    ],
  },
  discord: {
    id:          'discord',
    sort:        3,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Discord',
    description: 'Send messages, manage channels, and interact with community members on Discord servers.',
    category:    'Communication',
    icon:        'discord.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Discord',
  },
  telegram: {
    id:          'telegram',
    sort:        4,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Telegram',
    description: 'Send messages, manage bots, and automate Telegram channel and group interactions.',
    category:    'Communication',
    icon:        'telegram.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Telegram',
  },
  zoom: {
    id:          'zoom',
    sort:        5,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Zoom',
    description: 'Schedule and manage meetings, retrieve recordings, and automate video conferencing workflows.',
    category:    'Communication',
    icon:        'zoom.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Zoom',
  },
  microsoft_teams: {
    id:          'microsoft_teams',
    sort:        6,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Microsoft Teams',
    description: 'Send messages, manage channels, and automate team collaboration in Microsoft Teams.',
    category:    'Communication',
    icon:        'microsoft_teams.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Microsoft',
  },
  twilio: {
    id:                'twilio',
    sort:              7,
    paid:              true,
    beta:              false,
    comingSoon:        false,
    connected:         false,
    name:              'Twilio',
    description:       'Send SMS and MMS messages, place and manage voice calls, inspect recordings, and configure phone numbers across one or more Twilio accounts via the Twilio REST API.',
    category:          'Communication',
    icon:              'twilio.svg',
    version:           '1.0.0',
    lastUpdated:       '2026-12-17 00:00:00',
    developer:         'Twilio',
    authType:          'credentials',
    formGuide:         'Find your Account SID on the Twilio Console dashboard, then enter a Standard API Key SID + Secret (recommended) or your Auth Token.',
    installationGuide: {
      title:       'Twilio Account Setup Guide',
      description: 'Connect a Twilio account using a Standard API Key (recommended) or Auth Token (2-3 minutes)',
      steps:       [
        {
          title:   'Find Your Account SID',
          content: `1. Sign in to https://console.twilio.com
2. Open the main dashboard for the account or subaccount you want to connect
3. Copy the "Account SID" (34 characters, starts with AC)`,
        },
        {
          title:   'Create a Standard API Key (Recommended)',
          content: `1. In Twilio Console, open Account → API keys & tokens
2. Click "Create API key"
3. Choose Region "United States (US1)" and Key type "Standard" (or "Main" to manage subaccounts)
4. Copy both the API Key SID (starts with SK) and API Key Secret (shown only once)
5. Alternatively, leave API Key fields blank and supply your account Auth Token instead`,
        },
        {
          title:   'Set a Default From Number (Optional)',
          content: `1. Go to Phone Numbers → Manage → Active numbers
2. Copy the phone number in E.164 format (e.g. +15551234567)
3. Enter it as your Default From Number so calls and SMS/MMS have a default sender`,
        },
        {
          title:   'Manage Multiple Accounts',
          content: `1. Use a clear Account Label (such as "production" or "main") for each Twilio account
2. Switch the default account at any time from the "Your accounts" section
3. When updating an existing account, leave API Key Secret and Auth Token blank to keep saved secrets`,
        },
      ],
      importantNotes: [
        'Standard API Keys are recommended over the account Auth Token because they take precedence and can be rotated or revoked independently',
        'API Key Secret and Auth Token are stored masked in Sulla Vault and are hidden from agents under autofill and metadata access',
        'Leave API Key Secret and Auth Token blank when updating an existing account to preserve the currently stored secrets',
      ],
    },
    guideLinks: [
      {
        title:       'Twilio Console',
        description: 'Manage your Twilio accounts, phone numbers, API keys, and logs',
        url:         'https://console.twilio.com',
      },
      {
        title:       'Twilio API Keys Documentation',
        description: 'Learn how to create and manage Standard API Keys for Twilio REST API authentication',
        url:         'https://www.twilio.com/docs/iam/api-keys',
      },
    ],
    features: [
      {
        title:       'SMS & MMS Messaging',
        description: 'Send, search, and inspect SMS and MMS messages across your Twilio phone numbers',
      },
      {
        title:       'Programmable Voice',
        description: 'Place outbound calls, review call logs, and retrieve call recordings via the Twilio API',
      },
      {
        title:       'Phone Number Management',
        description: 'Inspect active Twilio numbers and configure a default E.164 sender per account',
      },
      {
        title:       'Multi-Account Vault Security',
        description: 'Connect multiple Twilio accounts with masked secrets and per-account active selection',
      },
    ],
    properties: [
      {
        key:         'account_sid',
        title:       'Account SID',
        hint:        '34-character Twilio Account SID from the Console dashboard (starts with AC).',
        type:        'text',
        required:    true,
        placeholder: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        validation:  {
          pattern: '^AC[0-9a-fA-F]{32}$',
        },
      },
      {
        key:         'api_key_sid',
        title:       'API Key SID',
        hint:        'Recommended. Standard API Key SID (starts with SK); takes precedence over Auth Token when paired with API Key Secret.',
        type:        'text',
        required:    false,
        placeholder: 'SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        validation:  {
          pattern: '^SK[0-9a-fA-F]{32}$',
        },
      },
      {
        key:         'api_key_secret',
        title:       'API Key Secret',
        hint:        'Masked secret paired with API Key SID. Leave blank when updating an existing account to keep the saved secret.',
        type:        'password',
        required:    false,
        placeholder: '',
      },
      {
        key:         'auth_token',
        title:       'Auth Token',
        hint:        'Optional fallback if not using an API Key. Masked secret; leave blank when updating an existing account to keep the saved token.',
        type:        'password',
        required:    false,
        placeholder: '',
      },
      {
        key:         'default_from_number',
        title:       'Default From Number',
        hint:        'Default E.164 Twilio phone number for outbound calls and SMS/MMS (e.g. +15551234567).',
        type:        'text',
        required:    false,
        placeholder: '+15551234567',
        validation:  {
          pattern: '^\\+[1-9][0-9]{6,14}$',
        },
      },
      {
        key:         'voice_allowed_callers',
        title:       'Allowed Voice Callers',
        hint:        'Only these E.164 phone numbers are authorized for live two-way voice calls with Sulla (comma-separated, up to 25; owner-only Vault config that agents cannot widen or override). Leave blank to disallow live voice callers.',
        type:        'text',
        required:    false,
        placeholder: '+15550100100,+15550100101',
        validation:  {
          pattern: '^\\s*\\+[1-9][0-9]{6,14}(?:\\s*,\\s*\\+[1-9][0-9]{6,14})*\\s*$',
        },
      },
      {
        key:         'voice_forward_to',
        title:       'Voice Fallback Forward Number',
        hint:        'Optional E.164 fallback forwarding phone number. Non-allowed inbound callers forward here and Twilio voiceFallbackUrl uses it as a safety net (leave blank to preserve the Twilio number\'s existing webhook).',
        type:        'text',
        required:    false,
        placeholder: '+15550100100',
        validation:  {
          pattern: '^\\s*\\+[1-9][0-9]{6,14}\\s*$',
        },
      },
      {
        key:         'friendly_name',
        title:       'Friendly Name',
        hint:        'Optional friendly display name for this Twilio account or subaccount.',
        type:        'text',
        required:    false,
        placeholder: 'Production',
      },
      {
        key:         'region',
        title:       'Region',
        hint:        'Twilio API region (defaults to us1; only us1 is supported in v1).',
        type:        'text',
        required:    false,
        placeholder: 'us1',
      },
    ],
  },
  whatsapp: {
    id:          'whatsapp',
    sort:        8,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'WhatsApp Business',
    description: 'Send and receive WhatsApp messages, manage templates, and automate customer conversations.',
    category:    'Communication',
    icon:        'whatsapp.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Meta',
  },
  sendgrid_email: {
    id:          'sendgrid_email',
    sort:        9,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'SendGrid Email',
    description: 'Send transactional emails, manage contacts, and track delivery and engagement.',
    category:    'Communication',
    icon:        'sendgrid_email.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Twilio',
  },
  microsoft_outlook: {
    id:          'microsoft_outlook',
    sort:        10,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Microsoft Outlook',
    description: 'Send and manage emails, calendar events, and contacts via the Microsoft Graph API.',
    category:    'Communication',
    icon:        'microsoft_outlook.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Microsoft',
  },
  vonage: {
    id:          'vonage',
    sort:        11,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Vonage',
    description: 'Send SMS, voice, and video communications via the Vonage APIs.',
    category:    'Communication',
    icon:        'vonage.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Vonage',
  },
  signal: {
    id:          'signal',
    sort:        12,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Signal',
    description: 'Send encrypted messages and automate secure messaging workflows.',
    category:    'Communication',
    icon:        'signal.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Signal Foundation',
  },
  google_meet: {
    id:          'google_meet',
    sort:        13,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Google Meet',
    description: 'Schedule and manage video meetings via the Google Calendar and Meet APIs.',
    category:    'Communication',
    icon:        'google_meet.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Google',
  },
  webex: {
    id:          'webex',
    sort:        14,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Webex',
    description: 'Schedule meetings, send messages, and manage rooms in Cisco Webex.',
    category:    'Communication',
    icon:        'webex.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Cisco',
  },
  mattermost: {
    id:          'mattermost',
    sort:        15,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Mattermost',
    description: 'Send messages, manage channels, and automate workflows on self-hosted Mattermost.',
    category:    'Communication',
    icon:        'mattermost.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Mattermost',
  },
  rocket_chat: {
    id:          'rocket_chat',
    sort:        16,
    paid:        false,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Rocket.Chat',
    description: 'Send messages, manage channels, and integrate bots on Rocket.Chat servers.',
    category:    'Communication',
    icon:        'rocket_chat.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Rocket.Chat',
  },
  messagebird: {
    id:          'messagebird',
    sort:        17,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'MessageBird',
    description: 'Send SMS, WhatsApp, and voice messages via the MessageBird omnichannel API.',
    category:    'Communication',
    icon:        'messagebird.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'MessageBird',
  },
  pushover: {
    id:          'pushover',
    sort:        18,
    paid:        true,
    beta:        false,
    comingSoon:  false,
    connected:   false,
    name:        'Pushover',
    description: 'Send real-time push notifications to mobile and desktop devices.',
    category:    'Communication',
    icon:        'pushover.svg',
    version:     '1.0.0',
    lastUpdated: '2026-02-28',
    developer:   'Pushover',
  },
};
