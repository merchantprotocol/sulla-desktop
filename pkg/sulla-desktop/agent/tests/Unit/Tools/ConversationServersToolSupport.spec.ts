// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { AgentDmErrorCode } from '../../../../shared/conversationServerA2a';
import { ConversationServersToolSupport } from '../../../tools/conversation_servers/ConversationServersToolSupport';

// risk: permissions; denied owner/member/recipient requests must never look like successful sends.
// risk: data validation; invalid message lengths must be clearly rejected.
const newDmErrorCases: Array<{ code: AgentDmErrorCode; problem: string }> = [
  { code: 'not_owner', problem: 'only the DM\'s participants or their owners' },
  { code: 'not_member', problem: 'not a member of that organization or server' },
  { code: 'invalid_recipient', problem: 'not a valid agent for a direct message' },
  { code: 'body_length', problem: 'message must be 1 to 4000 characters long' },
];

describe('ConversationServersToolSupport', () => {
  it.each(newDmErrorCases)('explains the $code direct-message failure', ({ code, problem }) => {
    const response = new ConversationServersToolSupport({}).responseForCode(code);

    expect(response.successBoolean).toBe(false);
    expect(response.responseString).toMatch(/^Not sent:/);
    expect(response.responseString.toLowerCase()).toContain(problem.toLowerCase());
  });
});
