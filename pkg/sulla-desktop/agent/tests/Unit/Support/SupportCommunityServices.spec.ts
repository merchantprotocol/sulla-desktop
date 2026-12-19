// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath:    () => '/tmp',
    getVersion: () => '1.8.2-synthetic',
    isPackaged: false,
  },
}));

vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(_key: string, fallback?: unknown) => fallback),
    set: vi.fn(async() => undefined),
  },
}));

import {
  SupportFeedbackError,
  SupportFeedbackService,
  type SupportCloudResponseLike,
  type SupportFeedbackFileSystem,
  type SupportFeedbackStateStore,
} from '../../../../main/support/SupportFeedbackService';
import {
  SupportReferralError,
  SupportReferralService,
} from '../../../../main/support/SupportReferralService';
import {
  SupportTestimonialError,
  SupportTestimonialService,
} from '../../../../main/support/SupportTestimonialService';
import type { SupportState } from '../../../../main/supportState';
import { SupportSessionPolicy } from '../../../services/SupportSessionPolicy';
import { SUPPORT_TOOL_NAMES, supportToolManifests } from '../../../tools/support/manifests';
import { SupportSendFeedbackWorker } from '../../../tools/support/support_send_feedback';
import { SupportSendReferralWorker } from '../../../tools/support/support_send_referral';
import { SupportSubmitTestimonialWorker } from '../../../tools/support/support_submit_testimonial';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { requiresApproval, resolveToolPlacement } from '../../../tools/toolPlacement';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const FIXED_NOW = new Date('2026-12-18T12:00:00.000Z');

function makeMemoryStateStore(): { store: SupportFeedbackStateStore; state: SupportState } {
  const state: SupportState = {
    version:  1,
    logging:  { sources: { desktop: true, runtime: false, containers: false, ai: false } },
    feedback: [],
    tickets:  [],
    privacy:  { errorReports: false, metricsConsent: false, autoAttachLogs: false },
    remote:   { status: 'idle', activity: [] },
  };
  const store: SupportFeedbackStateStore = {
    read:   () => state,
    update: (mutator) => {
      mutator(state);
      return state;
    },
  };
  return { store, state };
}

function makeFakeResponse(status: number, body: unknown): SupportCloudResponseLike {
  return {
    ok:     status >= 200 && status < 300,
    status,
    json:   async() => body,
  };
}

