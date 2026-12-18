// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, type IpcMain, type IpcMainInvokeEvent } from 'electron';

import {
  GitHubStarRepoService,
  type GitHubStarRepoResult,
} from '@pkg/agent/tools/github/GitHubStarRepoService';
import { createGitHubServiceOctokit } from '@pkg/agent/tools/github/octokit';
import {
  SupportFeedbackService,
  type SupportFeedbackCategory,
} from '@pkg/main/support/SupportFeedbackService';
import {
  SupportReferralService,
  type SendReferralInput,
  type SendReferralResult,
  type SupportReferralProfile,
} from '@pkg/main/support/SupportReferralService';
import {
  SupportTestimonialService,
  type ListTestimonialsResult,
  type SubmitTestimonialInput,
  type SubmitTestimonialResult,
} from '@pkg/main/support/SupportTestimonialService';
import {
  SupportStateStore,
  type SupportAttachment,
  type SupportState,
} from '@pkg/main/supportState';

export interface SupportCommunityIpcControllerDeps {
  authorize:           (event: IpcMainInvokeEvent) => unknown;
  feedbackService?:    () => Pick<SupportFeedbackService, 'sendFeedback'>;
  testimonialService?: () => Pick<SupportTestimonialService, 'list' | 'submit'>;
  referralService?:    () => Pick<SupportReferralService, 'getProfile' | 'sendReferral'>;
  githubStarService?:  () => Pick<GitHubStarRepoService, 'starDefault'>;
  stateStore?:         () => Pick<SupportStateStore, 'read'>;
}

export class SupportIpcError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number,
    name = 'SupportIpcError',
  ) {
    super(message);
    this.name = name;
  }
}

/**
 * OOP IPC controller for Support Center community & feedback channels.
 * Enforces window sender authorization on every handler and preserves
 * structured error codes across Electron IPC serialization.
 */
export class SupportCommunityIpcController {
  static readonly CHANNELS = [
    'support:add-feedback',
    'support:star-github',
    'support:list-testimonials',
    'support:submit-testimonial',
    'support:referral-profile',
    'support:send-referral',
  ] as const;

  private readonly authorize: (event: IpcMainInvokeEvent) => unknown;
  private readonly feedbackServiceFactory: () => Pick<SupportFeedbackService, 'sendFeedback'>;
  private readonly testimonialServiceFactory: () => Pick<SupportTestimonialService, 'list' | 'submit'>;
  private readonly referralServiceFactory: () => Pick<SupportReferralService, 'getProfile' | 'sendReferral'>;
  private readonly githubStarServiceFactory: () => Pick<GitHubStarRepoService, 'starDefault'>;
  private readonly stateStoreFactory: () => Pick<SupportStateStore, 'read'>;

  constructor(deps: SupportCommunityIpcControllerDeps) {
    this.authorize = deps.authorize;
    this.feedbackServiceFactory = deps.feedbackService ?? (() => new SupportFeedbackService());
    this.testimonialServiceFactory = deps.testimonialService ?? (() => new SupportTestimonialService());
    this.referralServiceFactory = deps.referralService ?? (() => new SupportReferralService());
    this.githubStarServiceFactory = deps.githubStarService ?? (() => new GitHubStarRepoService({
      createOctokit: () => createGitHubServiceOctokit('support-center'),
    }));
    this.stateStoreFactory = deps.stateStore ?? (() => new SupportStateStore(app.getPath('userData')));
  }

  register(ipc: Pick<IpcMain, 'handle'>): void {
    ipc.handle('support:add-feedback', (event, input: unknown) => this.handleAddFeedback(event, input));
    ipc.handle('support:star-github', (event) => this.handleStarGithub(event));
    ipc.handle('support:list-testimonials', (event) => this.handleListTestimonials(event));
    ipc.handle('support:submit-testimonial', (event, input: unknown) => this.handleSubmitTestimonial(event, input));
    ipc.handle('support:referral-profile', (event) => this.handleReferralProfile(event));
    ipc.handle('support:send-referral', (event, input: unknown) => this.handleSendReferral(event, input));
  }

  async handleAddFeedback(event: IpcMainInvokeEvent, input: unknown): Promise<SupportState> {
    this.authorize(event);
    const payload = this.asRecord(input);
    const message = typeof payload.message === 'string' ? payload.message : payload.body;
    const attachLogs = typeof payload.attachLogs === 'boolean'
      ? payload.attachLogs
      : Boolean(this.stateStoreFactory().read().privacy.autoAttachLogs);

    try {
      const result = await this.feedbackServiceFactory().sendFeedback({
        message:     message as string,
        category:    payload.category as SupportFeedbackCategory | undefined,
        source:      'desktop_ui',
        attachments: Array.isArray(payload.attachments) ? (payload.attachments as SupportAttachment[]) : [],
        attachLogs,
      });
      return result.state;
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  async handleStarGithub(event: IpcMainInvokeEvent): Promise<GitHubStarRepoResult> {
    this.authorize(event);
    try {
      return await this.githubStarServiceFactory().starDefault();
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  async handleListTestimonials(event: IpcMainInvokeEvent): Promise<ListTestimonialsResult> {
    this.authorize(event);
    try {
      return await this.testimonialServiceFactory().list();
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  async handleSubmitTestimonial(event: IpcMainInvokeEvent, input: unknown): Promise<SubmitTestimonialResult> {
    this.authorize(event);
    const payload = this.asRecord(input);
    try {
      return await this.testimonialServiceFactory().submit({
        ...(payload as unknown as SubmitTestimonialInput),
        source: 'desktop_ui',
      });
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  async handleReferralProfile(event: IpcMainInvokeEvent): Promise<SupportReferralProfile> {
    this.authorize(event);
    try {
      return await this.referralServiceFactory().getProfile();
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  async handleSendReferral(event: IpcMainInvokeEvent, input: unknown): Promise<SendReferralResult> {
    this.authorize(event);
    const payload = this.asRecord(input);
    try {
      return await this.referralServiceFactory().sendReferral({
        ...(payload as unknown as SendReferralInput),
        source: 'desktop_ui',
      });
    } catch (error) {
      throw this.formatIpcError(error);
    }
  }

  private asRecord(input: unknown): Record<string, unknown> {
    return input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  }

  private formatIpcError(error: unknown): Error {
    const err = error as { code?: unknown; status?: unknown; name?: unknown; message?: unknown };
    const status = typeof err?.status === 'number' ? err.status : undefined;
    let code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : undefined;
    if (!code && status === 429) code = 'rate_limit_exceeded';

    const rawMessage = error instanceof Error
      ? error.message
      : typeof err?.message === 'string'
        ? err.message
        : String(error || 'Support request failed.');
    const cleanMessage = rawMessage.trim() || 'Support request failed.';
    const encodedMessage = code && !cleanMessage.startsWith(`[${ code }]`)
      ? `[${ code }] ${ cleanMessage }`
      : cleanMessage;
    const errorName = error instanceof Error && error.name ? error.name : 'SupportIpcError';

    return new SupportIpcError(encodedMessage, code, status, errorName);
  }
}
