// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({}) } }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { requestQuestion: vi.fn() } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import type { InlineBrowserSessionViewPort } from './InlineBrowserSessionService';
import { InlineBrowserSessionService, HUMAN_CLOSED_BROWSER_MESSAGE } from './InlineBrowserSessionService';
import { TabCaller } from './TabCaller';

class InlineSessionHarness implements InlineBrowserSessionViewPort {
  readonly views = new Map<string, WebContentsView>();
  readonly contents = new Map<string, any>();
  readonly window = { id: 27, isDestroyed: () => false, webContents: { isDestroyed: () => false } } as unknown as BrowserWindow;
  readonly createdWithOwner: (BrowserWindow | null)[] = [];
  readonly ownerThreadIds: string[] = [];
  readonly destroyView = vi.fn((sessionId: string) => {
    this.views.delete(sessionId);
    this.contents.delete(sessionId);
  });
  readonly resetHumanInput = vi.fn();

  async ownerWindowForThread(rootThreadId: string): Promise<BrowserWindow | null> {
    this.ownerThreadIds.push(rootThreadId);
    return this.window;
  }

  createView(sessionId: string, url: string, ownerWindow: BrowserWindow | null): WebContentsView {
    this.createdWithOwner.push(ownerWindow);
    const webContents = new EventEmitter() as any;
    webContents.url = url;
    webContents.title = 'Example';
    webContents.getURL = () => webContents.url;
    webContents.getTitle = () => webContents.title;
    const view = { webContents, setBounds: vi.fn() } as unknown as WebContentsView;
    this.views.set(sessionId, view);
    this.contents.set(sessionId, webContents);
    return view;
  }

  getView(sessionId: string): WebContentsView | null { return this.views.get(sessionId) ?? null; }
  ownerWindowId(sessionId: string): number | null { return this.views.has(sessionId) ? this.window.id : null; }
  ownerWindow(sessionId: string): BrowserWindow | null { return this.views.has(sessionId) ? this.window : null; }
  getWebContents(sessionId: string): WebContents | null { return this.contents.get(sessionId) ?? null; }
  createBridge() { return {} as any; }
}

const caller = (overrides: Partial<ConstructorParameters<typeof TabCaller>[2]> = {}) => new TabCaller('worker-thread', undefined, {
  rootThreadId: 'root-chat', executionThreadId: 'worker-thread', agentId: 'worker', jobId: 'job-1', taskIndex: 2, channel: 'sulla-desktop', ...overrides,
});

