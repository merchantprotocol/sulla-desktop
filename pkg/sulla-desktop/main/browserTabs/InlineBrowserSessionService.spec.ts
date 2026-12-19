// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({}) } }));
vi.mock('@pkg/window', () => ({ getWindow: () => null, openUrlInApp: vi.fn() }));
vi.mock('@pkg/window/internalTabViewManager', () => ({ InternalTabViewManager: { getInstance: () => ({ chatTabHosts: () => [], resolveOwner: () => null }) } }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { requestQuestion: vi.fn() } }));
vi.mock('./GuestBridge', () => ({ GuestBridge: class {} }));

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import { InlineSurfaceManager } from '@pkg/window/InlineSurfaceManager';
import type { InlineBrowserSessionViewPort } from './InlineBrowserSessionService';
import { InlineBrowserSessionService } from './InlineBrowserSessionService';
import { TabCaller } from './TabCaller';

class InlineSessionHarness implements InlineBrowserSessionViewPort {
  readonly views = new Map<string, WebContentsView>();
  readonly contents = new Map<string, any>();
  windowDestroyed = false;
  currentWindowAvailable = true;
  currentOwner: BrowserWindow = { id: 27, isDestroyed: () => this.windowDestroyed, webContents: { isDestroyed: () => false } } as unknown as BrowserWindow;
  readonly createdWithOwner: (BrowserWindow | null)[] = [];
  readonly ownerThreadIds: string[] = [];
  readonly destroyView = vi.fn((sessionId: string) => {
    this.views.delete(sessionId);
    this.contents.delete(sessionId);
  });
  readonly resetHumanInput = vi.fn();
  readonly rehomeView = vi.fn((_sessionId: string, owner: BrowserWindow) => { this.currentOwner = owner; return true });

  async ownerWindowForThread(rootThreadId: string): Promise<BrowserWindow | null> {
    this.ownerThreadIds.push(rootThreadId);
    return this.currentOwner;
  }
  currentOwnerWindowForThread(): BrowserWindow | null { return this.currentWindowAvailable ? this.currentOwner : null }

  createView(sessionId: string, url: string, ownerWindow: BrowserWindow | null): WebContentsView {
    this.createdWithOwner.push(ownerWindow);
    const webContents = new EventEmitter() as any;
    webContents.url = url;
    webContents.title = 'Example';
    webContents.isDestroyed = () => false;
    webContents.getURL = () => webContents.url;
    webContents.getTitle = () => webContents.title;
    const view = { webContents, setBounds: vi.fn() } as unknown as WebContentsView;
    this.views.set(sessionId, view);
    this.contents.set(sessionId, webContents);
    return view;
  }

  getView(sessionId: string): WebContentsView | null { return this.views.get(sessionId) ?? null; }
  ownerWindowId(sessionId: string): number | null { return this.views.has(sessionId) ? this.currentOwner.id : null; }
  ownerWindow(sessionId: string): BrowserWindow | null { return this.views.has(sessionId) ? this.currentOwner : null; }
  getWebContents(sessionId: string): WebContents | null { return this.contents.get(sessionId) ?? null; }
  createBridge() { return {} as any; }
}

const caller = (overrides: Partial<ConstructorParameters<typeof TabCaller>[2]> = {}) => new TabCaller('worker-thread', undefined, {
  rootThreadId: 'root-chat', executionThreadId: 'worker-thread', agentId: 'worker', jobId: 'job-1', taskIndex: 2, channel: 'sulla-desktop', ...overrides,
});

