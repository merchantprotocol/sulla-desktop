// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseSfc, compileTemplate } from '@vue/compiler-sfc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const menuMocks = vi.hoisted(() => ({
  templates:        [] as any[],
  openSupportCenter: vi.fn(),
  starDefault:      vi.fn(async() => ({ starred: true, method: 'github_api' as const, repository: 'merchantprotocol/sulla-desktop', url: 'https://github.com/merchantprotocol/sulla-desktop' })),
}));

vi.mock('electron', () => {
  const app = {
    on:             vi.fn(),
    isPackaged:     false,
    name:           'Sulla',
    getVersion:     () => '1.8.2-test',
    getPath:        () => '/tmp',
    showAboutPanel: vi.fn(),
  };
  const Menu = {
    buildFromTemplate: (template: unknown) => {
      menuMocks.templates.push(template);
      return template;
    },
    setApplicationMenu: vi.fn(),
  };
  class MenuItem {
    label?: string;
    submenu?: unknown;
    constructor(options: Record<string, unknown>) {
      Object.assign(this, options);
    }
  }
  class BrowserWindow {
    static fromWebContents = vi.fn();
    static getFocusedWindow = vi.fn(() => null);
    static getAllWindows = vi.fn(() => []);
  }
  const ipcMain = { on: vi.fn(), handle: vi.fn() };
  const shell = { openExternal: vi.fn() };
  return { default: { app, Menu, MenuItem, BrowserWindow, ipcMain, shell }, app, Menu, MenuItem, BrowserWindow, ipcMain, shell };
});

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: {} }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { on: vi.fn(), emit: vi.fn(), invoke: vi.fn(async() => undefined) } }));
vi.mock('@pkg/main/restartCoordinator', () => ({ requestApplicationRestart: vi.fn() }));
vi.mock('@pkg/main/update/UpdateManager', () => ({ updateManager: { getState: () => ({ channel: 'lts' }), checkForUpdates: vi.fn() } }));
vi.mock('@pkg/utils/logging', () => {
  const log = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: { mainmenu: log, background: log } };
});
vi.mock('@pkg/utils/instance', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/utils/instance')>();
  return { ...actual, loopbackOrigin: () => 'http://127.0.0.1:0' };
});
vi.mock('@pkg/window', () => ({ openDocker: vi.fn(), openPreferences: vi.fn(), openUrlInApp: vi.fn() }));
vi.mock('@pkg/window/processManager', () => ({ openProcessManager: vi.fn() }));
vi.mock('@pkg/window/supportCenter', () => ({
  initSupportCenterIpc: vi.fn(),
  openSupportCenter:    menuMocks.openSupportCenter,
}));
vi.mock('@pkg/window/agentWindows', () => ({
  getActiveAgentWindow: () => null,
  ensureAgentWindow:    () => null,
  getAgentWindows:      () => [],
  isAgentWebContents:   () => false,
  newAgentWindow:       vi.fn(),
}));
vi.mock('@pkg/window/browserTabViewManager', () => ({
  BrowserTabViewManager: { getInstance: () => ({ getFocusedTab: () => null, getWebContents: () => null }) },
}));
vi.mock('@pkg/window/internalTabViewManager', () => ({
  InternalTabViewManager: { getInstance: () => ({ reloadVisibleTab: vi.fn(() => false) }) },
}));

import { SupportIpcErrorParser } from '../../../../components/support/supportIpcError';
import buildApplicationMenu from '../../../../main/mainmenu';
import { SupportCommunityIpcController } from '../../../../main/support/SupportCommunityIpcController';
import { SupportFeedbackError } from '../../../../main/support/SupportFeedbackService';
import { SupportReferralError } from '../../../../main/support/SupportReferralService';
import { SupportTestimonialError } from '../../../../main/support/SupportTestimonialService';
import type { SupportState } from '../../../../main/supportState';

import type { IpcMainInvokeEvent } from 'electron';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');

function makeState(autoAttachLogs = false): SupportState {
  return {
    version:  1,
    logging:  { sources: { desktop: true } },
    feedback: [],
    tickets:  [],
    privacy:  { errorReports: false, metricsConsent: false, autoAttachLogs },
    remote:   { status: 'idle', activity: [] },
  };
}

function makeFakeIpc() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>();
  return {
    handlers,
    ipc: {
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) => {
        handlers.set(channel, listener);
      },
    },
  };
}

