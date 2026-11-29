// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { SullaCloudDesktopRoutePolicy } from '../../../../../services/sulla-vault/src/localAuthority/SullaCloudDesktopRoutePolicy';

const root = process.cwd();
const mainRoot = path.join(root, 'pkg/sulla-desktop/main');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(fullPath) : /\.tsx?$/.test(entry.name) ? [fullPath] : [];
  });
}

function isRequestCall(node: ts.CallExpression): boolean {
  return (ts.isIdentifier(node.expression) && node.expression.text === 'cloudRequest') ||
    (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'cloudRequest');
}

function stringLiteral(node: ts.Expression | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

// Calls routed through a typed adapter have dynamic arguments by design. Keep this
// inventory explicit: any new dynamic cloudRequest callsite must be reviewed and
// added here instead of silently escaping the policy contract scan.
const reviewedDynamicCallSites = [
  'ConversationServersCloudClient.ts:373',
  'OrgMembershipsCloudClient.ts:12',
  'TeamInvitationsCloudClient.ts:10',
  'cloud/cloudDataSync.ts:31',
  'cloud/cloudDataSync.ts:32',
  'cloud/cloudDataSync.ts:40',
  'cloud/conversationSync/service.ts:103',
  'cloud/conversationSync/service.ts:118',
  'cloud/conversationSync/service.ts:129',
  'cloud/conversationSync/service.ts:151',
  'cloud/conversationSync/service.ts:222',
  'cloud/conversationSync/service.ts:262',
  'cloud/desktopObjectSync.ts:109',
  'cloud/desktopObjectSync.ts:133',
  'cloud/devices/devicesPanelIpc.ts:23',
  'cloud/enrollment/DesktopVaultEnrollmentModule.ts:59',
  'cloud/memorySyncV1/index.ts:44',
  'cloud/orgFiles/OrgFilesCloudClient.ts:87',
  'cloud/slack/SlackCloudClient.ts:30',
  'cloud/slack/SlackCloudClient.ts:64',
  'devicesCloudApi.ts:118',
  'devicesCloudApi.ts:185',
  'ipc/MainIpcControllersProvider.ts:96',
  'marketplace/client.ts:168',
  'marketplace/client.ts:176',
  'marketplace/client.ts:252',
  'marketplace/cloudInstall/deviceInstallSync.ts:54',
  'marketplace/cloudInstall/deviceInstallSync.ts:72',
  'supportSessionIpc.ts:21',
  'sync/SullaSyncService.ts:229',
];

describe('Sulla Cloud desktop route policy', () => {
  it('allows only the supporter session read and action routes used by the session tab', () => {
    // risk: permissions — preserve the super-admin checked endpoints while denying unrelated session writes.
    const allowed: Array<[string, string]> = [
      ['GET', '/super-admin/support/sessions'],
      ['GET', '/super-admin/support/sessions/session_123/presence'],
      ['POST', '/super-admin/support/sessions/session_123/end'],
      ['POST', '/super-admin/support/sessions/session_123/extend'],
    ];
    for (const [method, route] of allowed) expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest('DELETE', '/super-admin/support/sessions/session_123/end')).toBe(false);
  });

  it('allows only the methods Desktop uses for device, memory-sync, and Slack routes', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/devices'], ['GET', '/devices/device-01'], ['PATCH', '/devices/device-01'], ['DELETE', '/devices/device-01'],
      ['GET', '/memory-sync/v1/key-slot'], ['PUT', '/memory-sync/v1/key-slot'],
      ['GET', '/memory-sync/v1/changes'], ['POST', '/memory-sync/v1/commit'], ['DELETE', '/memory-sync/v1/cloud-copy'],
      ['GET', '/slack/inbound'], ['POST', '/slack/inbound/ack'],
      ['POST', '/slack/workspaces'], ['DELETE', '/slack/workspaces'],
    ];
    for (const [method, route] of allowed) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    }
  });

  it('rejects wrong methods, malformed device ids, and adjacent unsupported routes', () => {
    const denied: Array<[string, string]> = [
      ['POST', '/devices'], ['PUT', '/devices/device-01'], ['GET', '/devices/device-01/events'],
      ['GET', '/devices/bad%2Fid'], ['PATCH', '/memory-sync/v1/commit'],
      ['PUT', '/memory-sync/v1/changes'], ['GET', '/memory-sync/v1/cloud-copy'],
      ['PUT', '/slack/inbound/ack'], ['GET', '/slack/workspaces'],
    ];
    for (const [method, route] of denied) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(false);
    }
  });

  it('allows only the organization membership and messaging routes used by Desktop', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/cloud-dashboard/v1/organizations'],
      ['GET', '/orgs/team-1/inbox'], ['GET', '/orgs/team-1/directory'], ['GET', '/orgs/team-1/contact-requests'],
      ['POST', '/orgs/team-1/conversations'],
      ['POST', '/orgs/team-1/conversations/convo-1/messages'], ['POST', '/orgs/team-1/conversations/convo-1/control'],
      ['POST', '/orgs/team-1/conversations/convo-1/agent-messages'],
      ['POST', '/orgs/team-1/contact-requests/person-1/resolve'], ['POST', '/orgs/team-1/agent-host-lease'],
    ];
    for (const [method, route] of allowed) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    }
  });

  it('denies organization route near-misses and wrong methods', () => {
    const denied: Array<[string, string]> = [
      ['POST', '/orgs/x/inbox'], ['GET', '/orgs/x/conversations'], ['POST', '/orgs/x/../admin'],
      ['POST', '/orgs/x/conversations/y/delete'], ['GET', '/cloud-dashboard/v1/devices'],
      ['GET', '/orgs/x/conversations/y/messages'], ['POST', '/orgs/x/contact-requests/y/resolve/extra'],
    ];
    for (const [method, route] of denied) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(false);
    }
  });

  it('allows only the org memberships read and the team invitations read used by the People list', () => {
    // risk: permissions and tenant isolation; roles and pending invites are read-only, admin gating happens server-side
    const allowed: Array<[string, string]> = [
      ['GET', '/cloud-dashboard/v1/organizations/org-1/memberships'],
      ['GET', '/cloud-dashboard/v1/organizations/org_1.2~x-3/memberships'],
      ['GET', '/teams/team-1/invitations'],
    ];
    for (const [method, route] of allowed) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    }
  });

  it('allows only Conversations server reads and notification preference writes used by the channel UI', () => {
    // risk: permissions and tenant isolation; keep the new Cloud capability scoped to P2 read/preferences routes
    const allowed: Array<[string, string]> = [
      ['GET', '/conversation-servers'], ['GET', '/conversation-servers/server-1'],
      ['GET', '/conversation-servers/server-1/channels'], ['GET', '/conversation-servers/server-1/members'],
      ['PATCH', '/conversation-servers/server-1/notification-default'],
      ['GET', '/conversation-servers/server-1/channels/channel-1/notification-preference'],
      ['PUT', '/conversation-servers/server-1/channels/channel-1/notification-preference'],
      ['PATCH', '/conversation-servers/server-1/channels/channel-1/notification-override'],
      ['GET', '/conversation-servers/server-1/channels/channel-1/messages'],
      ['POST', '/conversation-servers/server-1/channels/channel-1/messages'],
      ['POST', '/conversation-servers/server-1/channels/channel-1/read'],
      ['GET', '/conversation-servers/server-1/unread'],
    ];
    for (const [method, route] of allowed) expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    const denied: Array<[string, string]> = [
      ['POST', '/conversation-servers'], ['POST', '/conversation-servers/server-1/channels'],
      ['GET', '/conversation-servers/server-1/channels/channel-1/notification-preference/extra'],
      ['DELETE', '/conversation-servers/server-1/members/member-1'],
    ];
    for (const [method, route] of denied) expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(false);
  });

  it('allows only the scoped Cloud routes required for cross-Desktop A2A', () => {
    // risk: authorization and delivery; A2A must reach Workers' membership/device checks, not be rejected by the local vault broker
    // SullaCloudService checks URL.pathname, so after/includeReplies remain query data for the exact messages route.
    const messagesWithCursor = new URL(
      '/conversation-servers/server-1/channels/channel-1/messages?limit=50&after=23&includeReplies=1',
      'https://sulla.test',
    ).pathname;
    const allowed: Array<[string, string]> = [
      ['GET', '/cloud-dashboard/v1/organizations'],
      ['GET', '/conversation-servers'],
      ['GET', '/conversation-servers/server-1'],
      ['GET', '/conversation-servers/server-1/channels'],
      ['PUT', '/conversation-servers/agent-registrations'],
      ['DELETE', '/conversation-servers/agent-registrations/registration-1'],
      ['GET', '/conversation-servers/server-1/channels/channel-1/agents'],
      ['GET', messagesWithCursor],
      ['POST', '/conversation-servers/server-1/channels/channel-1/messages'],
      ['POST', '/conversation-servers/server-1/channels/channel-1/messages/message-1/thread'],
    ];
    for (const [method, route] of allowed) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(true);
    }
    const denied: Array<[string, string]> = [
      ['POST', '/conversation-servers/agent-registrations'],
      ['DELETE', '/conversation-servers/agent-registrations'],
      ['POST', '/conversation-servers/server-1/channels/channel-1/agents'],
      ['GET', '/conversation-servers/server-1/channels/channel-1/agents/extra'],
      ['POST', '/conversation-servers/server-1/channels/channel-1/messages/message-1/thread/extra'],
    ];
    for (const [method, route] of denied) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(false);
    }
  });

  it('forwards the Desktop device id for server registration without trusting caller credentials', () => {
    // risk: device identity and credentials; registration attribution must reach Workers while tokens stay vault-owned
    const headers = SullaCloudDesktopRoutePolicy.filterRequestHeaders({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Sulla-Device-Id': 'device-1',
      Authorization: 'caller-supplied-secret',
      Cookie: 'caller-cookie',
    });

    expect(headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Sulla-Device-Id': 'device-1',
    });
  });

  it('denies invitation writes and near-miss paths for memberships and invitations', () => {
    // risk: permissions; an invitation write or a sibling device route must never pass the desktop allowlist
    const denied: Array<[string, string]> = [
      ['POST', '/teams/team-1/invitations'],
      ['DELETE', '/teams/team-1/invitations/invite-1'],
      ['GET', '/teams/team-1/invitations/invite-1'],
      ['GET', '/teams/team-1/invitations/invite-1/resend'],
      ['POST', '/cloud-dashboard/v1/organizations/org-1/memberships'],
      ['GET', '/cloud-dashboard/v1/organizations/org-1/devices'],
      ['GET', '/cloud-dashboard/v1/organizations/org-1/memberships/user-1'],
    ];
    for (const [method, route] of denied) {
      expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, route), `${method} ${route}`).toBe(false);
    }
  });

  it('checks every static cloudRequest method/path and inventories every dynamic callsite', () => {
    const dynamicCallSites: string[] = [];
    let scanned = 0;
    for (const file of sourceFiles(mainRoot)) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && isRequestCall(node)) {
          scanned++;
          const [methodArg, pathArg] = node.arguments;
          const method = stringLiteral(methodArg);
          const requestPath = stringLiteral(pathArg);
          if (method !== undefined && requestPath !== undefined) {
            const pathname = new URL(requestPath, 'https://sulladesktop.com').pathname;
            expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest(method, pathname),
              `${path.relative(root, file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${method} ${pathname}`).toBe(true);
          } else {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            dynamicCallSites.push(`${path.relative(mainRoot, file).replaceAll(path.sep, '/').replace(/^cloud\//, 'cloud/')}:${line}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(scanned).toBeGreaterThan(0);
    expect(dynamicCallSites.sort()).toEqual([...reviewedDynamicCallSites].sort());
  });
});