describe('InlineBrowserSessionService', () => {
  let views: InlineSessionHarness;
  let decisions: { requestQuestion: ReturnType<typeof vi.fn>; dismiss: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
  let openUrlTab: ReturnType<typeof vi.fn>;
  let service: InlineBrowserSessionService;
  let decisionListeners: Array<(decision: any) => void>;
  let jobListener: ((job: { jobId: string; status: string; tasks: Array<{ status?: string; finishedAt?: number; returnedAt?: number } | null> }) => void) | undefined;

  beforeEach(() => {
    views = new InlineSessionHarness();
    openUrlTab = vi.fn();
    decisionListeners = [];
    jobListener = undefined;
    decisions = {
      requestQuestion: vi.fn(async() => ({ record: { id: 'decision-1' }, reused: false })),
      dismiss: vi.fn(async() => ({ settled: true })),
      subscribe: vi.fn((listener: (decision: any) => void) => { decisionListeners.push(listener); return () => undefined }),
    };
    const lifecycle = { subscribe: vi.fn((listener: (job: { jobId: string; status: string; tasks: Array<{ status?: string; finishedAt?: number; returnedAt?: number } | null> }) => void) => { jobListener = listener; return () => undefined }) };
    service = new InlineBrowserSessionService(views, decisions as any, () => 100, () => `id-${ Math.random() }`, lifecycle, openUrlTab);
  });

  afterEach(() => service.dispose());

  it('lets any agent list and drive sessions opened by other executions', async() => {
    // risk: caller scoping prevents an agent from continuing work in an existing browser session.
    const first = await service.openOrNavigate({ caller: caller(), assetId: 'site-a', url: 'https://one.example.test/' });
    const secondCaller = caller({ executionThreadId: 'worker-thread-2', agentId: 'worker-2', jobId: 'job-2', taskIndex: 4 });
    const second = await service.openOrNavigate({ caller: secondCaller, assetId: 'site-b', url: 'https://two.example.test/' });
    expect(first.snapshot.sessionId).not.toBe(second.snapshot.sessionId);
    expect(service.findForAgent(first.snapshot.sessionId)?.assetId).toBe('site-a');
    expect(service.findForAgent('one.example.test')?.assetId).toBe('site-a');
    expect(await service.bridgeForAgent('site-a')).toMatchObject({ sessionId: first.snapshot.sessionId, assetId: 'site-a' });
    expect(await service.listForAgents()).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId: 'site-a' }),
      expect.objectContaining({ assetId: 'site-b' }),
    ]));
    expect(service.findForAgent()?.assetId).toBe('site-b');
    expect(await service.closeForAgent('site-a')).toEqual({ closed: true, response: 'Closed browser session "site-a".' });
    expect(service.listForThread('root-chat').map(session => session.sessionId)).toEqual([first.snapshot.sessionId, second.snapshot.sessionId]);
  });

  it('keeps separate anonymous sessions addressable across runs', async() => {
    // risk: caller-specific lookup makes an existing anonymous browser session unreachable.
    const firstCaller = TabCaller.fromToolState({ metadata: { runId: 'anonymous-run-a' } });
    const opened = await service.openOrNavigate({ caller: firstCaller, assetId: 'anonymous', url: 'https://anonymous.example.test/' });

    expect(service.findForAgent('anonymous')?.snapshot.sessionId).toBe(opened.snapshot.sessionId);
    expect(service.findForAgent(opened.snapshot.sessionId)?.snapshot.sessionId).toBe(opened.snapshot.sessionId);
  });

  it('binds the native session view to the window resolved for its root chat thread', async() => { // risk: native browser view appears in the focused window instead of its chat's window
    const opened = await service.openOrNavigate({ caller: caller({ rootThreadId: 'second-window-chat' }), assetId: 'owner-check', url: 'https://owner.example.test/' });

    expect(views.ownerThreadIds).toEqual(['second-window-chat']);
    expect(views.createdWithOwner).toEqual([views.currentOwner]);
    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(views.currentOwner.id);
  });

  it('re-homes the view when its chat is now hosted by another window', async() => {
    // risk: moving a chat tab strands the session in its old window and loses inline controls.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'moving-chat', url: 'https://move.example.test/' });
    const movedWindow = { id: 88, isDestroyed: () => false } as unknown as BrowserWindow;
    views.currentOwner = movedWindow;

    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(88);
    expect(views.rehomeView).toHaveBeenCalledWith(opened.snapshot.sessionId, movedWindow);
  });

  it('restores the prior owner when the view manager rejects a rehome', async() => {
    // risk: a failed native move leaves the session claiming a window that does not own its view.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'failed-move', url: 'https://move.example.test/' });
    const previousOwner = views.currentOwner;
    views.currentOwner = { id: 88, isDestroyed: () => false } as unknown as BrowserWindow;
    views.rehomeView.mockReturnValue(false);

    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(previousOwner.id);
    expect(service.ownerWindow(opened.snapshot.sessionId)).toBe(previousOwner);
  });

  it('re-homes through the real inline surface manager without re-entering owner resolution', async() => {
    // risk: hiding a live surface during a window move recursively re-enters owner lookup and crashes main.
    const oldOwner = Object.assign(new EventEmitter(), {
      id: 27,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow;
    const movedWindow = Object.assign(new EventEmitter(), {
      id: 88,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow;
    views.currentOwner = oldOwner;
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'surface-move', url: 'https://move.example.test/' });
    const owners = new Map([[oldOwner.id, oldOwner], [movedWindow.id, movedWindow]]);
    const surfaces = new InlineSurfaceManager(
      service,
      { onHumanInput: sessionId => service.onHumanInput(sessionId) },
      { fromId: id => owners.get(id) ?? null },
      () => false,
    );
    expect(surfaces.setBounds(opened.snapshot.sessionId, { x: 10, y: 10, width: 300, height: 200 }, true)).toBe(true);
    expect(surfaces.ownsView(views.getView(opened.snapshot.sessionId)!)).toBe(true);
    views.rehomeView.mockImplementation((sessionId, owner) => {
      const detached = surfaces.setBounds(sessionId, { x: 0, y: 0, width: 0, height: 0 }, false);
      views.currentOwner = owner;
      return detached;
    });
    views.currentOwner = movedWindow;

    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(movedWindow.id);
    expect(views.rehomeView).toHaveBeenCalledTimes(1);
    expect(surfaces.ownsView(views.getView(opened.snapshot.sessionId)!)).toBe(false);
    expect(oldOwner.contentView.removeChildView).toHaveBeenCalledWith(views.getView(opened.snapshot.sessionId));

    surfaces.closeAll();
  });

  it('re-resolves a fallback-owned session after its root chat mounts later', async() => {
    // risk: a chat that appears after the agent opens a page remains stranded in the main-agent window.
    views.currentWindowAvailable = false;
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'late-chat', url: 'https://late.example.test/' });
    const fallbackWindow = views.currentOwner;
    const lateChatWindow = { id: 89, isDestroyed: () => false } as unknown as BrowserWindow;
    views.currentOwner = lateChatWindow;

    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(fallbackWindow.id);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(service.ownerWindowId(opened.snapshot.sessionId)).toBe(lateChatWindow.id);
    expect(views.rehomeView).toHaveBeenCalledWith(opened.snapshot.sessionId, lateChatWindow);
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
    let closedSnapshot: any;
    service.onUpdated(snapshot => { if (snapshot.sessionId === opened.snapshot.sessionId) closedSnapshot = snapshot });
    service.takeControl(opened.snapshot.sessionId);
    const waiting = service.waitForAgent(opened.snapshot.sessionId);
    expect(service.close(opened.snapshot.sessionId, true)).toBe(true);
    await expect(waiting).resolves.toBe(false);
    await expect(service.bridgeForAgent('closed')).resolves.toEqual({ error: 'The human closed the browser card.' });
    await expect(service.bridgeForAgent()).resolves.toEqual({ error: 'No inline browser session is available. Open one with browser/tab.' });
    expect(closedSnapshot).toMatchObject({ status: 'closed', lastAction: 'Closed by you' });
    expect(service.snapshot(opened.snapshot.sessionId)).toMatchObject({ status: 'closed', lastAction: 'Closed by you' });
    expect(service.listForThread('root-chat')).toContainEqual(expect.objectContaining({ sessionId: opened.snapshot.sessionId, status: 'closed' }));
    expect(views.destroyView).toHaveBeenCalledWith(opened.snapshot.sessionId);
    await expect(service.closeForAgent('closed')).resolves.toEqual({ closed: false, response: 'Browser session "closed" not found.' });

    const reopened = await service.openOrNavigate({ caller: caller(), assetId: 'closed', url: 'https://example.test/' });
    expect(reopened.snapshot.sessionId).not.toBe(opened.snapshot.sessionId);
    expect(reopened.snapshot.status).toBe('loading');
  });

  it('tells an unparked caller once that its browser was closed while retaining the transcript row and allowing upsert', async() => {
    // risk: an unparked agent reopens a human-closed card because it received only a missing-session error.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'closed-unparked', url: 'https://example.test/' });
    expect(service.close(opened.snapshot.sessionId, 'human')).toBe(true);

    await expect(service.bridgeForAgent('closed-unparked')).resolves.toEqual({ error: 'The human closed the browser card.' });
    await expect(service.bridgeForAgent('closed-unparked')).resolves.toEqual({ error: 'No inline browser session is available. Open one with browser/tab.' });
    expect(service.listForThread('root-chat')).toContainEqual(expect.objectContaining({ sessionId: opened.snapshot.sessionId, status: 'closed' }));
    await expect(service.listForAgents()).resolves.toContainEqual(expect.objectContaining({
      snapshot: expect.objectContaining({ sessionId: opened.snapshot.sessionId, status: 'closed' }),
      assetId: 'closed-unparked',
    }));

    const reopened = await service.openOrNavigate({ caller: caller(), assetId: 'closed-unparked', url: 'https://example.test/new' });
    expect(reopened.snapshot.sessionId).not.toBe(opened.snapshot.sessionId);
    expect(service.findForAgent('closed-unparked')?.snapshot.sessionId).toBe(reopened.snapshot.sessionId);
  });

  it('creates a durable task question for needs-you and binds it to the chat thread', async() => {
    // risk: the agent continues through sign-in, 2FA, or captcha without a human task or a resumable session state.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'auth', url: 'https://auth.example.test/' });
    const response = await service.needsHuman('Sign in and complete the 2FA challenge.', 'auth');

    expect(response.success).toBe(true);
    expect(decisions.requestQuestion).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'root-chat',
      questions: [expect.objectContaining({ question: 'Sign in and complete the 2FA challenge.', task: true })],
      payload: expect.objectContaining({ inlineBrowserSessionId: opened.snapshot.sessionId }),
    }), undefined, expect.objectContaining({ reuseOpenQuestion: false }));
    expect(service.snapshot(opened.snapshot.sessionId)).toMatchObject({ status: 'needs_you', needsYouReason: 'Sign in and complete the 2FA challenge.' });
  });

  it('hands back on the linked decision answer and dismisses the decision on manual hand-back', async() => {
    // risk: the worker stays parked indefinitely or a completed task remains open in Decide.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'decision-answer', url: 'https://auth.example.test/' });
    await service.needsHuman('Finish sign-in.', 'decision-answer');
    const waiting = service.waitForAgent(opened.snapshot.sessionId);
    decisionListeners.forEach(listener => listener({ id: 'decision-1', status: 'answered', payload: { inlineBrowserSessionId: opened.snapshot.sessionId } }));

    await expect(waiting).resolves.toBe(true);
    expect(service.snapshot(opened.snapshot.sessionId)?.status).toBe('idle');
    expect(views.resetHumanInput).toHaveBeenCalledWith(opened.snapshot.sessionId);

    await service.needsHuman('Finish another step.', 'decision-answer');
    expect(service.handBack(opened.snapshot.sessionId)).toBe(true);
    expect(decisions.dismiss).toHaveBeenCalledWith('decision-1', 'root-chat');
  });

  it('closes sessions when their delegated task reaches a terminal state', async() => {
    // risk: completed worker WebContents survive indefinitely or another task’s active page is closed.
    const matching = await service.openOrNavigate({ caller: caller({ taskIndex: 2 }), assetId: 'worker-done', url: 'https://done.example.test/' });
    const blocked = await service.openOrNavigate({ caller: caller({ taskIndex: 1, executionThreadId: 'worker-blocked' }), assetId: 'worker-blocked', url: 'https://blocked.example.test/' });
    const active = await service.openOrNavigate({ caller: caller({ taskIndex: 3, executionThreadId: 'worker-active' }), assetId: 'worker-active', url: 'https://active.example.test/' });
    let closedAction = '';
    service.onUpdated(snapshot => { if (snapshot.sessionId === matching.snapshot.sessionId && snapshot.status === 'closed') closedAction = snapshot.lastAction });
    jobListener?.({ jobId: 'job-1', status: 'running', tasks: [{ status: 'running' }, { status: 'blocked' }, { status: 'completed' }, { status: 'running' }] });

    expect(service.snapshot(matching.snapshot.sessionId)).toBeNull();
    expect(closedAction).toBe('Run ended');
    expect(service.snapshot(blocked.snapshot.sessionId)?.status).toBe('loading');
    expect(service.snapshot(active.snapshot.sessionId)?.status).toBe('loading');

    jobListener?.({ jobId: 'job-1', status: 'running', tasks: [{ status: 'running' }, { status: 'blocked', returnedAt: 101 }, { status: 'completed' }, { status: 'running' }] });
    expect(service.snapshot(blocked.snapshot.sessionId)).toBeNull();

    jobListener?.({ jobId: 'job-1', status: 'completed', tasks: [{ status: 'running' }, { status: 'blocked' }, { status: 'completed' }, { status: 'running' }] });
    expect(service.snapshot(active.snapshot.sessionId)).toBeNull();
  });

  it('reports window and renderer teardown with their own close reasons', async() => {
    // risk: infrastructure teardown is falsely reported as the human closing a page.
    const windowClosed = await service.openOrNavigate({ caller: caller(), assetId: 'window-close', url: 'https://window.example.test/' });
    let windowAction = '';
    service.onUpdated(snapshot => { if (snapshot.sessionId === windowClosed.snapshot.sessionId) windowAction = snapshot.lastAction });
    views.windowDestroyed = true;
    views.contents.get(windowClosed.snapshot.sessionId).emit('destroyed');
    expect(windowAction).toBe('Window closed');

    views.windowDestroyed = false;
    const rendererGone = await service.openOrNavigate({ caller: caller({ executionThreadId: 'renderer-thread', jobId: 'job-2' }), assetId: 'renderer-gone', url: 'https://renderer.example.test/' });
    let rendererAction = '';
    service.onUpdated(snapshot => { if (snapshot.sessionId === rendererGone.snapshot.sessionId) rendererAction = snapshot.lastAction });
    views.contents.get(rendererGone.snapshot.sessionId).emit('destroyed');
    expect(rendererAction).toBe('Renderer closed');
  });

  it('clears a stale page error after an action succeeds', async() => {
    // risk: a recovered page remains marked red and misleads the human and next tool call.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'recover', url: 'https://recover.example.test/' });
    views.contents.get(opened.snapshot.sessionId).emit('did-fail-load', {}, -105, 'old navigation error', 'https://recover.example.test/', true);

    await service.runAction(opened.snapshot.sessionId, 'Clicked retry', async() => true);

    expect(service.snapshot(opened.snapshot.sessionId)).toMatchObject({ status: 'idle', errorMessage: undefined });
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

  it('opens the current inline page in the owner window tab strip and supports reopening', async() => {
    // risk: TabRegistry.open(origin:'user') creates a hidden view that mirrorMainTabs ignores, so "Open in tab" opens nothing.
    const opened = await service.openOrNavigate({ caller: caller(), assetId: 'sign-in', url: 'https://bragduel.com/api/auth/get-session' });

    const first = await service.openInTab(opened.snapshot.sessionId);
    expect(first?.tabId).toMatch(/^inline_tab_/);
    expect(openUrlTab).toHaveBeenCalledWith('https://bragduel.com/api/auth/get-session', views.currentOwner);
    expect(service.snapshot(opened.snapshot.sessionId)?.placement).toBe('tab');

    await service.openOrNavigate({ caller: caller(), assetId: 'sign-in', url: 'https://bragduel.com/login' });
    const second = await service.openInTab(opened.snapshot.sessionId);
    expect(second?.tabId).toMatch(/^inline_tab_/);
    expect(openUrlTab).toHaveBeenLastCalledWith('https://bragduel.com/login', views.currentOwner);
  });
});