/** Simulates Electron's ipcMain -> ipcRenderer error serialization (drops custom properties, wraps message). */
function simulateElectronIpcSerialization(channel: string, error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  return new Error(`Error invoking remote method '${ channel }': ${ err.name }: ${ err.message }`);
}

function collectAstVHtmlDirectives(node: any, found: string[] = []): string[] {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node.props)) {
    for (const prop of node.props) {
      if (prop?.type === 7 && prop?.name === 'html') {
        found.push(`v-html on <${ node.tag ?? 'unknown' }>`);
      }
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectAstVHtmlDirectives(child, found);
  }
  if (Array.isArray(node.branches)) {
    for (const branch of node.branches) collectAstVHtmlDirectives(branch, found);
  }
  return found;
}

describe('SupportCommunityIpcController authorization & routing', () => {
  // Story: Every Support Center community IPC handler rejects unauthorized senders before invoking any backing service
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: any of the 6 community IPC handlers forgetting authorize(event) or calling services before authorization
  it('enforces authorize(event) on all 6 IPC handlers and never calls services when unauthorized', async() => {
    const authorize = vi.fn(() => { throw new Error('Unauthorized IPC sender'); });
    const sendFeedback = vi.fn();
    const starDefault = vi.fn();
    const listTestimonials = vi.fn();
    const submitTestimonial = vi.fn();
    const getProfile = vi.fn();
    const sendReferral = vi.fn();
    const readState = vi.fn(() => makeState());

    const controller = new SupportCommunityIpcController({
      authorize,
      feedbackService:    () => ({ sendFeedback }),
      githubStarService:  () => ({ starDefault }),
      testimonialService: () => ({ list: listTestimonials, submit: submitTestimonial }),
      referralService:    () => ({ getProfile, sendReferral }),
      stateStore:         () => ({ read: readState }),
    });

    const { ipc, handlers } = makeFakeIpc();
    controller.register(ipc);

    expect([...handlers.keys()]).toEqual([
      'support:add-feedback',
      'support:star-github',
      'support:list-testimonials',
      'support:submit-testimonial',
      'support:referral-profile',
      'support:send-referral',
    ]);

    const fakeEvent = { sender: { id: 999 } } as unknown as IpcMainInvokeEvent;
    for (const channel of SupportCommunityIpcController.CHANNELS) {
      const handler = handlers.get(channel)!;
      await expect(handler(fakeEvent, { message: 'test', quote: 'test quote ok', recipientName: 'A', recipientEmail: 'a@b.com' }))
        .rejects.toThrow('Unauthorized IPC sender');
    }

    expect(authorize).toHaveBeenCalledTimes(6);
    expect(sendFeedback).not.toHaveBeenCalled();
    expect(starDefault).not.toHaveBeenCalled();
    expect(listTestimonials).not.toHaveBeenCalled();
    expect(submitTestimonial).not.toHaveBeenCalled();
    expect(getProfile).not.toHaveBeenCalled();
    expect(sendReferral).not.toHaveBeenCalled();
    expect(readState).not.toHaveBeenCalled();
  });

  // Story: Authorized Support Center IPC calls route to backing services and force source: 'desktop_ui'
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: renderer spoofing submission source, ignoring privacy.autoAttachLogs, or dropping legacy feedback body field
  it('routes all 6 authorized handlers cleanly and pins source to desktop_ui', async() => {
    const state = makeState(true);
    const sendFeedback = vi.fn(async() => ({
      id: 'FB-1', category: 'bug' as const, source: 'desktop_ui' as const, attachmentsCount: 0,
      createdAt: '2026-12-18T12:00:00Z', cloudSynced: true, state,
    }));
    const starDefault = vi.fn(async() => ({
      starred: true as const, method: 'github_api' as const,
      repository: 'merchantprotocol/sulla-desktop', url: 'https://github.com/merchantprotocol/sulla-desktop',
    }));
    const list = vi.fn(async() => ({ testimonials: [] }));
    const submit = vi.fn(async() => ({
      testimonial: {
        id: 't1', quote: 'Great desktop app!', rating: 5, displayName: 'User',
        roleOrCompany: null, allowPublicUse: true, status: 'pending', createdAt: '2026-12-18T12:00:00Z',
      },
    }));
    const getProfile = vi.fn(async() => ({
      userId: 'u1', referrerName: 'User', referrerEmail: 'u@example.com',
      referralCode: 'CODE', referralUrl: 'https://sulladesktop.com/?ref=CODE',
      remainingToday: 5, referrals: [],
    }));
    const sendReferral = vi.fn(async() => ({
      referral: {
        id: 'r1', recipientName: 'Friend', recipientEmail: 'friend@example.com',
        referralCode: 'CODE', referralUrl: 'https://sulladesktop.com/?ref=CODE',
        status: 'sent', sentAt: '2026-12-18T12:00:00Z',
      },
      remainingToday: 4,
    }));

    const controller = new SupportCommunityIpcController({
      authorize:          vi.fn(),
      feedbackService:    () => ({ sendFeedback }),
      githubStarService:  () => ({ starDefault }),
      testimonialService: () => ({ list, submit }),
      referralService:    () => ({ getProfile, sendReferral }),
      stateStore:         () => ({ read: () => state }),
    });
    const { ipc, handlers } = makeFakeIpc();
    controller.register(ipc);
    const event = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

    const feedbackRes = await handlers.get('support:add-feedback')!(event, { body: 'Legacy body field', category: 'bug', source: 'cli' });
    expect(feedbackRes).toBe(state);
    expect(sendFeedback).toHaveBeenCalledWith({
      message:     'Legacy body field',
      category:    'bug',
      source:      'desktop_ui',
      attachments: [],
      attachLogs:  true,
    });

    await handlers.get('support:star-github')!(event);
    expect(starDefault).toHaveBeenCalledOnce();

    await handlers.get('support:list-testimonials')!(event);
    expect(list).toHaveBeenCalledOnce();

    await handlers.get('support:submit-testimonial')!(event, { quote: 'Great desktop app!', source: 'agent' });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ quote: 'Great desktop app!', source: 'desktop_ui' }));

    await handlers.get('support:referral-profile')!(event);
    expect(getProfile).toHaveBeenCalledOnce();

    await handlers.get('support:send-referral')!(event, { recipientName: 'Friend', recipientEmail: 'friend@example.com', source: 'cli' });
    expect(sendReferral).toHaveBeenCalledWith(expect.objectContaining({
      recipientName:  'Friend',
      recipientEmail: 'friend@example.com',
      source:         'desktop_ui',
    }));
  });

  // Story: Structured service errors survive Electron IPC serialization and deserialize cleanly via SupportIpcErrorParser
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: Electron stripping custom error properties and causing Support UI to lose auth/rate-limit/duplicate error states
  it('round-trips structured error codes across Electron IPC serialization and SupportIpcErrorParser', async() => {
    const parser = new SupportIpcErrorParser();
    const cases = [
      {
        channel:       'support:list-testimonials',
        thrown:        new SupportTestimonialError('Sign in required', 403, 'guest_support_scope'),
        expectedCode:  'guest_support_scope',
        expectedAuth:  true,
        expectedRate:  false,
      },
      {
        channel:       'support:referral-profile',
        thrown:        new SupportReferralError('Unauthorized', 401, 'unauthorized'),
        expectedCode:  'unauthorized',
        expectedAuth:  true,
        expectedRate:  false,
      },
      {
        channel:       'support:send-referral',
        thrown:        new SupportReferralError('Self referral', 400, 'self_referral_not_allowed'),
        expectedCode:  'self_referral_not_allowed',
        expectedAuth:  false,
        expectedRate:  false,
      },
      {
        channel:       'support:send-referral',
        thrown:        new SupportReferralError('Duplicate', 409, 'duplicate_referral'),
        expectedCode:  'duplicate_referral',
        expectedAuth:  false,
        expectedRate:  false,
      },
      {
        channel:       'support:send-referral',
        thrown:        new SupportReferralError('Too many requests', 429, undefined),
        expectedCode:  'rate_limit_exceeded',
        expectedAuth:  false,
        expectedRate:  true,
      },
      {
        channel:       'support:send-referral',
        thrown:        new SupportReferralError('Mail failed', 502, 'email_delivery_failed'),
        expectedCode:  'email_delivery_failed',
        expectedAuth:  false,
        expectedRate:  false,
      },
      {
        channel:       'support:add-feedback',
        thrown:        new SupportFeedbackError('Attachment too large', 400, 'attachment_too_large'),
        expectedCode:  'attachment_too_large',
        expectedAuth:  false,
        expectedRate:  false,
      },
    ] as const;

    for (const item of cases) {
      const controller = new SupportCommunityIpcController({
        authorize:          vi.fn(),
        feedbackService:    () => ({ sendFeedback: async() => { throw item.thrown; } }),
        testimonialService: () => ({ list: async() => { throw item.thrown; }, submit: async() => { throw item.thrown; } }),
        referralService:    () => ({ getProfile: async() => { throw item.thrown; }, sendReferral: async() => { throw item.thrown; } }),
        stateStore:         () => ({ read: () => makeState() }),
      });
      const { ipc, handlers } = makeFakeIpc();
      controller.register(ipc);

      let caught: unknown;
      try {
        await handlers.get(item.channel)!({} as IpcMainInvokeEvent, {});
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const serialized = simulateElectronIpcSerialization(item.channel, caught);
      const parsed = parser.parse(serialized);

      expect(parsed.code, item.expectedCode).toBe(item.expectedCode);
      expect(parsed.isGuestOrAuthError, item.expectedCode).toBe(item.expectedAuth);
      expect(parsed.isRateLimited, item.expectedCode).toBe(item.expectedRate);
      expect(parsed.message).not.toContain('Error invoking remote method');
      expect(parsed.message).not.toContain(`[${ item.expectedCode }]`);
    }
  });
});

