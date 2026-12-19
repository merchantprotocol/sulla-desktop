// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  TwilioVoiceDefaults,
  type TwilioVoiceCallDirection,
} from '../TwilioVoiceTypes';

export interface BuildConnectStreamInput {
  streamWssUrl: string;
  callSid: string;
  direction: TwilioVoiceCallDirection;
  customParameters?: Record<string, string>;
}

/**
 * Generates strictly XML-escaped TwiML responses for Twilio Voice webhooks.
 * Validates all interpolated URLs, SIDs, E.164 numbers, and timeouts before
 * rendering XML.
 */
export class TwilioVoiceTwimlBuilder {
  private static readonly CALL_SID_RE = /^CA[0-9a-fA-F]{32}$/;
  private static readonly E164_RE = /^\+[1-9]\d{6,14}$/;
  private static readonly MIN_TIMEOUT_SECONDS = 1;
  private static readonly MAX_TIMEOUT_SECONDS = 600;

  escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  buildConnectStream(input: BuildConnectStreamInput): string {
    if (typeof input.streamWssUrl !== 'string' || !input.streamWssUrl.startsWith('wss://')) {
      throw new Error('streamWssUrl must start with wss://');
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.streamWssUrl);
    } catch {
      throw new Error('streamWssUrl must be a valid WSS URL');
    }
    if (parsedUrl.protocol !== 'wss:' || !parsedUrl.hostname) {
      throw new Error('streamWssUrl must use the wss: protocol with a valid host');
    }

    if (typeof input.callSid !== 'string' || !TwilioVoiceTwimlBuilder.CALL_SID_RE.test(input.callSid)) {
      throw new Error('callSid must be a valid Twilio CallSid');
    }

    if (input.direction !== 'inbound' && input.direction !== 'outbound') {
      throw new Error('direction must be inbound or outbound');
    }

    const parameterEntries: [string, string][] = [
      ['callSid', input.callSid],
      ['direction', input.direction],
    ];

    if (input.customParameters) {
      const sortedCustomKeys = Object.keys(input.customParameters).sort();
      for (const key of sortedCustomKeys) {
        if (!key || key === 'callSid' || key === 'direction') {
          continue;
        }
        const rawValue = input.customParameters[key];
        if (typeof rawValue === 'string') {
          parameterEntries.push([key, rawValue]);
        }
      }
    }

    const parametersXml = parameterEntries
      .map(([name, value]) => `<Parameter name="${ this.escapeXml(name) }" value="${ this.escapeXml(value) }"/>`)
      .join('');

    return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${ this.escapeXml(input.streamWssUrl) }">${ parametersXml }</Stream></Connect></Response>`;
  }

  buildForwardDial(
    targetE164: string,
    timeoutSeconds: number = TwilioVoiceDefaults.DEFAULT_FORWARD_TIMEOUT_SECONDS,
  ): string {
    if (typeof targetE164 !== 'string' || !TwilioVoiceTwimlBuilder.E164_RE.test(targetE164)) {
      throw new Error('targetE164 must be a valid E.164 phone number');
    }

    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < TwilioVoiceTwimlBuilder.MIN_TIMEOUT_SECONDS ||
      timeoutSeconds > TwilioVoiceTwimlBuilder.MAX_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `timeoutSeconds must be an integer between ${ TwilioVoiceTwimlBuilder.MIN_TIMEOUT_SECONDS } and ${ TwilioVoiceTwimlBuilder.MAX_TIMEOUT_SECONDS }`,
      );
    }

    return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="${ timeoutSeconds }">${ this.escapeXml(targetE164) }</Dial></Response>`;
  }
}