describe('InlineBrowserSessionService', () => {
  let views: InlineSessionHarness;
  let decisions: { requestQuestion: ReturnType<typeof vi.fn> };
  let service: InlineBrowserSessionService;

  beforeEach(() => {
    views = new InlineSessionHarness();
    decisions = { requestQuestion: vi.fn(async() => ({ record: { id: 'decision-1' }, reused: false })) };
    service = new InlineBrowserSessionService(views, decisions as any, () => 100, () => `id-${ Math.random() }`);
  });

  it('keeps separately opened sites addressable for the same chat and delegated execution', async() => {
    // risk: two agent-owned sites in one chat overwrite one another or become cross-agent accessible.
    const first = await service.openOrNavigate({ caller: caller(), assetId: 'site-a', url: 'https://one.example.test/' });
    const secondCaller = caller({ executionThreadId: 'worker-thread-2', agentId: 'worker-2', jobId: 'job-2', taskIndex: 4 });
    const second = await service.openOrNavigate({ caller: secondCaller, assetId: 'site-b', url: 'https://two.example.test/' });
    const unownedCaller = caller({ executionThreadId: 'worker-thread-3', agentId: 'worker-3', jobId: 'job-3', taskIndex: 7 });

    expect(first.snapshot.sessionId).not.toBe(second.snapshot.sessionId);
    expect(service.findForCaller(caller(), first.snapshot.sessionId)?.assetId).toBe('site-a');
    expect(service.findForCaller(secondCaller, 'site-a')).toBeNull();
    expect(await service.bridgeForCaller(secondCaller, 'site-a')).toEqual({ error: 'No inline browser session is available to this caller. Open one with browser/tab.' });
    expect(service.findForCaller(unownedCaller)).toBeNull();
    expect(await service.bridgeForCaller(unownedCaller)).toEqual({ error: 'No inline browser session is available to this caller. Open one with browser/tab.' });
    expect(service.listForThread('root-chat').map(session => session.sessionId)).toEqual([first.snapshot.sessionId, second.snapshot.sessionId]);
  });

  it('binds the native session view to the window resolved for its root chat thread', async() => { // risk: native browser view appears in the focused window instead of its chat's window
    const opened = await service.openOrNavigate({ caller: caller({ rootThreadId: 'second-window-chat' }), assetId: 'owner-check', url: 'https://owner.example.test/' });

    expect(views.ownerThreadIds).toEqual(['second-window-chat']);
    expect(views.createdWithOwner).toEqual([views.window]);
    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(views.window.id);
  });

  it('restores a loading state after page-state reads instead of marking a pending navigation idle', async() => {
    // risk: the inline card hides a slow or failed navigation as idle before its load event arrives.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'slow-load', url: 'https://slow.example.test/' });

    await service.runAction(opened.snapshot.sessionId, 'Captured page snapshot', async() => 'snapshot');

    expect(service.snapshot(opened.snapshot.sessionId)?.status).toBe('loading');
  });

  it('holds a browser action during human control and resumes only after hand-back', async() => {
    // risk: an agent types over the human while the human is completing a sign-in or challenge.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'login', url: 'https://login.example.test/' });
    service.takeControl(opened.snapshot.sessionId);
    let performed = false;
    const action = service.runAction(opened.snapshot.sessionId, 'Clicked “Continue”', async() => { performed = true; return 'done' });

    await Promise.resolve();
    expect(performed).toBe(false);
    service.handBack(opened.snapshot.sessionId);
    await expect(action).resolves.toBe('done');
    expect(performed).toBe(true);
    expect(service.snapshot(opened.snapshot.sessionId)?.status).toBe('idle');
    expect(views.resetHumanInput).toHaveBeenCalledWith(opened.snapshot.sessionId);
  });

  it('resolves paused callers with the human-closed result, then creates a fresh session on upsert', async() => {
    // risk: closing a browser card leaves a worker hanging or crashes it on the destroyed WebContents.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'closed', url: 'https://example.test/' });
    service.takeControl(opened.snapshot.sessionId);
    const waiting = service.waitForAgent(opened.snapshot.sessionId);
    expect(service.close(opened.snapshot.sessionId, true)).toBe(true);
    await expect(waiting).resolves.toBe(false);
    await expect(service.bridgeForCaller(caller(), 'closed')).resolves.toEqual({ error: HUMAN_CLOSED_BROWSER_MESSAGE });
    await expect(service.bridgeForCaller(caller())).resolves.toEqual({ error: HUMAN_CLOSED_BROWSER_MESSAGE });
    expect(service.snapshot(opened.snapshot.sessionId)?.status).toBe('closed');
    expect(views.destroyView).toHaveBeenCalledWith(opened.snapshot.sessionId);
    await expect(service.closeForCaller(caller(), 'closed')).resolves.toEqual({ closed: false, response: HUMAN_CLOSED_BROWSER_MESSAGE });

    const reopened = await service.openOrNavigate({ caller: caller(), assetId: 'closed', url: 'https://example.test/' });
    expect(reopened.snapshot.sessionId).not.toBe(opened.snapshot.sessionId);
    expect(reopened.snapshot.status).toBe('loading');
  });

  it('creates a durable task question for needs-you and binds it to the chat thread', async() => {
    // risk: the agent continues through sign-in, 2FA, or captcha without a human task or a resumable session state.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'auth', url: 'https://auth.example.test/' });
    const response = await service.needsHuman(caller(), 'Sign in and complete the 2FA challenge.', 'auth');

    expect(response.success).toBe(true);
    expect(decisions.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'root-chat',
      questions: [expect.objectContaining({ question: 'Sign in and complete the 2FA challenge.', task: true })],
      payload: expect.objectContaining({ inlineBrowserSessionId: opened.snapshot.sessionId }),
    }), undefined, expect.objectContaining({ parkAsker: false }));
    expect(service.snapshot(opened.snapshot.sessionId)).toMatchObject({ status: 'needs_you', needsYouReason: 'Sign in and complete the 2FA challenge.' });
  });

  it('keeps failed main-frame loads in error state through the manager error page', async() => {
    // risk: a failed navigation is shown as a successful idle page and the agent retries blindly.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'error', url: 'https://offline.example.test/' });
    const webContents = views.contents.get(opened.snapshot.sessionId);
    webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://offline.example.test/', true);
    webContents.url = 'data:text/html,error';
    webContents.emit('did-start-loading');
    webContents.emit('did-finish-load');

    expect(service.snapshot(opened.snapshot.sessionId)).toMatchObject({ status: 'error', errorMessage: 'ERR_NAME_NOT_RESOLVED (-105)' });
  });
});