describe('SupportFeedbackService & support_send_feedback', () => {
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });
  });

  // Story: A user can submit product feedback with category, source, and validated attachments to Sulla Cloud and local history
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: feedback dropping category/source/attachments, skipping multipart upload, or failing to record local history
  it('uploads validated attachments, posts feedback to /support/feedback, and persists local history', async() => {
    const { store, state } = makeMemoryStateStore();
    const requests: Array<{ method: string; pathname: string; body?: unknown }> = [];
    const cloudRequest = vi.fn(async(method: string, pathname: string, init?: RequestInit) => {
      requests.push({ method, pathname, body: init?.body });
      if (pathname === '/support/attachments') {
        return makeFakeResponse(201, { attachment: { id: 'att-1', name: 'shot.png', size: 4 } });
      }
      if (pathname === '/support/feedback') {
        return makeFakeResponse(201, {
          id:        'FB-CLOUD-1',
          category:  'idea',
          source:    'cli',
          createdAt: '2026-12-18T12:00:01.000Z',
        });
      }
      throw new Error(`Unexpected path: ${ pathname }`);
    });
    const fakeFiles: SupportFeedbackFileSystem = {
      statSync: vi.fn(() => ({ isFile: () => true, size: 4 })),
      readFile: vi.fn(async() => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    };

    const service = new SupportFeedbackService({
      cloudRequest,
      stateStore: store,
      files:      fakeFiles,
      now:        () => FIXED_NOW,
    });

    const result = await service.sendFeedback({
      message:         '  Love the new workflow pane!  ',
      category:        'idea',
      source:          'cli',
      attachmentPaths: ['/synthetic/shot.png'],
    });

    expect(result).toMatchObject({
      id:               'FB-CLOUD-1',
      category:         'idea',
      source:           'cli',
      attachmentsCount: 1,
      createdAt:        '2026-12-18T12:00:01.000Z',
      cloudSynced:      true,
    });
    expect(state.feedback).toHaveLength(1);
    expect(state.feedback[0]).toMatchObject({
      id:   'FB-CLOUD-1',
      body: 'Love the new workflow pane!',
    });

    const feedbackCall = requests.find((r) => r.pathname === '/support/feedback');
    expect(JSON.parse(String(feedbackCall?.body))).toEqual({
      message:     'Love the new workflow pane!',
      category:    'idea',
      source:      'cli',
      attachments: [{ id: 'att-1', name: 'shot.png', size: 4 }],
    });
  });

  // Story: Diagnostic logs are never attached silently by support_send_feedback and sensitive fields are redacted when attachLogs is requested
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: silent log attachment by the CLI tool or unredacted secrets in uploaded diagnostic logs
  it('defaults support_send_feedback to cli without logs and attaches logs only when explicitly requested', async() => {
    const sendFeedback = vi.fn(async(input) => ({
      id:               'FB-CLI-1',
      category:         input.category ?? 'other',
      source:           input.source ?? 'cli',
      attachmentsCount: input.attachLogs ? 1 : 0,
      createdAt:        FIXED_NOW.toISOString(),
      cloudSynced:      true,
      state:            makeMemoryStateStore().state,
    }));
    const worker = new SupportSendFeedbackWorker({ sendFeedback });

    const res = await worker.call({ message: 'CLI feedback item', category: 'praise' });
    expect(res.success).toBe(true);
    expect(sendFeedback).toHaveBeenCalledWith({
      message:         'CLI feedback item',
      category:        'praise',
      source:          'cli',
      attachmentPaths: undefined,
      attachLogs:      false,
    });

    const { store } = makeMemoryStateStore();
    const uploadedForms: FormData[] = [];
    const logContent = Buffer.from('info boot ok\ntoken=ghp_fake_secret bearer=eyJ_fake api_key=sk_fake password=hunter2\n', 'utf8');
    let readCalled = false;
    const service = new SupportFeedbackService({
      cloudRequest: async(_method, pathname, init) => {
        if (pathname === '/support/attachments') {
          uploadedForms.push(init?.body as FormData);
          return makeFakeResponse(201, { attachment: { id: 'att-logs' } });
        }
        return makeFakeResponse(201, { id: 'FB-LOG-1' });
      },
      stateStore: store,
      files:      {
        statSync:  (filePath) => {
          if (filePath.endsWith('background.log')) return { isFile: () => true, size: logContent.length };
          throw new Error('ENOENT');
        },
        readFile:  async() => logContent,
        openSync:  () => 42,
        readSync:  (_fd, buffer, offset, length) => {
          readCalled = true;
          return logContent.copy(buffer, offset, 0, Math.min(length, logContent.length));
        },
        closeSync: () => undefined,
      },
      logsDir: () => '/synthetic-logs',
      now:     () => FIXED_NOW,
    });
    const withLogs = await service.sendFeedback({ message: 'Bug with logs', category: 'bug', attachLogs: true });
    expect(withLogs.attachmentsCount).toBe(1);
    expect(readCalled).toBe(true);
    expect(uploadedForms).toHaveLength(1);
    const uploadedZip = uploadedForms[0].get('file') as Blob;
    const zipBytes = Buffer.from(await uploadedZip.arrayBuffer());
    expect(zipBytes.toString('utf8')).not.toContain('ghp_fake_secret');
    expect(zipBytes.toString('utf8')).not.toContain('sk_fake');
    expect(zipBytes.toString('utf8')).not.toContain('hunter2');
  });

  // Story: Feedback validation rejects empty/oversized messages, >10 attachments, >25MB files, unsupported types, and missing files before calling Cloud
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: invalid attachments or oversized payloads reaching Sulla Cloud or throwing opaque errors
  it('enforces attachment and input validation and propagates structured cloud errors without mutating local state', async() => {
    const { store, state } = makeMemoryStateStore();
    const cloudRequest = vi.fn(async() => makeFakeResponse(403, { error: 'guest_support_scope', message: 'Guest scope' }));
    const fakeFiles: SupportFeedbackFileSystem = {
      statSync: (filePath: string) => {
        if (filePath.includes('missing')) throw new Error('ENOENT');
        if (filePath.includes('dir')) return { isFile: () => false, size: 0 };
        if (filePath.includes('huge')) return { isFile: () => true, size: 26 * 1024 * 1024 };
        return { isFile: () => true, size: 100 };
      },
      readFile: async() => Buffer.from('synthetic'),
    };
    const service = new SupportFeedbackService({ cloudRequest, stateStore: store, files: fakeFiles });

    await expect(service.sendFeedback({ message: '   ' }))
      .rejects.toMatchObject({ name: 'SupportFeedbackError', status: 400, code: 'invalid_message' });
    await expect(service.sendFeedback({ message: 'x'.repeat(10_001) }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_message' });
    await expect(service.sendFeedback({ message: 'ok', category: 'invalid' as any }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_category' });
    await expect(service.sendFeedback({ message: 'ok', attachmentPaths: ['/synthetic/bad.exe'] }))
      .rejects.toMatchObject({ status: 400, code: 'unsupported_attachment_type' });
    await expect(service.sendFeedback({ message: 'ok', attachmentPaths: ['/synthetic/huge.png'] }))
      .rejects.toMatchObject({ status: 400, code: 'attachment_too_large' });
    await expect(service.sendFeedback({ message: 'ok', attachmentPaths: ['/synthetic/missing.png'] }))
      .rejects.toMatchObject({ status: 400, code: 'attachment_not_found' });
    await expect(service.sendFeedback({ message: 'ok', attachmentPaths: ['/synthetic/dir.png'] }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_attachment_path' });
    await expect(service.sendFeedback({
      message:         'ok',
      attachments:     Array.from({ length: 6 }, (_, i) => ({ path: `/a${ i }.png`, name: `a${ i }.png`, size: 10 })),
      attachmentPaths: Array.from({ length: 5 }, (_, i) => `/b${ i }.png`),
    })).rejects.toMatchObject({ status: 400, code: 'too_many_attachments' });
    expect(cloudRequest).not.toHaveBeenCalled();

    // Cloud 403 guest_support_scope propagates structured error and does NOT mutate local feedback history.
    await expect(service.sendFeedback({ message: 'Valid feedback' }))
      .rejects.toSatisfy((err: unknown) => err instanceof SupportFeedbackError && err.status === 403 && err.code === 'guest_support_scope');
    expect(state.feedback).toHaveLength(0);
  });
});

describe('SupportTestimonialService & support_submit_testimonial', () => {
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });
  });

  // Story: A signed-in user can list and submit testimonials via Desktop service and CLI tool
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: testimonial submission/listing dropping fields, failing snake_case normalization, or omitting appVersion
  it('submits and lists testimonials with normalized fields and CLI worker formatting', async() => {
    const calls: Array<{ method: string; pathname: string; body?: unknown }> = [];
    const service = new SupportTestimonialService({
      cloudRequest: async(method, pathname, init) => {
        calls.push({ method, pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (method === 'POST' && pathname === '/support/testimonials') {
          return makeFakeResponse(201, {
            testimonial: {
              id:               'test-1',
              quote:            'Sulla saves me hours every week.',
              rating:           5,
              display_name:     'Synthetic User',
              role_or_company:  'Acme Labs',
              allow_public_use: false,
              status:           'pending',
              created_at:       '2026-12-18T12:00:00Z',
            },
          });
        }
        return makeFakeResponse(200, {
          testimonials: [
            {
              id:               'test-1',
              quote:            'Sulla saves me hours every week.',
              rating:           5,
              display_name:     'Synthetic User',
              role_or_company:  'Acme Labs',
              allow_public_use: false,
              status:           'pending',
              created_at:       '2026-12-18T12:00:00Z',
            },
          ],
        });
      },
      getAppVersion: () => '1.8.2-test',
    });

    const submitted = await service.submit({
      quote:          '  Sulla saves me hours every week.  ',
      rating:         5,
      displayName:    'Synthetic User',
      roleOrCompany:  'Acme Labs',
      allowPublicUse: false,
      source:         'agent',
    });
    expect(submitted.testimonial).toEqual({
      id:             'test-1',
      quote:          'Sulla saves me hours every week.',
      rating:         5,
      displayName:    'Synthetic User',
      roleOrCompany:  'Acme Labs',
      allowPublicUse: false,
      status:         'pending',
      createdAt:      '2026-12-18T12:00:00Z',
    });
    expect(calls[0].body).toMatchObject({
      quote:          'Sulla saves me hours every week.',
      rating:         5,
      allowPublicUse: false,
      source:         'agent',
      appVersion:     '1.8.2-test',
    });

    const listed = await service.list();
    expect(listed.testimonials).toHaveLength(1);
    expect(listed.testimonials[0].displayName).toBe('Synthetic User');

    const worker = new SupportSubmitTestimonialWorker(service);
    const workerRes = await worker.call({ quote: 'Sulla saves me hours every week.', rating: 5 });
    expect(workerRes.success).toBe(true);
    expect(JSON.parse(String(workerRes.result))).toMatchObject({
      id:             'test-1',
      status:         'pending',
      allowPublicUse: false,
    });
  });

  // Story: Testimonial validation and Sulla Cloud 401/403 auth errors preserve structured status and error codes
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: guest users bypassing sign-in error guidance or invalid quotes/ratings hitting Sulla Cloud
  it('rejects invalid quote/rating locally and translates 403 guest_support_scope and 401 unauthorized', async() => {
    const cloudRequest = vi.fn();
    const service = new SupportTestimonialService({ cloudRequest });

    await expect(service.submit({ quote: 'Too short' }))
      .rejects.toMatchObject({ name: 'SupportTestimonialError', status: 400, code: 'invalid_quote' });
    await expect(service.submit({ quote: 'a'.repeat(4001) }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_quote' });
    await expect(service.submit({ quote: 'Long enough valid quote.', rating: 6 }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_rating' });
    await expect(service.submit({ quote: 'Long enough valid quote.', rating: 3.5 }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_rating' });
    expect(cloudRequest).not.toHaveBeenCalled();

    cloudRequest.mockResolvedValueOnce(makeFakeResponse(403, { error: 'guest_support_scope' }));
    await expect(service.list())
      .rejects.toSatisfy((err: unknown) => err instanceof SupportTestimonialError && err.status === 403 && err.code === 'guest_support_scope');

    cloudRequest.mockResolvedValueOnce(makeFakeResponse(401, { message: 'Session expired' }));
    await expect(service.submit({ quote: 'Long enough valid quote.' }))
      .rejects.toMatchObject({ status: 401, code: 'unauthorized' });
  });
});

describe('SupportReferralService & support_send_referral', () => {
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: vi.fn(async() => false), request: vi.fn() });
  });

  // Story: A signed-in user can load their verified referral profile and send a referral invitation email
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: broken referral profile normalization, unnormalized email casing, or CLI worker dropping referral metadata
  it('loads referral profile and sends referrals with normalized email through service and CLI worker', async() => {
    const postedBodies: unknown[] = [];
    const service = new SupportReferralService({
      cloudRequest: async(method, pathname, init) => {
        if (method === 'GET' && pathname === '/support/referral-profile') {
          return makeFakeResponse(200, {
            user_id:         'usr-1',
            referrer_name:   'Alex Referrer',
            referrer_email:  'alex@example.com',
            referral_code:   'REF-ALEX',
            referral_url:    'https://sulladesktop.com/?ref=REF-ALEX',
            remaining_today: 4,
            referrals:       [
              {
                id:              'ref-0',
                recipient_name:  'Prior Friend',
                recipient_email: 'prior@example.com',
                referral_code:   'REF-ALEX',
                referral_url:    'https://sulladesktop.com/?ref=REF-ALEX',
                status:          'sent',
                sent_at:         '2026-12-17T00:00:00Z',
              },
            ],
          });
        }
        postedBodies.push(JSON.parse(String(init?.body)));
        return makeFakeResponse(201, {
          referral: {
            id:             'ref-1',
            recipientName:  'Jordan Friend',
            recipientEmail: 'jordan@example.com',
            referralCode:   'REF-ALEX',
            referralUrl:    'https://sulladesktop.com/?ref=REF-ALEX',
            status:         'sent',
            sentAt:         '2026-12-18T12:00:00Z',
          },
          remainingToday: 3,
        });
      },
    });

    const profile = await service.getProfile();
    expect(profile).toMatchObject({
      userId:         'usr-1',
      referrerName:   'Alex Referrer',
      referrerEmail:  'alex@example.com',
      referralCode:   'REF-ALEX',
      referralUrl:    'https://sulladesktop.com/?ref=REF-ALEX',
      remainingToday: 4,
    });
    expect(profile.referrals).toHaveLength(1);

    const sent = await service.sendReferral({
      recipientName:  '  Jordan Friend ',
      recipientEmail: '  Jordan@Example.COM ',
      note:           'Try this out!',
      source:         'cli',
    });
    expect(sent.remainingToday).toBe(3);
    expect(sent.referral.recipientEmail).toBe('jordan@example.com');
    expect(postedBodies[0]).toEqual({
      recipientName:  'Jordan Friend',
      recipientEmail: 'jordan@example.com',
      note:           'Try this out!',
      source:         'cli',
    });

    const worker = new SupportSendReferralWorker(service);
    const workerRes = await worker.call({
      recipientName:  'Jordan Friend',
      recipientEmail: 'jordan@example.com',
    });
    expect(workerRes.success).toBe(true);
    expect(JSON.parse(String(workerRes.result))).toMatchObject({
      id:             'ref-1',
      recipientEmail: 'jordan@example.com',
      referralCode:   'REF-ALEX',
      remainingToday: 3,
    });
  });

  // Story: Referral service preserves structured error codes for invalid email, self-referral, 30-day duplicate, 429 rate limit, 403 guest scope, and 502 delivery failure
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: collapsing distinct referral business-rule errors into generic messages that break UI/CLI handling
  it('validates recipient email locally and preserves every structured Cloud error code', async() => {
    const cloudRequest = vi.fn();
    const service = new SupportReferralService({ cloudRequest });

    await expect(service.sendReferral({ recipientName: 'Friend', recipientEmail: 'not-an-email' }))
      .rejects.toMatchObject({ name: 'SupportReferralError', status: 400, code: 'invalid_recipient_email' });
    await expect(service.sendReferral({ recipientName: '   ', recipientEmail: 'friend@example.com' }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_recipientName' });
    expect(cloudRequest).not.toHaveBeenCalled();

    const cloudErrors = [
      { status: 400, error: 'self_referral_not_allowed', expectedStatus: 400, expectedCode: 'self_referral_not_allowed' },
      { status: 409, error: 'duplicate_referral', expectedStatus: 409, expectedCode: 'duplicate_referral' },
      { status: 429, error: 'daily_referral_limit_reached', expectedStatus: 429, expectedCode: 'daily_referral_limit_reached' },
      { status: 429, error: 'rate_limit_exceeded', expectedStatus: 429, expectedCode: 'rate_limit_exceeded' },
      { status: 403, error: 'guest_support_scope', expectedStatus: 403, expectedCode: 'guest_support_scope' },
      { status: 401, error: 'unauthorized', expectedStatus: 401, expectedCode: 'unauthorized' },
      { status: 502, error: 'email_delivery_failed', expectedStatus: 502, expectedCode: 'email_delivery_failed' },
    ];

    for (const item of cloudErrors) {
      cloudRequest.mockResolvedValueOnce(makeFakeResponse(item.status, { error: item.error }));
      await expect(service.sendReferral({ recipientName: 'Friend', recipientEmail: 'friend@example.com' }))
        .rejects.toSatisfy(
          (err: unknown) =>
            err instanceof SupportReferralError &&
            err.status === item.expectedStatus &&
            err.code === item.expectedCode,
        );
    }
  });
});

describe('Support community tool placement & remote-support exclusion contracts', () => {
  // Story: Feedback, testimonial, and referral tools are strictly desktop-local, non-relayable, properly side-effected, and excluded from remote-support allowlists
  // Asked: 2026-12-18 · Source: Epic PR #4242 (Sulla Cloud Feedback, Open GitHub Star, Testimonial & Referral Funnels)
  // Catches: exposing community tools to remote support sessions, allowing relay execution, or dropping irreversible approval gate on referrals
  it('classifies all three community tools as desktop-local non-relayable, matches tool-placements.json, and excludes them from remote support', () => {
    const expected = [
      { name: 'support_send_feedback', sideEffect: 'write', localApproval: false },
      { name: 'support_submit_testimonial', sideEffect: 'write', localApproval: false },
      { name: 'support_send_referral', sideEffect: 'irreversible', localApproval: true },
    ] as const;

    const catalogJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'resources/tool-placements.json'), 'utf8'),
    ) as { tools: Record<string, unknown> };
    const sessionPolicy = new SupportSessionPolicy();

    for (const spec of expected) {
      const manifest = supportToolManifests.find((m) => m.name === spec.name);
      expect(manifest, `manifest for ${ spec.name }`).toBeDefined();

      const placement = resolveToolPlacement(manifest!);
      expect(placement).toEqual({
        placements: ['desktop'],
        relayable:  false,
        sideEffect: spec.sideEffect,
        credential: 'none',
      });
      expect(requiresApproval(placement.sideEffect)).toBe(spec.localApproval);

      expect(catalogJson.tools[`support/${ spec.name }`]).toEqual({
        category:   'support',
        name:       spec.name,
        placements: ['desktop'],
        relayable:  false,
        sideEffect: spec.sideEffect,
        credential: 'none',
      });

      expect((SUPPORT_TOOL_NAMES as readonly string[])).not.toContain(spec.name);
      expect(sessionPolicy.remoteToolNames([spec.name, 'support.update.status']))
        .toEqual(['support.update.status']);
    }
  });
});