describe('Support Center Vue XSS safety & Main Menu entry points', () => {
  beforeEach(() => {
    menuMocks.templates.length = 0;
    menuMocks.openSupportCenter.mockClear();
  });

  // Story: Support Center Vue panels never render untrusted user or server text through v-html
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: introducing a v-html XSS sink in SupportTestimonialPanel.vue, SupportReferralPanel.vue, or SupportCenter.vue
  it.each([
    'pkg/sulla-desktop/components/support/SupportTestimonialPanel.vue',
    'pkg/sulla-desktop/components/support/SupportReferralPanel.vue',
    'pkg/sulla-desktop/pages/SupportCenter.vue',
  ])('compiles %s cleanly with zero v-html directives in the template AST', (relativePath) => {
    const absPath = path.join(REPO_ROOT, relativePath);
    const source = fs.readFileSync(absPath, 'utf8');
    const { descriptor, errors } = parseSfc(source, { filename: absPath });
    expect(errors).toEqual([]);
    expect(descriptor.template).toBeTruthy();

    const compiled = compileTemplate({
      source:   descriptor.template!.content,
      filename: absPath,
      id:       `test-${ path.basename(relativePath) }`,
    });
    expect(compiled.errors).toEqual([]);
    expect(collectAstVHtmlDirectives(compiled.ast)).toEqual([]);
    expect(descriptor.template!.content).not.toMatch(/\bv-html\b/);
  });

  // Story: Users can launch Send Feedback, Share a Testimonial, Refer a Friend, and Star Sulla on GitHub from the Support application menu
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: missing Support menu entries or broken click wiring to Support Center sections
  it('registers Support menu items in buildApplicationMenu and routes clicks to Support Center sections', () => {
    buildApplicationMenu();
    const template = menuMocks.templates.at(-1) as Array<{ label?: string; submenu?: Array<{ label?: string; click?: () => void }> }>;
    const supportMenu = template.find((item) => item?.label === '&Support');
    expect(supportMenu).toBeDefined();

    const submenu = supportMenu!.submenu ?? [];
    const byLabel = (label: string) => submenu.find((entry) => entry.label === label);

    const feedbackItem = byLabel('Send Feedback…');
    const testimonialItem = byLabel('Share a Testimonial…');
    const referralItem = byLabel('Refer a Friend…');
    const starItem = byLabel('Star Sulla on GitHub');

    expect(feedbackItem).toBeDefined();
    expect(testimonialItem).toBeDefined();
    expect(referralItem).toBeDefined();
    expect(starItem).toBeDefined();

    feedbackItem!.click!();
    testimonialItem!.click!();
    referralItem!.click!();

    expect(menuMocks.openSupportCenter).toHaveBeenNthCalledWith(1, 'feedback');
    expect(menuMocks.openSupportCenter).toHaveBeenNthCalledWith(2, 'testimonial');
    expect(menuMocks.openSupportCenter).toHaveBeenNthCalledWith(3, 'referral');
  });
});
